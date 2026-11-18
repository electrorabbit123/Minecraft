/**
 * World coordinate conventions. Defined once; every system (renderer, physics, particles, AI,
 * structure generation) must use these and nothing else.
 *
 *  - Right-handed, +Y is up. One block is exactly one world unit (one metre).
 *  - North = -Z, South = +Z, West = -X, East = +X.
 *  - Block cells use integer coordinates; the cell (x,y,z) spans [x,x+1) on each axis.
 *  - Entities use continuous coordinates; an entity position is the centre of its feet.
 *  - A chunk is a 16x16 column of blocks split vertically into 16x16x16 sections.
 *  - A region groups 16x16 chunks for storage.
 *  - Saved data always uses absolute world coordinates. Rendering rebases around the camera
 *    (floating origin), which never leaks into the simulation.
 */

export const CHUNK_SHIFT = 4;
export const CHUNK_SIZE = 1 << CHUNK_SHIFT;
export const CHUNK_MASK = CHUNK_SIZE - 1;
export const SECTION_SIZE = 16;
export const SECTION_VOLUME = SECTION_SIZE * SECTION_SIZE * SECTION_SIZE;
export const CHUNK_AREA = CHUNK_SIZE * CHUNK_SIZE;
export const REGION_SHIFT = 4;
export const REGION_SIZE = 1 << REGION_SHIFT;

/** Hard coordinate limit. Everything beyond is rejected before it can overflow chunk keys. */
export const WORLD_LIMIT = 8_000_000;
const KEY_BIAS = 1 << 20;
const KEY_SPAN = 1 << 21;

export interface BlockPos {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}
export interface ChunkPos {
  readonly cx: number;
  readonly cz: number;
}
export interface RegionPos {
  readonly rx: number;
  readonly rz: number;
}
/** Position inside a chunk column: lx,lz in [0,16), y in absolute world coordinates. */
export interface LocalBlockPos {
  readonly lx: number;
  readonly y: number;
  readonly lz: number;
}

export const blockToChunk = (v: number): number => Math.floor(v / CHUNK_SIZE);
export const blockToLocal = (v: number): number => ((v % CHUNK_SIZE) + CHUNK_SIZE) % CHUNK_SIZE;
export const chunkToBlock = (c: number): number => c * CHUNK_SIZE;
export const chunkToRegion = (c: number): number => Math.floor(c / REGION_SIZE);
export const chunkToRegionLocal = (c: number): number => ((c % REGION_SIZE) + REGION_SIZE) % REGION_SIZE;
export const entityToBlock = (v: number): number => Math.floor(v);

export const chunkPosOfBlock = (x: number, z: number): ChunkPos => ({ cx: blockToChunk(x), cz: blockToChunk(z) });
export const regionPosOfChunk = (cx: number, cz: number): RegionPos => ({ rx: chunkToRegion(cx), rz: chunkToRegion(cz) });
export const toLocal = (p: BlockPos): LocalBlockPos => ({ lx: blockToLocal(p.x), y: p.y, lz: blockToLocal(p.z) });
export const toWorld = (c: ChunkPos, l: LocalBlockPos): BlockPos => ({
  x: chunkToBlock(c.cx) + l.lx,
  y: l.y,
  z: chunkToBlock(c.cz) + l.lz,
});

/** Index of a cell inside a 16^3 section. Y is the major axis so vertical runs are contiguous in Z,X. */
export const sectionIndex = (lx: number, ly: number, lz: number): number => (ly << 8) | (lz << 4) | lx;
/** Index of a column inside a chunk. */
export const columnIndex = (lx: number, lz: number): number => (lz << 4) | lx;

/** True when the chunk coordinates are inside the range that chunkKey can represent. */
export const isChunkInRange = (cx: number, cz: number): boolean =>
  Number.isInteger(cx) && Number.isInteger(cz) && cx >= -KEY_BIAS && cx < KEY_BIAS && cz >= -KEY_BIAS && cz < KEY_BIAS;

/** Collision-free numeric key for a chunk position (safe integer, usable as a Map key). */
export const chunkKey = (cx: number, cz: number): number => (cx + KEY_BIAS) * KEY_SPAN + (cz + KEY_BIAS);
export const chunkKeyX = (key: number): number => Math.floor(key / KEY_SPAN) - KEY_BIAS;
export const chunkKeyZ = (key: number): number => (key % KEY_SPAN) - KEY_BIAS;

export const isBlockPosValid = (x: number, y: number, z: number): boolean =>
  Number.isInteger(x) &&
  Number.isInteger(y) &&
  Number.isInteger(z) &&
  Math.abs(x) <= WORLD_LIMIT &&
  Math.abs(z) <= WORLD_LIMIT &&
  Math.abs(y) <= 4096;

/* ------------------------------------------------------------------------------------------ */
/* Directions                                                                                  */
/* ------------------------------------------------------------------------------------------ */

/** Face / direction indices. The order is part of the mesh and save conventions; never reorder. */
export const Dir = {
  Down: 0,
  Up: 1,
  North: 2,
  South: 3,
  West: 4,
  East: 5,
} as const;
export type Direction = (typeof Dir)[keyof typeof Dir];
/** A block face is identified by the direction of its outward normal. */
export type BlockFace = Direction;

export const DIR_COUNT = 6;
export const ALL_DIRS: readonly Direction[] = [0, 1, 2, 3, 4, 5];
export const HORIZONTAL_DIRS: readonly Direction[] = [Dir.North, Dir.East, Dir.South, Dir.West];
export const DIR_X: readonly number[] = [0, 0, 0, 0, -1, 1];
export const DIR_Y: readonly number[] = [-1, 1, 0, 0, 0, 0];
export const DIR_Z: readonly number[] = [0, 0, -1, 1, 0, 0];
export const DIR_OPPOSITE: readonly Direction[] = [1, 0, 3, 2, 5, 4];
export const DIR_NAMES: readonly string[] = ['down', 'up', 'north', 'south', 'west', 'east'];
/** Axis index (0=x, 1=y, 2=z) for each direction. */
export const DIR_AXIS: readonly number[] = [1, 1, 2, 2, 0, 0];

export const dirFromName = (name: string): Direction | undefined => {
  const i = DIR_NAMES.indexOf(name);
  return i < 0 ? undefined : (i as Direction);
};

/** Rotates a horizontal direction clockwise when viewed from above (N -> E -> S -> W). */
export const rotateY = (d: Direction, quarterTurns = 1): Direction => {
  const i = HORIZONTAL_DIRS.indexOf(d);
  if (i < 0) return d;
  return HORIZONTAL_DIRS[(((i + quarterTurns) % 4) + 4) % 4]!;
};

/**
 * Horizontal direction an entity with the given yaw is facing.
 * Yaw 0 looks toward -Z (north); positive yaw turns toward +X (east).
 */
export const dirFromYaw = (yaw: number): Direction => {
  const q = ((Math.round(yaw / (Math.PI / 2)) % 4) + 4) % 4;
  return HORIZONTAL_DIRS[q]!;
};

/** Unit look vector for yaw/pitch using the conventions above. Positive pitch looks up. */
export const lookVector = (yaw: number, pitch: number): { x: number; y: number; z: number } => {
  const cp = Math.cos(pitch);
  return { x: Math.sin(yaw) * cp, y: Math.sin(pitch), z: -Math.cos(yaw) * cp };
};
