/**
 * Voxel pathfinding for creatures: A* over standing cells.
 *
 * A cell is standable when the creature's body fits in it (enough non-solid cells above for its
 * height), it is not a burning fluid, and there is something solid below (or it is water, which
 * can be swum through). Moves go to the eight neighbours, up one block (a jump) or down up to
 * three (a drop); diagonals need both side cells open so creatures do not cut corners.
 *
 * Searches are bounded (node budget and distance) and results are cached until the world changes
 * near them: the cache stores the world's edit counter and is cleared when it moves on.
 */
import type { BlockRegistry, BlockReader } from '../blocks/registry.ts';

export interface PathNode {
  x: number;
  y: number;
  z: number;
}

export interface PathOptions {
  /** Body height in whole cells (ceil of the creature height). */
  height: number;
  maxNodes?: number;
  maxDistance?: number;
  /** Highest drop the creature will take. */
  maxDrop?: number;
  /** The creature opens doors as it goes, so door cells count as open. */
  doors?: boolean;
}

const NEIGHBOURS = [
  [1, 0], [-1, 0], [0, 1], [0, -1],
  [1, 1], [1, -1], [-1, 1], [-1, -1],
] as const;

const key = (x: number, y: number, z: number): string => `${x},${y},${z}`;

export class Pathfinder {
  private readonly world: BlockReader;
  private readonly blocks: BlockRegistry;
  private readonly cache = new Map<string, PathNode[] | null>();
  private cacheVersion = -1;
  /** Bumped by the owner whenever a block changes; stale cached paths are dropped. */
  version = 0;
  /** Searches run and cache hits, for diagnostics and tests. */
  searches = 0;
  cacheHits = 0;
  /** Set for the length of a search that may go through doors. */
  private throughDoors = false;

  constructor(world: BlockReader, blocks: BlockRegistry) {
    this.world = world;
    this.blocks = blocks;
  }

  private passable(x: number, y: number, z: number): boolean {
    const s = this.world.getState(x, y, z);
    if (this.throughDoors && this.blocks.hasTag(s, 'door')) return true;
    return this.blocks.solid[s] !== 1 && !this.blocks.hasTag(s, 'hot');
  }

  private isWater(x: number, y: number, z: number): boolean {
    const s = this.world.getState(x, y, z);
    return this.blocks.fluid[s] === 1 && !this.blocks.hasTag(s, 'hot');
  }

  /** The creature can stand (or swim) with its feet in this cell. */
  standable(x: number, y: number, z: number, height: number): boolean {
    for (let i = 0; i < height; i++) if (!this.passable(x, y + i, z)) return false;
    const below = this.world.getState(x, y - 1, z);
    if (this.blocks.solid[below] === 1) return true;
    return this.isWater(x, y, z);
  }

  /**
   * Path from the cell containing `from` to the cell containing `to` (or the reachable cell
   * nearest to it). Returns the cells to walk through, excluding the start; null if no progress
   * toward the goal is possible.
   */
  find(from: PathNode, to: PathNode, opts: PathOptions): PathNode[] | null {
    if (this.cacheVersion !== this.version) {
      this.cache.clear();
      this.cacheVersion = this.version;
    }
    const sx = Math.floor(from.x), sy = Math.floor(from.y), sz = Math.floor(from.z);
    const gx = Math.floor(to.x), gy = Math.floor(to.y), gz = Math.floor(to.z);
    const ck = `${sx},${sy},${sz}>${gx},${gy},${gz}|${opts.height}${opts.doors ? 'd' : ''}`;
    if (this.cache.has(ck)) {
      this.cacheHits++;
      const hit = this.cache.get(ck)!;
      return hit ? hit.map((n) => ({ ...n })) : null;
    }
    this.searches++;
    this.throughDoors = opts.doors === true;
    let result: PathNode[] | null;
    try {
      result = this.search(sx, sy, sz, gx, gy, gz, opts);
    } finally {
      this.throughDoors = false;
    }
    if (this.cache.size > 512) this.cache.clear();
    this.cache.set(ck, result);
    return result ? result.map((n) => ({ ...n })) : null;
  }

  private search(sx: number, sy: number, sz: number, gx: number, gy: number, gz: number, opts: PathOptions): PathNode[] | null {
    const maxNodes = opts.maxNodes ?? 600;
    const maxDist = opts.maxDistance ?? 32;
    const maxDrop = opts.maxDrop ?? 3;
    const h = Math.max(1, Math.ceil(opts.height));
    const heur = (x: number, y: number, z: number): number => Math.hypot(x - gx, (y - gy) * 0.8, z - gz);
    interface N { x: number; y: number; z: number; g: number; f: number; parent: N | null }
    const open: N[] = [];
    const best = new Map<string, number>();
    const closed = new Set<string>();
    const start: N = { x: sx, y: sy, z: sz, g: 0, f: heur(sx, sy, sz), parent: null };
    open.push(start);
    best.set(key(sx, sy, sz), 0);
    let nearest = start;
    let expanded = 0;
    while (open.length > 0 && expanded < maxNodes) {
      // The open list stays small (bounded search), so a linear minimum is fine and simple.
      let bi = 0;
      for (let i = 1; i < open.length; i++) if (open[i]!.f < open[bi]!.f) bi = i;
      const cur = open[bi]!;
      open[bi] = open[open.length - 1]!;
      open.pop();
      const ck = key(cur.x, cur.y, cur.z);
      if (closed.has(ck)) continue;
      closed.add(ck);
      expanded++;
      if (heur(cur.x, cur.y, cur.z) < heur(nearest.x, nearest.y, nearest.z)) nearest = cur;
      if (cur.x === gx && cur.y === gy && cur.z === gz) return this.unwind(cur);
      for (const [dx, dz] of NEIGHBOURS) {
        const nx = cur.x + dx;
        const nz = cur.z + dz;
        if (Math.abs(nx - sx) > maxDist || Math.abs(nz - sz) > maxDist) continue;
        const diagonal = dx !== 0 && dz !== 0;
        if (diagonal && (!this.passable(cur.x + dx, cur.y, cur.z) || !this.passable(cur.x, cur.y, cur.z + dz) || !this.passable(cur.x + dx, cur.y + h - 1, cur.z) || !this.passable(cur.x, cur.y + h - 1, cur.z + dz))) continue;
        // Same level, one up (needs headroom to jump), or a drop of up to maxDrop.
        let ny = -1e9;
        if (this.standable(nx, cur.y, nz, h)) ny = cur.y;
        else if (!diagonal && this.standable(nx, cur.y + 1, nz, h) && this.passable(cur.x, cur.y + h, cur.z)) ny = cur.y + 1;
        // (A drop starts by stepping over at the current level: the whole body must fit there.)
        else if (this.passable(nx, cur.y + h - 1, nz)) {
          for (let d = 1; d <= maxDrop; d++) {
            if (!this.passable(nx, cur.y - d + h - 1, nz)) break;
            if (this.standable(nx, cur.y - d, nz, h)) {
              ny = cur.y - d;
              break;
            }
          }
        }
        if (ny === -1e9) continue;
        const nk = key(nx, ny, nz);
        if (closed.has(nk)) continue;
        const step = (diagonal ? 1.414 : 1) + (ny > cur.y ? 0.6 : 0) + (this.isWater(nx, ny, nz) ? 1.5 : 0);
        const g = cur.g + step;
        if (g >= (best.get(nk) ?? Infinity)) continue;
        best.set(nk, g);
        open.push({ x: nx, y: ny, z: nz, g, f: g + heur(nx, ny, nz), parent: cur });
      }
    }
    // Goal unreachable within budget: go as close as we got, if that is anywhere.
    return nearest === start ? null : this.unwind(nearest);
  }

  private unwind(n: { x: number; y: number; z: number; parent: unknown }): PathNode[] {
    const out: PathNode[] = [];
    let cur = n as { x: number; y: number; z: number; parent: typeof n | null } | null;
    while (cur && cur.parent) {
      out.push({ x: cur.x, y: cur.y, z: cur.z });
      cur = cur.parent as typeof cur;
    }
    return out.reverse();
  }
}
