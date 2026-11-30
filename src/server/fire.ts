/**
 * Fire: a block that ages, spreads to flammable blocks nearby, burns them away and goes out.
 *
 * Fire cells are scheduled (not random-ticked) every 30-40 ticks. On each step a fire:
 *  - goes out if nothing holds it up (no solid block below and nothing flammable beside it), or
 *    by chance in the rain under open sky;
 *  - may destroy each flammable neighbour (turning it to fire or nothing), by that block's
 *    flammability;
 *  - may light empty cells nearby that touch something flammable;
 *  - grows older, and old fire on non-flammable ground burns out.
 * Fire on magma-adjacent ground is fed and lasts.
 */
import type { BlockRegistry } from '../blocks/registry.ts';
import type { Random } from '../core/rng.ts';
import type { World } from '../world/world.ts';

const ALL6 = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const;
const key = (x: number, y: number, z: number): string => `${x},${y},${z}`;

export interface FireHooks {
  setBlock(x: number, y: number, z: number, state: number): void;
  /** Is it raining on this column (open sky)? */
  rainingAt(x: number, y: number, z: number): boolean;
  /** A burning block was destroyed (a blast keg primes instead of burning). */
  burned?(x: number, y: number, z: number, state: number): boolean;
}

export class FireSystem {
  private readonly world: World;
  private readonly blocks: BlockRegistry;
  private readonly random: Random;
  private readonly hooks: FireHooks;
  private readonly due = new Map<string, { x: number; y: number; z: number; at: number }>();
  private tickCount = 0;
  budget = 300;
  readonly fireState: number;

  constructor(world: World, blocks: BlockRegistry, random: Random, hooks: FireHooks) {
    this.world = world;
    this.blocks = blocks;
    this.random = random;
    this.hooks = hooks;
    this.fireState = blocks.stateOf('lw:fire');
  }

  get pending(): number {
    return this.due.size;
  }

  isFire(state: number): boolean {
    return this.blocks.blockIndex[state] === this.blocks.blockIndex[this.fireState];
  }

  /** How readily a block catches and burns (0 = not at all .. 100 = instantly). */
  flammability(state: number): number {
    const b = this.blocks;
    if (!b.hasTag(state, 'flammable')) return 0;
    if (b.hasTag(state, 'plant') || b.hasTag(state, 'bed')) return 100;
    if (b.hasTag(state, 'leaves')) return 60;
    if (b.hasTag(state, 'log')) return 5;
    return 20;
  }

  private schedule(x: number, y: number, z: number): void {
    const k = key(x, y, z);
    if (!this.due.has(k)) this.due.set(k, { x, y, z, at: this.tickCount + 30 + Math.floor(this.random.float() * 10) });
  }

  /** Something changed here: fire placed (schedule it) or fire's support changed (check it). */
  onBlockChange(x: number, y: number, z: number): void {
    if (this.isFire(this.world.getState(x, y, z))) this.schedule(x, y, z);
    for (const [dx, dy, dz] of ALL6) if (this.isFire(this.world.getState(x + dx, y + dy, z + dz))) this.schedule(x + dx, y + dy, z + dz);
  }

  /** Can fire stand in this (empty) cell? Needs a solid floor or something flammable beside it. */
  canBurnAt(x: number, y: number, z: number): boolean {
    const b = this.blocks;
    const s = this.world.getState(x, y, z);
    if (s !== b.airState && !(b.replaceable[s] === 1 && b.fluid[s] !== 1)) return false;
    if (b.solid[this.world.getState(x, y - 1, z)] === 1) return true;
    return ALL6.some(([dx, dy, dz]) => this.flammability(this.world.getState(x + dx, y + dy, z + dz)) > 0);
  }

  /** Lights a fire in the cell if it can burn there. */
  ignite(x: number, y: number, z: number): boolean {
    if (!this.world.inYRange(y) || !this.world.isLoaded(x, z) || !this.canBurnAt(x, y, z)) return false;
    this.hooks.setBlock(x, y, z, this.fireState);
    return true;
  }

  tick(): void {
    this.tickCount++;
    if (this.due.size === 0) return;
    let budget = this.budget;
    for (const [k, d] of [...this.due]) {
      if (d.at > this.tickCount) continue;
      this.due.delete(k);
      if (budget-- <= 0) {
        this.schedule(d.x, d.y, d.z);
        continue;
      }
      if (this.world.isLoaded(d.x, d.z)) this.step(d.x, d.y, d.z);
    }
  }

  private step(x: number, y: number, z: number): void {
    const b = this.blocks;
    const state = this.world.getState(x, y, z);
    if (!this.isFire(state)) return;
    const age = Number(b.getProperty(state, 'age') ?? 0);
    const below = this.world.getState(x, y - 1, z);
    const fed = b.hasTag(below, 'hot') || b.hasTag(below, 'eternal_fire');
    const neighbours = ALL6.map(([dx, dy, dz]) => ({ x: x + dx, y: y + dy, z: z + dz, s: this.world.getState(x + dx, y + dy, z + dz) }));
    const fuel = neighbours.some((n) => this.flammability(n.s) > 0);
    if (!fed && b.solid[below] !== 1 && !fuel) {
      this.hooks.setBlock(x, y, z, b.airState);
      return;
    }
    if (!fed && this.hooks.rainingAt(x, y, z) && this.random.float() < 0.4) {
      this.hooks.setBlock(x, y, z, b.airState);
      return;
    }
    // Burn neighbours away.
    for (const n of neighbours) {
      const f = this.flammability(n.s);
      if (f === 0 || this.random.float() * 300 >= f + 20) continue;
      if (this.hooks.burned?.(n.x, n.y, n.z, n.s)) continue;
      this.hooks.setBlock(n.x, n.y, n.z, this.random.float() < 0.6 && age < 12 ? this.fireState : b.airState);
    }
    // Spread to nearby empty cells beside fuel (more readily upward).
    for (let n = 0; n < 4; n++) {
      const sx = x + Math.floor(this.random.float() * 3) - 1;
      const sy = y + Math.floor(this.random.float() * 5) - 1;
      const sz = z + Math.floor(this.random.float() * 3) - 1;
      if (sx === x && sy === y && sz === z) continue;
      const near = ALL6.reduce((m, [dx, dy, dz]) => Math.max(m, this.flammability(this.world.getState(sx + dx, sy + dy, sz + dz))), 0);
      if (near === 0 || this.random.float() * 150 >= near + 10 || this.hooks.rainingAt(sx, sy, sz)) continue;
      if (this.world.inYRange(sy) && this.world.isLoaded(sx, sz) && this.canBurnAt(sx, sy, sz)) this.hooks.setBlock(sx, sy, sz, this.fireState);
    }
    // Age; old fire with nothing left to eat dies out.
    if (!fed && age >= 7 && (!fuel || this.random.float() < 0.25)) {
      this.hooks.setBlock(x, y, z, b.airState);
      return;
    }
    if (age < 7) this.hooks.setBlock(x, y, z, b.withProperty(state, 'age', String(age + 1)));
    else this.schedule(x, y, z);
  }
}
