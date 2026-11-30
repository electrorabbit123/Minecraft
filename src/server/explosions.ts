/**
 * Explosions with ray sampling and exposure.
 *
 * Blocks: rays leave the centre in every direction (the surface of a 16x16x16 grid of directions).
 * Each ray starts with a random share of the blast's power and loses strength with distance and
 * with the blast resistance of each block it passes; a block breaks if a ray still has strength
 * when it reaches it. Hard blocks therefore shadow what is behind them.
 *
 * Bodies: each one's exposure is the fraction of sample points across its box that the centre can
 * see; damage and knockback scale with exposure and fall off with distance, so hiding behind
 * blocks helps.
 */
import type { BlockRegistry } from '../blocks/registry.ts';
import type { Random } from '../core/rng.ts';
import { raycastBlocks } from '../physics/collision.ts';
import type { World } from '../world/world.ts';

export interface ExplosionHooks {
  setBlock(x: number, y: number, z: number, state: number): void;
  /** A block destroyed by the blast; the caller rolls its drops (fewer for bigger blasts). */
  destroyed(x: number, y: number, z: number, state: number, power: number): void;
}

export interface BodyHit {
  /** 0..1, after distance falloff and exposure. */
  impact: number;
  /** Unit push direction away from the centre. */
  dx: number;
  dy: number;
  dz: number;
}

/** Directions on the surface of a 16x16x16 cube, normalised (computed once). */
const RAYS: [number, number, number][] = (() => {
  const out: [number, number, number][] = [];
  const n = 16;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      for (let k = 0; k < n; k++) {
        if (i !== 0 && i !== n - 1 && j !== 0 && j !== n - 1 && k !== 0 && k !== n - 1) continue;
        const x = (i / (n - 1)) * 2 - 1, y = (j / (n - 1)) * 2 - 1, z = (k / (n - 1)) * 2 - 1;
        const l = Math.hypot(x, y, z);
        out.push([x / l, y / l, z / l]);
      }
    }
  }
  return out;
})();

export class ExplosionSystem {
  private readonly world: World;
  private readonly blocks: BlockRegistry;
  private readonly random: Random;
  private readonly hooks: ExplosionHooks;

  constructor(world: World, blocks: BlockRegistry, random: Random, hooks: ExplosionHooks) {
    this.world = world;
    this.blocks = blocks;
    this.random = random;
    this.hooks = hooks;
  }

  /** The blocks a blast of `power` at x,y,z would break (without breaking them). */
  affected(x: number, y: number, z: number, power: number): { x: number; y: number; z: number; state: number }[] {
    const b = this.blocks;
    const hit = new Map<string, { x: number; y: number; z: number; state: number }>();
    for (const [dx, dy, dz] of RAYS) {
      let strength = power * (0.7 + this.random.float() * 0.6);
      let px = x, py = y, pz = z;
      while (strength > 0) {
        const bx = Math.floor(px), by = Math.floor(py), bz = Math.floor(pz);
        if (!this.world.inYRange(by) || !this.world.isLoaded(bx, bz)) break;
        const s = this.world.getState(bx, by, bz);
        if (s !== b.airState && b.fluid[s] !== 1) {
          const res = b.defOf(s).resistance;
          if (res < 0) break;
          strength -= (res + 0.3) * 0.3;
          if (strength > 0) hit.set(`${bx},${by},${bz}`, { x: bx, y: by, z: bz, state: s });
        } else if (b.fluid[s] === 1) strength -= (100 + 0.3) * 0.3;
        px += dx * 0.3;
        py += dy * 0.3;
        pz += dz * 0.3;
        strength -= 0.225;
      }
    }
    return [...hit.values()];
  }

  /** Breaks the blocks a blast reaches; returns how many. */
  explode(x: number, y: number, z: number, power: number): number {
    const cells = this.affected(x, y, z, power);
    for (const c of cells) {
      this.hooks.destroyed(c.x, c.y, c.z, c.state, power);
      this.hooks.setBlock(c.x, c.y, c.z, this.blocks.airState);
    }
    return cells.length;
  }

  /** Fraction (0..1) of a box the blast centre can see, sampled on a grid through the box. */
  exposure(cx: number, cy: number, cz: number, minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): number {
    let seen = 0;
    let total = 0;
    const steps = 3;
    for (let i = 0; i <= steps; i++) {
      for (let j = 0; j <= steps; j++) {
        for (let k = 0; k <= steps; k++) {
          const tx = minX + ((maxX - minX) * i) / steps;
          const ty = minY + ((maxY - minY) * j) / steps;
          const tz = minZ + ((maxZ - minZ) * k) / steps;
          total++;
          const d = Math.hypot(tx - cx, ty - cy, tz - cz);
          if (d < 1e-3) {
            seen++;
            continue;
          }
          const hit = raycastBlocks(this.world, this.blocks, cx, cy, cz, (tx - cx) / d, (ty - cy) / d, (tz - cz) / d, d);
          if (!hit || hit.distance >= d - 0.05) seen++;
        }
      }
    }
    return total > 0 ? seen / total : 0;
  }

  /** How hard a body at this box is hit: impact (falloff times exposure) and push direction. */
  bodyHit(cx: number, cy: number, cz: number, power: number, x: number, y: number, z: number, w: number, h: number): BodyHit | null {
    const reach = power * 2;
    const mx = x, my = y + h / 2, mz = z;
    const dist = Math.hypot(mx - cx, my - cy, mz - cz);
    if (dist > reach) return null;
    const exposed = this.exposure(cx, cy, cz, x - w / 2, y, z - w / 2, x + w / 2, y + h, z + w / 2);
    const impact = (1 - dist / reach) * exposed;
    if (impact <= 0) return null;
    const len = dist || 1;
    return { impact, dx: (mx - cx) / len, dy: (my - cy) / len, dz: (mz - cz) / len };
  }
}

/** Damage to a body from an impact (power 4 at point-blank in the open: about 17). */
export const blastDamage = (impact: number, power: number): number => Math.max(0, (impact * impact + impact) * power * 2 + (impact > 0 ? 1 : 0));
