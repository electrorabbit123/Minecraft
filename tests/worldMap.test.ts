import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryStore } from '../src/server/save/store.ts';
import { REGION, WorldMap, relativeBearing, sanitizeWaypoints } from '../src/client/worldMap.ts';
import { bakeTextures } from '../src/client/render/textureGen.ts';
import textures from '../assets/textures.json' with { type: 'json' };
import { Chunk } from '../src/world/chunk.ts';
import { World } from '../src/world/world.ts';
import { content } from './helpers.ts';

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 5));

test('the map paints what is on top, looks under roofs, and survives a restart', async () => {
  const c = content();
  const { blocks } = c;
  const dim = c.dimensions.get('lw:overworld')!;
  const world = new World(blocks, dim);
  const chunk = new Chunk(-1, 0, dim.minY, dim.sectionCount, blocks.airState);
  const s = (id: string): number => blocks.stateOf(id);
  for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) chunk.setStateRaw(x, 10, z, s(x < 8 ? 'lw:grass_block' : 'lw:water'), blocks);
  chunk.setStateRaw(0, 11, 0, s('lw:torch'), blocks);
  chunk.setStateRaw(1, 30, 5, s('lw:snow_block'), blocks);
  world.addChunk(chunk);
  const store = new MemoryStore();
  const { tiles } = bakeTextures(textures as never, blocks.textureNames);
  const map = new WorldMap(c, tiles, store, 'worlds/w1');
  map.paint(dim.id, world, -1, 0);
  const at = (m: WorldMap, x: number, z: number): number[] => {
    const i = (z * REGION + (x + REGION)) * 4;
    return [...m.region(dim.id, -1, 0).data!.subarray(i, i + 4)];
  };
  const grass = at(map, -13, 8);
  const water = at(map, -3, 8);
  assert.ok(grass[1]! > grass[2]! && grass[3] === 255, `grass is green: ${grass}`);
  assert.ok(water[2]! > water[0]!, `water is blue: ${water}`);
  assert.deepEqual(at(map, -16, 0), at(map, -13, 0), 'a torch does not hide the ground');
  assert.ok(at(map, -15, 5)[2]! > 180, 'snow on top');
  assert.equal(at(map, -17, 0)[3], 0, 'unseen');
  map.paint(dim.id, world, -1, 0, 20);
  assert.ok(at(map, -15, 5)[2]! < 180, 'under the roof the floor shows');

  await settle();
  await map.save();
  map.setWaypoints([{ name: ' Home ', dim: dim.id, x: 3.7, z: -2 }, { name: '', dim: dim.id, x: 0, z: 0 }]);
  await settle();
  const again = new WorldMap(c, tiles, store, 'worlds/w1');
  await again.loadWaypoints();
  assert.deepEqual(again.waypoints, [{ name: 'Home', dim: dim.id, x: 3, z: -2 }]);
  again.region(dim.id, -1, 0);
  await settle();
  assert.deepEqual(at(again, -13, 8), grass);
  assert.deepEqual(sanitizeWaypoints([null, { name: 'x', dim: 'd', x: NaN, z: 1 }, 5]), []);
});

test('bearings: ahead is zero, right is positive, behind is half a turn', () => {
  assert.equal(relativeBearing(0, 0, -5), 0);
  assert.ok(Math.abs(relativeBearing(0, 5, 0) - Math.PI / 2) < 1e-9);
  assert.ok(Math.abs(relativeBearing(Math.PI * 4.5, 5, 0)) < 1e-9);
  assert.ok(Math.abs(Math.abs(relativeBearing(0, 0, 5)) - Math.PI) < 1e-9);
});
