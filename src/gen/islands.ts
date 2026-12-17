/**
 * Floating-island terrain: landforms hanging in an empty sky, for realms with no ground below.
 *
 * Shape comes from 3D noise inside a vertical band, sampled on a coarse lattice and interpolated
 * (as the overworld does) so a chunk stays cheap. A vertical profile makes islands flat-topped
 * and tapering underneath; a second, larger noise thins them into separate archipelagos with
 * open sky between. Surfaces get a top block over a few layers of filler, the rest is core rock,
 * and plants are scattered on top.
 *
 * Like every generator, a chunk is a pure function of (seed, options, cx, cz).
 */
import { CHUNK_AREA, SECTION_VOLUME } from '../core/coords.ts';
import { GameError } from '../core/errors.ts';
import { clamp, smoothstep } from '../core/math.ts';
import { FractalNoise, type NoiseParams } from '../core/noise.ts';
import { hash3, hashToFloat, streamSeed, type WorldSeed } from '../core/rng.ts';
import type { BlockRegistry } from '../blocks/registry.ts';
import { Chunk, ChunkStatus } from '../world/chunk.ts';
import type { DimensionInfo } from '../world/world.ts';
import type { BiomeRegistry } from './biomes.ts';

export interface IslandOptions {
  /** Biome every column gets (it sets sky, fog, grass and water colours). */
  biome: string;
  /** Islands live between these heights; the profile peaks a third of the way up. */
  band: [number, number];
  /** Island shape noise, and the larger noise that spaces archipelagos apart. */
  shape: NoiseParams;
  spread: NoiseParams;
  /** Higher = less land. Shape noise above this (after the profile) is solid. */
  threshold: number;
  top: string;
  filler: string;
  fillerDepth: number;
  core: string;
  /** Plants scattered on the top block: [block, chance per column]. */
  plants: [string, number][];
}

const LATTICE = 4;

export class IslandGenerator {
  private readonly blocks: BlockRegistry;
  private readonly dim: DimensionInfo;
  private readonly opts: IslandOptions;
  private readonly shape: FractalNoise;
  private readonly spread: FractalNoise;
  private readonly seed: number;
  private readonly biomeIndex: number;
  private readonly sTop: number;
  private readonly sFiller: number;
  private readonly sCore: number;
  private readonly plants: { state: number; chance: number }[];

  constructor(seed: WorldSeed, blocks: BlockRegistry, biomes: BiomeRegistry, dim: DimensionInfo, options: unknown) {
    const o = options as IslandOptions;
    const bad = (what: string): GameError => new GameError(`Island generator for "${dim.id}": ${what}`, { subsystem: 'generation', code: 'gen.bad_options', severity: 'fatal' });
    if (!o || !Array.isArray(o.band) || !(o.band[0] < o.band[1])) throw bad('band must be [low, high]');
    if (o.band[0] < dim.minY || o.band[1] > dim.minY + dim.sectionCount * 16 - 1) throw bad('band must lie inside the world height');
    if (!biomes.defs.has(o.biome)) throw bad(`unknown biome "${o.biome}"`);
    const state = (id: string): number => {
      try {
        return blocks.stateOf(id);
      } catch {
        throw bad(`unknown block "${id}"`);
      }
    };
    this.blocks = blocks;
    this.dim = dim;
    this.opts = o;
    this.seed = streamSeed(seed, `islands/${dim.id}`);
    this.shape = new FractalNoise(streamSeed(seed, `islands/${dim.id}/shape`), o.shape);
    this.spread = new FractalNoise(streamSeed(seed, `islands/${dim.id}/spread`), o.spread);
    this.biomeIndex = biomes.indexOf(o.biome);
    this.sTop = state(o.top);
    this.sFiller = state(o.filler);
    this.sCore = state(o.core);
    this.plants = (o.plants ?? []).map(([id, chance]) => ({ state: state(id), chance }));
  }

  /** Solid where positive. */
  density(x: number, y: number, z: number): number {
    const [lo, hi] = this.opts.band;
    if (y <= lo || y >= hi) return -1;
    const t = (y - lo) / (hi - lo);
    // Flat tops, tapering bottoms: strongest a third of the way up the band.
    const profile = t < 0.33 ? smoothstep(t / 0.33) : 1 - smoothstep((t - 0.33) / 0.67) * 1.15;
    const spread = this.spread.sample2(x, z);
    // Shape gives the islands their outline, spread opens wide gaps between groups, and the
    // profile shapes them vertically; threshold sets how much of the sky is land.
    return this.shape.sample3(x, y, z) * 0.8 + spread * 0.7 + (profile - 1) * 0.6 - this.opts.threshold;
  }

  generateChunk(cx: number, cz: number): Chunk {
    const { minY, sectionCount } = this.dim;
    const height = sectionCount * 16;
    const baseX = cx * 16;
    const baseZ = cz * 16;
    const air = this.blocks.airState;
    const buf = new Uint16Array(CHUNK_AREA * height).fill(air);
    const [lo, hi] = this.opts.band;
    const j0 = Math.floor((lo - minY) / LATTICE);
    const j1 = Math.ceil((hi - minY) / LATTICE);
    const ny = j1 - j0 + 1;
    // Density lattice over the band: 5 x 5 columns of ny points.
    const lattice = new Float32Array(25 * ny);
    for (let iz = 0; iz <= 4; iz++) {
      for (let ix = 0; ix <= 4; ix++) {
        for (let j = 0; j < ny; j++) lattice[(iz * 5 + ix) * ny + j] = this.density(baseX + ix * LATTICE, minY + (j0 + j) * LATTICE, baseZ + iz * LATTICE);
      }
    }
    for (let j = 0; j < ny - 1; j++) {
      for (let iz = 0; iz < 4; iz++) {
        for (let ix = 0; ix < 4; ix++) {
          const at = (dx: number, dz: number, dj: number): number => lattice[((iz + dz) * 5 + ix + dx) * ny + j + dj]!;
          const d000 = at(0, 0, 0), d100 = at(1, 0, 0), d010 = at(0, 1, 0), d110 = at(1, 1, 0);
          const d001 = at(0, 0, 1), d101 = at(1, 0, 1), d011 = at(0, 1, 1), d111 = at(1, 1, 1);
          if (Math.max(d000, d100, d010, d110, d001, d101, d011, d111) <= 0) continue;
          for (let dy = 0; dy < LATTICE; dy++) {
            const y = minY + (j0 + j) * LATTICE + dy;
            if (y <= lo || y >= hi) continue;
            const fy = dy / LATTICE;
            const e00 = d000 + (d001 - d000) * fy, e10 = d100 + (d101 - d100) * fy;
            const e01 = d010 + (d011 - d010) * fy, e11 = d110 + (d111 - d110) * fy;
            const row = (y - minY) << 8;
            for (let dz = 0; dz < LATTICE; dz++) {
              const fz = dz / LATTICE;
              const a = e00 + (e01 - e00) * fz, b = e10 + (e11 - e10) * fz;
              for (let dx = 0; dx < LATTICE; dx++) {
                if (a + (b - a) * (dx / LATTICE) > 0) buf[row | ((iz * LATTICE + dz) << 4) | (ix * LATTICE + dx)] = this.sCore;
              }
            }
          }
        }
      }
    }
    // Surfaces: the first solid block under open air gets the top, then filler below it.
    const depth = clamp(this.opts.fillerDepth, 0, 8);
    for (let lz = 0; lz < 16; lz++) {
      for (let lx = 0; lx < 16; lx++) {
        const col = (lz << 4) | lx;
        let run = -1;
        for (let y = hi; y >= lo; y--) {
          const i = ((y - minY) << 8) | col;
          if (buf[i] === air) {
            run = -1;
            continue;
          }
          run++;
          if (run === 0) {
            buf[i] = this.sTop;
            // A plant on top now and then.
            const above = i + 256;
            if (y + 1 < minY + height && buf[above] === air) {
              const r = hashToFloat(hash3(this.seed, baseX + lx, y, baseZ + lz));
              let acc = 0;
              for (const p of this.plants) {
                acc += p.chance;
                if (r < acc) {
                  buf[above] = p.state;
                  break;
                }
              }
            }
          } else if (run <= depth) buf[i] = this.sFiller;
        }
      }
    }
    const chunk = new Chunk(cx, cz, minY, sectionCount, air);
    for (let sy = 0; sy < sectionCount; sy++) chunk.sections[sy]!.blocks.pack(buf.subarray(sy * SECTION_VOLUME, (sy + 1) * SECTION_VOLUME));
    chunk.biomes.fill(this.biomeIndex);
    chunk.recomputeDerived(this.blocks);
    chunk.status = ChunkStatus.Generated;
    chunk.needsSave = true;
    return chunk;
  }

  /** Highest solid block of a column, or minY - 1 (for spawn and safe-spot searches). */
  surfaceYAt(x: number, z: number): number {
    const [lo, hi] = this.opts.band;
    for (let y = hi; y >= lo; y--) if (this.density(x, y, z) > 0) return y;
    return this.dim.minY - 1;
  }

  clearCaches(): void {}
}
