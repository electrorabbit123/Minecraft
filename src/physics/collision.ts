/**
 * Voxel collision: swept axis-aligned boxes against block collision shapes, and block raycasts.
 * Everything here is deterministic and shared by the authoritative server and client prediction.
 */
import { DIR_X, DIR_Y, DIR_Z, Dir, type Direction } from '../core/coords.ts';
import { AABB } from '../core/math.ts';
import type { BlockReader, BlockRegistry } from '../blocks/registry.ts';

const EPS = 1e-7;

/** Collects world-space collision boxes of all solid blocks overlapping `region` into `out` (6 numbers per box). */
export const collectBoxes = (world: BlockReader, blocks: BlockRegistry, region: AABB, out: number[]): void => {
  out.length = 0;
  const x0 = Math.floor(region.minX - EPS);
  const x1 = Math.floor(region.maxX + EPS);
  const y0 = Math.floor(region.minY - EPS);
  const y1 = Math.floor(region.maxY + EPS);
  const z0 = Math.floor(region.minZ - EPS);
  const z1 = Math.floor(region.maxZ + EPS);
  for (let y = y0; y <= y1; y++) {
    for (let z = z0; z <= z1; z++) {
      for (let x = x0; x <= x1; x++) {
        const state = world.getState(x, y, z);
        if (blocks.solid[state] !== 1) continue;
        if (blocks.fullCube[state] === 1) {
          out.push(x, y, z, x + 1, y + 1, z + 1);
        } else {
          const b = blocks.collisionBoxes(state);
          for (let i = 0; i < b.length; i += 6) out.push(x + b[i]!, y + b[i + 1]!, z + b[i + 2]!, x + b[i + 3]!, y + b[i + 4]!, z + b[i + 5]!);
        }
      }
    }
  }
};

/** True when `box` overlaps no solid block. */
export const isSpaceFree = (world: BlockReader, blocks: BlockRegistry, box: AABB): boolean => {
  const scratch: number[] = [];
  collectBoxes(world, blocks, box, scratch);
  for (let i = 0; i < scratch.length; i += 6) {
    if (box.intersectsBox(scratch[i]!, scratch[i + 1]!, scratch[i + 2]!, scratch[i + 3]!, scratch[i + 4]!, scratch[i + 5]!)) return false;
  }
  return true;
};

const clipAxis = (box: AABB, boxes: readonly number[], d: number, axis: 0 | 1 | 2): number => {
  if (d === 0) return 0;
  for (let i = 0; i < boxes.length; i += 6) {
    const bx0 = boxes[i]!, by0 = boxes[i + 1]!, bz0 = boxes[i + 2]!, bx1 = boxes[i + 3]!, by1 = boxes[i + 4]!, bz1 = boxes[i + 5]!;
    if (axis === 0) {
      if (box.maxY <= by0 + EPS || box.minY >= by1 - EPS || box.maxZ <= bz0 + EPS || box.minZ >= bz1 - EPS) continue;
      if (d > 0 && box.maxX <= bx0 + EPS) d = Math.min(d, bx0 - box.maxX);
      else if (d < 0 && box.minX >= bx1 - EPS) d = Math.max(d, bx1 - box.minX);
    } else if (axis === 1) {
      if (box.maxX <= bx0 + EPS || box.minX >= bx1 - EPS || box.maxZ <= bz0 + EPS || box.minZ >= bz1 - EPS) continue;
      if (d > 0 && box.maxY <= by0 + EPS) d = Math.min(d, by0 - box.maxY);
      else if (d < 0 && box.minY >= by1 - EPS) d = Math.max(d, by1 - box.minY);
    } else {
      if (box.maxX <= bx0 + EPS || box.minX >= bx1 - EPS || box.maxY <= by0 + EPS || box.minY >= by1 - EPS) continue;
      if (d > 0 && box.maxZ <= bz0 + EPS) d = Math.min(d, bz0 - box.maxZ);
      else if (d < 0 && box.minZ >= bz1 - EPS) d = Math.max(d, bz1 - box.minZ);
    }
  }
  // Clipping can leave a vanishing residue that would push the box into the surface next tick.
  return Math.abs(d) < EPS ? 0 : d;
};

export interface MoveResult {
  dx: number;
  dy: number;
  dz: number;
  collidedX: boolean;
  collidedY: boolean;
  collidedZ: boolean;
  /** True when downward motion was stopped by a block. */
  onGround: boolean;
}

const resolve = (box: AABB, boxes: readonly number[], dx: number, dy: number, dz: number): [number, number, number] => {
  const b = box.clone();
  const ry = clipAxis(b, boxes, dy, 1);
  b.translate(0, ry, 0);
  // Resolve the larger horizontal component first so sliding along walls behaves the same in both directions.
  let rx: number, rz: number;
  if (Math.abs(dx) >= Math.abs(dz)) {
    rx = clipAxis(b, boxes, dx, 0);
    b.translate(rx, 0, 0);
    rz = clipAxis(b, boxes, dz, 2);
  } else {
    rz = clipAxis(b, boxes, dz, 2);
    b.translate(0, 0, rz);
    rx = clipAxis(b, boxes, dx, 0);
  }
  return [rx, ry, rz];
};

/**
 * Moves `box` by up to (dx,dy,dz), stopping at blocks, and mutates it to the final position.
 * When `stepHeight` > 0 and the box was grounded, low ledges are climbed automatically.
 */
export const moveWithCollisions = (
  world: BlockReader,
  blocks: BlockRegistry,
  box: AABB,
  dx: number,
  dy: number,
  dz: number,
  stepHeight: number,
  wasOnGround: boolean,
): MoveResult => {
  const boxes: number[] = [];
  collectBoxes(world, blocks, box.expandedBy(dx, dy, dz).expandedBy(0, stepHeight, 0).expandedBy(0, -stepHeight, 0), boxes);
  let [rx, ry, rz] = resolve(box, boxes, dx, dy, dz);
  const blockedH = rx !== dx || rz !== dz;
  const landed = dy < 0 && ry !== dy;

  if (stepHeight > 0 && blockedH && (wasOnGround || landed)) {
    // Try again from one step up; keep it only if that gets further horizontally.
    const up = clipAxis(box, boxes, stepHeight, 1);
    const raised = box.clone().translate(0, up, 0);
    const [sx, , sz] = resolve(raised, boxes, dx, 0, dz);
    if (sx * sx + sz * sz > rx * rx + rz * rz + EPS) {
      raised.translate(sx, 0, sz);
      const down = clipAxis(raised, boxes, -(up - Math.min(dy, 0)), 1);
      rx = sx;
      rz = sz;
      ry = up + down;
    }
  }
  box.translate(rx, ry, rz);
  return {
    dx: rx,
    dy: ry,
    dz: rz,
    collidedX: rx !== dx,
    collidedY: ry !== dy && !(stepHeight > 0 && ry > 0 && dy <= 0),
    collidedZ: rz !== dz,
    onGround: (dy < 0 && ry !== dy) || (dy <= 0 && ry > 0),
  };
};

export interface RayHit {
  x: number;
  y: number;
  z: number;
  face: Direction;
  state: number;
  distance: number;
  /** Hit point in world space. */
  hitX: number;
  hitY: number;
  hitZ: number;
}

/**
 * Casts a ray through the voxel grid and returns the first block whose selection shape it hits.
 * Fluids are skipped unless `hitFluids` is set. Direction must be normalised.
 */
export const raycastBlocks = (
  world: BlockReader,
  blocks: BlockRegistry,
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  maxDistance: number,
  hitFluids = false,
): RayHit | null => {
  let x = Math.floor(ox);
  let y = Math.floor(oy);
  let z = Math.floor(oz);
  const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
  const stepY = dy > 0 ? 1 : dy < 0 ? -1 : 0;
  const stepZ = dz > 0 ? 1 : dz < 0 ? -1 : 0;
  const tDeltaX = stepX !== 0 ? Math.abs(1 / dx) : Infinity;
  const tDeltaY = stepY !== 0 ? Math.abs(1 / dy) : Infinity;
  const tDeltaZ = stepZ !== 0 ? Math.abs(1 / dz) : Infinity;
  let tMaxX = stepX > 0 ? (x + 1 - ox) * tDeltaX : stepX < 0 ? (ox - x) * tDeltaX : Infinity;
  let tMaxY = stepY > 0 ? (y + 1 - oy) * tDeltaY : stepY < 0 ? (oy - y) * tDeltaY : Infinity;
  let tMaxZ = stepZ > 0 ? (z + 1 - oz) * tDeltaZ : stepZ < 0 ? (oz - z) * tDeltaZ : Infinity;
  const limit = Math.ceil(maxDistance * 3) + 3;

  for (let i = 0; i < limit; i++) {
    const state = world.getState(x, y, z);
    if (state !== 0 && (hitFluids || blocks.fluid[state] !== 1)) {
      const boxes = blocks.fluid[state] === 1 ? FLUID_BOX : blocks.selectionBoxes(state);
      let best = Infinity;
      let bestFace: Direction = Dir.Up;
      for (let b = 0; b < boxes.length; b += 6) {
        // Slab test of the ray against one box.
        let tNear = -Infinity;
        let tFar = Infinity;
        let face: Direction = Dir.Up;
        let miss = false;
        for (let axis = 0; axis < 3 && !miss; axis++) {
          const o = axis === 0 ? ox - x : axis === 1 ? oy - y : oz - z;
          const d = axis === 0 ? dx : axis === 1 ? dy : dz;
          const lo = boxes[b + axis]!;
          const hi = boxes[b + 3 + axis]!;
          if (Math.abs(d) < 1e-12) {
            if (o < lo || o > hi) miss = true;
            continue;
          }
          let t1 = (lo - o) / d;
          let t2 = (hi - o) / d;
          let entering: Direction = (axis === 0 ? Dir.West : axis === 1 ? Dir.Down : Dir.North) as Direction;
          if (t1 > t2) {
            const tmp = t1;
            t1 = t2;
            t2 = tmp;
            entering = (axis === 0 ? Dir.East : axis === 1 ? Dir.Up : Dir.South) as Direction;
          }
          if (t1 > tNear) {
            tNear = t1;
            face = entering;
          }
          if (t2 < tFar) tFar = t2;
          if (tNear > tFar) miss = true;
        }
        if (miss || tFar < 0) continue;
        const t = Math.max(tNear, 0);
        if (t < best) {
          best = t;
          bestFace = face;
        }
      }
      if (best <= maxDistance) {
        return { x, y, z, face: bestFace, state, distance: best, hitX: ox + dx * best, hitY: oy + dy * best, hitZ: oz + dz * best };
      }
    }
    if (tMaxX < tMaxY && tMaxX < tMaxZ) {
      if (tMaxX > maxDistance) break;
      x += stepX;
      tMaxX += tDeltaX;
    } else if (tMaxY < tMaxZ) {
      if (tMaxY > maxDistance) break;
      y += stepY;
      tMaxY += tDeltaY;
    } else {
      if (tMaxZ > maxDistance) break;
      z += stepZ;
      tMaxZ += tDeltaZ;
    }
  }
  return null;
};

const FLUID_BOX: readonly number[] = [0, 0, 0, 1, 0.875, 1];

/** Position of the cell adjacent to a hit face. */
export const offsetByFace = (x: number, y: number, z: number, face: Direction): { x: number; y: number; z: number } => ({
  x: x + DIR_X[face]!,
  y: y + DIR_Y[face]!,
  z: z + DIR_Z[face]!,
});
