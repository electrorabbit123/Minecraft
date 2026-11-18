/**
 * Copies a section and its one-cell border out of the client world into flat arrays for the
 * mesher. This is the hand-off point between the main thread (which owns the chunk mirror) and
 * the stateless mesh workers: after this copy the worker needs nothing else.
 */
import type { BiomeRegistry } from '../../gen/biomes.ts';
import type { Chunk } from '../../world/chunk.ts';
import type { World } from '../../world/world.ts';
import { PAD, PAD_AREA, PAD_VOLUME, type MeshInput, type TintTables } from './mesher.ts';

/** True when the chunk and all eight neighbours are present, i.e. the section can be meshed correctly. */
export const canMesh = (world: World, cx: number, cz: number): boolean => {
  for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) if (!world.hasChunk(cx + dx, cz + dz)) return false;
  return true;
};

export const extractSection = (world: World, cx: number, sy: number, cz: number): MeshInput => {
  const states = new Uint16Array(PAD_VOLUME);
  const light = new Uint8Array(PAD_VOLUME);
  const biomes = new Uint8Array(PAD_AREA);
  const baseY = world.dim.minY + sy * 16;
  const chunks: (Chunk | undefined)[] = [];
  for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) chunks.push(world.getChunk(cx + dx, cz + dz));

  for (let z = -1; z <= 16; z++) {
    const czi = z < 0 ? 0 : z > 15 ? 2 : 1;
    const lz = z & 15;
    for (let x = -1; x <= 16; x++) {
      const cxi = x < 0 ? 0 : x > 15 ? 2 : 1;
      const lx = x & 15;
      const chunk = chunks[czi * 3 + cxi];
      const col = (z + 1) * PAD + (x + 1);
      if (!chunk) {
        // Missing neighbour: treat as lit air. The scheduler normally prevents this.
        for (let y = -1; y <= 16; y++) light[(y + 1) * PAD_AREA + col] = 0xf0;
        continue;
      }
      biomes[col] = chunk.biomes[(lz << 4) | lx]!;
      for (let y = -1; y <= 16; y++) {
        const i = (y + 1) * PAD_AREA + col;
        // Below the world there is nothing to see: mirror the bottom layer so its underside is culled.
        const wy = baseY + y < chunk.minY ? chunk.minY : baseY + y;
        states[i] = chunk.getState(lx, wy, lz);
        light[i] = chunk.getLight(lx, baseY + y, lz);
      }
    }
  }
  return { states, light, biomes };
};

export const buildTintTables = (biomes: BiomeRegistry): TintTables => {
  const n = biomes.defs.size;
  const grass = new Uint8Array(n * 3);
  const foliage = new Uint8Array(n * 3);
  const water = new Uint8Array(n * 3);
  for (const b of biomes.defs.values()) {
    grass.set(b.grassColor, b.index * 3);
    foliage.set(b.foliageColor, b.index * 3);
    water.set(b.waterColor, b.index * 3);
  }
  return { grass, foliage, water };
};
