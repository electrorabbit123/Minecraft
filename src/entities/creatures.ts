/**
 * Creature definitions (data/creatures.json): stats, behaviour hints, spawn rules and the box
 * model the client draws. Validated on load like every other registry.
 */
import { ValidationReport } from '../core/errors.ts';
import { Registry, isValidId } from '../core/registry.ts';
import type { BlockRegistry } from '../blocks/registry.ts';
import type { ItemRegistry } from '../items/items.ts';

export const CREATURE_CATEGORIES = ['passive', 'hostile', 'vehicle'] as const;
export type CreatureCategory = (typeof CREATURE_CATEGORIES)[number];

export const PART_ROLES = ['body', 'head', 'leg_fl', 'leg_fr', 'leg_bl', 'leg_br', 'wing_l', 'wing_r', 'arm_l', 'arm_r', 'tail'] as const;
export type PartRole = (typeof PART_ROLES)[number];

/** One box of a model, in pixels (16 per block) with the origin at the feet, front toward -Z. */
export interface ModelPart {
  readonly role: PartRole;
  readonly from: readonly [number, number, number];
  readonly to: readonly [number, number, number];
  /** Rotation point for animated parts (head, legs, wings); defaults to the box centre. */
  readonly pivot?: readonly [number, number, number];
  /** Texture for every face, and an optional one for the front (-Z) face. */
  readonly tex: string;
  readonly front?: string;
  /** Resting tilt in degrees before animation: [pitch about X, roll about Z]. */
  readonly rest?: readonly [number, number];
}

export interface SpawnRule {
  /** Biome categories (or ids) it appears in. */
  readonly biomes: readonly string[];
  /** Block ids it may stand on when spawning. */
  readonly on: readonly string[];
  readonly weight: number;
  readonly group: readonly [number, number];
  /** Hostiles: highest light level they spawn in (default 7). */
  readonly maxLight?: number;
}

export interface RawCreatureDef {
  id: string;
  category: string;
  health: number;
  width: number;
  height: number;
  /** Walking speed in blocks per tick. */
  speed: number;
  panicSpeed?: number;
  /** Items that make it follow a player holding them. */
  tempt?: string[];
  loot: string;
  xp?: [number, number];
  /** Falls slowly and takes no fall damage (birds). */
  flutter?: boolean;
  /** Melee attack (hostiles): damage per hit and ticks between hits. */
  attack?: { damage: number; cooldown: number; reach?: number };
  /** Ranged attack (hostiles): projectile damage, ticks between shots, preferred range. */
  ranged?: { damage: number; cooldown: number; range: number };
  /** Takes damage in direct sunlight. */
  burnsInDaylight?: boolean;
  spawn?: SpawnRule;
  /** Two fed adults nearby make a baby. */
  breed?: boolean;
  /** Feeding these items may tame it; companions follow and defend their owner. */
  tame?: { items: string[]; chance: number; companion?: boolean };
  /** Can be ridden (tamed creatures, or vehicles): speed in blocks per tick, seat height. */
  ride?: { speed: number; seat: number; water?: boolean; rails?: boolean };
  /** Villagers: follow a day schedule (work, gather, sleep), have a profession and trade. */
  villager?: boolean;
  /** Slots of storage carried (chest carts); using the creature opens it. */
  storage?: number;
  /** Fire and magma do not hurt it (creatures of the Cinderdeep). */
  fireproof?: boolean;
  /** Does not move on its own (focus crystals). */
  stationary?: boolean;
  /** A boss: its fight is run by the boss system (see BossDef). */
  boss?: BossDef;
  model: ModelPart[];
}

/** A boss encounter's tuning: phases by remaining health, and its attacks. */
export interface BossDef {
  /** Localization key of the name on its health bar. */
  name: string;
  /** Phases in order; each starts when health falls to `from` (a fraction of full health). */
  phases: { id: string; from: number; attacks: string[]; interval: number; shield?: boolean }[];
  /** Shard volley: bolts at each target after a warning. */
  volley: { bolts: number; damage: number; warn: number };
  /** Ground slam: a warning ring, then damage and a throw to everyone on the ground inside it. */
  slam: { radius: number; damage: number; warn: number };
  /** Minions called in (up to `max` at a time). */
  summon: { creature: string; count: number; max: number };
  /** The creature that holds up its shield, one on each pillar of its arena. */
  crystal: string;
  /** How far the fight reaches (health bar, targets). */
  arenaRadius: number;
}

export interface CreatureDef extends Readonly<Omit<RawCreatureDef, 'category' | 'tempt' | 'xp'>> {
  readonly index: number;
  readonly category: CreatureCategory;
  readonly panicSpeed: number;
  readonly tempt: readonly string[];
  readonly xp: readonly [number, number];
}

export class CreatureRegistry {
  readonly defs = new Registry<CreatureDef>('creature');
  /** Every texture name used by a creature model (for the texture atlas). */
  textureNames: string[] = [];

  static fromData(raw: readonly RawCreatureDef[], blocks: BlockRegistry, items: ItemRegistry, knownTextures: ReadonlySet<string> | null = null): CreatureRegistry {
    const reg = new CreatureRegistry();
    const report = new ValidationReport();
    const textures = new Set<string>();
    for (const r of raw) {
      const where = `creature "${r?.id}"`;
      if (!r || !isValidId(r.id)) {
        report.error(`${where}: invalid identifier`);
        continue;
      }
      if (!CREATURE_CATEGORIES.includes(r.category as CreatureCategory)) report.error(`${where}: unknown category "${r.category}"`);
      if (!(r.health > 0 && r.health <= 1000)) report.error(`${where}: health must be 1..1000`);
      if (!(r.width > 0.1 && r.width <= 4) || !(r.height > 0.1 && r.height <= 6)) report.error(`${where}: size out of range`);
      if (!(r.speed >= 0 && r.speed < 1) || (r.speed === 0 && !r.stationary)) report.error(`${where}: speed must be between 0 and 1 block per tick`);
      if (r.boss) {
        const b = r.boss;
        if (!Array.isArray(b.phases) || b.phases.length === 0 || b.phases[0]!.from !== 1) report.error(`${where}: a boss needs phases, the first starting at full health`);
        for (let i = 1; i < (b.phases ?? []).length; i++) if (!(b.phases[i]!.from < b.phases[i - 1]!.from && b.phases[i]!.from > 0)) report.error(`${where}: boss phases must start at falling health`);
        for (const ph of b.phases ?? []) for (const a of ph.attacks) if (!['volley', 'slam', 'summon'].includes(a)) report.error(`${where}: unknown boss attack "${a}"`);
        if (!(b.arenaRadius >= 8 && b.arenaRadius <= 128)) report.error(`${where}: arenaRadius must be 8..128`);
      }
      for (const t of r.tempt ?? []) if (!items.get(t)) report.error(`${where}: unknown tempt item "${t}"`);
      for (const t of r.tame?.items ?? []) if (!items.get(t)) report.error(`${where}: unknown taming item "${t}"`);
      if (r.tame && !(r.tame.chance > 0 && r.tame.chance <= 1)) report.error(`${where}: taming chance must be in (0, 1]`);
      if (r.ride && !(r.ride.speed > 0 && r.ride.speed < 1 && r.ride.seat >= 0 && r.ride.seat < 4)) report.error(`${where}: ride needs a speed in (0, 1) and a seat height`);
      if (r.spawn) {
        for (const b of r.spawn.on) if (!blocks.defs.has(b)) report.error(`${where}: unknown spawn block "${b}"`);
        if (!(r.spawn.weight > 0) || !(r.spawn.group[0] >= 1 && r.spawn.group[1] >= r.spawn.group[0] && r.spawn.group[1] <= 8)) report.error(`${where}: bad spawn weight or group size`);
      }
      if (!Array.isArray(r.model) || r.model.length === 0 || r.model.length > 32) report.error(`${where}: model needs 1..32 parts`);
      for (const p of r.model ?? []) {
        if (!PART_ROLES.includes(p.role)) report.error(`${where}: unknown part role "${p.role}"`);
        if (!p.from || !p.to || p.from.some((v, i) => !(v < p.to[i]!)) || [...p.from, ...p.to].some((v) => Math.abs(v) > 64)) report.error(`${where}: a part has an empty or oversized box`);
        for (const t of [p.tex, p.front]) {
          if (t === undefined) continue;
          if (knownTextures && !knownTextures.has(t)) report.error(`${where}: texture "${t}" does not exist`);
          textures.add(t);
        }
      }
      try {
        reg.defs.register({
          ...r,
          index: reg.defs.size,
          category: r.category as CreatureCategory,
          panicSpeed: r.panicSpeed ?? r.speed * 1.8,
          tempt: r.tempt ?? [],
          xp: r.xp ?? [1, 3],
        });
      } catch (e) {
        report.error((e as Error).message);
      }
    }
    report.throwIfFailed('Creature definitions', 'registry');
    reg.defs.freeze();
    reg.textureNames = [...textures].sort();
    return reg;
  }

  get(id: string): CreatureDef | undefined {
    return this.defs.get(id);
  }
}
