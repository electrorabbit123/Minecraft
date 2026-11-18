/** Shared fixtures for headless tests. */
import { loadContent, type GameContent } from '../src/content/content.ts';
import { Chunk, ChunkStatus } from '../src/world/chunk.ts';
import { LightEngine } from '../src/world/light.ts';
import { World, type DimensionInfo } from '../src/world/world.ts';

let cached: GameContent | undefined;
export const content = (): GameContent => (cached ??= loadContent());

export const TEST_DIM: DimensionInfo = { id: 'lw:overworld', minY: -64, sectionCount: 16, hasSkyLight: true, seaLevel: 40 };

export interface FlatWorld {
  world: World;
  light: LightEngine;
  /** Y of the top solid layer. */
  groundY: number;
}

/**
 * A small world of flat terrain: stone up to groundY-1, grass at groundY, air above.
 * Covers chunks [-radius, radius] on both axes, fully lit.
 */
export const makeFlatWorld = (radius = 1, groundY = 10, lit = true): FlatWorld => {
  const c = content();
  const world = new World(c.blocks, TEST_DIM);
  const stone = c.blocks.stateOf('lw:stone');
  const grass = c.blocks.stateOf('lw:grass_block');
  for (let cz = -radius; cz <= radius; cz++) {
    for (let cx = -radius; cx <= radius; cx++) {
      const chunk = new Chunk(cx, cz, TEST_DIM.minY, TEST_DIM.sectionCount, c.blocks.airState);
      for (let lz = 0; lz < 16; lz++) {
        for (let lx = 0; lx < 16; lx++) {
          for (let y = TEST_DIM.minY; y < groundY; y++) chunk.setStateRaw(lx, y, lz, stone, c.blocks);
          chunk.setStateRaw(lx, groundY, lz, grass, c.blocks);
        }
      }
      chunk.status = ChunkStatus.Generated;
      world.addChunk(chunk);
    }
  }
  const light = new LightEngine(world);
  if (lit) for (const chunk of world.allChunks()) light.lightChunk(chunk);
  return { world, light, groundY };
};

/** Copies every light value of a world into a map for comparisons. */
export const snapshotLight = (world: World): Map<string, Uint8Array> => {
  const out = new Map<string, Uint8Array>();
  for (const chunk of world.allChunks()) {
    const data = new Uint8Array(256 * chunk.sectionCount * 16);
    let i = 0;
    for (let y = chunk.minY; y <= chunk.maxY; y++) for (let lz = 0; lz < 16; lz++) for (let lx = 0; lx < 16; lx++) data[i++] = chunk.getLight(lx, y, lz);
    out.set(`${chunk.cx},${chunk.cz}`, data);
  }
  return out;
};

/** FNV-1a over bytes; used for golden generation hashes. */
export const hashBytes = (data: Uint8Array): string => {
  let h = 0x811c9dc5;
  for (let i = 0; i < data.length; i++) {
    h ^= data[i]!;
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
};
