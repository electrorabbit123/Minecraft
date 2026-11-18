/**
 * Chunk column: a 16x16 footprint split into 16^3 sections.
 *
 * Thread ownership: a Chunk instance belongs to exactly one thread (the server simulation thread,
 * or the client main thread for its mirror copy). Workers receive encoded snapshots, never live
 * references.
 */
import { CHUNK_AREA, SECTION_SIZE, SECTION_VOLUME, columnIndex, sectionIndex } from '../core/coords.ts';
import type { BlockRegistry } from '../blocks/registry.ts';
import { PalettedStorage } from './palette.ts';

/**
 * Lifecycle of a chunk on the authoritative side. A chunk may only be read by gameplay systems
 * once it is `Ready`; the streaming code is the only thing allowed to touch earlier states.
 */
export const ChunkStatus = {
  /** Not in memory. */
  Unloaded: 0,
  /** Being read from disk or generated on a worker. */
  Loading: 1,
  /** Terrain, caves, ores and decoration exist; no light yet. */
  Generated: 2,
  /** Light computed locally and stitched with already-lit neighbours. */
  Lit: 3,
  /** This chunk and all eight neighbours are lit: light is final and it may be simulated/sent. */
  Ready: 4,
} as const;
export type ChunkStatusValue = (typeof ChunkStatus)[keyof typeof ChunkStatus];

/** Serialized block entity: a stable type id plus versioned data owned by that type. */
export interface BlockEntityRecord {
  type: string;
  version: number;
  data: Record<string, unknown>;
}

/** Serialized entity: a stable type id plus versioned component data. */
export interface EntityRecord {
  type: string;
  version: number;
  x: number;
  y: number;
  z: number;
  data: Record<string, unknown>;
}

/** Index of a block inside a chunk column, for block-entity maps. */
export const localIndex = (lx: number, y: number, lz: number, minY: number): number => ((y - minY) << 8) | (lz << 4) | lx;
export const localIndexX = (i: number): number => i & 15;
export const localIndexZ = (i: number): number => (i >> 4) & 15;
export const localIndexY = (i: number, minY: number): number => (i >> 8) + minY;

export class Section {
  blocks: PalettedStorage;
  /** Number of cells that are not air; lets meshing and lighting skip empty sections. */
  nonAir = 0;
  /**
   * One byte per cell: sky light in the high nibble, block light in the low nibble.
   * Null means every cell equals `uniformLight` (typical for open air and deep rock).
   */
  light: Uint8Array | null = null;
  uniformLight = 0;

  constructor(fillState = 0) {
    this.blocks = new PalettedStorage(fillState);
  }

  getLight(i: number): number {
    return this.light ? this.light[i]! : this.uniformLight;
  }

  setLight(i: number, value: number): void {
    if (!this.light) {
      if (value === this.uniformLight) return;
      this.light = new Uint8Array(SECTION_VOLUME).fill(this.uniformLight);
    }
    this.light[i] = value;
  }

  /** Collapses the light array back to the uniform form when every cell matches. */
  compactLight(): void {
    const l = this.light;
    if (!l) return;
    const first = l[0]!;
    for (let i = 1; i < SECTION_VOLUME; i++) if (l[i] !== first) return;
    this.light = null;
    this.uniformLight = first;
  }

  recount(airState: number): void {
    if (this.blocks.isUniform()) {
      this.nonAir = this.blocks.palette[0] === airState ? 0 : SECTION_VOLUME;
      return;
    }
    const scratch = new Uint16Array(SECTION_VOLUME);
    this.blocks.unpack(scratch);
    let n = 0;
    for (let i = 0; i < SECTION_VOLUME; i++) if (scratch[i] !== airState) n++;
    this.nonAir = n;
  }
}

export class Chunk {
  readonly cx: number;
  readonly cz: number;
  /** Lowest block Y of the column (multiple of 16). */
  readonly minY: number;
  readonly sectionCount: number;
  readonly sections: Section[];
  /** Per column: Y of the highest cell that blocks or dims sky light, or minY-1 if none. */
  readonly heightmap: Int16Array;
  /** Per column: index into the biome registry. Saved through a string palette. */
  readonly biomes: Uint8Array;
  status: ChunkStatusValue = ChunkStatus.Generated;

  /** Set when anything that must be persisted changed since the last successful save. */
  needsSave = false;
  /** Set once a player (not the generator) changed a block; such chunks are never dropped unsaved. */
  playerModified = false;
  /** Bit i set = section i changed blocks or light since the last flush to clients / meshes. */
  dirtySections = 0;
  /** Server tick of the last time a player was near; drives unloading order. */
  lastUsedTick = 0;
  /**
   * Persistent data beyond blocks: block entities (chest contents, furnace state) keyed by
   * `localIndex`, and serialized entities (dropped items) that were in this chunk when it was
   * saved. Owned by the server; the client never receives it.
   */
  blockEntities = new Map<number, BlockEntityRecord>();
  /** Entity records waiting to be restored by the server after loading, or captured for saving. */
  savedEntities: EntityRecord[] = [];

  constructor(cx: number, cz: number, minY: number, sectionCount: number, airState = 0) {
    this.cx = cx;
    this.cz = cz;
    this.minY = minY;
    this.sectionCount = sectionCount;
    this.sections = [];
    for (let i = 0; i < sectionCount; i++) this.sections.push(new Section(airState));
    this.heightmap = new Int16Array(CHUNK_AREA).fill(minY - 1);
    this.biomes = new Uint8Array(CHUNK_AREA);
  }

  get maxY(): number {
    return this.minY + this.sectionCount * SECTION_SIZE - 1;
  }

  inYRange(y: number): boolean {
    return y >= this.minY && y <= this.maxY;
  }

  /** State at local x/z and absolute y. Out-of-range Y reads as air (state 0). */
  getState(lx: number, y: number, lz: number): number {
    const sy = (y - this.minY) >> 4;
    if (sy < 0 || sy >= this.sectionCount) return 0;
    return this.sections[sy]!.blocks.get(sectionIndex(lx, (y - this.minY) & 15, lz));
  }

  /**
   * Low-level write: updates storage, non-air count and the heightmap. It does not touch light,
   * neighbours or dirty flags for other chunks; `World.setState` layers those on top.
   * Returns the previous state, or -1 when y is outside the column.
   */
  setStateRaw(lx: number, y: number, lz: number, state: number, blocks: BlockRegistry): number {
    const sy = (y - this.minY) >> 4;
    if (sy < 0 || sy >= this.sectionCount) return -1;
    const section = this.sections[sy]!;
    const prev = section.blocks.set(sectionIndex(lx, (y - this.minY) & 15, lz), state);
    if (prev === state) return prev;
    const air = blocks.airState;
    if (prev === air) section.nonAir++;
    else if (state === air) section.nonAir--;

    const col = columnIndex(lx, lz);
    const h = this.heightmap[col]!;
    if (blocks.lightOpacity[state]! > 0) {
      if (y > h) this.heightmap[col] = y;
    } else if (y === h) {
      let ny = y - 1;
      while (ny >= this.minY && blocks.lightOpacity[this.getState(lx, ny, lz)]! === 0) ny--;
      this.heightmap[col] = ny;
    }
    return prev;
  }

  /** Packed light byte (sky << 4 | block). Above the column is full sky light, below is dark. */
  getLight(lx: number, y: number, lz: number): number {
    const sy = (y - this.minY) >> 4;
    if (sy >= this.sectionCount) return 0xf0;
    if (sy < 0) return 0;
    return this.sections[sy]!.getLight(sectionIndex(lx, (y - this.minY) & 15, lz));
  }

  setLight(lx: number, y: number, lz: number, value: number): void {
    const sy = (y - this.minY) >> 4;
    if (sy < 0 || sy >= this.sectionCount) return;
    this.sections[sy]!.setLight(sectionIndex(lx, (y - this.minY) & 15, lz), value);
  }

  /** Recomputes the whole heightmap and section counts (after generation or decoding). */
  recomputeDerived(blocks: BlockRegistry): void {
    const air = blocks.airState;
    for (const s of this.sections) s.recount(air);
    const scratch = new Uint16Array(SECTION_VOLUME);
    this.heightmap.fill(this.minY - 1);
    let remaining = CHUNK_AREA;
    for (let sy = this.sectionCount - 1; sy >= 0 && remaining > 0; sy--) {
      const section = this.sections[sy]!;
      if (section.nonAir === 0) continue;
      section.blocks.unpack(scratch);
      for (let col = 0; col < CHUNK_AREA; col++) {
        if (this.heightmap[col]! >= this.minY) continue;
        for (let ly = 15; ly >= 0; ly--) {
          if (blocks.lightOpacity[scratch[(ly << 8) | col]!]! > 0) {
            this.heightmap[col] = this.minY + sy * 16 + ly;
            remaining--;
            break;
          }
        }
      }
    }
  }

  markSectionDirty(y: number): void {
    const sy = (y - this.minY) >> 4;
    if (sy >= 0 && sy < this.sectionCount) this.dirtySections |= 1 << sy;
  }

  /** Approximate heap footprint in bytes, for memory budgets. */
  byteSize(): number {
    let n = 1024;
    for (const s of this.sections) n += s.blocks.byteSize() + (s.light ? SECTION_VOLUME : 0);
    return n;
  }
}
