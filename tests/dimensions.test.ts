import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGenerator, dimensionEnabled, loadContent, BASE_PACK } from '../src/content/content.ts';
import { parseSeed } from '../src/core/rng.ts';
import { MemoryStore } from '../src/server/save/store.ts';
import { listWorlds } from '../src/server/save/worldStorage.ts';
import { content } from './helpers.ts';
import { newWorld, openHarness, type Harness } from './serverHarness.ts';

const me = (h: Harness) => h.server.allPlayers.find((p) => p.phase === 'playing' || p.phase === 'spawning')!;
const worldId = async (store: MemoryStore): Promise<string> => (await listWorlds(store))[0]!.id;

test('dimension registry: realms are data, checked at load; the experimental realm exists in development builds', () => {
  const c = content();
  const drift = c.dimensions.get('lw:driftlands')!;
  assert.ok(drift && drift.development && dimensionEnabled(drift), 'the experimental realm is on in development (and test) builds');
  assert.equal(drift.gravityScale, 0.45);
  assert.equal(drift.sky.mode, 'fixed');
  const broken = (patch: Record<string, unknown>) => () =>
    loadContent({ ...BASE_PACK, dimensions: [...BASE_PACK.dimensions, { ...drift, id: 'lw:broken', ...patch }] as typeof BASE_PACK.dimensions });
  assert.throws(broken({ generator: 'nope' }), /unknown generator/);
  assert.throws(broken({ gravityScale: 0 }), /gravityScale/);
  assert.throws(broken({ buildMaxY: 9999 }), /build limits/);
  assert.throws(broken({ minY: -48 }), /same minY and sectionCount/);
  assert.throws(broken({ borderRadius: 1e12 }), /borderRadius/);
  assert.throws(broken({ platformBlock: 'lw:nothing' }), /platformBlock/);
});

test('islands generator: floating land with open sky between, the same every time', () => {
  const g1 = createGenerator(content(), 'lw:driftlands', parseSeed('isles'));
  const g2 = createGenerator(content(), 'lw:driftlands', parseSeed('isles'));
  const air = content().blocks.airState;
  let solid = 0, open = 0, grass = 0;
  for (let cz = -3; cz <= 3; cz++) {
    for (let cx = -3; cx <= 3; cx++) {
      const a = g1.generateChunk(cx, cz);
      const b = g2.generateChunk(cx, cz);
      let columnsWithLand = 0;
      for (let lz = 0; lz < 16; lz += 3) {
        for (let lx = 0; lx < 16; lx += 3) {
          let land = false;
          for (let y = -64; y < 192; y++) {
            const s = a.getState(lx, y, lz);
            assert.equal(s, b.getState(lx, y, lz), 'deterministic');
            if (s !== air) land = true;
            if (s === content().blocks.stateOf('lw:grass_block')) grass++;
            // Nothing below the island band: a fall is a fall.
            if (y < 40) assert.equal(s, air, `no ground below the islands (y ${y})`);
          }
          if (land) columnsWithLand++;
        }
      }
      if (columnsWithLand > 0) solid++;
      else open++;
    }
  }
  assert.ok(solid > 0 && open > 0, `islands and open sky (${solid} chunks with land, ${open} without)`);
  assert.ok(grass > 0, 'islands are grassed on top');
});

test('dimensions: travel to a realm and back; each keeps its own blocks, saves and physics; the player is saved where they are', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'dims', 'D', 'survive'));
  const c = await h.join();
  await h.run(10);
  const p = me(h);
  const home = { x: p.x, y: p.y, z: p.z };
  // A block placed in the overworld marks the spot.
  const mark = { x: Math.floor(p.x) + 2, y: Math.floor(p.y) + 3, z: Math.floor(p.z) };
  h.server.setBlock(mark.x, mark.y, mark.z, content().blocks.stateOf('lw:glass'));

  c.send({ t: 'command', text: '/dimension driftlands 0 120 0' });
  await h.run(1);
  assert.equal(c.dimension, 'lw:driftlands', 'the client is told to switch');
  assert.ok(c.received.some((m) => m.t === 'border' && m.radius === 4096), 'and gets the realm border');
  await h.until(() => c.position !== null, 'placed in the realm');
  assert.equal(p.dim, 'lw:driftlands');
  assert.equal(p.phase, 'playing');
  // Standing on something: an island, or the platform built for arrivals.
  const rt = h.server.runtime('lw:driftlands');
  const under = rt.world.getState(Math.floor(p.x), Math.floor(p.y) - 1, Math.floor(p.z));
  assert.equal(content().blocks.solid[under], 1, `standing on solid ground (${content().blocks.defOf(under).id})`);
  assert.equal(rt.creatures.gravityScale, 0.45, 'creatures fall slower here');
  assert.equal(rt.itemEntities.gravityScale, 0.45, 'and so do dropped items');
  // The overworld's spot is its own: the glass is not here.
  assert.notEqual(rt.world.getState(mark.x, mark.y, mark.z), content().blocks.stateOf('lw:glass'));

  // Saved in the realm: on reopening the world the player is still there.
  await h.server.shutdown();
  const h2 = await openHarness(store, await worldId(store));
  const c2 = await h2.join();
  await h2.run(5);
  assert.equal(c2.welcome?.dimension, 'lw:driftlands', 'rejoined in the realm');
  const p2 = me(h2);
  assert.equal(p2.dim, 'lw:driftlands');
  // And home again, where the glass still is.
  c2.send({ t: 'command', text: `/dimension overworld ${home.x.toFixed(1)} ${home.y.toFixed(1)} ${home.z.toFixed(1)}` });
  await h2.run(1);
  await h2.until(() => c2.position !== null, 'back in the overworld');
  await h2.until(() => h2.server.world.isLoaded(mark.x, mark.z), 'overworld chunk loaded');
  assert.equal(h2.server.world.getState(mark.x, mark.y, mark.z), content().blocks.stateOf('lw:glass'), 'overworld blocks kept');
  assert.equal(p2.dim, 'lw:overworld');
  await h2.server.shutdown();
});

test('dimensions: unknown or malformed travel is refused without effect', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'dims-bad', 'D'));
  const c = await h.join();
  await h.run(5);
  for (const bad of ['/dimension nowhere', '/dimension lw:../../x', '/dimension driftlands 99999999999 0 0']) {
    c.send({ t: 'command', text: bad });
    await h.run(1);
  }
  assert.equal(me(h).dim, 'lw:overworld', 'still at home');
  assert.ok(c.notices.some((n) => n.key === 'command.dimension.unknown'), 'unknown dimensions are named as such');
  await h.server.shutdown();
});

test('world border: set by command, saved, keeps players, teleports, chunks and creatures inside', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'border', 'B', 'survive'));
  // A small border round the spawn, set before anyone arrives (so nothing beyond it was ever loaded).
  const spawn = h.server.meta.spawn!;
  const cx = Math.round(spawn.x), cz = Math.round(spawn.z);
  h.server.setBorder('lw:overworld', { x: cx, z: cz, radius: 20 });
  const c = await h.join('Tester', 4);
  await h.run(10);
  const p = me(h);
  assert.deepEqual(c.border, { x: cx, z: cz, radius: 20 }, 'the client knows the border');
  c.send({ t: 'command', text: `/worldborder center ${cx} ${cz}` });
  await h.run(1);
  assert.ok(c.notices.some((n) => n.key === 'command.worldborder.center'));
  // Walking out is refused.
  const before = c.corrections;
  c.move(cx + 25, p.y, p.z);
  await h.run(2);
  assert.ok(c.corrections > before, 'a move past the border is corrected');
  assert.ok(Math.abs(p.x - cx) <= 20, 'the player stayed inside');
  // Teleports stop at the border.
  c.send({ t: 'command', text: `/tp ${cx + 500} 200 ${cz - 500}` });
  await h.run(2);
  assert.ok(Math.abs(p.x - cx) <= 20 && Math.abs(p.z - cz) <= 20, `teleport clamped (${p.x.toFixed(1)}, ${p.z.toFixed(1)})`);
  // No chunk far beyond the border is generated.
  await h.run(40);
  for (const ch of h.server.world.allChunks()) {
    assert.ok(Math.abs(ch.cx * 16 + 8 - cx) <= 20 + 32 + 16 && Math.abs(ch.cz * 16 + 8 - cz) <= 20 + 32 + 16, `chunk ${ch.cx},${ch.cz} is near the border`);
  }
  // A creature outside is put back in.
  const cr = h.server.creatures.spawn('lw:mossback', cx + 0.5, p.y + 1, cz + 0.5);
  assert.ok(cr);
  cr!.x = cx + 60;
  await h.run(12);
  assert.ok(Math.abs(cr!.x - cx) <= 20, 'creatures cannot leave');
  // Nothing can be built beyond it.
  c.send({ t: 'command', text: '/worldborder' });
  await h.run(1);
  assert.ok(c.notices.some((n) => n.key === 'command.worldborder.show' && n.params?.radius === 20));
  // A border too far out is refused; the limit holds.
  c.send({ t: 'command', text: '/worldborder center 7999990 0' });
  await h.run(1);
  assert.ok(c.notices.some((n) => n.key === 'command.worldborder.too_far'));
  // Saved with the world.
  await h.server.shutdown();
  const h2 = await openHarness(store, await worldId(store));
  assert.deepEqual(h2.server.border('lw:overworld'), { x: cx, z: cz, radius: 20 });
  // Shrinking it under a player puts them back inside.
  const c2 = await h2.join('Tester', 4);
  await h2.run(5);
  c2.send({ t: 'command', text: `/worldborder center ${cx + 100} ${cz}` });
  await h2.run(3);
  const q = me(h2);
  assert.ok(Math.abs(q.x - (cx + 100)) <= 20, `pushed inside the moved border (${q.x.toFixed(1)})`);
  assert.ok(c2.notices.some((n) => n.key === 'border.pushed'));
  c2.send({ t: 'command', text: '/worldborder reset' });
  await h2.run(1);
  assert.equal(h2.server.border('lw:overworld').radius, content().dimensions.get('lw:overworld')!.borderRadius);
  await h2.server.shutdown();
});

test('dying in a realm without beds brings you home to the overworld', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'dims-death', 'D', 'survive'));
  const c = await h.join();
  await h.run(5);
  c.send({ t: 'command', text: '/dimension driftlands 0 120 0' });
  await h.run(1);
  await h.until(() => c.position !== null, 'in the realm');
  c.send({ t: 'command', text: '/kill' });
  await h.run(2);
  c.send({ t: 'respawn' });
  await h.run(1);
  assert.equal(c.dimension, 'lw:overworld', 'sent home');
  await h.until(() => c.position !== null, 'respawned');
  assert.equal(me(h).dim, 'lw:overworld');
  await h.server.shutdown();
});

test('portal safety: arriving over open sky builds a platform rather than dropping you into the void', async () => {
  const store = new MemoryStore();
  const id = await newWorld(store, 'dims-void', 'V', 'survive');
  const h = await openHarness(store, id);
  // Find open sky: a column whose whole neighbourhood has no land at all.
  const seedText = h.server.meta.seed;
  const g = createGenerator(content(), 'lw:driftlands', parseSeed(seedText));
  const air = content().blocks.airState;
  let spot: { x: number; z: number } | null = null;
  for (let i = 0; i < 400 && !spot; i++) {
    const cx = (i % 20) * 3 - 30, cz = Math.floor(i / 20) * 3 - 30;
    let empty = true;
    for (let dz = -1; dz <= 1 && empty; dz++) {
      for (let dx = -1; dx <= 1 && empty; dx++) {
        const ch = g.generateChunk(cx + dx, cz + dz);
        for (let lz = 0; lz < 16 && empty; lz += 2) for (let lx = 0; lx < 16 && empty; lx += 2) for (let y = 40; y < 150 && empty; y++) if (ch.getState(lx, y, lz) !== air) empty = false;
      }
    }
    if (empty) spot = { x: cx * 16 + 8, z: cz * 16 + 8 };
  }
  assert.ok(spot, 'found open sky');
  const c = await h.join();
  await h.run(5);
  c.send({ t: 'command', text: `/dimension driftlands ${spot!.x} 100 ${spot!.z}` });
  await h.run(1);
  await h.until(() => c.position !== null, 'arrived');
  const p = me(h);
  const w = h.server.runtime('lw:driftlands').world;
  assert.equal(w.getState(Math.floor(p.x), Math.floor(p.y) - 1, Math.floor(p.z)), content().blocks.stateOf('lw:stone'), 'standing on a stone platform');
  assert.equal(p.flying, false, 'not left hovering');
  assert.ok(Math.abs(p.y - 100) <= 1, 'at the height asked for');
  await h.server.shutdown();
});
