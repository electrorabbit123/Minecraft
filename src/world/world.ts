/**
 * A loaded set of chunk columns for one dimension, with world-coordinate accessors.
 *
 * The same class backs the authoritative world on the server and the mirror on the client; what
 * differs is who is allowed to mutate it (see docs/ARCHITECTURE.md, "Thread ownership").
 */
import { blockToChunk, chunkKey } from '../core/coords.ts';
import type { BlockReader, BlockRegistry } from '../blocks/registry.ts';
import type { Chunk } from './chunk.ts';

export interface DimensionInfo {
  readonly id: string;
  /** Lowest valid block Y (multiple of 16). */
  readonly minY: number;
  readonly sectionCount: number;
  readonly hasSkyLight: boolean;
  readonly seaLevel: number;
}

export type BlockChangeListener = (x: number, y: number, z: number, oldState: number, newState: number) => void;

export class World implements BlockReader {
  readonly blocks: BlockRegistry;
  readonly dim: DimensionInfo;
  readonly maxY: number;
  private readonly chunks = new Map<number, Chunk>();
  private readonly listeners: BlockChangeListener[] = [];
  private cacheKey = -1;
  private cacheChunk: Chunk | undefined;

  constructor(blocks: BlockRegistry, dim: DimensionInfo) {
    this.blocks = blocks;
    this.dim = dim;
    this.maxY = dim.minY + dim.sectionCount * 16 - 1;
  }

  /* ----------------------------------------- chunks ----------------------------------------- */

  getChunk(cx: number, cz: number): Chunk | undefined {
    const key = chunkKey(cx, cz);
    if (key === this.cacheKey) return this.cacheChunk;
    const c = this.chunks.get(key);
    this.cacheKey = key;
    this.cacheChunk = c;
    return c;
  }

  hasChunk(cx: number, cz: number): boolean {
    return this.chunks.has(chunkKey(cx, cz));
  }

  addChunk(chunk: Chunk): void {
    this.chunks.set(chunkKey(chunk.cx, chunk.cz), chunk);
    this.cacheKey = -1;
  }

  removeChunk(cx: number, cz: number): Chunk | undefined {
    const key = chunkKey(cx, cz);
    const c = this.chunks.get(key);
    this.chunks.delete(key);
    this.cacheKey = -1;
    return c;
  }

  get chunkCount(): number {
    return this.chunks.size;
  }

  allChunks(): IterableIterator<Chunk> {
    return this.chunks.values();
  }

  clear(): void {
    this.chunks.clear();
    this.cacheKey = -1;
  }

  /* ----------------------------------------- blocks ----------------------------------------- */

  inYRange(y: number): boolean {
    return y >= this.dim.minY && y <= this.maxY;
  }

  /** Block state at a world position. Unloaded or out-of-range positions read as air. */
  getState(x: number, y: number, z: number): number {
    const chunk = this.getChunk(blockToChunk(x), blockToChunk(z));
    return chunk ? chunk.getState(x & 15, y, z & 15) : 0;
  }

  /** Whether the column containing (x,z) is present in memory. */
  isLoaded(x: number, z: number): boolean {
    return this.getChunk(blockToChunk(x), blockToChunk(z)) !== undefined;
  }

  /**
   * Writes a block state and notifies listeners (lighting, replication, meshing).
   * Returns false when the position is not loaded, out of range, or already holds that state.
   */
  setState(x: number, y: number, z: number, state: number): boolean {
    const chunk = this.getChunk(blockToChunk(x), blockToChunk(z));
    if (!chunk) return false;
    const prev = chunk.setStateRaw(x & 15, y, z & 15, state, this.blocks);
    if (prev < 0 || prev === state) return false;
    chunk.needsSave = true;
    for (let i = 0; i < this.listeners.length; i++) this.listeners[i]!(x, y, z, prev, state);
    return true;
  }

  onBlockChange(listener: BlockChangeListener): () => void {
    this.listeners.push(listener);
    return () => {
      const i = this.listeners.indexOf(listener);
      if (i >= 0) this.listeners.splice(i, 1);
    };
  }

  /* ------------------------------------------ light ----------------------------------------- */

  /** Packed light (sky << 4 | block). Unloaded columns read as full sky light so they are not black. */
  getLight(x: number, y: number, z: number): number {
    const chunk = this.getChunk(blockToChunk(x), blockToChunk(z));
    return chunk ? chunk.getLight(x & 15, y, z & 15) : 0xf0;
  }

  getSkyLight(x: number, y: number, z: number): number {
    return this.getLight(x, y, z) >> 4;
  }

  getBlockLight(x: number, y: number, z: number): number {
    return this.getLight(x, y, z) & 15;
  }

  /** Highest light-blocking block in the column, or minY-1 for an empty/unloaded column. */
  getHeight(x: number, z: number): number {
    const chunk = this.getChunk(blockToChunk(x), blockToChunk(z));
    return chunk ? chunk.heightmap[((z & 15) << 4) | (x & 15)]! : this.dim.minY - 1;
  }
}
