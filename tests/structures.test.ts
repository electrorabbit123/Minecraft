import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGenerator } from '../src/content/content.ts';
import { parseSeed } from '../src/core/rng.ts';
import { rotateState, rotateXZ, rotatedSize, type Placement } from '../src/gen/structures.ts';
import { MemoryStore } from '../src/server/save/store.ts';
import { content } from './helpers.ts';
import { newWorld, openHarness } from './serverHarness.ts';

const gen = (seed: string) => createGenerator(content(), 'lw:overworld', parseSeed(seed));

test('structures: templates load, rotate in place, and turn their blocks with them', () => {
  const g = gen('structures-a');
  const layer = g.structures!;
  assert.ok(layer, 'the overworld has structures');
  for (const id of ['ruin', 'watchtower', 'well', 'cache']) assert.ok(layer.templates.get(id), `${id} template`);
  const t = layer.templates.get('watchtower')!;
  // Every rotation maps the footprint onto itself (a permutation of the cells).
  for (let rot = 0; rot < 4; rot++) {
    const { w, d } = rotatedSize(t, rot);
    const seen = new Set<string>();
    for (let z = 0; z < t.d; z++) for (let x = 0; x < t.w; x++) {
      const [ox, oz] = rotateXZ(t, x, z, rot);
      assert.ok(ox >= 0 && ox < w && oz >= 0 && oz < d);
      seen.add(`${ox},${oz}`);
    }
    assert.equal(seen.size, t.w * t.d);
  }
  const { blocks } = content();
  const ladder = blocks.parseState('lw:ladder[facing=north]');
  assert.equal(blocks.stateToString(rotateState(blocks, ladder, 1)), 'lw:ladder[facing=east]');
  assert.equal(blocks.stateToString(rotateState(blocks, ladder, 4)), 'lw:ladder[facing=north]');
  const log = blocks.parseState('lw:alder_log[axis=x]');
  assert.equal(blocks.stateToString(rotateState(blocks, log, 1)), 'lw:alder_log[axis=z]');
});

test('structures: placements are deterministic, spaced apart, never overlap, and agree across chunk borders', () => {
  const g1 = gen('structures-b');
  const g2 = gen('structures-b');
  const layer = g1.structures!;
  // Find several placements per set and check spacing within each set and no overlap across sets.
  const found: { set: string; x0: number; z0: number; x1: number; z1: number; cx: number; cz: number }[] = [];
  for (let rz = -3; rz <= 3; rz++) for (let rx = -3; rx <= 3; rx++) {
    for (const id of layer.setIds) {
      const set = (layer as unknown as { sets: { id: string; spacing: number }[] }).sets.find((s) => s.id === id)!;
      const p = layer.placementIn(set as never, rx, rz);
      if (p) found.push(p);
    }
  }
  assert.ok(found.length >= 10, `structures found (${found.length})`);
  const sets = new Set(found.map((p) => p.set));
  assert.ok(sets.size >= 2, `more than one kind (${[...sets].join(', ')})`);
  for (let i = 0; i < found.length; i++) for (let j = i + 1; j < found.length; j++) {
    const a = found[i]!, b = found[j]!;
    const overlap = a.x0 <= b.x1 && b.x0 <= a.x1 && a.z0 <= b.z1 && b.z0 <= a.z1;
    assert.ok(!overlap, `${a.set} and ${b.set} do not overlap`);
    if (a.set === b.set) assert.ok(Math.hypot(a.cx - b.cx, a.cz - b.cz) >= 3 * 16, `${a.set} starts are spaced apart`);
  }
  // A placement's blocks are the same however the chunks are generated (order, generator instance).
  const tower: Placement | null = g1.structures!.locate('watchtower', 0, 0, 16);
  assert.ok(tower, 'a watchtower exists near the origin');
  const chunksOf = (p: Placement): [number, number][] => {
    const out: [number, number][] = [];
    for (let cz = Math.floor(p.z0 / 16); cz <= Math.floor(p.z1 / 16); cz++) for (let cx = Math.floor(p.x0 / 16); cx <= Math.floor(p.x1 / 16); cx++) out.push([cx, cz]);
    return out;
  };
  const list = chunksOf(tower!);
  const a = list.map(([cx, cz]) => g1.generateChunk(cx, cz));
  const b = [...list].reverse().map(([cx, cz]) => g2.generateChunk(cx, cz)).reverse();
  const { blocks } = content();
  let ladders = 0, chests = 0;
  for (let i = 0; i < a.length; i++) {
    const ca = a[i]!, cb = b[i]!;
    const top: number = tower!.y;
    for (let yy: number = top; yy < top + 12; yy++) for (let lz = 0; lz < 16; lz++) for (let lx = 0; lx < 16; lx++) {
      const s: number = ca.getState(lx, yy, lz);
      assert.equal(s, cb.getState(lx, yy, lz), 'same blocks in either order');
      if (blocks.defOf(s).id === 'lw:ladder') ladders++;
    }
    for (const rec of ca.blockEntities.values()) if (rec.type === 'chest' && rec.data.loot === 'chests/watchtower') chests++;
  }
  assert.equal(ladders, 5, 'the whole ladder was built, across chunk borders');
  assert.equal(chests, 1, 'with its loot chest');
});

test('structures in the game: /structure locate, preview and place; generated chests roll their loot', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'structures-c', 'S', 'build'));
  const c = await h.join();
  await h.run(20);
  c.send({ t: 'command', text: '/structure locate ruins' });
  await h.run(2);
  const located = c.notices.find((n) => n.key === 'command.structure.located');
  assert.ok(located, 'locate finds a ruin');
  c.send({ t: 'command', text: '/structure preview watchtower' });
  await h.run(2);
  assert.ok(c.received.some((m) => m.t === 'outline' && m.box.length === 6), 'preview sends an outline');
  const p = h.server.players.find((q) => q.phase === 'playing')!;
  const x = Math.floor(p.x) + 8, z = Math.floor(p.z);
  const y = h.server.world.getHeight(x, z) + 1;
  c.send({ t: 'command', text: `/structure place cache ${x} ${y} ${z}` });
  await h.run(2);
  assert.ok(c.notices.some((n) => n.key === 'command.structure.placed'), 'placed');
  const { blocks } = content();
  let chest: { x: number; y: number; z: number } | null = null;
  for (let dy = 0; dy < 6 && !chest; dy++) for (let dz = -4; dz <= 4 && !chest; dz++) for (let dx = -4; dx <= 4; dx++) {
    if (blocks.defOf(h.server.world.getState(x + dx, y + dy, z + dz)).id === 'lw:chest') {
      chest = { x: x + dx, y: y + dy, z: z + dz };
      break;
    }
  }
  assert.ok(chest, 'the cache has a chest');
  const be = h.server.blockEntities.get(chest!.x, chest!.y, chest!.z)!;
  assert.ok(be.container.slots.some(Boolean), 'filled with loot');

  // A chest generated with the world: restored from its chunk with loot rolled.
  const rec = { type: 'chest', version: 1, data: { slots: [], loot: 'chests/ruin', lootSeed: 1234 } };
  const cx = Math.floor(p.x / 16), cz = Math.floor(p.z / 16);
  const chunk = h.server.world.getChunk(cx, cz)!;
  const ly = h.server.world.getHeight(cx * 16 + 3, cz * 16 + 3) + 1;
  h.server.setBlock(cx * 16 + 3, ly, cz * 16 + 3, blocks.stateOf('lw:chest'));
  h.server.blockEntities.detach(chunk);
  chunk.blockEntities.set(((ly - chunk.minY) << 8) | (3 << 4) | 3, rec as never);
  h.server.blockEntities.restore(chunk);
  const rolled = h.server.blockEntities.get(cx * 16 + 3, ly, cz * 16 + 3)!;
  assert.ok(rolled.container.slots.filter(Boolean).length >= 3, 'loot rolled when the chunk loaded');
  await h.server.shutdown();
});
