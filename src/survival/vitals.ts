/**
 * Player vitals: health, hunger, saturation, exhaustion, air, experience; and the single damage
 * pipeline every hurt goes through.
 *
 * Pure, deterministic logic over plain data so the server can run it per tick and tests can drive
 * it directly. The server decides *what happened* (the player is under water, landed after a fall,
 * ate something); this module decides *what it does to the player*.
 */
import { damageAfterArmor } from '../items/items.ts';

export const DIFFICULTIES = ['peaceful', 'easy', 'normal', 'hard'] as const;
export type Difficulty = (typeof DIFFICULTIES)[number];

/** Tunable numbers in one place. Times are in ticks (20 per second). */
export const SURVIVAL = {
  maxHealth: 20,
  maxFood: 20,
  maxAir: 300,
  /** Exhaustion that costs one point of saturation (or food once saturation is gone). */
  exhaustionPerPoint: 4,
  /** Food at or above this slowly heals. */
  regenFood: 17,
  regenInterval: 60,
  /** With a full stomach and saturation left, healing is fast and paid from saturation. */
  fastRegenInterval: 15,
  regenExhaustion: 5,
  starveInterval: 80,
  /** Peaceful heals on its own. */
  peacefulRegenInterval: 40,
  /** Damage-free ticks after being hurt; a stronger hit during them deals only the difference. */
  invulnerableTicks: 10,
  drownInterval: 20,
  drownDamage: 2,
  suffocateInterval: 10,
  suffocateDamage: 1,
  voidInterval: 10,
  voidDamage: 4,
  magmaInterval: 10,
  /** Ticks a player keeps burning after leaving the fire. */
  burnTicks: 160,
  magmaDamage: 4,
  /** Fall height that is free; each block beyond it costs 1 health. */
  safeFall: 3,
  /** Air regained per tick out of water. */
  airRecovery: 4,
  sprintExhaustionPerBlock: 0.1,
  swimExhaustionPerBlock: 0.015,
  jumpExhaustion: 0.05,
  sprintJumpExhaustion: 0.2,
  digExhaustion: 0.005,
  /** Sprinting needs more food than this. */
  sprintMinFood: 6,
} as const;

export interface DamageSourceDef {
  /** Armor does not reduce it (and is not worn by it). */
  bypassArmor: boolean;
  /** Hurts even in creative (only commands). */
  bypassMode: boolean;
  /** Localization key of the death message: deaths.<key>. */
  death: string;
}

/** Every way a player can be hurt. Combat sources (melee, projectiles) are added with creatures. */
export const DAMAGE_SOURCES = {
  fall: { bypassArmor: true, bypassMode: false, death: 'fall' },
  drown: { bypassArmor: true, bypassMode: false, death: 'drown' },
  suffocate: { bypassArmor: true, bypassMode: false, death: 'suffocate' },
  starve: { bypassArmor: true, bypassMode: false, death: 'starve' },
  void: { bypassArmor: true, bypassMode: false, death: 'void' },
  poison: { bypassArmor: true, bypassMode: false, death: 'poison' },
  magma: { bypassArmor: false, bypassMode: false, death: 'magma' },
  creature: { bypassArmor: false, bypassMode: false, death: 'creature' },
  player: { bypassArmor: false, bypassMode: false, death: 'player' },
  player_shot: { bypassArmor: false, bypassMode: false, death: 'player_shot' },
  burn: { bypassArmor: true, bypassMode: false, death: 'burn' },
  explosion: { bypassArmor: false, bypassMode: false, death: 'explosion' },
  projectile: { bypassArmor: false, bypassMode: false, death: 'projectile' },
  generic: { bypassArmor: false, bypassMode: false, death: 'generic' },
  kill: { bypassArmor: true, bypassMode: true, death: 'kill' },
} as const satisfies Record<string, DamageSourceDef>;
export type DamageSource = keyof typeof DAMAGE_SOURCES;

export interface Vitals {
  health: number;
  food: number;
  saturation: number;
  exhaustion: number;
  air: number;
  /** Ticks of damage immunity left, and the hit that started them. */
  invulnerable: number;
  lastDamage: number;
  regenTimer: number;
  starveTimer: number;
  hazardTimer: number;
  /** Ticks left on fire. */
  burning: number;
  /** Highest point of the current fall (null while standing, swimming or flying). */
  fallFrom: number | null;
}

export const newVitals = (): Vitals => ({
  health: SURVIVAL.maxHealth,
  food: SURVIVAL.maxFood,
  saturation: 5,
  exhaustion: 0,
  air: SURVIVAL.maxAir,
  invulnerable: 0,
  lastDamage: 0,
  regenTimer: 0,
  starveTimer: 0,
  hazardTimer: 0,
  burning: 0,
  fallFrom: null,
});

const clampNum = (v: unknown, lo: number, hi: number, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : fallback);

/** Validates saved vitals; anything missing or impossible falls back to a fresh value. */
export const sanitizeVitals = (raw: unknown): Vitals => {
  const v = newVitals();
  if (typeof raw !== 'object' || raw === null) return v;
  const r = raw as Record<string, unknown>;
  v.health = clampNum(r.health, 0, SURVIVAL.maxHealth, v.health);
  v.food = Math.round(clampNum(r.food, 0, SURVIVAL.maxFood, v.food));
  v.saturation = clampNum(r.saturation, 0, v.food, Math.min(v.saturation, v.food));
  v.exhaustion = clampNum(r.exhaustion, 0, SURVIVAL.exhaustionPerPoint, 0);
  v.air = Math.round(clampNum(r.air, 0, SURVIVAL.maxAir, v.air));
  return v;
};

/** What gets saved (timers restart on load). */
export const serializeVitals = (v: Vitals): Record<string, number> => ({ health: v.health, food: v.food, saturation: v.saturation, exhaustion: v.exhaustion, air: v.air });

/* ------------------------------------------ experience ------------------------------------------ */

/** Points needed to go from `level` to the next one. */
export const xpForLevel = (level: number): number => 10 + 3 * level;

/** Total points left after spending whole levels; progress toward the next level is kept as a share. */
export const spendLevels = (totalXp: number, levels: number): number => {
  const { level, progress } = levelOf(totalXp);
  const left = Math.max(0, level - levels);
  let points = 0;
  for (let l = 0; l < left; l++) points += xpForLevel(l);
  return points + Math.floor(progress * xpForLevel(left));
};

/** Level and progress (0..1) toward the next level for a total point count. */
export const levelOf = (totalXp: number): { level: number; progress: number } => {
  let level = 0;
  let left = Math.max(0, Math.floor(totalXp));
  while (left >= xpForLevel(level) && level < 10_000) {
    left -= xpForLevel(level);
    level++;
  }
  return { level, progress: left / xpForLevel(level) };
};

/* -------------------------------------------- hunger -------------------------------------------- */

export const addExhaustion = (v: Vitals, amount: number, difficulty: Difficulty): void => {
  if (difficulty === 'peaceful' || !(amount > 0)) return;
  v.exhaustion += amount;
  while (v.exhaustion >= SURVIVAL.exhaustionPerPoint) {
    v.exhaustion -= SURVIVAL.exhaustionPerPoint;
    if (v.saturation > 0) v.saturation = Math.max(0, v.saturation - 1);
    else v.food = Math.max(0, v.food - 1);
  }
};

export interface FoodInfo {
  /** Food points restored. */
  nutrition: number;
  /** Saturation gained = nutrition * saturation (capped by the food level). */
  saturation: number;
  /** Can be eaten with a full stomach. */
  alwaysEdible?: boolean;
  /** Ticks to eat. */
  eatTicks?: number;
}

export const canEat = (v: Pick<Vitals, 'food'>, food: FoodInfo): boolean => food.alwaysEdible === true || v.food < SURVIVAL.maxFood;

export const eat = (v: Vitals, food: FoodInfo): void => {
  v.food = Math.min(SURVIVAL.maxFood, v.food + food.nutrition);
  v.saturation = Math.min(v.food, v.saturation + food.nutrition * food.saturation);
};

/* -------------------------------------------- damage -------------------------------------------- */

export interface DamageResult {
  /** Health actually removed. */
  dealt: number;
  /** Wear to apply to each worn armor piece. */
  armorWear: number;
  died: boolean;
}

/**
 * The damage pipeline: mode immunity -> invulnerability frames -> armor -> health. Returns what
 * happened so the caller can wear armor, report the hit and handle death.
 */
export const applyDamage = (
  v: Vitals,
  amount: number,
  source: DamageSource,
  ctx: { vulnerable: boolean; difficulty: Difficulty; armor: { defense: number; toughness: number }; damageTaken?: number },
): DamageResult => {
  const def = DAMAGE_SOURCES[source];
  const none = { dealt: 0, armorWear: 0, died: false };
  if (!(amount > 0) || v.health <= 0) return none;
  if (!ctx.vulnerable && !def.bypassMode) return none;
  let raw = amount;
  if (v.invulnerable > 0 && !def.bypassMode) {
    // Within the immunity window only the part of a hit stronger than the last one gets through.
    if (raw <= v.lastDamage) return none;
    raw -= v.lastDamage;
    v.lastDamage += raw;
  } else {
    v.lastDamage = raw;
    v.invulnerable = SURVIVAL.invulnerableTicks;
  }
  const armored = def.bypassArmor ? raw : damageAfterArmor(raw, ctx.armor.defense, ctx.armor.toughness);
  // Effects such as resistance scale what is left (commands get through regardless).
  const after = def.bypassMode ? armored : armored * (ctx.damageTaken ?? 1);
  const armorWear = def.bypassArmor || ctx.armor.defense <= 0 ? 0 : Math.max(1, Math.floor(raw / 4));
  const dealt = Math.min(v.health, after);
  v.health = Math.max(0, v.health - after);
  // Being hurt is tiring.
  addExhaustion(v, 0.1, ctx.difficulty);
  return { dealt, armorWear, died: v.health <= 0 };
};

/** Damage from landing after falling from `fallFrom` to `y`. Water or flight cancels it upstream. */
export const fallDamage = (fallFrom: number, y: number): number => Math.max(0, Math.floor(fallFrom - y - SURVIVAL.safeFall + 0.01));

/* ----------------------------------------- per-tick update ----------------------------------------- */

export interface Surroundings {
  /** Eyes are under water. */
  eyesInFluid: boolean;
  /** Head is inside a solid full block. */
  eyesInSolid: boolean;
  /** Below the bottom of the world. */
  inVoid: boolean;
  difficulty: Difficulty;
  /** Can breathe under water (an effect): air is not used up. */
  waterBreathing?: boolean;
  /** In a burning fluid (magma) without fire protection. */
  inMagma?: boolean;
  /** Touching fire or magma (sets the player alight). */
  inFire?: boolean;
  /** In water or out in the rain (puts fire out). */
  doused?: boolean;
  /** Fire resistance: no burning damage. */
  fireResistant?: boolean;
}

/**
 * One tick of the body: air, natural regeneration and starvation, hazards. Returns the hazard
 * damage to send through `applyDamage` (at most one per tick).
 */
export const tickVitals = (v: Vitals, s: Surroundings): { source: DamageSource; amount: number } | null => {
  if (v.invulnerable > 0) v.invulnerable--;
  if (v.health <= 0) return null;

  // Air: used up under water, quickly regained above it.
  if (s.eyesInFluid && !s.waterBreathing) v.air = Math.max(0, v.air - 1);
  else v.air = Math.min(SURVIVAL.maxAir, v.air + SURVIVAL.airRecovery);

  // Regeneration and starvation.
  v.regenTimer++;
  if (s.difficulty === 'peaceful') {
    if (v.food < SURVIVAL.maxFood && v.regenTimer % 20 === 0) v.food++;
    if (v.health < SURVIVAL.maxHealth && v.regenTimer >= SURVIVAL.peacefulRegenInterval) {
      v.health = Math.min(SURVIVAL.maxHealth, v.health + 1);
      v.regenTimer = 0;
    }
  } else if (v.health < SURVIVAL.maxHealth && v.food >= SURVIVAL.maxFood && v.saturation > 0) {
    if (v.regenTimer >= SURVIVAL.fastRegenInterval) {
      const heal = Math.min(1, v.saturation / 6, SURVIVAL.maxHealth - v.health);
      v.health += heal;
      addExhaustion(v, heal * SURVIVAL.regenExhaustion, s.difficulty);
      v.regenTimer = 0;
    }
  } else if (v.health < SURVIVAL.maxHealth && v.food >= SURVIVAL.regenFood) {
    if (v.regenTimer >= SURVIVAL.regenInterval) {
      v.health = Math.min(SURVIVAL.maxHealth, v.health + 1);
      addExhaustion(v, SURVIVAL.regenExhaustion, s.difficulty);
      v.regenTimer = 0;
    }
  } else {
    v.regenTimer = 0;
  }

  let hazard: { source: DamageSource; amount: number } | null = null;
  if (v.food <= 0 && s.difficulty !== 'peaceful') {
    v.starveTimer++;
    if (v.starveTimer >= SURVIVAL.starveInterval) {
      v.starveTimer = 0;
      // Easy stops at half health, normal at half a heart; only hard starves to death.
      const floor = s.difficulty === 'easy' ? 10 : s.difficulty === 'normal' ? 1 : 0;
      if (v.health > floor) hazard = { source: 'starve', amount: Math.min(1, v.health - floor) };
    }
  } else {
    v.starveTimer = 0;
  }

  v.hazardTimer++;
  if (s.inVoid) {
    if (v.hazardTimer % SURVIVAL.voidInterval === 0) hazard = { source: 'void', amount: SURVIVAL.voidDamage };
  } else if (s.eyesInSolid) {
    if (v.hazardTimer % SURVIVAL.suffocateInterval === 0) hazard = { source: 'suffocate', amount: SURVIVAL.suffocateDamage };
  } else if (s.eyesInFluid && v.air <= 0 && !s.waterBreathing) {
    if (v.hazardTimer % SURVIVAL.drownInterval === 0) hazard = { source: 'drown', amount: SURVIVAL.drownDamage };
  }
  // Catching fire, burning, being put out.
  if (s.inFire && !s.fireResistant) v.burning = Math.max(v.burning, SURVIVAL.burnTicks);
  if (s.doused) v.burning = 0;
  if (v.burning > 0) {
    v.burning--;
    // Once a second while on fire, however often the fire is topped up.
    if (!s.fireResistant && v.hazardTimer % 20 === 0) hazard = hazard ?? { source: 'burn', amount: 1 };
  }
  // Magma burns on top of anything else.
  if (s.inMagma && v.hazardTimer % SURVIVAL.magmaInterval === 0) hazard = { source: 'magma', amount: SURVIVAL.magmaDamage };
  return hazard;
};
