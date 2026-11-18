/**
 * Voxel lighting with two independent channels:
 *   - sky light: 15 wherever a column is open to the sky, attenuating as it spreads sideways/under cover
 *   - block light: emitted by luminous blocks
 *
 * Both use flood-fill propagation. Edits are incremental: a removal queue clears light that
 * depended on the changed cell, then an addition queue refills from whatever sources remain.
 * Nothing here ever relights a whole world for a single block change.
 *
 * Rules:
 *   - Entering a cell costs max(1, opacity of that cell).
 *   - Exception: sky light at 15 travelling straight down through a fully clear cell stays 15.
 *   - Light never enters a cell whose opacity is 15, nor a column that is not loaded.
 */
import { CHUNK_AREA, DIR_X, DIR_Y, DIR_Z, Dir, SECTION_VOLUME, blockToChunk } from '../core/coords.ts';
import type { BlockRegistry } from '../blocks/registry.ts';
import { ChunkStatus, type Chunk } from './chunk.ts';
import type { World } from './world.ts';

const BLOCK = 0;
const SKY = 1;

/** Growable FIFO of fixed-size integer records. */
class IntQueue {
  private buf: Int32Array;
  private head = 0;
  private tail = 0;
  private readonly stride: number;

  constructor(stride: number, capacity = 4096) {
    this.stride = stride;
    this.buf = new Int32Array(stride * capacity);
  }

  get empty(): boolean {
    return this.head === this.tail;
  }

  push(a: number, b: number, c: number, d = 0): void {
    if (this.tail + this.stride > this.buf.length) {
      if (this.head > 0) {
        this.buf.copyWithin(0, this.head, this.tail);
        this.tail -= this.head;
        this.head = 0;
      }
      if (this.tail + this.stride > this.buf.length) {
        const next = new Int32Array(this.buf.length * 2);
        next.set(this.buf.subarray(0, this.tail));
        this.buf = next;
      }
    }
    const t = this.tail;
    this.buf[t] = a;
    this.buf[t + 1] = b;
    this.buf[t + 2] = c;
    if (this.stride > 3) this.buf[t + 3] = d;
    this.tail = t + this.stride;
  }

  /** Returns the offset of the next record in `data`, advancing the queue. */
  shift(): number {
    const h = this.head;
    this.head += this.stride;
    if (this.head === this.tail) {
      this.head = 0;
      this.tail = 0;
    }
    return h;
  }

  get data(): Int32Array {
    return this.buf;
  }
}

export class LightEngine {
  private readonly world: World;
  private readonly blocks: BlockRegistry;
  private readonly addQ = [new IntQueue(3), new IntQueue(3)];
  private readonly remQ = [new IntQueue(4), new IntQueue(4)];
  private readonly relight: number[] = [];
  /** Running total of cells written, exposed for profiling and tests. */
  cellsUpdated = 0;

  constructor(world: World) {
    this.world = world;
    this.blocks = world.blocks;
  }

  private getLevel(chunk: Chunk, x: number, y: number, z: number, channel: number): number {
    const packed = chunk.getLight(x & 15, y, z & 15);
    return channel === SKY ? packed >> 4 : packed & 15;
  }

  private setLevel(chunk: Chunk, x: number, y: number, z: number, channel: number, level: number): void {
    const lx = x & 15;
    const lz = z & 15;
    const packed = chunk.getLight(lx, y, lz);
    const next = channel === SKY ? (packed & 0x0f) | (level << 4) : (packed & 0xf0) | level;
    if (next === packed) return;
    chunk.setLight(lx, y, lz, next);
    chunk.markSectionDirty(y);
    chunk.needsSave = true;
    this.cellsUpdated++;
  }

  private runAdd(channel: number): void {
    const q = this.addQ[channel]!;
    const world = this.world;
    const opacity = this.blocks.lightOpacity;
    const minY = world.dim.minY;
    const maxY = world.maxY;
    while (!q.empty) {
      const o = q.shift();
      const d = q.data;
      const x = d[o]!;
      const y = d[o + 1]!;
      const z = d[o + 2]!;
      const chunk = world.getChunk(blockToChunk(x), blockToChunk(z));
      if (!chunk) continue;
      const level = this.getLevel(chunk, x, y, z, channel);
      if (level <= 1) continue;
      for (let dir = 0; dir < 6; dir++) {
        const nx = x + DIR_X[dir]!;
        const ny = y + DIR_Y[dir]!;
        const nz = z + DIR_Z[dir]!;
        if (ny < minY || ny > maxY) continue;
        const nc = dir < 2 ? chunk : world.getChunk(blockToChunk(nx), blockToChunk(nz));
        if (!nc) continue;
        const op = opacity[nc.getState(nx & 15, ny, nz & 15)]!;
        if (op >= 15) continue;
        const next = channel === SKY && dir === Dir.Down && level === 15 && op === 0 ? 15 : level - (op > 1 ? op : 1);
        if (next <= 0) continue;
        if (next > this.getLevel(nc, nx, ny, nz, channel)) {
          this.setLevel(nc, nx, ny, nz, channel, next);
          q.push(nx, ny, nz);
        }
      }
    }
  }

  private runRemove(channel: number): void {
    const q = this.remQ[channel]!;
    const add = this.addQ[channel]!;
    const world = this.world;
    const minY = world.dim.minY;
    const maxY = world.maxY;
    const emission = this.blocks.emission;
    while (!q.empty) {
      const o = q.shift();
      const d = q.data;
      const x = d[o]!;
      const y = d[o + 1]!;
      const z = d[o + 2]!;
      const level = d[o + 3]!;
      for (let dir = 0; dir < 6; dir++) {
        const nx = x + DIR_X[dir]!;
        const ny = y + DIR_Y[dir]!;
        const nz = z + DIR_Z[dir]!;
        if (ny < minY || ny > maxY) continue;
        const nc = world.getChunk(blockToChunk(nx), blockToChunk(nz));
        if (!nc) continue;
        const nl = this.getLevel(nc, nx, ny, nz, channel);
        if (nl === 0) continue;
        const fedFromAbove = channel === SKY && dir === Dir.Down && level === 15;
        if (nl < level || fedFromAbove) {
          // This neighbour could only have been lit through the removed cell: clear it too.
          this.setLevel(nc, nx, ny, nz, channel, 0);
          q.push(nx, ny, nz, nl);
          if (channel === BLOCK && emission[nc.getState(nx & 15, ny, nz & 15)]! > 0) this.relight.push(nx, ny, nz);
        } else {
          // Equal or brighter: an independent source that may refill the cleared region.
          add.push(nx, ny, nz);
        }
      }
    }
    // Emitters caught in the cleared region shine again.
    for (let i = 0; i < this.relight.length; i += 3) {
      const x = this.relight[i]!;
      const y = this.relight[i + 1]!;
      const z = this.relight[i + 2]!;
      const c = world.getChunk(blockToChunk(x), blockToChunk(z));
      if (!c) continue;
      const e = emission[c.getState(x & 15, y, z & 15)]!;
      if (e > this.getLevel(c, x, y, z, BLOCK)) {
        this.setLevel(c, x, y, z, BLOCK, e);
        add.push(x, y, z);
      }
    }
    this.relight.length = 0;
  }

  /** Incremental update after one block changed. Runs to completion; cost is bounded by light range. */
  onBlockChanged(x: number, y: number, z: number, oldState: number, newState: number): void {
    const b = this.blocks;
    if (b.lightOpacity[oldState] === b.lightOpacity[newState] && b.emission[oldState] === b.emission[newState]) return;
    const world = this.world;
    const chunk = world.getChunk(blockToChunk(x), blockToChunk(z));
    if (!chunk || !chunk.inYRange(y)) return;
    const channels = world.dim.hasSkyLight ? 2 : 1;
    for (let channel = 0; channel < channels; channel++) {
      const old = this.getLevel(chunk, x, y, z, channel);
      if (old > 0) {
        this.setLevel(chunk, x, y, z, channel, 0);
        this.remQ[channel]!.push(x, y, z, old);
        this.runRemove(channel);
      }
      const add = this.addQ[channel]!;
      if (channel === BLOCK) {
        const e = b.emission[newState]!;
        if (e > 0) {
          this.setLevel(chunk, x, y, z, BLOCK, e);
          add.push(x, y, z);
        }
      } else if (y === world.maxY) {
        // No cell above to pull from: the top layer is lit directly by the sky.
        const op = b.lightOpacity[newState]!;
        if (op < 15) {
          this.setLevel(chunk, x, y, z, SKY, op === 0 ? 15 : 15 - op);
          add.push(x, y, z);
        }
      }
      // Let surrounding light flow into (or around) the changed cell.
      for (let dir = 0; dir < 6; dir++) add.push(x + DIR_X[dir]!, y + DIR_Y[dir]!, z + DIR_Z[dir]!);
      this.runAdd(channel);
    }
  }

  /**
   * Computes light for a freshly generated chunk and joins it with neighbours that already have
   * light. All eight neighbours must be present (status >= Generated) so propagation across the
   * borders sees real blocks. Uses max-semantics throughout, so the result is independent of the
   * order in which chunks are lit.
   */
  lightChunk(chunk: Chunk): void {
    const world = this.world;
    const blocks = this.blocks;
    const minY = chunk.minY;
    const maxY = chunk.maxY;
    const baseX = chunk.cx * 16;
    const baseZ = chunk.cz * 16;

    if (world.dim.hasSkyLight) {
      let maxHeight = minY - 1;
      for (let i = 0; i < CHUNK_AREA; i++) if (chunk.heightmap[i]! > maxHeight) maxHeight = chunk.heightmap[i]!;
      // Sections wholly above the terrain are uniformly sky-lit.
      for (let sy = 0; sy < chunk.sectionCount; sy++) {
        const section = chunk.sections[sy]!;
        const secMin = minY + sy * 16;
        if (secMin > maxHeight) {
          if (section.light) {
            for (let i = 0; i < SECTION_VOLUME; i++) section.light[i] = (section.light[i]! & 0x0f) | 0xf0;
          } else {
            section.uniformLight = (section.uniformLight & 0x0f) | 0xf0;
          }
          chunk.dirtySections |= 1 << sy;
        }
      }
      const add = this.addQ[SKY]!;
      // Per-cell fill is needed up to the top of the highest section that contains terrain.
      const top = maxHeight < minY ? minY - 1 : Math.min(maxY, minY + (((maxHeight - minY) >> 4) + 1) * 16 - 1);
      for (let lz = 0; lz < 16; lz++) {
        for (let lx = 0; lx < 16; lx++) {
          const h = chunk.heightmap[(lz << 4) | lx]!;
          for (let y = h + 1; y <= top; y++) {
            const packed = chunk.getLight(lx, y, lz);
            if (packed >> 4 !== 15) {
              chunk.setLight(lx, y, lz, (packed & 0x0f) | 0xf0);
              chunk.markSectionDirty(y);
            }
          }
          if (h >= maxY) continue;
          // Cells of this open column that touch a taller neighbouring column spread sideways.
          const x = baseX + lx;
          const z = baseZ + lz;
          let reach = h + 1;
          const hn = Math.max(world.getHeight(x - 1, z), world.getHeight(x + 1, z), world.getHeight(x, z - 1), world.getHeight(x, z + 1));
          if (hn > reach) reach = Math.min(hn, maxY);
          for (let y = h + 1; y <= reach; y++) add.push(x, y, z);
        }
      }
    }

    // Emitters placed by generation.
    const addBlock = this.addQ[BLOCK]!;
    const scratch = new Uint16Array(SECTION_VOLUME);
    for (let sy = 0; sy < chunk.sectionCount; sy++) {
      const section = chunk.sections[sy]!;
      if (section.nonAir === 0) continue;
      let hasEmitter = false;
      for (const s of section.blocks.palette) {
        if (blocks.emission[s]! > 0) {
          hasEmitter = true;
          break;
        }
      }
      if (!hasEmitter) continue;
      section.blocks.unpack(scratch);
      for (let i = 0; i < SECTION_VOLUME; i++) {
        const e = blocks.emission[scratch[i]!]!;
        if (e === 0) continue;
        const lx = i & 15;
        const lz = (i >> 4) & 15;
        const y = minY + sy * 16 + (i >> 8);
        if (e > (chunk.getLight(lx, y, lz) & 15)) {
          this.setLevel(chunk, baseX + lx, y, baseZ + lz, BLOCK, e);
          addBlock.push(baseX + lx, y, baseZ + lz);
        }
      }
    }

    // Pull light across the four shared faces from neighbours that are already lit.
    this.stitch(chunk, chunk.cx - 1, chunk.cz, 0, 0, 0, 1);
    this.stitch(chunk, chunk.cx + 1, chunk.cz, 15, 0, 0, 1);
    this.stitch(chunk, chunk.cx, chunk.cz - 1, 0, 0, 1, 0);
    this.stitch(chunk, chunk.cx, chunk.cz + 1, 0, 15, 1, 0);

    this.runAdd(SKY);
    this.runAdd(BLOCK);
    chunk.status = ChunkStatus.Lit;
    chunk.needsSave = true;
  }

  /**
   * Compares the facing border cells of `chunk` and one neighbour and queues whichever side is
   * brighter, so light flows in both directions. (startX,startZ) is the first border cell in
   * `chunk`; (stepX,stepZ) walks along the border.
   */
  private stitch(chunk: Chunk, ncx: number, ncz: number, startX: number, startZ: number, stepX: number, stepZ: number): void {
    const neighbour = this.world.getChunk(ncx, ncz);
    if (!neighbour || neighbour.status < ChunkStatus.Lit) return;
    const dx = ncx - chunk.cx;
    const dz = ncz - chunk.cz;
    const channels = this.world.dim.hasSkyLight ? 2 : 1;
    for (let sy = 0; sy < chunk.sectionCount; sy++) {
      const a = chunk.sections[sy]!;
      const b = neighbour.sections[sy]!;
      if (!a.light && !b.light && a.uniformLight === b.uniformLight) continue;
      for (let ly = 0; ly < 16; ly++) {
        const y = chunk.minY + sy * 16 + ly;
        for (let i = 0; i < 16; i++) {
          const lx = startX + stepX * i;
          const lz = startZ + stepZ * i;
          // The neighbour's cell directly across the shared face.
          const nlx = (lx + dx) & 15;
          const nlz = (lz + dz) & 15;
          const mine = chunk.getLight(lx, y, lz);
          const theirs = neighbour.getLight(nlx, y, nlz);
          if (mine === theirs) continue;
          for (let ch = 0; ch < channels; ch++) {
            const m = ch === SKY ? mine >> 4 : mine & 15;
            const t = ch === SKY ? theirs >> 4 : theirs & 15;
            if (t > m + 1) this.addQ[ch]!.push(neighbour.cx * 16 + nlx, y, neighbour.cz * 16 + nlz);
            else if (m > t + 1) this.addQ[ch]!.push(chunk.cx * 16 + lx, y, chunk.cz * 16 + lz);
          }
        }
      }
    }
  }

  /** Re-joins a chunk loaded from disk (which already carries light) with its lit neighbours. */
  stitchLoaded(chunk: Chunk): void {
    this.stitch(chunk, chunk.cx - 1, chunk.cz, 0, 0, 0, 1);
    this.stitch(chunk, chunk.cx + 1, chunk.cz, 15, 0, 0, 1);
    this.stitch(chunk, chunk.cx, chunk.cz - 1, 0, 0, 1, 0);
    this.stitch(chunk, chunk.cx, chunk.cz + 1, 0, 15, 1, 0);
    if (this.world.dim.hasSkyLight) this.runAdd(SKY);
    this.runAdd(BLOCK);
  }
}
