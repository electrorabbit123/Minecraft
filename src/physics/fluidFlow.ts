/**
 * The current in flowing fluid: which way it pushes things standing or floating in it.
 *
 * A fluid cell's surface height falls with its level (sources highest). The current at a cell
 * points from higher surfaces toward lower ones among its four neighbours; an open neighbour with
 * fluid below it counts as a big drop (water running over an edge). Falling fluid also pulls down.
 * Sources surrounded by sources have no current, so still water stays still.
 *
 * Shared by the client (player movement) and the server (dropped items, creatures).
 */
import type { BlockReader, BlockRegistry } from '../blocks/registry.ts';
import type { AABB } from '../core/math.ts';

const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;

/** Surface height of the fluid in a cell (0..1), or -1 when the cell holds no fluid. */
export const fluidHeight = (world: BlockReader, blocks: BlockRegistry, x: number, y: number, z: number): number => {
  const s = world.getState(x, y, z);
  if (blocks.fluid[s] !== 1) return -1;
  const above = world.getState(x, y + 1, z);
  if (blocks.fluid[above] === 1 && blocks.blockIndex[above] === blocks.blockIndex[s]) return 1;
  const level = Number(blocks.getProperty(s, 'level') ?? 0);
  return (8 - level) / 9;
};

/** Current at one fluid cell: a horizontal direction scaled by strength, plus a downward pull. */
export const flowAt = (world: BlockReader, blocks: BlockRegistry, x: number, y: number, z: number): { x: number; y: number; z: number } => {
  const s = world.getState(x, y, z);
  const own = fluidHeight(world, blocks, x, y, z);
  if (own < 0) return { x: 0, y: 0, z: 0 };
  const kind = blocks.blockIndex[s];
  let fx = 0;
  let fz = 0;
  for (const [dx, dz] of SIDES) {
    const n = world.getState(x + dx, y, z + dz);
    if (blocks.fluid[n] === 1 && blocks.blockIndex[n] === kind) {
      fx += dx * (own - fluidHeight(world, blocks, x + dx, y, z + dz));
      fz += dz * (own - fluidHeight(world, blocks, x + dx, y, z + dz));
    } else if (blocks.solid[n] !== 1) {
      // Open side: if the same fluid lies below it, this is an edge the current runs over.
      const below = world.getState(x + dx, y - 1, z + dz);
      if (blocks.fluid[below] === 1 && blocks.blockIndex[below] === kind) {
        const drop = own - (fluidHeight(world, blocks, x + dx, y - 1, z + dz) - 8 / 9);
        fx += dx * drop;
        fz += dz * drop;
      }
    }
  }
  const len = Math.hypot(fx, fz);
  if (len > 1e-6) {
    fx /= len;
    fz /= len;
  }
  // Falling fluid pulls down.
  const above = world.getState(x, y + 1, z);
  const falling = blocks.fluid[above] === 1 && blocks.blockIndex[above] === kind && Number(blocks.getProperty(s, 'level') ?? 0) !== 0;
  return { x: fx, y: falling ? -1 : 0, z: fz };
};

/**
 * The combined current over every fluid cell a box overlaps, normalised. Zero when the box is in
 * still fluid or none at all.
 */
export const flowForBox = (world: BlockReader, blocks: BlockRegistry, box: AABB): { x: number; y: number; z: number } => {
  let fx = 0, fy = 0, fz = 0;
  for (let y = Math.floor(box.minY); y <= Math.floor(box.maxY - 1e-6); y++) {
    for (let z = Math.floor(box.minZ); z <= Math.floor(box.maxZ - 1e-6); z++) {
      for (let x = Math.floor(box.minX); x <= Math.floor(box.maxX - 1e-6); x++) {
        const f = flowAt(world, blocks, x, y, z);
        fx += f.x;
        fy += f.y;
        fz += f.z;
      }
    }
  }
  const len = Math.hypot(fx, fy, fz);
  return len > 1e-6 ? { x: fx / len, y: fy / len, z: fz / len } : { x: 0, y: 0, z: 0 };
};

/** Push per tick from a current: water carries things along; magma barely moves them. */
export const currentStrength = (blocks: BlockRegistry, state: number): number => (blocks.hasTag(state, 'hot') ? 0.0023 : 0.014);
