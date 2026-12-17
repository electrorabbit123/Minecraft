/**
 * Attributes and status effects.
 *
 * An attribute is a number derived from a base value and a set of modifiers. Every modifier has a
 * stable id (for example "effect:speed"), so the thing that added it can always remove exactly it,
 * and re-applying replaces rather than stacks. Values are clamped to each attribute's range.
 *
 * A status effect is a timed condition with a level. Applying an effect that is already active
 * follows one policy: a stronger level replaces the current one; the same level only extends the
 * time; a weaker level is ignored (the current one is better and lasts as long as it lasts).
 */

export const ATTRIBUTES = {
  /** Multiplies walking acceleration. */
  movement_speed: { base: 1, min: 0.1, max: 4 },
  /** Multiplies mining speed. */
  mining_speed: { base: 1, min: 0.01, max: 10 },
  /** Added to the jump impulse (blocks per tick). */
  jump_boost: { base: 0, min: 0, max: 1 },
  /** Multiplies incoming damage (after armor). */
  damage_taken: { base: 1, min: 0, max: 4 },
  /** Multiplies how hard gravity pulls (falling speed and fall damage). */
  gravity: { base: 1, min: 0.05, max: 2 },
} as const;
export type AttributeId = keyof typeof ATTRIBUTES;

export interface Modifier {
  /** Stable id of whatever added it; one modifier per id. */
  readonly id: string;
  readonly attribute: AttributeId;
  /** "add" adds to the base; "multiply" scales the total by (1 + amount). */
  readonly op: 'add' | 'multiply';
  readonly amount: number;
}

export class AttributeSet {
  private readonly modifiers = new Map<string, Modifier>();

  set(mod: Modifier): void {
    this.modifiers.set(mod.id, mod);
  }

  remove(id: string): void {
    this.modifiers.delete(id);
  }

  has(id: string): boolean {
    return this.modifiers.has(id);
  }

  value(attribute: AttributeId): number {
    const def = ATTRIBUTES[attribute];
    let add = def.base;
    let mul = 1;
    for (const m of this.modifiers.values()) {
      if (m.attribute !== attribute) continue;
      if (m.op === 'add') add += m.amount;
      else mul *= 1 + m.amount;
    }
    return Math.max(def.min, Math.min(def.max, add * mul));
  }

  /** All attribute values (for sending to the client). */
  snapshot(): Record<AttributeId, number> {
    const out = {} as Record<AttributeId, number>;
    for (const id of Object.keys(ATTRIBUTES) as AttributeId[]) out[id] = this.value(id);
    return out;
  }
}

export interface EffectDef {
  /** Helpful, harmful or neutral (for colour and sorting in the HUD). */
  readonly kind: 'good' | 'bad';
  /** Attribute modifier per level (level 1 = amplifier 0). */
  readonly modifier?: (level: number) => Omit<Modifier, 'id'>;
  /** Every `interval(level)` ticks something happens (healing, poison, hunger). */
  readonly interval?: (level: number) => number;
}

export const EFFECTS = {
  speed: { kind: 'good', modifier: (l) => ({ attribute: 'movement_speed', op: 'multiply', amount: 0.2 * l }) },
  slowness: { kind: 'bad', modifier: (l) => ({ attribute: 'movement_speed', op: 'multiply', amount: -Math.min(0.9, 0.15 * l) }) },
  haste: { kind: 'good', modifier: (l) => ({ attribute: 'mining_speed', op: 'multiply', amount: 0.2 * l }) },
  mining_fatigue: { kind: 'bad', modifier: (l) => ({ attribute: 'mining_speed', op: 'multiply', amount: -(1 - 0.3 ** l) }) },
  jump_boost: { kind: 'good', modifier: (l) => ({ attribute: 'jump_boost', op: 'add', amount: 0.1 * l }) },
  resistance: { kind: 'good', modifier: (l) => ({ attribute: 'damage_taken', op: 'multiply', amount: -Math.min(1, 0.2 * l) }) },
  regeneration: { kind: 'good', interval: (l) => Math.max(1, 50 >> (l - 1)) },
  poison: { kind: 'bad', interval: (l) => Math.max(1, 25 >> (l - 1)) },
  hunger: { kind: 'bad', interval: () => 1 },
  water_breathing: { kind: 'good' },
  fire_resistance: { kind: 'good' },
  slow_falling: { kind: 'good', modifier: () => ({ attribute: 'gravity', op: 'multiply', amount: -0.85 }) },
} as const satisfies Record<string, EffectDef>;
export type EffectId = keyof typeof EFFECTS;
export const EFFECT_IDS = Object.keys(EFFECTS) as EffectId[];
export const MAX_EFFECT_LEVEL = 5;
export const MAX_EFFECT_TICKS = 20 * 60 * 60;

export interface ActiveEffect {
  id: EffectId;
  /** 1-based level. */
  level: number;
  ticks: number;
}

export const isEffectId = (v: unknown): v is EffectId => typeof v === 'string' && v in EFFECTS;

/** A creature's active effects, kept in step with the attribute modifiers they grant. */
export class EffectSet {
  readonly active = new Map<EffectId, ActiveEffect>();
  readonly attributes: AttributeSet;

  constructor(attributes: AttributeSet = new AttributeSet()) {
    this.attributes = attributes;
  }

  /** Applies an effect under the stacking policy. Returns whether anything changed. */
  apply(id: EffectId, level: number, ticks: number): boolean {
    level = Math.max(1, Math.min(MAX_EFFECT_LEVEL, Math.floor(level)));
    ticks = Math.max(1, Math.min(MAX_EFFECT_TICKS, Math.floor(ticks)));
    const cur = this.active.get(id);
    if (cur) {
      if (level < cur.level) return false;
      if (level === cur.level && ticks <= cur.ticks) return false;
    }
    this.active.set(id, { id, level, ticks });
    this.syncModifier(id);
    return true;
  }

  remove(id: EffectId): boolean {
    if (!this.active.delete(id)) return false;
    this.syncModifier(id);
    return true;
  }

  clear(): void {
    for (const id of [...this.active.keys()]) this.remove(id);
  }

  has(id: EffectId): boolean {
    return this.active.has(id);
  }

  level(id: EffectId): number {
    return this.active.get(id)?.level ?? 0;
  }

  private syncModifier(id: EffectId): void {
    const def: EffectDef = EFFECTS[id];
    const modId = `effect:${id}`;
    const e = this.active.get(id);
    if (e && def.modifier) this.attributes.set({ id: modId, ...def.modifier(e.level) });
    else this.attributes.remove(modId);
  }

  /**
   * Counts every effect down one tick. Returns the periodic effects that fire this tick (for the
   * owner to heal, poison or tire the creature); expired effects are removed.
   */
  tick(): { id: EffectId; level: number }[] {
    const fired: { id: EffectId; level: number }[] = [];
    for (const e of [...this.active.values()]) {
      const def: EffectDef = EFFECTS[e.id];
      if (def.interval && e.ticks % def.interval(e.level) === 0) fired.push({ id: e.id, level: e.level });
      e.ticks--;
      if (e.ticks <= 0) this.remove(e.id);
    }
    return fired;
  }

  serialize(): { id: string; level: number; ticks: number }[] {
    return [...this.active.values()].map((e) => ({ ...e }));
  }

  /** Restores saved effects, skipping unknown ids and impossible values. */
  restore(raw: unknown): void {
    this.clear();
    if (!Array.isArray(raw)) return;
    for (const r of raw) {
      if (typeof r !== 'object' || r === null) continue;
      const { id, level, ticks } = r as Record<string, unknown>;
      if (!isEffectId(id) || typeof level !== 'number' || typeof ticks !== 'number' || !Number.isFinite(level) || !Number.isFinite(ticks)) continue;
      this.apply(id, level, ticks);
    }
  }
}
