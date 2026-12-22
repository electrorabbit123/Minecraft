/**
 * Loads the built-in content pack into registries.
 *
 * Content is plain JSON under /data. Everything is validated here, before a world is opened;
 * a broken definition stops startup with a message naming the file entry at fault.
 * Both the server and the client build their registries from the same pack, in the same order,
 * and confirm that with a fingerprint during the handshake.
 */
import blocksJson from '../../data/blocks.json' with { type: 'json' };
import biomesJson from '../../data/biomes.json' with { type: 'json' };
import dimensionsJson from '../../data/dimensions.json' with { type: 'json' };
import overworldJson from '../../data/worldgen/overworld.json' with { type: 'json' };
import physicsJson from '../../data/physics.json' with { type: 'json' };
import itemsJson from '../../data/items.json' with { type: 'json' };
import recipesJson from '../../data/recipes.json' with { type: 'json' };
import lootJson from '../../data/loot.json' with { type: 'json' };
import creaturesJson from '../../data/creatures.json' with { type: 'json' };
import structuresJson from '../../data/structures.json' with { type: 'json' };
import advancementsJson from '../../data/advancements.json' with { type: 'json' };
import { validateAdvancements, type AdvancementDef } from '../survival/advancements.ts';
import tradesJson from '../../data/trades.json' with { type: 'json' };
import texturesJson from '../../assets/textures.json' with { type: 'json' };
import { ItemRegistry, type RawItemDef } from '../items/items.ts';
import { RecipeBook, type RawRecipe } from '../crafting/recipes.ts';
import { LootTables, type LootTable } from '../loot/loot.ts';
import { CreatureRegistry, type RawCreatureDef } from '../entities/creatures.ts';
import { GameError } from '../core/errors.ts';
import { WORLD_LIMIT } from '../core/coords.ts';
import type { WorldSeed } from '../core/rng.ts';
import { BlockRegistry, type RawBlockDef } from '../blocks/registry.ts';
import { BiomeRegistry, type RawBiome } from '../gen/biomes.ts';
import { OverworldGenerator, type OverworldConfig } from '../gen/overworld.ts';
import { IslandGenerator } from '../gen/islands.ts';
import { CavernGenerator } from '../gen/caverns.ts';
import { resolveTemplates, type StructuresConfig } from '../gen/structures.ts';
import { validateTrades, type TradeData } from '../server/trading.ts';
import type { PhysicsConfig } from '../physics/config.ts';
import type { DimensionInfo } from '../world/world.ts';

/** How a dimension's sky looks: a sun, moon and day/night cycle, or one unchanging light. */
export interface DimensionSky {
  readonly mode: 'celestial' | 'fixed';
  /** Fixed skies: how bright sky light is (0..1) and how visible the stars are (0..1). */
  readonly light?: number;
  readonly stars?: number;
  /** Fixed skies: light every surface gets with no light source near (0..1). */
  readonly glow?: number;
  readonly clouds: boolean;
}

/**
 * A dimension (realm). Everything that differs between realms is data here, so a new realm needs
 * no core code: a generator (registered in GENERATORS) with its options, physics, sky, scale,
 * build limits and which creatures live there.
 */
export interface DimensionDef extends DimensionInfo {
  /** Localization key of its name. */
  readonly name: string;
  readonly generator: string;
  readonly generatorOptions?: unknown;
  readonly gravityScale: number;
  /** Ticks in one full day/night cycle. */
  readonly dayLength: number;
  readonly hasWeather: boolean;
  /** Horizontal blocks here per overworld block (portals map coordinates by the ratio). */
  readonly coordinateScale: number;
  readonly sky: DimensionSky;
  /** Lowest and highest Y a player may build at (inside the stored height). */
  readonly buildMinY: number;
  readonly buildMaxY: number;
  /** Default world-border radius in blocks (the world rule can change it). */
  readonly borderRadius: number;
  /** Creature spawn categories that appear naturally here (e.g. passive, hostile). */
  readonly spawnCategories: readonly string[];
  /** Beds work and deaths respawn here; otherwise beds refuse and death returns to the overworld. */
  readonly respawnHere: boolean;
  /** Block of the platform built when a traveller arrives with nothing to stand on (default stone). */
  readonly platformBlock?: string;
  /** The realm's boss and where its arena stands (built when someone first arrives). */
  readonly bossArena?: { readonly boss: string; readonly x: number; readonly z: number };
  /** Portals lead here from (and back to) this dimension; travel by gate is fixed in code. */
  readonly portalTo?: string;
  /** Travellers arrive here (not at the mapped position): realms reached by a gate, not a portal. */
  readonly arrival?: { readonly x: number; readonly z: number };
  /** Only in development builds (experimental realms). */
  readonly development?: boolean;
}

declare const __DEV__: boolean | undefined;
/** Whether a dimension exists in this build: experimental realms only in development builds. */
export const dimensionEnabled = (def: DimensionDef): boolean => !def.development || typeof __DEV__ === 'undefined' || __DEV__ === true;



/** The dimension worlds start in. */
export const OVERWORLD = 'lw:overworld';

export interface GameContent {
  readonly blocks: BlockRegistry;
  readonly biomes: BiomeRegistry;
  readonly dimensions: ReadonlyMap<string, DimensionDef>;
  readonly overworld: OverworldConfig;
  readonly physics: PhysicsConfig;
  readonly items: ItemRegistry;
  readonly recipes: RecipeBook;
  readonly loot: LootTables;
  readonly creatures: CreatureRegistry;
  /** Structure templates and where they generate (validated at load). */
  readonly structures: StructuresConfig;
  /** Villager trade offers by profession and level (validated at load). */
  readonly trades: TradeData;
  /** Goals in display order (validated at load). */
  readonly advancements: readonly AdvancementDef[];
  /** Combined fingerprint of everything that must match between client and server. */
  readonly fingerprint: string;
}

export interface ContentPack {
  blocks: RawBlockDef[];
  biomes: RawBiome[];
  dimensions: DimensionDef[];
  overworld: OverworldConfig;
  physics: PhysicsConfig;
  items: RawItemDef[];
  recipes: RawRecipe[];
  loot: Record<string, LootTable>;
  creatures: RawCreatureDef[];
  structures: StructuresConfig;
  trades: TradeData;
  advancements: AdvancementDef[];
  /** Names of available textures, so item definitions can be checked against them. */
  textureNames: string[];
}

export const BASE_PACK: ContentPack = {
  blocks: blocksJson as RawBlockDef[],
  biomes: biomesJson as unknown as RawBiome[],
  dimensions: dimensionsJson as DimensionDef[],
  overworld: overworldJson as unknown as OverworldConfig,
  physics: physicsJson as PhysicsConfig,
  items: itemsJson as unknown as RawItemDef[],
  recipes: recipesJson as unknown as RawRecipe[],
  loot: lootJson as unknown as Record<string, LootTable>,
  creatures: creaturesJson as unknown as RawCreatureDef[],
  structures: structuresJson as unknown as StructuresConfig,
  trades: tradesJson as unknown as TradeData,
  advancements: advancementsJson,
  textureNames: Object.keys(texturesJson),
};

export const loadContent = (pack: ContentPack = BASE_PACK): GameContent => {
  const blocks = BlockRegistry.fromData(pack.blocks);
  const biomes = BiomeRegistry.fromData(pack.biomes, blocks);
  const dimensions = new Map<string, DimensionDef>();
  const bad = (d: DimensionDef, what: string): GameError =>
    new GameError(`Dimension "${d.id}": ${what}`, { subsystem: 'content', code: 'content.bad_dimension', severity: 'fatal', recovery: 'Fix data/dimensions.json.' });
  for (const d of pack.dimensions) {
    if (d.minY % 16 !== 0 || d.sectionCount < 1 || d.sectionCount > 32) throw bad(d, 'invalid height (minY must be a multiple of 16, 1..32 sections)');
    if (dimensions.has(d.id)) throw bad(d, 'defined twice');
    if (!GENERATORS[d.generator]) throw bad(d, `unknown generator "${d.generator}"`);
    if (!(d.gravityScale > 0 && d.gravityScale <= 4)) throw bad(d, 'gravityScale must be in (0, 4]');
    if (!(d.coordinateScale > 0 && d.coordinateScale <= 64)) throw bad(d, 'coordinateScale must be in (0, 64]');
    if (!(d.dayLength >= 1200)) throw bad(d, 'dayLength must be at least 1200 ticks');
    if (!(d.buildMinY >= d.minY && d.buildMaxY <= d.minY + d.sectionCount * 16 - 1 && d.buildMinY < d.buildMaxY)) throw bad(d, 'build limits must lie inside the world height');
    if (!(d.borderRadius >= 16 && d.borderRadius <= WORLD_LIMIT)) throw bad(d, `borderRadius must be 16..${WORLD_LIMIT}`);
    if (d.sky?.mode !== 'celestial' && d.sky?.mode !== 'fixed') throw bad(d, 'sky.mode must be "celestial" or "fixed"');
    if (!Array.isArray(d.spawnCategories)) throw bad(d, 'spawnCategories must be a list');
    if (typeof d.name !== 'string') throw bad(d, 'needs a name (localization key)');
    if (d.bossArena && !pack.creatures.some((c) => c.id === d.bossArena!.boss && c.boss)) throw bad(d, `bossArena names "${d.bossArena.boss}", which is not a boss`);
    if (d.platformBlock !== undefined) {
      try {
        blocks.stateOf(d.platformBlock);
      } catch {
        throw bad(d, `unknown platformBlock "${d.platformBlock}"`);
      }
    }
    dimensions.set(d.id, d);
  }
  // Every dimension shares the overworld's stored height: clients keep one column layout, and
  // realms use build limits for their own playable band.
  const ow = dimensions.get('lw:overworld');
  for (const d of dimensions.values()) if (ow && (d.minY !== ow.minY || d.sectionCount !== ow.sectionCount)) throw bad(d, 'must have the same minY and sectionCount as the overworld');
  if (!dimensions.has('lw:overworld')) {
    throw new GameError('The content pack does not define "lw:overworld"', { subsystem: 'content', code: 'content.no_overworld', severity: 'fatal' });
  }
  const items = ItemRegistry.fromData(pack.items, blocks, new Set(pack.textureNames));
  const recipes = RecipeBook.fromData(pack.recipes, items);
  const loot = LootTables.fromData(pack.loot, items, blocks);
  const creatures = CreatureRegistry.fromData(pack.creatures, blocks, items, new Set(pack.textureNames));
  for (const c of creatures.defs.values()) if (!loot.has(c.loot)) throw new Error(`Creature "${c.id}" has no loot table "${c.loot}"`);
  // Structures: every template must resolve, and every chest must name a real loot table.
  resolveTemplates(pack.structures, blocks);
  for (const [id, t] of Object.entries(pack.structures.templates)) for (const table of Object.values(t.loot ?? {})) if (!loot.has(table)) throw new Error(`Structure template "${id}" uses missing loot table "${table}"`);
  for (const set of pack.structures.sets) for (const t of set.templates) if (!pack.structures.templates[t.id]) throw new Error(`Structure set "${set.id}" uses missing template "${t.id}"`);
  const tradeProblems = validateTrades(pack.trades, items);
  if (tradeProblems.length > 0) throw new Error(tradeProblems.join('; '));
  const goalProblems = validateAdvancements(pack.advancements, (id) => items.get(id) !== undefined);
  if (goalProblems.length > 0) throw new Error(goalProblems.join('; '));
  const fingerprint = `${blocks.fingerprint()}/${biomes.defs.ids().length}/${items.defs.size}/${recipes.all.length}/${creatures.defs.size}`;
  return { blocks, biomes, dimensions, overworld: pack.overworld, physics: pack.physics, items, recipes, loot, creatures, structures: pack.structures, trades: pack.trades, advancements: pack.advancements, fingerprint };
};

export interface ChunkGenerator {
  generateChunk(cx: number, cz: number): import('../world/chunk.ts').Chunk;
  clearCaches(): void;
}

/** Terrain generator types by name. New generator types register here; realms pick one in data. */
const GENERATORS: Record<string, (content: GameContent, dim: DimensionDef, seed: WorldSeed) => ChunkGenerator> = {
  overworld: (content, dim, seed) => new OverworldGenerator(seed, content.blocks, content.biomes, content.overworld, dim, content.structures),
  islands: (content, dim, seed) => new IslandGenerator(seed, content.blocks, content.biomes, dim, dim.generatorOptions, content.structures),
  caverns: (content, dim, seed) => new CavernGenerator(seed, content.blocks, content.biomes, dim, dim.generatorOptions, content.structures),
};

/** Creates the terrain generator for a dimension. */
export const createGenerator = (content: GameContent, dimensionId: string, seed: WorldSeed): ChunkGenerator => {
  const dim = content.dimensions.get(dimensionId);
  if (!dim) {
    throw new GameError(`Unknown dimension "${dimensionId}"`, { subsystem: 'generation', code: 'gen.unknown_dimension', severity: 'fatal' });
  }
  const make = GENERATORS[dim.generator];
  if (!make) throw new GameError(`Dimension "${dimensionId}" uses unknown generator "${dim.generator}"`, { subsystem: 'generation', code: 'gen.unknown_generator', severity: 'fatal' });
  return make(content, dim, seed);
};

/** The overworld's generator, with its analytic queries (spawn search, structures, maps). */
export const createOverworld = (content: GameContent, seed: WorldSeed): OverworldGenerator =>
  new OverworldGenerator(seed, content.blocks, content.biomes, content.overworld, content.dimensions.get('lw:overworld')!, content.structures);
