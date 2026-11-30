/**
 * Plants and soil over time: random block ticks drive crops, saplings, grass and farmland.
 *
 * Each server tick, a few random cells in every non-empty section of the chunks near players are
 * given a "random tick". Blocks that care react: crops grow a stage (faster on moist farmland,
 * only with enough light), saplings may grow into a tree, grass spreads onto lit dirt next to it
 * (and dies under a solid block), and farmland turns moist near water and back to dirt when it
 * stays dry with nothing planted. Tilling and compost are actions players take on the same blocks.
 */
import type { GameContent } from '../content/content.ts';
import type { Random } from '../core/rng.ts';
import type { World } from '../world/world.ts';

/** Random ticks per section per server tick. */
export const RANDOM_TICKS_PER_SECTION = 3;
/** Chunks within this many chunks of a player receive random ticks. */
export const RANDOM_TICK_RADIUS = 4;

export interface GrowthHooks {
  setBlock(x: number, y: number, z: number, state: number): void;
  /** Magma's random tick: it may set something flammable nearby alight. */
  magmaTick?(x: number, y: number, z: number): void;
}

interface TreeKind {
  log: string;
  leaves: string;
  shape: 'round' | 'cone' | 'tall';
}

const TREES: Record<string, TreeKind> = {
  'lw:alder_sapling': { log: 'lw:alder_log', leaves: 'lw:alder_leaves', shape: 'round' },
  'lw:fir_sapling': { log: 'lw:fir_log', leaves: 'lw:fir_leaves', shape: 'cone' },
  'lw:palebark_sapling': { log: 'lw:palebark_log', leaves: 'lw:palebark_leaves', shape: 'tall' },
};

export class GrowthSystem {
  private readonly world: World;
  private readonly content: GameContent;
  private readonly random: Random;
  private readonly hooks: GrowthHooks;
  /** Random ticks handed out (diagnostics and tests). */
  ticks = 0;

  constructor(world: World, content: GameContent, random: Random, hooks: GrowthHooks) {
    this.world = world;
    this.content = content;
    this.random = random;
    this.hooks = hooks;
  }

  private get blocks() {
    return this.content.blocks;
  }

  /** Brightest light reaching a cell (sky or block), not scaled by the time of day. */
  private light(x: number, y: number, z: number): number {
    const l = this.world.getLight(x, y, z);
    return Math.max(l >> 4, l & 15);
  }

  /** Random ticks for the chunks around these players. */
  tick(players: readonly { x: number; z: number }[]): void {
    const done = new Set<number>();
    for (const p of players) {
      const pcx = Math.floor(p.x / 16);
      const pcz = Math.floor(p.z / 16);
      for (let dz = -RANDOM_TICK_RADIUS; dz <= RANDOM_TICK_RADIUS; dz++) {
        for (let dx = -RANDOM_TICK_RADIUS; dx <= RANDOM_TICK_RADIUS; dx++) {
          const cx = pcx + dx;
          const cz = pcz + dz;
          const k = cx * 65536 + cz;
          if (done.has(k)) continue;
          done.add(k);
          const chunk = this.world.getChunk(cx, cz);
          if (!chunk || chunk.status < 4) continue;
          for (let sy = 0; sy < chunk.sections.length; sy++) {
            if (chunk.sections[sy]!.nonAir === 0) continue;
            for (let n = 0; n < RANDOM_TICKS_PER_SECTION; n++) {
              const x = cx * 16 + Math.floor(this.random.float() * 16);
              const z = cz * 16 + Math.floor(this.random.float() * 16);
              const y = chunk.minY + sy * 16 + Math.floor(this.random.float() * 16);
              this.randomTick(x, y, z);
            }
          }
        }
      }
    }
  }

  /** What one block does when its random tick comes. */
  randomTick(x: number, y: number, z: number): void {
    const blocks = this.blocks;
    const state = this.world.getState(x, y, z);
    if (state === blocks.airState) return;
    this.ticks++;
    const def = blocks.defOf(state);
    if (def.tags.has('crop')) this.growCrop(x, y, z, state, 1);
    else if (def.tags.has('hot') && blocks.fluid[state] === 1) this.hooks.magmaTick?.(x, y, z);
    else if (def.tags.has('sapling')) {
      if (this.light(x, y + 1, z) >= 9 && this.random.float() < 1 / 7) this.growTree(x, y, z);
    } else if (def.id === 'lw:grass_block') this.grassTick(x, y, z);
    else if (def.tags.has('farmland')) this.farmlandTick(x, y, z, state);
  }

  /** Advances a crop. Chance per random tick: a third on moist farmland, a sixth on dry. */
  private growCrop(x: number, y: number, z: number, state: number, stages: number, force = false): void {
    const blocks = this.blocks;
    const age = Number(blocks.getProperty(state, 'age') ?? 0);
    if (age >= 7) return;
    if (!force) {
      if (this.light(x, y, z) < 9) return;
      const below = this.world.getState(x, y - 1, z);
      const moist = blocks.getProperty(below, 'moist') === 'true';
      if (this.random.float() >= (moist ? 1 / 3 : 1 / 6)) return;
    }
    this.hooks.setBlock(x, y, z, blocks.withProperty(state, 'age', String(Math.min(7, age + stages))));
  }

  private grassTick(x: number, y: number, z: number): void {
    const blocks = this.blocks;
    const above = this.world.getState(x, y + 1, z);
    // Smothered: a solid block or fluid on top turns grass back to dirt.
    if (blocks.opaque[above] === 1 || blocks.fluid[above] === 1) {
      this.hooks.setBlock(x, y, z, blocks.stateOf('lw:dirt'));
      return;
    }
    if (this.light(x, y + 1, z) < 9) return;
    // Spread to a nearby dirt block that has light and nothing solid on it.
    const tx = x + Math.floor(this.random.float() * 3) - 1;
    const ty = y + Math.floor(this.random.float() * 5) - 3;
    const tz = z + Math.floor(this.random.float() * 3) - 1;
    if (this.world.getState(tx, ty, tz) !== blocks.stateOf('lw:dirt')) return;
    const top = this.world.getState(tx, ty + 1, tz);
    if (blocks.opaque[top] === 1 || blocks.fluid[top] === 1 || this.light(tx, ty + 1, tz) < 4) return;
    this.hooks.setBlock(tx, ty, tz, blocks.stateOf('lw:grass_block'));
  }

  /** Water within four blocks (same level or one above) keeps farmland moist. */
  hasWaterNear(x: number, y: number, z: number): boolean {
    const blocks = this.blocks;
    for (let dy = 0; dy <= 1; dy++) {
      for (let dz = -4; dz <= 4; dz++) {
        for (let dx = -4; dx <= 4; dx++) {
          const s = this.world.getState(x + dx, y + dy, z + dz);
          if (blocks.fluid[s] === 1 && !blocks.hasTag(s, 'hot')) return true;
        }
      }
    }
    return false;
  }

  private farmlandTick(x: number, y: number, z: number, state: number): void {
    const blocks = this.blocks;
    const above = this.world.getState(x, y + 1, z);
    if (blocks.opaque[above] === 1) {
      this.hooks.setBlock(x, y, z, blocks.stateOf('lw:dirt'));
      return;
    }
    const wet = this.hasWaterNear(x, y, z);
    const moist = blocks.getProperty(state, 'moist') === 'true';
    if (wet && !moist) this.hooks.setBlock(x, y, z, blocks.withProperty(state, 'moist', 'true'));
    else if (!wet && moist) this.hooks.setBlock(x, y, z, blocks.withProperty(state, 'moist', 'false'));
    else if (!wet && !moist && !blocks.defOf(above).tags.has('crop') && this.random.float() < 0.25) this.hooks.setBlock(x, y, z, blocks.stateOf('lw:dirt'));
  }

  /* ------------------------------------------- actions ------------------------------------------- */

  /** A hoe on dirt or grass with open air above turns it to farmland. */
  till(x: number, y: number, z: number): boolean {
    const blocks = this.blocks;
    const s = this.world.getState(x, y, z);
    if (!blocks.hasTag(s, 'tillable')) return false;
    if (this.world.getState(x, y + 1, z) !== blocks.airState) return false;
    const farmland = blocks.stateOf('lw:farmland');
    this.hooks.setBlock(x, y, z, this.hasWaterNear(x, y, z) ? blocks.withProperty(farmland, 'moist', 'true') : farmland);
    return true;
  }

  /** Landing hard on farmland tramples it back to dirt. */
  trample(x: number, y: number, z: number): void {
    const blocks = this.blocks;
    if (!blocks.hasTag(this.world.getState(x, y, z), 'farmland')) return;
    this.hooks.setBlock(x, y, z, blocks.stateOf('lw:dirt'));
  }

  /**
   * Compost on a block: crops jump two to four stages, saplings may grow at once, grass sprouts
   * tufts and flowers around. Returns whether it was used.
   */
  fertilize(x: number, y: number, z: number): boolean {
    const blocks = this.blocks;
    const s = this.world.getState(x, y, z);
    const def = blocks.defOf(s);
    if (def.tags.has('crop')) {
      if (Number(blocks.getProperty(s, 'age') ?? 0) >= 7) return false;
      this.growCrop(x, y, z, s, 2 + Math.floor(this.random.float() * 3), true);
      return true;
    }
    if (def.tags.has('sapling')) {
      if (this.random.float() < 0.45) this.growTree(x, y, z);
      return true;
    }
    if (def.id === 'lw:grass_block') {
      const plants = ['lw:grass_tuft', 'lw:grass_tuft', 'lw:grass_tuft', 'lw:fern', 'lw:sunbloom', 'lw:dawnpetal'].filter((id) => blocks.defs.has(id));
      for (let n = 0; n < 12; n++) {
        const px = x + Math.floor(this.random.spread() * 3.5);
        const pz = z + Math.floor(this.random.spread() * 3.5);
        for (let py = y + 2; py >= y - 1; py--) {
          if (this.world.getState(px, py, pz) === blocks.stateOf('lw:grass_block') && this.world.getState(px, py + 1, pz) === blocks.airState) {
            this.hooks.setBlock(px, py + 1, pz, blocks.stateOf(plants[Math.floor(this.random.float() * plants.length)]!));
            break;
          }
        }
      }
      return true;
    }
    return false;
  }

  /** Grows the sapling at x,y,z into a tree of its kind if there is room. */
  growTree(x: number, y: number, z: number): boolean {
    const blocks = this.blocks;
    const kind = TREES[blocks.defOf(this.world.getState(x, y, z)).id];
    if (!kind) return false;
    const log = blocks.stateOf(kind.log);
    const leaves = blocks.stateOf(kind.leaves);
    const trunk = kind.shape === 'tall' ? 6 + Math.floor(this.random.float() * 3) : 4 + Math.floor(this.random.float() * 2);
    const free = (s: number): boolean => s === blocks.airState || blocks.replaceable[s] === 1 || blocks.hasTag(s, 'leaves') || blocks.defOf(s).tags.has('sapling');
    for (let dy = 0; dy <= trunk + 1; dy++) if (!this.world.inYRange(y + dy) || !free(this.world.getState(x, y + dy, z))) return false;
    const leaf = (lx: number, ly: number, lz: number): void => {
      if (this.world.inYRange(ly) && this.world.isLoaded(lx, lz) && this.world.getState(lx, ly, lz) === blocks.airState) this.hooks.setBlock(lx, ly, lz, leaves);
    };
    for (let dy = 0; dy < trunk; dy++) this.hooks.setBlock(x, y + dy, z, log);
    const top = y + trunk - 1;
    if (kind.shape === 'cone') {
      // A cone: widest near the bottom of the crown, narrowing to a single leaf at the tip.
      for (let ly = y + 1; ly <= top + 1; ly++) {
        const fromTop = top + 1 - ly;
        const r = Math.min(2, Math.floor((fromTop + 1) / 2));
        for (let dz = -r; dz <= r; dz++) for (let dx = -r; dx <= r; dx++) if (!(r === 2 && Math.abs(dx) === 2 && Math.abs(dz) === 2)) leaf(x + dx, ly, z + dz);
      }
      leaf(x, top + 2, z);
    } else {
      for (let ly = top - 2; ly <= top + 1; ly++) {
        const r = ly >= top ? 1 : 2;
        for (let dz = -r; dz <= r; dz++) {
          for (let dx = -r; dx <= r; dx++) {
            // Round off the corners, a little at random.
            if (Math.abs(dx) === r && Math.abs(dz) === r && (ly === top + 1 || this.random.float() < 0.5)) continue;
            leaf(x + dx, ly, z + dz);
          }
        }
      }
    }
    return true;
  }
}
