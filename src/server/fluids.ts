/**
 * Flowing fluids (water, magma) as scheduled block ticks.
 *
 * Levels: 0 is a source (full block); 1..7 are flowing, higher numbers further from a source and
 * lower on screen. A flowing cell with the same fluid directly above is "falling" and counts as
 * level 1. Each fluid has a tick rate (ticks between steps) and a flow distance (highest level).
 *
 * Nothing simulates fluids that have not been disturbed: a cell is only looked at when something
 * changed next to it, which schedules it. A per-tick budget bounds the work; anything left over
 * waits for the next tick. Generated oceans and lakes therefore cost nothing until touched.
 *
 * Rules per step of a fluid cell:
 *  - flowing cells re-derive their level from their feeders (above, or the lowest horizontal
 *    neighbour + 1) and dry up when nothing feeds them;
 *  - water with two source neighbours over solid ground becomes a source itself;
 *  - fluid falls into the space below if it can, otherwise spreads sideways one level weaker;
 *  - water meeting magma turns the magma to stone (scorchstone from a source, cobble otherwise),
 *    and plants in the way are washed out as drops.
 */
import type { BlockRegistry } from '../blocks/registry.ts';
import type { World } from '../world/world.ts';

const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
const ALL6 = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const;

export interface FluidHooks {
  /** Sets a block through the server's normal path (lighting, replication, neighbours). */
  setBlock(x: number, y: number, z: number, state: number): void;
  /** A plant (or other replaceable block) was washed away: drop its loot here. */
  washedAway(x: number, y: number, z: number, state: number): void;
}

const key = (x: number, y: number, z: number): string => `${x},${y},${z}`;

export class FluidSystem {
  private readonly world: World;
  private readonly blocks: BlockRegistry;
  private readonly hooks: FluidHooks;
  /** Cells waiting for a step, keyed by position, with the tick they are due. */
  private readonly due = new Map<string, { x: number; y: number; z: number; at: number }>();
  private tickCount = 0;
  /** Most fluid steps per server tick. */
  budget = 600;
  /** Steps taken in total (diagnostics and tests). */
  steps = 0;
  private readonly water: number;
  private readonly magma: number;
  private readonly stone: number;
  private readonly cobble: number;
  private readonly scorchstone: number;

  constructor(world: World, blocks: BlockRegistry, hooks: FluidHooks) {
    this.world = world;
    this.blocks = blocks;
    this.hooks = hooks;
    this.water = blocks.defs.get('lw:water')?.index ?? -1;
    this.magma = blocks.defs.get('lw:magma')?.index ?? -1;
    this.stone = blocks.stateOf('lw:stone');
    this.cobble = blocks.stateOf('lw:cobble');
    this.scorchstone = blocks.defs.has('lw:scorchstone') ? blocks.stateOf('lw:scorchstone') : this.stone;
  }

  get pending(): number {
    return this.due.size;
  }

  private fluidOf(state: number): number {
    return this.blocks.fluid[state] === 1 ? this.blocks.blockIndex[state]! : -1;
  }

  private level(state: number): number {
    return Number(this.blocks.getProperty(state, 'level') ?? 0);
  }

  private stateFor(fluid: number, level: number): number {
    const def = this.blocks.defs.byIndex(fluid);
    return this.blocks.withProperty(def.defaultState, 'level', String(level));
  }

  private tickRate(fluid: number): number {
    return this.blocks.defs.byIndex(fluid).fluid?.tickRate ?? 5;
  }

  private maxLevel(fluid: number): number {
    return Math.min(7, this.blocks.defs.byIndex(fluid).fluid?.flowDistance ?? 7);
  }

  schedule(x: number, y: number, z: number, delay: number): void {
    const k = key(x, y, z);
    const at = this.tickCount + Math.max(1, delay);
    const cur = this.due.get(k);
    if (!cur || cur.at > at) this.due.set(k, { x, y, z, at });
  }

  /** Something changed at x,y,z: the fluids there and next to it need another look. */
  onBlockChange(x: number, y: number, z: number): void {
    const self = this.fluidOf(this.world.getState(x, y, z));
    if (self >= 0) this.schedule(x, y, z, this.tickRate(self));
    for (const [dx, dy, dz] of ALL6) {
      const f = this.fluidOf(this.world.getState(x + dx, y + dy, z + dz));
      if (f >= 0) this.schedule(x + dx, y + dy, z + dz, this.tickRate(f));
    }
  }

  tick(): void {
    this.tickCount++;
    if (this.due.size === 0) return;
    let budget = this.budget;
    const ready: { x: number; y: number; z: number }[] = [];
    for (const [k, d] of this.due) {
      if (d.at > this.tickCount) continue;
      ready.push(d);
      this.due.delete(k);
      if (ready.length >= budget) break;
    }
    for (const c of ready) {
      if (budget-- <= 0) {
        this.schedule(c.x, c.y, c.z, 1);
        continue;
      }
      if (!this.world.isLoaded(c.x, c.z)) continue;
      this.step(c.x, c.y, c.z);
    }
  }

  /** Blocks a current breaks: replaceable ones, and anything without collision (plants, torches). */
  private washable(s: number): boolean {
    if (this.blocks.fluid[s] === 1) return false;
    return this.blocks.replaceable[s] === 1 || (this.blocks.solid[s] === 0 && this.blocks.collisionBoxes(s).length === 0);
  }

  /**
   * May this fluid flow sideways into the cell? Air, washable blocks and weaker flowing fluid of
   * its own kind. Water may run into magma (which hardens); magma does not creep into water
   * sideways: the magma itself hardens where they touch.
   */
  private canFlowInto(fluid: number, x: number, y: number, z: number, newLevel: number): boolean {
    if (!this.world.inYRange(y) || !this.world.isLoaded(x, z)) return false;
    const s = this.world.getState(x, y, z);
    const f = this.fluidOf(s);
    if (f === fluid) return this.level(s) > newLevel && this.level(s) !== 0;
    if (f >= 0) return fluid === this.water;
    return this.washable(s);
  }

  /** Open to this fluid sideways: air, washable blocks, its own flowing cells (or magma, for water). */
  private passable(fluid: number, x: number, y: number, z: number): boolean {
    if (!this.world.inYRange(y) || !this.world.isLoaded(x, z)) return false;
    const s = this.world.getState(x, y, z);
    const f = this.fluidOf(s);
    if (f === fluid) return this.level(s) !== 0;
    if (f >= 0) return fluid === this.water;
    return this.washable(s);
  }

  /** Could fluid in this cell run straight down (a "hole" in the floor)? */
  private isHole(fluid: number, x: number, y: number, z: number): boolean {
    if (!this.world.inYRange(y - 1)) return false;
    const below = this.world.getState(x, y - 1, z);
    const f = this.fluidOf(below);
    if (f === fluid) return this.level(below) !== 0;
    return f < 0 && this.washable(below);
  }

  /**
   * Steps from a neighbour cell to the nearest hole, searching up to `depth` cells through open
   * floor; 1000 when there is none in range. Water heads for the closest way down rather than
   * spreading evenly.
   */
  private slopeDistance(fluid: number, x: number, y: number, z: number, fromDx: number, fromDz: number, step: number, depth: number): number {
    if (this.isHole(fluid, x, y, z)) return step;
    if (step >= depth) return 1000;
    let best = 1000;
    for (const [dx, dz] of SIDES) {
      if (dx === -fromDx && dz === -fromDz) continue;
      const nx = x + dx, nz = z + dz;
      if (!this.world.isLoaded(nx, nz)) continue;
      const s = this.world.getState(nx, y, nz);
      const f = this.fluidOf(s);
      // Only through open floor: not walls, and not through sources of this fluid.
      if (!(f < 0 ? this.washable(s) : f === fluid && this.level(s) !== 0)) continue;
      best = Math.min(best, this.slopeDistance(fluid, nx, y, nz, dx, dz, step + 1, depth));
    }
    return best;
  }

  /** Puts fluid into a cell, resolving water/magma meetings and washing plants out. */
  private flowInto(fluid: number, x: number, y: number, z: number, level: number): void {
    const s = this.world.getState(x, y, z);
    const f = this.fluidOf(s);
    if (f >= 0 && f !== fluid) {
      // Water and magma meet: the magma hardens.
      if (f === this.magma || fluid === this.magma) {
        const magmaWasSource = f === this.magma && this.level(s) === 0;
        this.hooks.setBlock(x, y, z, magmaWasSource ? this.scorchstone : fluid === this.magma && f === this.water ? this.stone : this.cobble);
      }
      return;
    }
    if (f < 0 && s !== this.blocks.airState) this.hooks.washedAway(x, y, z, s);
    this.hooks.setBlock(x, y, z, this.stateFor(fluid, level));
  }

  private step(x: number, y: number, z: number): void {
    this.steps++;
    const state = this.world.getState(x, y, z);
    const fluid = this.fluidOf(state);
    if (fluid < 0) return;
    let level = this.level(state);
    const max = this.maxLevel(fluid);

    // Magma touching water (beside or above) hardens before anything else.
    if (fluid === this.magma) {
      for (const [dx, dy, dz] of ALL6) {
        if (dy < 0) continue;
        if (this.fluidOf(this.world.getState(x + dx, y + dy, z + dz)) === this.water) {
          this.hooks.setBlock(x, y, z, level === 0 ? this.scorchstone : this.cobble);
          return;
        }
      }
    }

    if (level > 0) {
      // Re-derive the level from what feeds this cell.
      let expected = 99;
      if (this.fluidOf(this.world.getState(x, y + 1, z)) === fluid) expected = 1;
      let sources = 0;
      for (const [dx, dz] of SIDES) {
        const n = this.world.getState(x + dx, y, z + dz);
        if (this.fluidOf(n) !== fluid) continue;
        const nl = this.level(n);
        if (nl === 0) sources++;
        // A neighbour that is itself falling spreads at full strength, like a source.
        const feeds = this.fluidOf(this.world.getState(x + dx, y + 1, z + dz)) === fluid ? 0 : nl;
        expected = Math.min(expected, feeds + 1);
      }
      // Water between two sources over something solid (or more water) becomes a source.
      if (fluid === this.water && sources >= 2) {
        const below = this.world.getState(x, y - 1, z);
        if (this.blocks.solid[below] === 1 || (this.fluidOf(below) === fluid && this.level(below) === 0)) expected = 0;
      }
      if (expected > max) {
        this.hooks.setBlock(x, y, z, this.blocks.airState);
        return;
      }
      if (expected !== level) {
        level = expected;
        this.hooks.setBlock(x, y, z, this.stateFor(fluid, level));
        // The change re-schedules this cell; keep going with the new level now.
      }
    }

    // Fall if possible. A source over a drop also spreads sideways; flowing fluid does not.
    const belowState = this.world.getState(x, y - 1, z);
    const belowFluid = this.fluidOf(belowState);
    const canFall = this.world.inYRange(y - 1) && ((belowFluid < 0 && this.washable(belowState)) || (belowFluid === fluid && this.level(belowState) > 1) || (belowFluid >= 0 && belowFluid !== fluid));
    if (canFall) {
      this.flowInto(fluid, x, y - 1, z, 1);
      if (level !== 0) return;
    } else if (belowFluid === fluid && level !== 0) return;
    // Sideways: a source or a falling cell spreads at full strength (level 1), others one weaker.
    const falling = this.fluidOf(this.world.getState(x, y + 1, z)) === fluid;
    const next = level === 0 || falling ? 1 : level + 1;
    if (next > max) return;
    // Head for the nearest way down within reach; with none in reach, spread every way.
    const depth = fluid === this.magma ? 2 : 4;
    // Direction is judged over every open side (including ones already wet), so a channel that
    // already carries water toward a drop keeps being preferred.
    const open: { dx: number; dz: number; dist: number }[] = [];
    for (const [dx, dz] of SIDES) {
      if (!this.passable(fluid, x + dx, y, z + dz)) continue;
      open.push({ dx, dz, dist: this.slopeDistance(fluid, x + dx, y, z + dz, dx, dz, 0, depth) });
    }
    const nearest = Math.min(...open.map((o) => o.dist));
    for (const o of open) if (o.dist === nearest && this.canFlowInto(fluid, x + o.dx, y, z + o.dz, next)) this.flowInto(fluid, x + o.dx, y, z + o.dz, next);
  }
}
