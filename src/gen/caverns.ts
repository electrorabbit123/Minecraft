/**
 * Cavern terrain: one vast enclosed cave between an unbreakable floor and ceiling, with a sea of
 * magma at the bottom (the Cinderdeep).
 *
 * The space is carved by 3D noise, made solid towards the floor and ceiling so the caves have
 * ground to walk on and a roof. A large 2D noise splits the world into regions, and each region
 * has its own materials, plants, ceiling lights and character: open wastes, a grove of glowing
 * stalks on ash, and spires of scorched rock rising through the dark. Ores are scattered through
 * the rock, and structures come from the shared structure layer (sets whose biomes match).
 *
 * As with every generator, a chunk is a pure function of (seed, options, cx, cz).
 */
import { CHUNK_AREA, SECTION_VOLUME } from '../core/coords.ts';
import { GameError } from '../core/errors.ts';
import { clamp } from '../core/math.ts';
import { FractalNoise, type NoiseParams } from '../core/noise.ts';
import { hash3, hashToFloat, streamSeed, type WorldSeed } from '../core/rng.ts';
import type { BlockRegistry } from '../blocks/registry.ts';
import { Chunk, ChunkStatus, type BlockEntityRecord, type EntityRecord } from '../world/chunk.ts';
import type { DimensionInfo } from '../world/world.ts';
import type { BiomeDef, BiomeRegistry } from './biomes.ts';
import { StructureLayer, type StructuresConfig, type TerrainProbe } from './structures.ts';

export interface CavernRegion {
  biome: string;
  /** Rock the region is made of; its floors get `top` over `filler`. */
  base: string;
  top: string;
  filler: string;
  fillerDepth: number;
  /** Plants on the floor: [block, chance per column]. */
  plants: [string, number][];
  /** Chance per ceiling cell of a hanging light. */
  ceilingLight: number;
  /** More open (positive) or more closed (negative) than the default. */
  open: number;
  /** Share of the region (0..1) where solid pillars rise from floor to ceiling. */
  pillars?: number;
}

export interface CavernOptions {
  /** The unbreakable floor and ceiling, and the level of the magma sea. */
  floor: number;
  ceiling: number;
  sea: number;
  bed: string;
  fluid: string;
  shape: NoiseParams;
  regionNoise: NoiseParams;
  pillarNoise: NoiseParams;
  threshold: number;
  regions: CavernRegion[];
  /** Ore veins: block, the rocks it may replace, and the chance per rock cell. */
  ores: { block: string; in: string[]; chance: number }[];
  light: string;
}

const LATTICE = 4;

interface Region {
  biome: BiomeDef;
  base: number;
  top: number;
  filler: number;
  fillerDepth: number;
  plants: { state: number; chance: number }[];
  ceilingLight: number;
  open: number;
  pillars: number;
}

export class CavernGenerator {
  private readonly blocks: BlockRegistry;
  private readonly dim: DimensionInfo;
  private readonly o: CavernOptions;
  private readonly seed: number;
  private readonly shape: FractalNoise;
  private readonly regionNoise: FractalNoise;
  private readonly pillarNoise: FractalNoise;
  private readonly regions: Region[];
  private readonly sBed: number;
  private readonly sFluid: number;
  private readonly sLight: number;
  private readonly ores: { state: number; hosts: Set<number>; chance: number }[];
  readonly structures: StructureLayer | null;

  constructor(seed: WorldSeed, blocks: BlockRegistry, biomes: BiomeRegistry, dim: DimensionInfo, options: unknown, structures?: StructuresConfig) {
    const o = options as CavernOptions;
    const bad = (what: string): GameError => new GameError(`Cavern generator for "${dim.id}": ${what}`, { subsystem: 'generation', code: 'gen.bad_options', severity: 'fatal' });
    if (!o || !(o.floor < o.sea && o.sea < o.ceiling)) throw bad('needs floor < sea < ceiling');
    if (o.floor < dim.minY || o.ceiling > dim.minY + dim.sectionCount * 16 - 1) throw bad('floor and ceiling must lie inside the world height');
    if (!Array.isArray(o.regions) || o.regions.length === 0) throw bad('needs at least one region');
    const state = (id: string): number => {
      try {
        return blocks.stateOf(id);
      } catch {
        throw bad(`unknown block "${id}"`);
      }
    };
    this.blocks = blocks;
    this.dim = dim;
    this.o = o;
    this.seed = streamSeed(seed, `caverns/${dim.id}`);
    this.shape = new FractalNoise(streamSeed(seed, `caverns/${dim.id}/shape`), o.shape);
    this.regionNoise = new FractalNoise(streamSeed(seed, `caverns/${dim.id}/regions`), o.regionNoise);
    this.pillarNoise = new FractalNoise(streamSeed(seed, `caverns/${dim.id}/pillars`), o.pillarNoise);
    this.regions = o.regions.map((r) => {
      if (!biomes.defs.has(r.biome)) throw bad(`unknown biome "${r.biome}"`);
      return {
        biome: biomes.defs.require(r.biome),
        base: state(r.base),
        top: state(r.top),
        filler: state(r.filler),
        fillerDepth: clamp(r.fillerDepth, 0, 8),
        plants: (r.plants ?? []).map(([id, chance]) => ({ state: state(id), chance })),
        ceilingLight: r.ceilingLight ?? 0,
        open: r.open ?? 0,
        pillars: clamp(r.pillars ?? 0, 0, 1),
      };
    });
    this.sBed = state(o.bed);
    this.sFluid = state(o.fluid);
    this.sLight = state(o.light);
    this.ores = (o.ores ?? []).map((v) => ({ state: state(v.block), hosts: new Set(v.in.map(state)), chance: v.chance }));
    const probe: TerrainProbe = { surfaceYAt: (x, z) => this.surfaceYAt(x, z), biomeAt: (x, z) => this.region(x, z).biome, seaLevel: o.sea };
    this.structures = structures && structures.sets.length > 0 ? new StructureLayer(structures, blocks, probe, streamSeed(seed, `structures/${dim.id}`)) : null;
  }

  /** The region a column belongs to. */
  region(x: number, z: number): Region {
    const n = this.regionNoise.sample2(x, z) * 1.6;
    const i = Math.floor(clamp((n + 1) / 2, 0, 0.9999) * this.regions.length);
    return this.regions[i]!;
  }

  biomeAt(x: number, z: number): BiomeDef {
    return this.region(x, z).biome;
  }

  /** Solid where positive. */
  density(x: number, y: number, z: number, r: Region = this.region(x, z)): number {
    const { floor, ceiling } = this.o;
    if (y <= floor || y >= ceiling) return 1;
    const t = (y - floor) / (ceiling - floor);
    // Solid ground towards the floor and a roof towards the ceiling.
    const edge = Math.max(0, 0.3 - t) * 3.2 + Math.max(0, t - 0.8) * 4;
    let d = this.shape.sample3(x, y, z) + edge - this.o.threshold - r.open;
    if (r.pillars > 0 && this.pillarNoise.sample2(x, z) > 1 - r.pillars * 2) d += 1;
    return d;
  }

  generateChunk(cx: number, cz: number): Chunk {
    const { minY, sectionCount } = this.dim;
    const height = sectionCount * 16;
    const baseX = cx * 16;
    const baseZ = cz * 16;
    const air = this.blocks.airState;
    const { floor, ceiling, sea } = this.o;
    const buf = new Uint16Array(CHUNK_AREA * height).fill(air);
    const colRegion: Region[] = new Array(CHUNK_AREA);
    for (let lz = 0; lz < 16; lz++) for (let lx = 0; lx < 16; lx++) colRegion[(lz << 4) | lx] = this.region(baseX + lx, baseZ + lz);

    // Rock from the density lattice, between the floor and the ceiling.
    const j0 = Math.floor((floor - minY) / LATTICE);
    const j1 = Math.ceil((ceiling - minY) / LATTICE);
    const ny = j1 - j0 + 1;
    const lattice = new Float32Array(25 * ny);
    for (let iz = 0; iz <= 4; iz++) {
      for (let ix = 0; ix <= 4; ix++) {
        const r = this.region(baseX + ix * LATTICE, baseZ + iz * LATTICE);
        for (let j = 0; j < ny; j++) lattice[(iz * 5 + ix) * ny + j] = this.density(baseX + ix * LATTICE, minY + (j0 + j) * LATTICE, baseZ + iz * LATTICE, r);
      }
    }
    for (let j = 0; j < ny - 1; j++) {
      for (let iz = 0; iz < 4; iz++) {
        for (let ix = 0; ix < 4; ix++) {
          const at = (dx: number, dz: number, dj: number): number => lattice[((iz + dz) * 5 + ix + dx) * ny + j + dj]!;
          const d000 = at(0, 0, 0), d100 = at(1, 0, 0), d010 = at(0, 1, 0), d110 = at(1, 1, 0);
          const d001 = at(0, 0, 1), d101 = at(1, 0, 1), d011 = at(0, 1, 1), d111 = at(1, 1, 1);
          for (let dy = 0; dy < LATTICE; dy++) {
            const y = minY + (j0 + j) * LATTICE + dy;
            if (y <= floor || y >= ceiling) continue;
            const fy = dy / LATTICE;
            const e00 = d000 + (d001 - d000) * fy, e10 = d100 + (d101 - d100) * fy;
            const e01 = d010 + (d011 - d010) * fy, e11 = d110 + (d111 - d110) * fy;
            const row = (y - minY) << 8;
            for (let dz = 0; dz < LATTICE; dz++) {
              const fz = dz / LATTICE;
              const a = e00 + (e01 - e00) * fz, b = e10 + (e11 - e10) * fz;
              for (let dx = 0; dx < LATTICE; dx++) {
                const col = ((iz * LATTICE + dz) << 4) | (ix * LATTICE + dx);
                const i = row | col;
                if (a + (b - a) * (dx / LATTICE) > 0) buf[i] = colRegion[col]!.base;
                else if (y <= sea) buf[i] = this.sFluid;
              }
            }
          }
        }
      }
    }

    // The unbreakable floor and ceiling, a few blocks thick and ragged where they meet the rock.
    for (let lz = 0; lz < 16; lz++) {
      for (let lx = 0; lx < 16; lx++) {
        const col = (lz << 4) | lx;
        const x = baseX + lx, z = baseZ + lz;
        for (let y = floor - 1; y <= floor + 3; y++) {
          if (y < minY) continue;
          if (y <= floor || hashToFloat(hash3(this.seed, x, y, z)) < (floor + 4 - y) * 0.22) buf[((y - minY) << 8) | col] = this.sBed;
        }
        for (let y = ceiling - 3; y <= ceiling + 1; y++) {
          if (y >= minY + height) continue;
          if (y >= ceiling || hashToFloat(hash3(this.seed ^ 0x5bd1e995, x, y, z)) < (y - ceiling + 4) * 0.22) buf[((y - minY) << 8) | col] = this.sBed;
        }
      }
    }

    // Floors (top over filler), plants, hanging lights and ores.
    for (let lz = 0; lz < 16; lz++) {
      for (let lx = 0; lx < 16; lx++) {
        const col = (lz << 4) | lx;
        const r = colRegion[col]!;
        const x = baseX + lx, z = baseZ + lz;
        let run = -1;
        for (let y = ceiling - 1; y > floor; y--) {
          const i = ((y - minY) << 8) | col;
          const s = buf[i]!;
          if (s !== r.base) {
            run = -1;
            continue;
          }
          const above = buf[i + 256]!;
          const below = buf[i - 256]!;
          run = above === air || above === this.sFluid ? 0 : run < 0 ? -1 : run + 1;
          if (run === 0 && above === air) {
            buf[i] = r.top;
            const h = hashToFloat(hash3(this.seed, x, y + 1, z));
            let acc = 0;
            for (const p of r.plants) {
              acc += p.chance;
              if (h < acc) {
                buf[i + 256] = p.state;
                break;
              }
            }
          } else if (run > 0 && run <= r.fillerDepth) buf[i] = r.filler;
          else if (below === air && y > sea + 8 && hashToFloat(hash3(this.seed ^ 0x27d4eb2d, x, y, z)) < r.ceilingLight) buf[i] = this.sLight;
          else {
            for (const ore of this.ores) {
              if (ore.hosts.has(buf[i]!) && hashToFloat(hash3(this.seed ^ 0x165667b1, x, y, z)) < ore.chance) {
                buf[i] = ore.state;
                break;
              }
            }
          }
        }
      }
    }

    const extras = { blockEntities: new Map<number, BlockEntityRecord>(), entities: [] as EntityRecord[] };
    if (this.structures) this.structures.apply(buf, cx, cz, minY, height, this.structures.placementsFor(cx, cz), (x, z) => this.biomeAt(x, z), extras);

    const chunk = new Chunk(cx, cz, minY, sectionCount, air);
    chunk.blockEntities = extras.blockEntities;
    chunk.savedEntities = extras.entities;
    for (let sy = 0; sy < sectionCount; sy++) chunk.sections[sy]!.blocks.pack(buf.subarray(sy * SECTION_VOLUME, (sy + 1) * SECTION_VOLUME));
    for (let i = 0; i < CHUNK_AREA; i++) chunk.biomes[i] = colRegion[i]!.biome.index;
    chunk.recomputeDerived(this.blocks);
    chunk.status = ChunkStatus.Generated;
    chunk.needsSave = true;
    return chunk;
  }

  /**
   * The lowest floor above the magma sea with room to stand (and build) over it, for structures
   * and arrival searches; the sea level when a column has none.
   */
  surfaceYAt(x: number, z: number): number {
    const r = this.region(x, z);
    const { sea, ceiling } = this.o;
    for (let y = sea + 1; y < ceiling - 8; y++) {
      if (this.density(x, y, z, r) <= 0) continue;
      let clear = true;
      for (let k = 1; k <= 6 && clear; k++) if (this.density(x, y + k, z, r) > 0) clear = false;
      if (clear) return y;
    }
    return sea;
  }

  clearCaches(): void {}
}
