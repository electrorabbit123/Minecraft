/**
 * Binary chunk codec. One format serves three purposes:
 *
 *  - `save` mode writes palettes as stable state strings, so saved chunks survive any change to
 *    runtime state numbering (new blocks, reordered definitions).
 *  - `net` mode writes palettes as runtime numbers. It is only valid between two parties that
 *    compared registry fingerprints first (worker <-> server <-> client in one session).
 *
 * Layout (little endian):
 *   u8  codec version          i32 cx, i32 cz        i16 minY      u8 sectionCount
 *   u8  flags (bit0: string palettes, bit1: has light)
 *   u8  status                 u8 playerModified
 *   biome palette: varint n, n x string     then 256 x u8 column biome index
 *   per section:
 *     u8 bits, varint paletteSize, palette entries (string | varint), packed words (u32 each)
 *     if has light: u8 kind (0 uniform + u8 value | 1 raw + 4096 bytes)
 */
import { ByteReader, ByteWriter } from '../core/binary.ts';
import { CHUNK_AREA, SECTION_VOLUME, isChunkInRange } from '../core/coords.ts';
import { GameError } from '../core/errors.ts';
import type { BlockRegistry } from '../blocks/registry.ts';
import { Chunk, ChunkStatus, type ChunkStatusValue } from './chunk.ts';
import { PalettedStorage } from './palette.ts';

/**
 * Version history:
 *   1  blocks, biomes, light
 *   2  + extras section (block entities and entities, JSON) after the sections; save mode only
 * Version 1 data still decodes (it simply has no extras).
 */
export const CHUNK_CODEC_VERSION = 2;
const MAX_EXTRA_BYTES = 4 * 1024 * 1024;
const FLAG_STRINGS = 1;
const FLAG_LIGHT = 2;
const MAX_SECTIONS = 64;

export type CodecMode = 'save' | 'net';

export interface BiomeIdMap {
  /** Runtime biome index -> stable id. */
  idOf(index: number): string;
  /** Stable id -> runtime index, or -1 if unknown. */
  indexOf(id: string): number;
}

export const encodeChunk = (chunk: Chunk, blocks: BlockRegistry, biomes: BiomeIdMap, mode: CodecMode, includeLight = true): Uint8Array => {
  const w = new ByteWriter(8192);
  const strings = mode === 'save';
  w.u8(CHUNK_CODEC_VERSION).i32(chunk.cx).i32(chunk.cz).i16(chunk.minY).u8(chunk.sectionCount);
  w.u8((strings ? FLAG_STRINGS : 0) | (includeLight ? FLAG_LIGHT : 0));
  w.u8(chunk.status).u8(chunk.playerModified ? 1 : 0);

  // Biomes: remap runtime indices to a per-chunk palette of stable ids.
  const biomePalette: number[] = [];
  const biomeLocal = new Uint8Array(CHUNK_AREA);
  for (let i = 0; i < CHUNK_AREA; i++) {
    const b = chunk.biomes[i]!;
    let li = biomePalette.indexOf(b);
    if (li < 0) {
      li = biomePalette.length;
      biomePalette.push(b);
    }
    biomeLocal[i] = li;
  }
  w.varint(biomePalette.length);
  for (const b of biomePalette) w.string(biomes.idOf(b));
  w.bytes(biomeLocal);

  for (const section of chunk.sections) {
    const storage = section.blocks;
    if (strings) storage.compact();
    w.u8(storage.bits).varint(storage.palette.length);
    for (const state of storage.palette) {
      if (strings) w.string(blocks.stateToString(state));
      else w.varint(state);
    }
    for (let i = 0; i < storage.data.length; i++) w.u32(storage.data[i]!);
    if (includeLight) {
      section.compactLight();
      if (section.light) w.u8(1).bytes(section.light);
      else w.u8(0).u8(section.uniformLight);
    }
  }
  // Extras are server-only data; the network form never carries them.
  if (strings && (chunk.blockEntities.size > 0 || chunk.savedEntities.length > 0)) {
    const extra = new TextEncoder().encode(JSON.stringify({ be: [...chunk.blockEntities.entries()], en: chunk.savedEntities }));
    w.varint(extra.length).bytes(extra);
  } else w.varint(0);
  return w.finish();
};

export interface DecodeOptions {
  /**
   * Called for a saved state string the registry does not know (removed or renamed content).
   * Return a replacement runtime state. The default substitutes `lw:unknown` so the problem is
   * visible in the world instead of silently becoming air.
   */
  readonly onUnknownState?: (text: string) => number;
  readonly onUnknownBiome?: (id: string) => number;
}

export interface DecodedChunk {
  readonly chunk: Chunk;
  readonly hasLight: boolean;
  /** State strings that were not recognised (empty in the normal case). */
  readonly unknownStates: string[];
}

const fail = (message: string, context?: Record<string, unknown>): never => {
  throw new GameError(message, {
    subsystem: 'world',
    code: 'chunk.malformed',
    context,
    recovery: 'The chunk data is damaged; the previous valid copy should be used if one exists.',
  });
};

export const decodeChunk = (data: Uint8Array, blocks: BlockRegistry, biomes: BiomeIdMap, options: DecodeOptions = {}): DecodedChunk => {
  const r = new ByteReader(data, 'chunk');
  const version = r.u8();
  if (version < 1 || version > CHUNK_CODEC_VERSION) fail(`Unsupported chunk codec version ${version}`, { version });
  const cx = r.i32();
  const cz = r.i32();
  if (!isChunkInRange(cx, cz)) fail('Chunk coordinates out of range', { cx, cz });
  const minY = r.i16();
  const sectionCount = r.u8();
  if (sectionCount === 0 || sectionCount > MAX_SECTIONS || minY % 16 !== 0) fail('Invalid chunk height', { minY, sectionCount });
  const flags = r.u8();
  const strings = (flags & FLAG_STRINGS) !== 0;
  const hasLight = (flags & FLAG_LIGHT) !== 0;
  const status = r.u8();
  if (status < ChunkStatus.Generated || status > ChunkStatus.Ready) fail('Invalid chunk status', { status });
  const playerModified = r.u8() === 1;

  const chunk = new Chunk(cx, cz, minY, sectionCount, blocks.airState);
  chunk.status = status as ChunkStatusValue;
  chunk.playerModified = playerModified;

  const biomeCount = r.boundedVarint(CHUNK_AREA, 'biome palette size');
  if (biomeCount === 0) fail('Empty biome palette');
  const biomeMap: number[] = [];
  for (let i = 0; i < biomeCount; i++) {
    const id = r.string(128);
    let idx = biomes.indexOf(id);
    if (idx < 0) idx = options.onUnknownBiome ? options.onUnknownBiome(id) : 0;
    biomeMap.push(idx);
  }
  const biomeLocal = r.bytes(CHUNK_AREA);
  for (let i = 0; i < CHUNK_AREA; i++) chunk.biomes[i] = biomeMap[biomeLocal[i]!] ?? biomeMap[0]!;

  const unknownStates: string[] = [];
  const fallback = blocks.defs.get('lw:unknown')?.defaultState ?? blocks.airState;
  for (let s = 0; s < sectionCount; s++) {
    const bits = r.u8();
    const paletteSize = r.boundedVarint(SECTION_VOLUME, 'palette size');
    const palette: number[] = [];
    for (let i = 0; i < paletteSize; i++) {
      if (strings) {
        const text = r.string(256);
        let state = blocks.parseState(text);
        if (state < 0) {
          unknownStates.push(text);
          state = options.onUnknownState ? options.onUnknownState(text) : fallback;
        }
        palette.push(state);
      } else {
        const state = r.varint();
        if (state >= blocks.stateCount) fail('Block state id out of range', { state });
        palette.push(state);
      }
    }
    const words = bits === 0 ? 0 : (SECTION_VOLUME * bits) >>> 5;
    if (bits > 16) fail('Invalid palette width', { bits });
    const packed = new Uint32Array(words);
    for (let i = 0; i < words; i++) packed[i] = r.u32();
    const section = chunk.sections[s]!;
    section.blocks = PalettedStorage.fromParts(palette, bits, packed);
    if (hasLight) {
      const kind = r.u8();
      if (kind === 0) section.uniformLight = r.u8();
      else if (kind === 1) section.light = r.bytes(SECTION_VOLUME).slice();
      else fail('Invalid light encoding', { kind });
    }
  }
  if (version >= 2) {
    const len = r.boundedVarint(MAX_EXTRA_BYTES, 'extras length');
    if (len > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(r.bytes(len)));
      } catch {
        fail('Chunk extras are not valid JSON');
      }
      const p = parsed as { be?: unknown; en?: unknown };
      if (Array.isArray(p.be)) {
        for (const entry of p.be) {
          if (!Array.isArray(entry) || typeof entry[0] !== 'number' || !Number.isInteger(entry[0]) || entry[0] < 0 || entry[0] >= sectionCount * 4096) continue;
          const rec = entry[1] as Record<string, unknown>;
          if (rec && typeof rec.type === 'string' && typeof rec.data === 'object' && rec.data !== null) {
            chunk.blockEntities.set(entry[0], { type: rec.type, version: typeof rec.version === 'number' ? rec.version : 1, data: rec.data as Record<string, unknown> });
          }
        }
      }
      if (Array.isArray(p.en)) {
        for (const e of p.en as Record<string, unknown>[]) {
          if (e && typeof e.type === 'string' && [e.x, e.y, e.z].every((v) => typeof v === 'number' && Number.isFinite(v)) && typeof e.data === 'object' && e.data !== null) {
            chunk.savedEntities.push({ type: e.type, version: typeof e.version === 'number' ? e.version : 1, x: e.x as number, y: e.y as number, z: e.z as number, data: e.data as Record<string, unknown> });
          }
        }
      }
    }
  }
  if (r.remaining !== 0) fail('Trailing bytes after chunk', { remaining: r.remaining });

  // Derived data (non-air counts, heightmap) is never stored; rebuild it from the blocks.
  chunk.recomputeDerived(blocks);
  return { chunk, hasLight, unknownStates };
};
