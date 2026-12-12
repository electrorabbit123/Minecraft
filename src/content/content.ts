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
import tradesJson from '../../data/trades.json' with { type: 'json' };
import texturesJson from '../../assets/textures.json' with { type: 'json' };
import { ItemRegistry, type RawItemDef } from '../items/items.ts';
import { RecipeBook, type RawRecipe } from '../crafting/recipes.ts';
import { LootTables, type LootTable } from '../loot/loot.ts';
import { CreatureRegistry, type RawCreatureDef } from '../entities/creatures.ts';
import { GameError } from '../core/errors.ts';
import type { WorldSeed } from '../core/rng.ts';
import { BlockRegistry, type RawBlockDef } from '../blocks/registry.ts';
import { BiomeRegistry, type RawBiome } from '../gen/biomes.ts';
import { OverworldGenerator, type OverworldConfig } from '../gen/overworld.ts';
import { resolveTemplates, type StructuresConfig } from '../gen/structures.ts';
import { validateTrades, type TradeData } from '../server/trading.ts';
import type { PhysicsConfig } from '../physics/config.ts';
import type { DimensionInfo } from '../world/world.ts';

export interface DimensionDef extends DimensionInfo {
  readonly generator: string;
  readonly gravityScale: number;
  /** Ticks in one full day/night cycle. */
  readonly dayLength: number;
  readonly hasWeather: boolean;
}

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
  textureNames: Object.keys(texturesJson),
};

export const loadContent = (pack: ContentPack = BASE_PACK): GameContent => {
  const blocks = BlockRegistry.fromData(pack.blocks);
  const biomes = BiomeRegistry.fromData(pack.biomes, blocks);
  const dimensions = new Map<string, DimensionDef>();
  for (const d of pack.dimensions) {
    if (d.minY % 16 !== 0 || d.sectionCount < 1 || d.sectionCount > 32) {
      throw new GameError(`Dimension "${d.id}" has an invalid height (minY must be a multiple of 16, 1..32 sections)`, {
        subsystem: 'content',
        code: 'content.bad_dimension',
        severity: 'fatal',
        recovery: 'Fix data/dimensions.json.',
      });
    }
    dimensions.set(d.id, d);
  }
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
  const fingerprint = `${blocks.fingerprint()}/${biomes.defs.ids().length}/${items.defs.size}/${recipes.all.length}/${creatures.defs.size}`;
  return { blocks, biomes, dimensions, overworld: pack.overworld, physics: pack.physics, items, recipes, loot, creatures, structures: pack.structures, trades: pack.trades, fingerprint };
};

export interface ChunkGenerator {
  generateChunk(cx: number, cz: number): import('../world/chunk.ts').Chunk;
  clearCaches(): void;
}

/** Creates the terrain generator for a dimension. New generator types register here. */
export const createGenerator = (content: GameContent, dimensionId: string, seed: WorldSeed): OverworldGenerator => {
  const dim = content.dimensions.get(dimensionId);
  if (!dim) {
    throw new GameError(`Unknown dimension "${dimensionId}"`, { subsystem: 'generation', code: 'gen.unknown_dimension', severity: 'fatal' });
  }
  if (dim.generator !== 'overworld') {
    throw new GameError(`Dimension "${dimensionId}" uses unknown generator "${dim.generator}"`, {
      subsystem: 'generation',
      code: 'gen.unknown_generator',
      severity: 'fatal',
    });
  }
  return new OverworldGenerator(seed, content.blocks, content.biomes, content.overworld, dim, content.structures);
};
