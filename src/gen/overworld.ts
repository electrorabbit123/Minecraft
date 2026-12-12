/**
 * Overworld terrain generator.
 *
 * Stages (each with its own named random stream, so changing one never shifts another):
 *   1. climate      - continentalness, erosion, weirdness, temperature, humidity per column
 *   2. density      - 3D density on a coarse lattice (terrain shape, then caves carved into it)
 *   3. fill         - stone / air from interpolated density, then seas and aquifers
 *   4. surface      - biome surface materials on the first exposed layer of each column
 *   5. ores         - clustered veins from the distribution table
 *   6. vegetation   - trees (deterministic cross-chunk candidates), plants, cave growth
 *   7. structures   - templates placed on a region grid (see structures.ts)
 *
 * A chunk is a pure function of (seed, config, cx, cz): no stage reads neighbouring chunk data,
 * so chunks can be generated in any order on any thread and always agree at their borders.
 */
import { CHUNK_AREA, SECTION_VOLUME } from '../core/coords.ts';
import { GameError } from '../core/errors.ts';
import { clamp, invLerp, lerp, smoothstep } from '../core/math.ts';
import { Curve, FractalNoise, type NoiseParams } from '../core/noise.ts';
import { Random, hash2, hash3, hashString, hashToFloat, mix32, streamSeed, type WorldSeed } from '../core/rng.ts';
import type { BlockRegistry } from '../blocks/registry.ts';
import { Chunk, ChunkStatus, type BlockEntityRecord, type EntityRecord } from '../world/chunk.ts';
import { StructureLayer, type StructuresConfig } from './structures.ts';
import { installVillages } from './village.ts';
import type { DimensionInfo } from '../world/world.ts';
import type { BiomeDef, BiomeFeature, BiomeRegistry } from './biomes.ts';

/** Bump whenever generated terrain changes for an existing seed. Stored in world metadata. */
/** 2: structures (ruins, watchtowers, wells, buried caches). 3: villages. */
export const GENERATION_VERSION = 4;

type CurvePoints = [number, number][];

export interface OreConfig {
  id: string;
  block: string;
  hostTags: string[];
  minY: number;
  maxY: number;
  peakY: number;
  veinsPerChunk: number;
  veinSize: number;
  spread: string;
  maxExposure: number;
  rarity?: number;
  biomes?: string[];
}

export interface TreeConfig {
  log: string;
  leaves: string;
  shape: string;
  trunk: [number, number];
  radius: number;
}

export interface OverworldConfig {
  generationVersion: number;
  seaLevel: number;
  noises: Record<string, NoiseParams>;
  curves: { continentHeight: CurvePoints; erosionFlatten: CurvePoints; ridgeAmplitude: CurvePoints; roughness: CurvePoints };
  terrain: { detailAmplitude: number; landStart: number; riverWidth: number; riverDepth: number; unusualThreshold: number; unusualRoughness: number };
  caves: {
    cheeseThreshold: number;
    cheeseDeepBonus: number;
    tunnelRadius: number;
    surfaceProtection: number;
    entranceThreshold: number;
    entranceMinHeightAboveSea: number;
    minY: number;
  };
  aquifer: { cellSize: number; wetChance: number; minLevel: number; maxLevel: number; barrierWidth: number; magmaLevel: number };
  layers: { slateLevel: number; slateBlend: number; worldstoneLayers: number };
  blocks: Record<string, string>;
  vegetation: { treeCellSize: number; treeMargin: number };
  trees: Record<string, TreeConfig>;
  ores: OreConfig[];
}

/** Everything the debug tools show for one column. */
export interface ColumnDebug {
  temperature: number;
  humidity: number;
  continentalness: number;
  erosion: number;
  weirdness: number;
  peaksValleys: number;
  targetHeight: number;
  roughness: number;
  caveEntrance: number;
  river: number;
  biome: string;
}

const LATTICE = 4;
const KEY_BIAS = 1 << 22;
const KEY_SPAN = 1 << 23;
const NOISE_GAIN = 1.6;

// Column sample layout.
const S_T = 0, S_H = 1, S_C = 2, S_E = 3, S_W = 4, S_HEIGHT = 5, S_ROUGH = 6, S_ENTRANCE = 7, S_RIVER = 8, S_SIZE = 9;

interface ResolvedOre {
  cfg: OreConfig;
  state: number;
  host: Uint8Array;
  seed: number;
  biomes: Set<number> | null;
}

interface ResolvedTree {
  log: number;
  leaves: number;
  shape: string;
  trunkMin: number;
  trunkMax: number;
  radius: number;
}

export class OverworldGenerator {
  readonly cfg: OverworldConfig;
  private readonly blocks: BlockRegistry;
  private readonly biomes: BiomeRegistry;
  private readonly minY: number;
  private readonly height: number;
  private readonly maxY: number;
  private readonly sea: number;
  private readonly ny: number;

  private readonly nCont: FractalNoise;
  private readonly nErosion: FractalNoise;
  private readonly nWeird: FractalNoise;
  private readonly nTemp: FractalNoise;
  private readonly nHumid: FractalNoise;
  private readonly nRiver: FractalNoise;
  private readonly nDetail: FractalNoise;
  private readonly nUnusual: FractalNoise;
  private readonly nRough: FractalNoise;
  private readonly nCheese: FractalNoise;
  private readonly nTunnelA: FractalNoise;
  private readonly nTunnelB: FractalNoise;
  private readonly nEntrance: FractalNoise;
  private readonly nCaveBiome: FractalNoise;

  private readonly cContinent: Curve;
  private readonly cFlatten: Curve;
  private readonly cRidge: Curve;
  private readonly cRough: Curve;

  private readonly seedBiomeJitter: number;
  private readonly seedLayers: number;
  private readonly seedAquifer: number;
  private readonly seedSurface: number;
  private readonly seedTrees: number;
  private readonly seedPlants: number;
  private readonly seedCaveGrowth: number;

  private readonly sStone: number;
  private readonly sDeep: number;
  private readonly sFloor: number;
  private readonly sWater: number;
  private readonly sIce: number;
  private readonly sMagma: number;
  private readonly sBeach: number;
  private readonly sSnow: number;
  private readonly sTreeSoil: number;
  private readonly sGrass: number;
  private readonly sDirt: number;
  private readonly air: number;

  private readonly ores: ResolvedOre[];
  private readonly trees = new Map<string, ResolvedTree>();
  private readonly riverBiome: BiomeDef | undefined;
  private readonly caveBiomeDefault: BiomeDef | undefined;
  private readonly caveBiomeLumen: BiomeDef | undefined;
  private readonly isSoil: Uint8Array;
  private readonly isBaseStone: Uint8Array;
  private readonly isLeafOrPlant: Uint8Array;

  private readonly latticeCache = new Map<number, Float32Array>();
  private readonly sample = new Float64Array(S_SIZE);

  /** Structures placed in stage 7 (absent when the content has none). */
  readonly structures: StructureLayer | null;

  constructor(seed: WorldSeed, blocks: BlockRegistry, biomes: BiomeRegistry, cfg: OverworldConfig, dim: DimensionInfo, structures?: StructuresConfig) {
    this.cfg = cfg;
    this.blocks = blocks;
    this.biomes = biomes;
    this.minY = dim.minY;
    this.height = dim.sectionCount * 16;
    this.maxY = this.minY + this.height - 1;
    this.sea = cfg.seaLevel;
    this.ny = this.height / LATTICE + 1;

    const noise = (name: string): FractalNoise => {
      const p = cfg.noises[name];
      if (!p) {
        throw new GameError(`World generation config is missing noise "${name}"`, {
          subsystem: 'generation',
          code: 'gen.missing_noise',
          severity: 'fatal',
          recovery: 'Add the noise definition to data/worldgen/overworld.json.',
        });
      }
      return new FractalNoise(streamSeed(seed, `noise/${name}`), p);
    };
    this.nCont = noise('continentalness');
    this.nErosion = noise('erosion');
    this.nWeird = noise('weirdness');
    this.nTemp = noise('temperature');
    this.nHumid = noise('humidity');
    this.nRiver = noise('river');
    this.nDetail = noise('detail');
    this.nUnusual = noise('unusual');
    this.nRough = noise('roughness3d');
    this.nCheese = noise('caveCheese');
    this.nTunnelA = noise('caveTunnelA');
    this.nTunnelB = noise('caveTunnelB');
    this.nEntrance = noise('caveEntrance');
    this.nCaveBiome = noise('caveBiome');

    this.cContinent = new Curve(cfg.curves.continentHeight);
    this.cFlatten = new Curve(cfg.curves.erosionFlatten);
    this.cRidge = new Curve(cfg.curves.ridgeAmplitude);
    this.cRough = new Curve(cfg.curves.roughness);

    this.seedBiomeJitter = streamSeed(seed, 'biome/jitter');
    this.seedLayers = streamSeed(seed, 'terrain/layers');
    this.seedAquifer = streamSeed(seed, 'terrain/aquifer');
    this.seedSurface = streamSeed(seed, 'terrain/surface');
    this.seedTrees = streamSeed(seed, 'vegetation/trees');
    const probe = { surfaceYAt: (x: number, z: number) => this.surfaceYAt(x, z), biomeAt: (x: number, z: number) => this.biomeAt(x, z), seaLevel: dim.seaLevel };
    this.structures = structures && structures.sets.length > 0 ? new StructureLayer(structures, blocks, probe, streamSeed(seed, 'structures')) : null;
    if (this.structures) installVillages(this.structures, probe);
    this.seedPlants = streamSeed(seed, 'vegetation/plants');
    this.seedCaveGrowth = streamSeed(seed, 'vegetation/caves');
    const oreSeed = streamSeed(seed, 'ores');

    const st = (key: string): number => {
      const id = cfg.blocks[key];
      if (!id || !blocks.defs.has(id)) {
        throw new GameError(`World generation config references unknown block "${id}" for "${key}"`, {
          subsystem: 'generation',
          code: 'gen.unknown_block',
          severity: 'fatal',
        });
      }
      return blocks.stateOf(id);
    };
    this.sStone = st('stone');
    this.sDeep = st('deepStone');
    this.sFloor = st('floor');
    this.sWater = st('water');
    this.sIce = st('ice');
    this.sMagma = st('magma');
    this.sBeach = st('beach');
    this.sSnow = st('snow');
    this.sTreeSoil = st('treeSoil');
    this.sGrass = blocks.stateOf('lw:grass_block');
    this.sDirt = blocks.stateOf('lw:dirt');
    this.air = blocks.airState;

    const tagMask = (tags: string[]): Uint8Array => {
      const m = new Uint8Array(blocks.stateCount);
      for (let s = 0; s < blocks.stateCount; s++) m[s] = tags.some((t) => blocks.hasTag(s, t)) ? 1 : 0;
      return m;
    };
    this.isSoil = tagMask(['soil']);
    this.isBaseStone = tagMask(['base_stone']);
    this.isLeafOrPlant = tagMask(['leaves', 'plant']);

    this.ores = cfg.ores.map((o) => {
      if (!blocks.defs.has(o.block)) {
        throw new GameError(`Ore "${o.id}" references unknown block "${o.block}"`, { subsystem: 'generation', code: 'gen.unknown_block', severity: 'fatal' });
      }
      if (!(o.minY <= o.peakY && o.peakY <= o.maxY)) {
        throw new GameError(`Ore "${o.id}" needs minY <= peakY <= maxY`, { subsystem: 'generation', code: 'gen.bad_ore', severity: 'fatal' });
      }
      const biomeSet = o.biomes ? new Set(o.biomes.map((b) => biomes.defs.require(b).index)) : null;
      return { cfg: o, state: blocks.stateOf(o.block), host: tagMask(o.hostTags), seed: mix32(oreSeed ^ hashString(o.id)), biomes: biomeSet };
    });
    for (const [name, t] of Object.entries(cfg.trees)) {
      this.trees.set(name, {
        log: blocks.stateOf(t.log),
        leaves: blocks.stateOf(t.leaves),
        shape: t.shape,
        trunkMin: t.trunk[0],
        trunkMax: t.trunk[1],
        radius: t.radius,
      });
    }
    for (const b of biomes.defs.values()) {
      for (const f of b.features) {
        if (f.type === 'tree' && !this.trees.has(f.species)) {
          throw new GameError(`Biome "${b.id}" uses unknown tree species "${f.species}"`, { subsystem: 'generation', code: 'gen.unknown_tree', severity: 'fatal' });
        }
      }
    }
    this.riverBiome = biomes.defs.get('lw:silverbrook');
    this.caveBiomeDefault = biomes.defs.get('lw:gloomhollow');
    this.caveBiomeLumen = biomes.defs.get('lw:lumen_hollow');
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Stage 1: climate and target height                                                        */
  /* ---------------------------------------------------------------------------------------- */

  /** Samples climate, target surface height and terrain parameters for one column. */
  private sampleColumn(x: number, z: number, out: Float64Array): void {
    const t = this.cfg.terrain;
    const c = clamp(this.nCont.sample2(x, z) * NOISE_GAIN, -1, 1);
    const e = clamp(this.nErosion.sample2(x, z) * NOISE_GAIN, -1, 1);
    const w = clamp(this.nWeird.sample2(x, z) * NOISE_GAIN, -1, 1);
    out[S_T] = clamp(this.nTemp.sample2(x, z) * NOISE_GAIN * 1.15, -1, 1);
    out[S_H] = clamp(this.nHumid.sample2(x, z) * NOISE_GAIN * 1.15, -1, 1);
    out[S_C] = c;
    out[S_E] = e;
    out[S_W] = w;

    // Peaks-and-valleys: folds weirdness so both signs produce ridges with valleys between.
    const pv = 1 - Math.abs(3 * Math.abs(w) - 2);
    const land = smoothstep(invLerp(t.landStart, t.landStart + 0.16, c));
    const inland = smoothstep(invLerp(-0.02, 0.32, c));
    const base = this.cContinent.eval(c);
    let h = this.sea + (base > 0 ? base * this.cFlatten.eval(e) : base);
    h += this.cRidge.eval(e) * ((pv + 1) * 0.5) * land * inland;
    h += this.nDetail.sample2(x, z) * t.detailAmplitude * (0.35 + 0.65 * land);

    // Rivers: a thin band around the zero line of the river noise, carved down to below sea level.
    const r = Math.abs(this.nRiver.sample2(x, z));
    let river = 0;
    if (land > 0 && r < t.riverWidth) {
      const strength = smoothstep(1 - r / t.riverWidth) * land * invLerp(this.sea + 70, this.sea + 24, h);
      h = lerp(h, this.sea - t.riverDepth, strength);
      river = strength;
    }

    const unusual = smoothstep(invLerp(t.unusualThreshold, t.unusualThreshold + 0.18, this.nUnusual.sample2(x, z) * NOISE_GAIN)) * inland;
    out[S_HEIGHT] = h;
    out[S_ROUGH] = (this.cRough.eval(e) * (0.35 + 0.65 * land) + unusual * t.unusualRoughness) * (1 - 0.8 * river);
    const cv = this.cfg.caves;
    out[S_ENTRANCE] =
      h >= this.sea + cv.entranceMinHeightAboveSea
        ? smoothstep(invLerp(cv.entranceThreshold, cv.entranceThreshold + 0.2, this.nEntrance.sample2(x, z) * NOISE_GAIN))
        : 0;
    out[S_RIVER] = river;
  }

  /** Biome for a column. Sampling is jittered by a couple of blocks so borders dither instead of forming a hard line. */
  private biomeAt(x: number, z: number): BiomeDef {
    const h = hash2(this.seedBiomeJitter, x, z);
    const jx = ((h & 7) - 3.5) * 0.9;
    const jz = (((h >> 3) & 7) - 3.5) * 0.9;
    const s = this.sample;
    this.sampleColumn(x + jx, z + jz, s);
    if (this.riverBiome && s[S_RIVER]! > 0.55 && s[S_HEIGHT]! <= this.sea + 1 && s[S_C]! > this.cfg.terrain.landStart) return this.riverBiome;
    return this.biomes.select(s);
  }

  /** Top block for a dry column whose surface is at height y. Shared by the surface stage and tree placement. */
  private surfaceTop(biome: BiomeDef, y: number): number {
    if (y <= this.sea + 1 && biome.category !== 'wet' && biome.category !== 'frozen') return this.sBeach;
    if (y >= biome.snowAbove) return this.sSnow;
    if (y <= biome.grassBelow) return this.sGrass;
    return biome.top;
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Stage 2: density lattice                                                                  */
  /* ---------------------------------------------------------------------------------------- */

  /**
   * Density for one lattice column (every 4 blocks in X/Z, every 4 blocks in Y).
   * Positive = solid. Cached because adjacent chunks share their edge columns and tree placement
   * looks slightly beyond the chunk being generated.
   */
  private latticeColumn(gx: number, gz: number): Float32Array {
    const key = (gx + KEY_BIAS) * KEY_SPAN + (gz + KEY_BIAS);
    const cached = this.latticeCache.get(key);
    if (cached) return cached;

    const x = gx * LATTICE;
    const z = gz * LATTICE;
    const s = new Float64Array(S_SIZE);
    this.sampleColumn(x, z, s);
    const h = s[S_HEIGHT]!;
    const rough = s[S_ROUGH]!;
    const entrance = s[S_ENTRANCE]!;
    const cv = this.cfg.caves;
    const out = new Float32Array(this.ny);
    for (let j = 0; j < this.ny; j++) {
      const y = this.minY + j * LATTICE;
      let d = h - y;
      // Far above or below the surface the 3D term cannot change the sign: skip the noise.
      if (d > -rough - 2 && d < rough + 2) d += this.nRough.sample3(x, y, z) * rough;
      if (d > 0 && y >= cv.minY) {
        const depth = h - y;
        const protection = cv.surfaceProtection - depth;
        if (!(protection > 0 && entrance < 0.01)) {
          const deep = invLerp(this.sea, this.minY, y);
          const cheese = (cv.cheeseThreshold - cv.cheeseDeepBonus * deep - this.nCheese.sample3(x, y, z)) * 40;
          const a = this.nTunnelA.sample3(x, y, z);
          const b = this.nTunnelB.sample3(x, y, z);
          const tunnel = (Math.sqrt(a * a + b * b) - cv.tunnelRadius) * 60;
          let cave = cheese < tunnel ? cheese : tunnel;
          // Near the surface caves only break through where the entrance field allows it.
          if (protection > 0) cave += protection * 1.5 * (1 - entrance);
          if (cave < d) d = cave;
        }
      }
      out[j] = d;
    }
    if (this.latticeCache.size > 8000) this.latticeCache.clear();
    this.latticeCache.set(key, out);
    return out;
  }

  /** Interpolated density at an arbitrary block position (same maths as the fill stage). */
  private densityAt(x: number, y: number, z: number): number {
    const gx = Math.floor(x / LATTICE);
    const gz = Math.floor(z / LATTICE);
    const fx = (x - gx * LATTICE) / LATTICE;
    const fz = (z - gz * LATTICE) / LATTICE;
    const j = Math.floor((y - this.minY) / LATTICE);
    if (j < 0) return 1;
    if (j >= this.ny - 1) return -1;
    const fy = (y - this.minY - j * LATTICE) / LATTICE;
    const c00 = this.latticeColumn(gx, gz);
    const c10 = this.latticeColumn(gx + 1, gz);
    const c01 = this.latticeColumn(gx, gz + 1);
    const c11 = this.latticeColumn(gx + 1, gz + 1);
    const lo = lerp(lerp(c00[j]!, c10[j]!, fx), lerp(c01[j]!, c11[j]!, fx), fz);
    const hi = lerp(lerp(c00[j + 1]!, c10[j + 1]!, fx), lerp(c01[j + 1]!, c11[j + 1]!, fx), fz);
    return lerp(lo, hi, fy);
  }

  /** Y of the highest solid block in a column anywhere in the world, or minY-1 if the column is empty. */
  surfaceYAt(x: number, z: number): number {
    const s = this.sample;
    this.sampleColumn(x, z, s);
    let y = Math.min(this.maxY, Math.ceil(s[S_HEIGHT]! + s[S_ROUGH]! + 6));
    for (; y >= this.minY; y--) if (this.densityAt(x, y, z) > 0) return y;
    return this.minY - 1;
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Chunk generation                                                                          */
  /* ---------------------------------------------------------------------------------------- */

  generateChunk(cx: number, cz: number): Chunk {
    const { minY, height, air } = this;
    const baseX = cx * 16;
    const baseZ = cz * 16;
    const buf = new Uint16Array(CHUNK_AREA * height);
    const colBiome: BiomeDef[] = new Array<BiomeDef>(CHUNK_AREA);
    const colHeight = new Float32Array(CHUNK_AREA);
    const s = this.sample;

    for (let lz = 0; lz < 16; lz++) {
      for (let lx = 0; lx < 16; lx++) {
        const col = (lz << 4) | lx;
        this.sampleColumn(baseX + lx, baseZ + lz, s);
        colHeight[col] = s[S_HEIGHT]!;
        colBiome[col] = this.biomeAt(baseX + lx, baseZ + lz);
      }
    }

    this.fillTerrain(buf, baseX, baseZ);
    this.fillFluids(buf, baseX, baseZ, colHeight);
    const surfaceY = this.applySurface(buf, baseX, baseZ, colBiome);
    this.placeOres(buf, cx, cz, colBiome);
    this.placeTrees(buf, baseX, baseZ);
    this.placePlants(buf, baseX, baseZ, colBiome, surfaceY);
    const extras = { blockEntities: new Map<number, BlockEntityRecord>(), entities: [] as EntityRecord[] };
    if (this.structures) this.structures.apply(buf, cx, cz, minY, height, this.structures.placementsFor(cx, cz), (x, z) => this.biomeAt(x, z), extras);

    const chunk = new Chunk(cx, cz, minY, height / 16, air);
    chunk.blockEntities = extras.blockEntities;
    chunk.savedEntities = extras.entities;
    for (let sy = 0; sy < chunk.sectionCount; sy++) {
      chunk.sections[sy]!.blocks.pack(buf.subarray(sy * SECTION_VOLUME, (sy + 1) * SECTION_VOLUME));
    }
    for (let i = 0; i < CHUNK_AREA; i++) chunk.biomes[i] = colBiome[i]!.index;
    chunk.recomputeDerived(this.blocks);
    chunk.status = ChunkStatus.Generated;
    chunk.needsSave = true;
    return chunk;
  }

  /** Stage 3a: stone and air from trilinear interpolation of the density lattice. */
  private fillTerrain(buf: Uint16Array, baseX: number, baseZ: number): void {
    const { minY, sStone, sDeep, sFloor } = this;
    const layers = this.cfg.layers;
    const g0x = baseX / LATTICE;
    const g0z = baseZ / LATTICE;
    const cols: Float32Array[] = [];
    for (let iz = 0; iz <= 4; iz++) for (let ix = 0; ix <= 4; ix++) cols.push(this.latticeColumn(g0x + ix, g0z + iz));

    for (let iz = 0; iz < 4; iz++) {
      for (let ix = 0; ix < 4; ix++) {
        const c00 = cols[iz * 5 + ix]!;
        const c10 = cols[iz * 5 + ix + 1]!;
        const c01 = cols[(iz + 1) * 5 + ix]!;
        const c11 = cols[(iz + 1) * 5 + ix + 1]!;
        for (let j = 0; j < this.ny - 1; j++) {
          const d000 = c00[j]!, d100 = c10[j]!, d010 = c01[j]!, d110 = c11[j]!;
          const d001 = c00[j + 1]!, d101 = c10[j + 1]!, d011 = c01[j + 1]!, d111 = c11[j + 1]!;
          const allSolid = d000 > 0 && d100 > 0 && d010 > 0 && d110 > 0 && d001 > 0 && d101 > 0 && d011 > 0 && d111 > 0;
          const allAir = d000 <= 0 && d100 <= 0 && d010 <= 0 && d110 <= 0 && d001 <= 0 && d101 <= 0 && d011 <= 0 && d111 <= 0;
          if (allAir) continue;
          for (let dy = 0; dy < LATTICE; dy++) {
            const fy = dy / LATTICE;
            const y = minY + j * LATTICE + dy;
            const rowBase = (j * LATTICE + dy) << 8;
            const e00 = d000 + (d001 - d000) * fy;
            const e10 = d100 + (d101 - d100) * fy;
            const e01 = d010 + (d011 - d010) * fy;
            const e11 = d110 + (d111 - d110) * fy;
            for (let dz = 0; dz < LATTICE; dz++) {
              const fz = dz / LATTICE;
              const f0 = e00 + (e01 - e00) * fz;
              const f1 = e10 + (e11 - e10) * fz;
              const lz = iz * LATTICE + dz;
              for (let dx = 0; dx < LATTICE; dx++) {
                if (!allSolid && f0 + (f1 - f0) * (dx / LATTICE) <= 0) continue;
                const lx = ix * LATTICE + dx;
                // Dithered transition from stone to the deep rock layer.
                const blend = (hash3(this.seedLayers, baseX + lx, y, baseZ + lz) % (layers.slateBlend * 2 + 1)) - layers.slateBlend;
                buf[rowBase | (lz << 4) | lx] = y < layers.slateLevel + blend ? sDeep : sStone;
              }
            }
          }
        }
      }
    }

    // Unbreakable floor with a ragged top.
    for (let col = 0; col < CHUNK_AREA; col++) {
      const lx = col & 15;
      const lz = col >> 4;
      const extra = hash2(this.seedLayers, baseX + lx, baseZ + lz) % layers.worldstoneLayers;
      for (let dy = 0; dy <= extra; dy++) buf[(dy << 8) | col] = sFloor;
    }
  }

  /** Stage 3b: sea water in open terrain, aquifers and magma in caves. */
  private fillFluids(buf: Uint16Array, baseX: number, baseZ: number, colHeight: Float32Array): void {
    const { minY, sea, air, sWater, sMagma, sStone, sDeep } = this;
    const aq = this.cfg.aquifer;
    const layers = this.cfg.layers;
    const seaRow = sea - minY;
    for (let lz = 0; lz < 16; lz++) {
      for (let lx = 0; lx < 16; lx++) {
        const col = (lz << 4) | lx;
        const x = baseX + lx;
        const z = baseZ + lz;

        // Two nearest aquifer cells (jittered grid) decide the local water table.
        const gx = Math.floor(x / aq.cellSize);
        const gz = Math.floor(z / aq.cellSize);
        let d1 = Infinity, d2 = Infinity, level1 = -Infinity, level2 = -Infinity;
        for (let oz = -1; oz <= 1; oz++) {
          for (let ox = -1; ox <= 1; ox++) {
            const hsh = hash2(this.seedAquifer, gx + ox, gz + oz);
            const px = (gx + ox + 0.15 + 0.7 * ((hsh & 0xff) / 255)) * aq.cellSize;
            const pz = (gz + oz + 0.15 + 0.7 * (((hsh >> 8) & 0xff) / 255)) * aq.cellSize;
            const dist = Math.hypot(px - x, pz - z);
            const wet = ((hsh >> 16) & 0xff) / 255 < aq.wetChance;
            const level = wet ? Math.round(lerp(aq.minLevel, aq.maxLevel, ((hsh >>> 24) & 0xff) / 255)) : -Infinity;
            if (dist < d1) {
              d2 = d1;
              level2 = level1;
              d1 = dist;
              level1 = level;
            } else if (dist < d2) {
              d2 = dist;
              level2 = level;
            }
          }
        }
        const nearEdge = d2 - d1 < aq.barrierWidth * 2;

        let openToSky = true;
        const nominal = colHeight[col]!;
        const topRow = Math.min(this.height - 1, Math.max(seaRow, aq.maxLevel - minY));
        for (let row = this.height - 1; row >= 1; row--) {
          const i = (row << 8) | col;
          if (buf[i] !== air) {
            openToSky = false;
            continue;
          }
          if (row > topRow) continue;
          const y = minY + row;
          if (y <= aq.magmaLevel) {
            buf[i] = sMagma;
          } else if (y <= sea && (openToSky || nominal - y < 5)) {
            buf[i] = sWater;
          } else if (!openToSky) {
            const wet1 = y <= level1;
            const wet2 = y <= level2;
            if (wet1 !== wet2 && nearEdge) {
              // Wall between a flooded cave system and a dry one.
              buf[i] = y < layers.slateLevel ? sDeep : sStone;
            } else if (wet1) {
              buf[i] = sWater;
            }
          }
        }
      }
    }
  }

  /** Stage 4: biome surface materials on the first exposed layer of each column. Returns the surface Y per column. */
  private applySurface(buf: Uint16Array, baseX: number, baseZ: number, colBiome: BiomeDef[]): Int16Array {
    const { minY, sea, air, sWater } = this;
    const surfaceY = new Int16Array(CHUNK_AREA).fill(minY - 1);
    for (let col = 0; col < CHUNK_AREA; col++) {
      const biome = colBiome[col]!;
      const x = baseX + (col & 15);
      const z = baseZ + (col >> 4);
      let row = this.height - 1;
      while (row > 0 && (buf[(row << 8) | col] === air || buf[(row << 8) | col] === sWater)) row--;
      if (row <= 0) continue;
      const y = minY + row;
      surfaceY[col] = y;
      const underwater = buf[((row + 1) << 8) | col] === sWater;
      const hsh = hash2(this.seedSurface, x, z);

      if (biome.freezeWater && underwater) {
        const seaIdx = ((sea - minY) << 8) | col;
        if (buf[seaIdx] === sWater && buf[seaIdx + 256] === air) buf[seaIdx] = this.sIce;
      }

      const top = underwater ? biome.underwater : this.surfaceTop(biome, y);
      const beach = !underwater && top === this.sBeach;
      const depth = biome.fillerDepth + (hsh & 1);
      const bandOffset = (hsh >> 4) & 1;
      for (let d = 0; d <= depth + biome.underFillerDepth; d++) {
        const r = row - d;
        if (r <= 0) break;
        const i = (r << 8) | col;
        if (this.isBaseStone[buf[i]!] !== 1) break;
        if (d === 0) buf[i] = top;
        else if (underwater) {
          if (d > 2) break;
          buf[i] = biome.underwater;
        } else if (beach) {
          if (d > 3) break;
          buf[i] = this.sBeach;
        } else if (biome.bands.length > 0) {
          if (d > depth) break;
          buf[i] = biome.bands[(((minY + r + bandOffset) % biome.bands.length) + biome.bands.length) % biome.bands.length]!;
        } else if (top === this.sGrass && biome.top !== this.sGrass) {
          // Mountain foothills: grass over a thin layer of dirt.
          if (d > 2) break;
          buf[i] = this.sDirt;
        } else if (top !== biome.top) {
          // Snow caps sit directly on rock.
          break;
        } else if (d <= depth) buf[i] = biome.filler;
        else if (biome.underFiller >= 0) buf[i] = biome.underFiller;
        else break;
      }
    }
    return surfaceY;
  }

  /** Stage 5: ore veins. Veins start in this chunk or a neighbour; only cells inside this chunk are written. */
  private placeOres(buf: Uint16Array, cx: number, cz: number, colBiome: BiomeDef[]): void {
    const { minY, air } = this;
    const baseX = cx * 16;
    const baseZ = cz * 16;
    const height = this.height;
    const tryPlace = (ore: ResolvedOre, x: number, y: number, z: number, rng: Random): void => {
      const lx = x - baseX;
      const lz = z - baseZ;
      const row = y - minY;
      if (lx < 0 || lx > 15 || lz < 0 || lz > 15 || row < 1 || row >= height) return;
      const col = (lz << 4) | lx;
      const i = (row << 8) | col;
      if (ore.host[buf[i]!] !== 1) return;
      if (ore.biomes && !ore.biomes.has(colBiome[col]!.index)) return;
      if (ore.cfg.maxExposure < 1) {
        const exposed =
          (lx > 0 && buf[i - 1] === air) ||
          (lx < 15 && buf[i + 1] === air) ||
          (lz > 0 && buf[i - 16] === air) ||
          (lz < 15 && buf[i + 16] === air) ||
          buf[i - 256] === air ||
          (row < height - 1 && buf[i + 256] === air);
        // The roll is drawn unconditionally so exposure never changes the rest of the vein.
        const roll = rng.float();
        if (exposed && roll >= ore.cfg.maxExposure) return;
      }
      buf[i] = ore.state;
    };

    for (const ore of this.ores) {
      const o = ore.cfg;
      for (let scz = cz - 1; scz <= cz + 1; scz++) {
        for (let scx = cx - 1; scx <= cx + 1; scx++) {
          const rng = Random.at(ore.seed, scx, 0, scz);
          for (let v = 0; v < o.veinsPerChunk; v++) {
            // Every draw happens whether or not the vein is kept, keeping the stream aligned.
            const keep = rng.float() < (o.rarity ?? 1);
            let x = scx * 16 + rng.int(16);
            let z = scz * 16 + rng.int(16);
            const t = rng.float() - rng.float();
            let y = Math.round(t < 0 ? o.peakY + t * (o.peakY - o.minY) : o.peakY + t * (o.maxY - o.peakY));
            const veinRng = new Random(rng.nextU32());
            if (!keep) continue;
            if (o.spread === 'scatter') {
              for (let n = 0; n < o.veinSize; n++) {
                tryPlace(ore, x + veinRng.range(-3, 3), y + veinRng.range(-2, 2), z + veinRng.range(-3, 3), veinRng);
              }
            } else {
              for (let n = 0; n < o.veinSize; n++) {
                tryPlace(ore, x, y, z, veinRng);
                const step = veinRng.int(6);
                if (step === 0) x++;
                else if (step === 1) x--;
                else if (step === 2) z++;
                else if (step === 3) z--;
                else if (step === 4) y++;
                else y--;
                if (veinRng.chance(0.35)) tryPlace(ore, x + veinRng.range(-1, 1), y, z + veinRng.range(-1, 1), veinRng);
              }
            }
          }
        }
      }
    }
  }

  /** Stage 6a: trees. Every 4x4 cell of the world may hold one tree; the decision depends only on the cell. */
  private placeTrees(buf: Uint16Array, baseX: number, baseZ: number): void {
    const { minY, sea, air } = this;
    const cell = this.cfg.vegetation.treeCellSize;
    const margin = this.cfg.vegetation.treeMargin;
    const height = this.height;
    const set = (x: number, y: number, z: number, state: number, leaves: boolean): void => {
      const lx = x - baseX;
      const lz = z - baseZ;
      const row = y - minY;
      if (lx < 0 || lx > 15 || lz < 0 || lz > 15 || row < 1 || row >= height) return;
      const i = (row << 8) | (lz << 4) | lx;
      const cur = buf[i]!;
      if (leaves ? cur === air : cur === air || this.isLeafOrPlant[cur] === 1) buf[i] = state;
    };

    const g0x = Math.floor((baseX - margin) / cell);
    const g1x = Math.floor((baseX + 15 + margin) / cell);
    const g0z = Math.floor((baseZ - margin) / cell);
    const g1z = Math.floor((baseZ + 15 + margin) / cell);
    for (let gz = g0z; gz <= g1z; gz++) {
      for (let gx = g0x; gx <= g1x; gx++) {
        const hsh = hash2(this.seedTrees, gx, gz);
        const x = gx * cell + (hsh % cell);
        const z = gz * cell + ((hsh >>> 8) % cell);
        const biome = this.biomeAt(x, z);
        const roll = hashToFloat(mix32(hsh ^ 0x51ed270b));
        let feature: BiomeFeature | undefined;
        let acc = 0;
        for (const f of biome.features) {
          if (f.type !== 'tree') continue;
          acc += f.chance;
          if (roll < acc) {
            feature = f;
            break;
          }
        }
        if (!feature) continue;
        const y = this.surfaceYAt(x, z);
        if (y < sea + 1 || y > this.maxY - 16) continue;
        const ground = this.surfaceTop(biome, y);
        if (feature.onState >= 0 ? ground !== feature.onState : this.isSoil[ground] !== 1) continue;

        const tree = this.trees.get(feature.species)!;
        const rng = new Random(mix32(hsh ^ 0x2f6b1a35));
        let trunk = rng.range(tree.trunkMin, tree.trunkMax);
        let radius = tree.radius;
        if (feature.tall) {
          trunk += rng.range(4, 8);
          radius += 1;
        }
        // The block under the trunk becomes plain soil when it lies in this chunk.
        const lx = x - baseX;
        const lz = z - baseZ;
        if (lx >= 0 && lx <= 15 && lz >= 0 && lz <= 15) {
          const gi = ((y - minY) << 8) | (lz << 4) | lx;
          if (this.isSoil[buf[gi]!] === 1) buf[gi] = this.sTreeSoil;
        }
        for (let dy = 1; dy <= trunk; dy++) set(x, y + dy, z, tree.log, false);
        const topY = y + trunk;

        if (tree.shape === 'cone') {
          const first = y + 2 + rng.int(2);
          for (let ly = first; ly <= topY + 1; ly++) {
            const fromTop = topY + 1 - ly;
            let r = Math.min(radius, Math.floor(fromTop * 0.5) + (fromTop % 2));
            if (fromTop === 0) r = 0;
            for (let dz = -r; dz <= r; dz++) {
              for (let dx = -r; dx <= r; dx++) {
                if (r > 0 && Math.abs(dx) === r && Math.abs(dz) === r) continue;
                set(x + dx, ly, z + dz, tree.leaves, true);
              }
            }
          }
          set(x, topY + 2, z, tree.leaves, true);
        } else {
          const slim = tree.shape === 'tall';
          for (let ly = topY - 2; ly <= topY + 1; ly++) {
            const upper = ly >= topY;
            const r = upper ? Math.max(1, radius - 1) : radius;
            for (let dz = -r; dz <= r; dz++) {
              for (let dx = -r; dx <= r; dx++) {
                const corner = Math.abs(dx) === r && Math.abs(dz) === r;
                if (corner && (slim || upper || rng.chance(0.5))) continue;
                set(x + dx, ly, z + dz, tree.leaves, true);
              }
            }
          }
        }
      }
    }
  }

  /** Stage 6b: ground plants on the surface and growth on cave floors. */
  private placePlants(buf: Uint16Array, baseX: number, baseZ: number, colBiome: BiomeDef[], surfaceY: Int16Array): void {
    const { minY, air, sea } = this;
    const blocks = this.blocks;
    const supports = (plant: number, ground: number): boolean => {
      const def = blocks.defOf(plant);
      if (def.supportBelow.length === 0) return true;
      return def.supportBelow.some((tag) => blocks.hasTag(ground, tag));
    };
    for (let col = 0; col < CHUNK_AREA; col++) {
      const x = baseX + (col & 15);
      const z = baseZ + (col >> 4);
      const biome = colBiome[col]!;
      const sy = surfaceY[col]!;
      const row = sy - minY;
      if (row > 0 && row < this.height - 1) {
        const gi = (row << 8) | col;
        const above = gi + 256;
        if (buf[above] === air) {
          for (let f = 0; f < biome.features.length; f++) {
            const feature = biome.features[f]!;
            if (feature.type === 'tree') continue;
            if (hashToFloat(hash3(this.seedPlants, x, f, z)) >= feature.chance) continue;
            if (feature.type === 'patch') {
              if (this.isSoil[buf[gi]!] === 1) buf[gi] = feature.state;
            } else if (supports(feature.state, buf[gi]!)) {
              buf[above] = feature.state;
              break;
            }
          }
        }
      }

      // Cave floors well below the surface.
      const caveBiome =
        this.caveBiomeLumen && this.nCaveBiome.sample2(x, z) * NOISE_GAIN > 0.42 ? this.caveBiomeLumen : this.caveBiomeDefault;
      if (!caveBiome) continue;
      const limit = Math.min(row - 8, sea - minY + 20);
      for (let r = 2; r < limit; r++) {
        const i = (r << 8) | col;
        if (buf[i] !== air || this.isBaseStone[buf[i - 256]!] !== 1) continue;
        const y = minY + r;
        for (let f = 0; f < caveBiome.features.length; f++) {
          const feature = caveBiome.features[f]!;
          if (hashToFloat(hash3(this.seedCaveGrowth, x, y * 8 + f, z)) >= feature.chance) continue;
          if (feature.type === 'patch') buf[i - 256] = feature.state;
          else if (feature.type === 'plant' && supports(feature.state, buf[i - 256]!)) {
            buf[i] = feature.state;
            break;
          }
        }
      }
    }
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Diagnostics                                                                               */
  /* ---------------------------------------------------------------------------------------- */

  /** Raw generation inputs for a column; used by the world-generation debug map and overlay. */
  debugColumn(x: number, z: number): ColumnDebug {
    const s = new Float64Array(S_SIZE);
    this.sampleColumn(x, z, s);
    const w = s[S_W]!;
    return {
      temperature: s[S_T]!,
      humidity: s[S_H]!,
      continentalness: s[S_C]!,
      erosion: s[S_E]!,
      weirdness: w,
      peaksValleys: 1 - Math.abs(3 * Math.abs(w) - 2),
      targetHeight: s[S_HEIGHT]!,
      roughness: s[S_ROUGH]!,
      caveEntrance: s[S_ENTRANCE]!,
      river: s[S_RIVER]!,
      biome: this.biomeAt(x, z).id,
    };
  }

  /** Releases cached lattice data (called when a worker goes idle or a world closes). */
  clearCaches(): void {
    this.latticeCache.clear();
  }
}
