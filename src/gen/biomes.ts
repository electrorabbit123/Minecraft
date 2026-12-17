/**
 * Biome registry and climate-based selection.
 *
 * A biome claims a box in climate space (temperature, humidity, continentalness, erosion,
 * weirdness). Selection picks the biome whose box is nearest to the sampled climate, so biome
 * borders follow the continuous climate fields and never the chunk grid.
 */
import { ValidationReport } from '../core/errors.ts';
import { Registry } from '../core/registry.ts';
import type { BlockRegistry } from '../blocks/registry.ts';
import type { BiomeIdMap } from '../world/chunkCodec.ts';

export const CLIMATE_AXES = ['temperature', 'humidity', 'continentalness', 'erosion', 'weirdness'] as const;
export type ClimateAxis = (typeof CLIMATE_AXES)[number];

export interface RawFeature {
  type: string;
  species?: string;
  block?: string;
  chance: number;
  /** Block the feature must stand on; defaults to any soil. */
  on?: string;
  tall?: boolean;
}

export interface RawBiome {
  id: string;
  layer: string;
  category: string;
  priority?: number;
  selectable?: boolean;
  climate: Partial<Record<ClimateAxis, [number, number]>>;
  surface: {
    top: string;
    filler: string;
    fillerDepth: number;
    underFiller?: string;
    underFillerDepth?: number;
    underwater: string;
    bands?: string[];
    freezeWater?: boolean;
    snowCover?: boolean;
    snowAbove?: number;
    grassBelow?: number;
  };
  colors: { grass: string; foliage: string; water: string; sky: string; fog: string };
  precipitation: string;
  features: RawFeature[];
}

export interface BiomeFeature {
  readonly type: 'tree' | 'plant' | 'patch';
  readonly species: string;
  readonly state: number;
  readonly chance: number;
  readonly onState: number;
  readonly tall: boolean;
}

export interface BiomeDef {
  readonly id: string;
  readonly index: number;
  /** surface and underground biomes are picked by the overworld; realm biomes belong to other dimensions. */
  readonly layer: 'surface' | 'underground' | 'realm';
  readonly category: string;
  readonly priority: number;
  readonly selectable: boolean;
  /** Flattened [lo,hi] per climate axis; unconstrained axes are [-inf, inf]. */
  readonly box: Float64Array;
  readonly top: number;
  readonly filler: number;
  readonly fillerDepth: number;
  readonly underFiller: number;
  readonly underFillerDepth: number;
  readonly underwater: number;
  readonly bands: readonly number[];
  readonly freezeWater: boolean;
  readonly snowCover: boolean;
  readonly snowAbove: number;
  readonly grassBelow: number;
  /** RGB triples 0..255. */
  readonly grassColor: readonly [number, number, number];
  readonly foliageColor: readonly [number, number, number];
  readonly waterColor: readonly [number, number, number];
  readonly skyColor: readonly [number, number, number];
  readonly fogColor: readonly [number, number, number];
  readonly precipitation: 'rain' | 'snow' | 'none';
  readonly features: readonly BiomeFeature[];
}

const parseColor = (hex: string, report: ValidationReport, where: string): [number, number, number] => {
  const m = /^#([0-9a-f]{6})$/i.exec(hex ?? '');
  if (!m) {
    report.error(`${where}: invalid colour "${hex}" (expected #rrggbb)`);
    return [255, 0, 255];
  }
  const n = parseInt(m[1]!, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

export class BiomeRegistry implements BiomeIdMap {
  readonly defs = new Registry<BiomeDef>('biome');
  private selectable: BiomeDef[] = [];

  static fromData(raw: readonly RawBiome[], blocks: BlockRegistry): BiomeRegistry {
    const reg = new BiomeRegistry();
    const report = new ValidationReport();
    const blockState = (id: string | undefined, where: string): number => {
      if (id === undefined || !blocks.defs.has(id)) {
        report.error(`${where}: unknown block "${id}"`);
        return blocks.airState;
      }
      return blocks.stateOf(id);
    };
    for (const r of raw) {
      const where = `biome "${r?.id}"`;
      if (!r || typeof r.id !== 'string') {
        report.error(`${where}: missing id`);
        continue;
      }
      if (reg.defs.has(r.id)) {
        report.error(`${where}: duplicate identifier`);
        continue;
      }
      if (r.layer !== 'surface' && r.layer !== 'underground' && r.layer !== 'realm') report.error(`${where}: layer must be "surface", "underground" or "realm"`);
      if (!['rain', 'snow', 'none'].includes(r.precipitation)) report.error(`${where}: unknown precipitation "${r.precipitation}"`);
      const box = new Float64Array(CLIMATE_AXES.length * 2);
      CLIMATE_AXES.forEach((axis, i) => {
        const range = r.climate?.[axis];
        box[i * 2] = range ? range[0] : -Infinity;
        box[i * 2 + 1] = range ? range[1] : Infinity;
        if (range && !(range[0] < range[1])) report.error(`${where}: climate range for ${axis} is empty`);
      });
      const soilAny = -1;
      const features: BiomeFeature[] = [];
      for (const f of r.features ?? []) {
        if (f.type !== 'tree' && f.type !== 'plant' && f.type !== 'patch') {
          report.error(`${where}: unknown feature type "${f.type}"`);
          continue;
        }
        if (!(f.chance > 0 && f.chance <= 1)) report.error(`${where}: feature chance must be in (0,1]`);
        features.push({
          type: f.type,
          species: f.species ?? '',
          state: f.type === 'tree' ? blocks.airState : blockState(f.block, `${where} feature`),
          chance: f.chance,
          onState: f.on ? blockState(f.on, `${where} feature.on`) : soilAny,
          tall: f.tall === true,
        });
      }
      const s = r.surface;
      try {
        reg.defs.register({
          id: r.id,
          index: reg.defs.size,
          layer: r.layer as 'surface' | 'underground' | 'realm',
          category: r.category,
          priority: r.priority ?? 0,
          selectable: r.selectable !== false && r.layer === 'surface',
          box,
          top: blockState(s?.top, where),
          filler: blockState(s?.filler, where),
          fillerDepth: s?.fillerDepth ?? 3,
          underFiller: s?.underFiller ? blockState(s.underFiller, where) : -1,
          underFillerDepth: s?.underFillerDepth ?? 0,
          underwater: blockState(s?.underwater, where),
          bands: (s?.bands ?? []).map((b) => blockState(b, where)),
          freezeWater: s?.freezeWater === true,
          snowCover: s?.snowCover === true,
          snowAbove: s?.snowAbove ?? Infinity,
          grassBelow: s?.grassBelow ?? -Infinity,
          grassColor: parseColor(r.colors?.grass, report, where),
          foliageColor: parseColor(r.colors?.foliage, report, where),
          waterColor: parseColor(r.colors?.water, report, where),
          skyColor: parseColor(r.colors?.sky, report, where),
          fogColor: parseColor(r.colors?.fog, report, where),
          precipitation: r.precipitation as 'rain' | 'snow' | 'none',
          features,
        });
      } catch (e) {
        report.error(`${where}: ${(e as Error).message}`);
      }
    }
    if (reg.defs.size > 255) report.error('At most 255 biomes are supported by the chunk column format.');
    reg.selectable = reg.defs.values().filter((b) => b.selectable);
    if (reg.selectable.length === 0) report.error('No selectable surface biomes are defined.');
    report.throwIfFailed('Biome definitions', 'registry');
    reg.defs.freeze();
    return reg;
  }

  idOf(index: number): string {
    return this.defs.byIndex(index).id;
  }

  indexOf(id: string): number {
    return this.defs.indexOf(id);
  }

  get(index: number): BiomeDef {
    return this.defs.byIndex(index);
  }

  /**
   * Nearest biome box in climate space. `climate` holds one value per CLIMATE_AXES entry.
   * Ties (typically distance 0 inside overlapping boxes) go to the higher priority.
   */
  select(climate: ArrayLike<number>): BiomeDef {
    let best = this.selectable[0]!;
    let bestDist = Infinity;
    for (const b of this.selectable) {
      let d = 0;
      const box = b.box;
      for (let i = 0; i < CLIMATE_AXES.length; i++) {
        const v = climate[i]!;
        const lo = box[i * 2]!;
        const hi = box[i * 2 + 1]!;
        if (v < lo) d += (lo - v) * (lo - v);
        else if (v > hi) d += (v - hi) * (v - hi);
      }
      if (d < bestDist || (d === bestDist && b.priority > best.priority)) {
        best = b;
        bestDist = d;
      }
    }
    return best;
  }
}
