import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BASE_PACK, createGenerator, dimensionEnabled, loadContent } from '../src/content/content.ts';
import { parseSeed } from '../src/core/rng.ts';
import { MemoryStore } from '../src/server/save/store.ts';
import { listWorlds } from '../src/server/save/worldStorage.ts';
import type { ServerPlayer } from '../src/server/gameServer.ts';
import { content } from './helpers.ts';
import { newWorld, openHarness, type Harness, type TestClient } from './serverHarness.ts';

const me = (h: Harness): ServerPlayer => h.server.allPlayers.find((p) => p.phase === 'playing' || p.phase === 'spawning')!;
const worldId = async (store: MemoryStore): Promise<string> => (await listWorlds(store))[0]!.id;
const S = (id: string): number => content().blocks.stateOf(id);
const air = (): number => content().blocks.airState;

test('dimension registry: three realms, described in data and checked at load', () => {
  const c = content();
  assert.deepEqual([...c.dimensions.keys()], ['lw:overworld', 'lw:cinderdeep', 'lw:stillvoid']);
  for (const d of c.dimensions.values()) assert.ok(dimensionEnabled(d));
  const deep = c.dimensions.get('lw:cinderdeep')!;
  assert.equal(deep.coordinateScale, 0.125, 'eight overworld blocks to one');
  assert.equal(deep.hasSkyLight, false);
  assert.equal(deep.portalTo, 'lw:overworld');
  assert.equal(c.dimensions.get('lw:stillvoid')!.bossArena?.boss, 'lw:shardwarden');
  const broken = (patch: Record<string, unknown>) => () =>
    loadContent({ ...BASE_PACK, dimensions: [...BASE_PACK.dimensions, { ...deep, id: 'lw:broken', ...patch }] as typeof BASE_PACK.dimensions });
  assert.throws(broken({ generator: 'nope' }), /unknown generator/);
  assert.throws(broken({ gravityScale: 0 }), /gravityScale/);
  assert.throws(broken({ buildMaxY: 9999 }), /build limits/);
  assert.throws(broken({ minY: -48 }), /same minY and sectionCount/);
  assert.throws(broken({ borderRadius: 1e12 }), /borderRadius/);
  assert.throws(broken({ platformBlock: 'lw:nothing' }), /platformBlock/);
  assert.throws(broken({ bossArena: { boss: 'lw:mossback', x: 0, z: 0 } }), /not a boss/);
});

test('the Cinderdeep: caverns between an unbreakable floor and ceiling, a magma sea, regions, ore and keeps', () => {
  const g = createGenerator(content(), 'lw:cinderdeep', parseSeed('deep'));
  const g2 = createGenerator(content(), 'lw:cinderdeep', parseSeed('deep'));
  const biomes = new Set<number>();
  let magma = 0, ore = 0, open = 0, solid = 0;
  for (let cz = -4; cz < 4; cz++) {
    for (let cx = -4; cx < 4; cx++) {
      const a = g.generateChunk(cx, cz);
      const b = g2.generateChunk(cx, cz);
      for (let lz = 0; lz < 16; lz += 5) {
        for (let lx = 0; lx < 16; lx += 5) {
          biomes.add(a.biomes[(lz << 4) | lx]!);
          assert.equal(a.getState(lx, 0, lz), S('lw:deepbed'), 'deepbed floor');
          assert.equal(a.getState(lx, 128, lz), S('lw:deepbed'), 'deepbed ceiling');
          for (let y = 1; y < 128; y++) {
            const s = a.getState(lx, y, lz);
            assert.equal(s, b.getState(lx, y, lz), 'deterministic');
            if (s === S('lw:magma')) {
              magma++;
              assert.ok(y <= 31, 'magma only in the sea');
            }
            if (s === S('lw:ember_ore')) ore++;
            if (s === air()) open++;
            else solid++;
          }
        }
      }
    }
  }
  assert.ok(magma > 0, 'a magma sea');
  assert.ok(open > solid * 0.2 && solid > open * 0.2, `caverns, not solid rock or empty space (${open} open, ${solid} solid)`);
  assert.ok(biomes.size >= 2, `more than one region (${biomes.size})`);
  // Ore and keeps over a wider area.
  const keep = (g as unknown as { structures: { locate(set: string, x: number, z: number, r: number): { cx: number; cz: number } | null } }).structures.locate('ember_keeps', 0, 0, 20);
  assert.ok(keep, 'an ember keep nearby');
  let chests = 0;
  for (let dz = -1; dz <= 1; dz++) {
    for (let dx = -1; dx <= 1; dx++) {
      const chunk = g.generateChunk(Math.floor(keep!.cx / 16) + dx, Math.floor(keep!.cz / 16) + dz);
      chests += [...chunk.blockEntities.values()].filter((be) => be.data?.loot === 'chests/ember_keep').length;
    }
  }
  assert.equal(chests, 1, 'the keep has its chest of loot');
  assert.ok(ore > 0, 'ember ore in the rock');
});

test('the Stillvoid: islands in an empty sky, a large island at the centre for the arena', () => {
  const g = createGenerator(content(), 'lw:stillvoid', parseSeed('void'));
  const centre = g.generateChunk(0, 0);
  let top = 191;
  while (top > -64 && centre.getState(4, top, 4) === air()) top--;
  assert.ok(top >= 60 && top <= 68, `the central island's surface is near y 64 (${top})`);
  assert.equal(centre.getState(4, top, 4), S('lw:pale_moss'), 'grassed with pale moss');
  let land = 0, sky = 0;
  for (let cz = -12; cz < 12; cz += 3) {
    for (let cx = -12; cx < 12; cx += 3) {
      if (Math.abs(cx) < 4 && Math.abs(cz) < 4) continue;
      const ch = g.generateChunk(cx, cz);
      let any = false;
      for (let y = -64; y < 192 && !any; y++) for (let lz = 0; lz < 16 && !any; lz += 4) for (let lx = 0; lx < 16 && !any; lx += 4) if (ch.getState(lx, y, lz) !== air()) any = true;
      if (any) land++;
      else sky++;
    }
  }
  assert.ok(land > 0 && sky > 0, `outer islands and open sky (${land}, ${sky})`);
});

/** Puts a frame of scorchstone around a 2 by 3 opening at (x..x+1, y..y+2, z), facing along x. */
const buildFrame = (h: Harness, x: number, y: number, z: number): void => {
  for (let i = -1; i <= 2; i++) for (let k = -1; k <= 3; k++) h.server.setBlock(x + i, y + k, z, i === -1 || i === 2 || k === -1 || k === 3 ? S('lw:scorchstone') : air());
};

const walkInto = async (h: Harness, c: TestClient, x: number, y: number, z: number): Promise<void> => {
  const p = me(h);
  p.x = x;
  p.y = y;
  p.z = z;
  c.position = null;
  await h.run(1);
};

test('portals: a lit frame carries you to the Cinderdeep at an eighth of the distance, builds a way back, and links both ends', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'portals', 'P', 'survive'));
  const c = await h.join();
  await h.run(10);
  const p = me(h);
  const fx = Math.floor(p.x) + 2, fy = Math.floor(p.y) + 1, fz = Math.floor(p.z) + 2;
  buildFrame(h, fx, fy, fz);
  c.send({ t: 'command', text: '/give firestriker' });
  await h.run(1);
  // Struck on a side pillar, whose nearest open side is outside the frame.
  c.send({ t: 'use', x: fx - 1, y: fy + 1, z: fz });
  await h.run(2);
  assert.equal(content().blocks.defOf(h.server.world.getState(fx, fy, fz)).id, 'lw:rift', 'the opening filled with rift');
  assert.equal(content().blocks.getProperty(h.server.world.getState(fx + 1, fy + 2, fz), 'axis'), 'x');
  assert.ok(c.notices.some((n) => n.key === 'portal.lit'));
  assert.deepEqual(h.server.meta.portals?.['lw:overworld']?.[0], { x: fx, y: fy, z: fz, axis: 'x' }, 'recorded');

  // Standing in it for a moment carries you through.
  await walkInto(h, c, fx + 0.5, fy, fz + 0.5);
  await h.run(30);
  assert.equal(p.dim, 'lw:overworld', 'not yet');
  await h.run(40);
  assert.equal(c.dimension, 'lw:cinderdeep', 'through to the Cinderdeep');
  await h.until(() => c.position !== null, 'arrived');
  assert.ok(Math.abs(p.x - fx / 8) < 20 && Math.abs(p.z - fz / 8) < 20, `about an eighth of the way (${p.x.toFixed(1)}, ${p.z.toFixed(1)})`);
  const w = h.server.runtime('lw:cinderdeep').world;
  assert.ok(content().blocks.hasTag(w.getState(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)), 'portal'), 'arrived standing in a new portal');
  const under = w.getState(Math.floor(p.x), Math.floor(p.y) - 1, Math.floor(p.z));
  assert.equal(content().blocks.defOf(under).id, 'lw:scorchstone', 'on its frame');
  assert.equal(h.server.meta.portals?.['lw:cinderdeep']?.length, 1, 'and it is recorded');
  // Standing on in the arrival portal does not bounce you back.
  await h.run(80);
  assert.equal(p.dim, 'lw:cinderdeep', 'no bounce');
  // Step out and back in: home through the same pair of portals.
  const back = { x: p.x, y: p.y, z: p.z };
  await walkInto(h, c, back.x + 3, back.y, back.z);
  await walkInto(h, c, back.x, back.y, back.z);
  await h.run(65);
  await h.until(() => c.position !== null && p.dim === 'lw:overworld', 'home');
  assert.ok(Math.abs(p.x - (fx + 0.5)) < 1.5 && Math.abs(p.z - (fz + 0.5)) < 1.5, `back at the first portal (${p.x.toFixed(1)}, ${p.z.toFixed(1)})`);
  assert.equal(h.server.meta.portals?.['lw:overworld']?.length, 1, 'no extra portal made');

  // Breaking the frame puts the rift out.
  h.server.setBlock(fx - 1, fy + 1, fz, air());
  await h.run(1);
  assert.equal(h.server.world.getState(fx, fy, fz), air(), 'the rift went with its frame');
  assert.equal(h.server.meta.portals?.['lw:overworld']?.length, 0, 'and is forgotten');
  await h.server.shutdown();
});

test('portal safety: the site search avoids magma and heat, and is the same every time', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'portal-site', 'Q', 'build'));
  const c = await h.join();
  await h.run(5);
  c.send({ t: 'command', text: '/dimension cinderdeep 40 40 40' });
  await h.run(1);
  await h.until(() => c.position !== null, 'in the Cinderdeep');
  const rt = h.server.runtime('lw:cinderdeep');
  const site = h.server.inDim(rt, () => h.server.findPortalSite(40, 40, 40, 'x'));
  const again = h.server.inDim(rt, () => h.server.findPortalSite(40, 40, 40, 'x'));
  assert.deepEqual(site, again, 'deterministic');
  if (site) {
    const b = content().blocks;
    for (let i = 0; i < 2; i++) {
      assert.equal(b.solid[rt.world.getState(site.x + i, site.y - 1, site.z)], 1, 'solid footing');
      for (let k = 0; k < 3; k++) assert.equal(rt.world.getState(site.x + i, site.y + k, site.z), air(), 'headroom');
    }
    for (let dx = -1; dx <= 2; dx++) for (let dz = -1; dz <= 1; dz++) for (let k = -1; k <= 3; k++) assert.ok(!b.hasTag(rt.world.getState(site.x + dx, site.y + k, site.z + dz), 'hot'), 'no magma beside it');
  }
  await h.server.shutdown();
});

/** A gate ring of 12 frames around a 3 by 3 opening centred on (x, y, z). */
const buildGate = (h: Harness, x: number, y: number, z: number): void => {
  for (let dz = -2; dz <= 2; dz++) {
    for (let dx = -2; dx <= 2; dx++) {
      const corner = Math.abs(dx) === 2 && Math.abs(dz) === 2;
      const ring = !corner && (Math.abs(dx) === 2 || Math.abs(dz) === 2);
      h.server.setBlock(x + dx, y, z + dz, ring ? S('lw:gate_frame') : air());
      h.server.setBlock(x + dx, y - 1, z + dz, S('lw:stone'));
    }
  }
};

test('the Stillvoid gate: a Void Key wakes a ring of gate frames; through it the arena and its boss', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'gate', 'G', 'survive'));
  const c = await h.join();
  await h.run(10);
  const p = me(h);
  // Or a passing skulker now and then kills the idle test player.
  c.send({ t: 'command', text: '/gamerule creatureSpawning false' });
  const gx = Math.floor(p.x) + 4, gy = Math.floor(p.y), gz = Math.floor(p.z);
  buildGate(h, gx, gy, gz);
  // Without the key, nothing.
  c.send({ t: 'use', x: gx + 2, y: gy, z: gz });
  await h.run(1);
  assert.ok(c.notices.some((n) => n.key === 'gate.no_key'));
  // With a gap in the ring, nothing.
  h.server.setBlock(gx + 2, gy, gz + 1, air());
  c.send({ t: 'command', text: '/give void_key 2' });
  await h.run(1);
  c.send({ t: 'use', x: gx + 2, y: gy, z: gz });
  await h.run(1);
  assert.ok(c.notices.some((n) => n.key === 'gate.incomplete'));
  h.server.setBlock(gx + 2, gy, gz + 1, S('lw:gate_frame'));
  c.send({ t: 'use', x: gx + 2, y: gy, z: gz });
  await h.run(1);
  assert.ok(c.notices.some((n) => n.key === 'gate.opened'));
  for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) assert.equal(content().blocks.getProperty(h.server.world.getState(gx + dx, gy, gz + dz), 'axis'), 'y');
  assert.equal(c.count('lw:void_key'), 1, 'the key was used');

  await walkInto(h, c, gx + 0.5, gy, gz + 0.5);
  await h.run(65);
  assert.equal(c.dimension, 'lw:stillvoid');
  await h.until(() => c.position !== null, 'arrived on the central island');
  assert.ok(Math.abs(p.x) < 40 && Math.abs(p.z - 34) < 12, `near the arrival point (${p.x.toFixed(1)}, ${p.z.toFixed(1)})`);
  // The arena rises and the boss appears.
  await h.until(() => h.server.runtime('lw:stillvoid').bosses.arenaById('lw:stillvoid#main') !== undefined, 'arena built', 200);
  const rt = h.server.runtime('lw:stillvoid');
  const boss = [...rt.creatures.all.values()].find((x) => x.def.id === 'lw:shardwarden');
  assert.ok(boss, 'the Shardwarden is here');
  const arena = rt.bosses.arenaById('lw:stillvoid#main')!;
  assert.equal(arena.pillars.length, 4);
  for (const pl of arena.pillars) assert.equal(content().blocks.defOf(rt.world.getState(pl.x, pl.y - 1, pl.z)).id, 'lw:void_bricks', 'pillars of void bricks');
  await h.until(() => c.received.some((m) => m.t === 'bossBar' && m.visible), 'the boss bar shows', 40);
  // Defeated: a gate home opens at the heart of the arena, and the boss is gone for good.
  for (const pl of arena.pillars) pl.alive = false;
  boss!.hurt = 0;
  rt.creatures.damage(boss!, 1000, { playerId: p.id });
  await h.run(6);
  assert.equal(arena.status, 'defeated');
  assert.ok(c.notices.some((n) => n.key === 'boss.defeated'));
  assert.equal(content().blocks.getProperty(rt.world.getState(arena.x, arena.y, arena.z), 'axis'), 'y', 'the return gate is open');
  assert.ok(c.received.some((m) => m.t === 'bossBar' && !m.visible), 'the bar goes away');
  await walkInto(h, c, arena.x + 0.5, arena.y, arena.z + 0.5);
  // (After the arrival cooldown, then the usual moment in the rift.)
  await h.until(() => c.dimension === 'lw:overworld', 'home through the return gate', 300);
  await h.until(() => c.position !== null, 'home');
  // Saved: coming back later finds no boss and the arena still defeated.
  await h.server.shutdown();
  const h2 = await openHarness(store, await worldId(store));
  assert.equal(h2.server.runtime('lw:stillvoid').bosses.arenaById('lw:stillvoid#main')?.status, 'defeated', 'remembered');
  await h2.server.shutdown();
});

test('boss: phases by health, a crystal shield, telegraphed attacks, saved mid-fight, loot and a way home when it falls', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'boss', 'B', 'build'));
  const c = await h.join();
  await h.run(10);
  // The test arena: any boss at any phase.
  c.send({ t: 'command', text: '/boss spawn shardwarden 2' });
  await h.run(2);
  const ow = h.server.runtime('lw:overworld');
  let boss = [...ow.creatures.all.values()].find((x) => x.def.id === 'lw:shardwarden')!;
  assert.ok(boss, 'spawned');
  assert.equal(boss.health, 180, 'at the health where phase 2 begins');
  const crystals = () => [...ow.creatures.all.values()].filter((x) => x.def.id === 'lw:focus_crystal');
  assert.equal(crystals().length, 4, 'phase 2 raises four crystals');
  assert.ok(ow.bosses.shielded(boss), 'shielded');
  assert.equal(ow.creatures.damage(boss, 20, {}), 0, 'no damage through the shield');
  // Telegraphs: within a few attacks, outlines are sent before anything lands.
  await h.until(() => c.received.some((m) => m.t === 'outline'), 'an attack is announced', 300);
  // Saved mid-fight and back: phase, health and which crystals stand all survive.
  ow.creatures.damage(crystals()[0]!, 50, { playerId: me(h).id });
  await h.run(1);
  assert.equal(crystals().length, 3);
  await h.server.shutdown();
  const h2 = await openHarness(store, await worldId(store));
  await h2.join();
  await h2.run(20);
  const ow2 = h2.server.runtime('lw:overworld');
  boss = [...ow2.creatures.all.values()].find((x) => x.def.id === 'lw:shardwarden')!;
  assert.ok(boss, 'the boss came back');
  assert.equal(boss.health, 180);
  assert.equal((boss.extra as { phase: number }).phase, 1, 'still in its second phase');
  assert.equal([...ow2.creatures.all.values()].filter((x) => x.def.id === 'lw:focus_crystal').length, 3, 'the broken crystal stays broken');
  assert.equal(ow2.bosses.arenaById('lw:overworld#test')!.pillars.filter((p) => p.alive).length, 3);
  // Break the rest: the shield drops.
  for (const cr of [...ow2.creatures.all.values()].filter((x) => x.def.id === 'lw:focus_crystal')) ow2.creatures.damage(cr, 50, { playerId: 'x' });
  await h2.run(1);
  assert.equal(ow2.bosses.shielded(boss), false, 'shield down');
  boss.hurt = 0;
  assert.ok(ow2.creatures.damage(boss, 120, {}) > 0, 'damage lands');
  await h2.run(5);
  assert.equal((boss.extra as { phase: number }).phase, 2, 'enraged below a quarter');
  // Phase 3 calls minions in time.
  await h2.until(() => [...ow2.creatures.all.values()].some((x) => x.def.id === 'lw:shard_sentinel'), 'minions summoned', 600);
  boss.hurt = 0;
  ow2.creatures.damage(boss, 500, { playerId: 'x' });
  await h2.run(2);
  assert.ok(![...ow2.creatures.all.values()].some((x) => x.extra?.arena === 'lw:overworld#test'), 'boss, crystals and minions gone');
  assert.ok([...ow2.itemEntities.all.values()].some((e) => e.stack.item === 'lw:warden_core'), 'the Warden Core drops');
  assert.equal(ow2.bosses.arenaById('lw:overworld#test')!.status, 'defeated');
  await h2.server.shutdown();
});

test('dimensions: travel and back; each keeps its own blocks and saves; the player is saved where they are', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'dims', 'D', 'survive'));
  const c = await h.join();
  await h.run(10);
  const p = me(h);
  const home = { x: p.x, y: p.y, z: p.z };
  const mark = { x: Math.floor(p.x) + 2, y: Math.floor(p.y) + 3, z: Math.floor(p.z) };
  h.server.setBlock(mark.x, mark.y, mark.z, S('lw:glass'));

  c.send({ t: 'command', text: '/dimension cinderdeep 0 64 0' });
  await h.run(1);
  assert.equal(c.dimension, 'lw:cinderdeep');
  assert.ok(c.received.some((m) => m.t === 'border' && m.radius === 987500), 'the realm border');
  await h.until(() => c.position !== null, 'placed in the realm');
  assert.equal(p.phase, 'playing');
  const rt = h.server.runtime('lw:cinderdeep');
  const under = rt.world.getState(Math.floor(p.x), Math.floor(p.y) - 1, Math.floor(p.z));
  assert.equal(content().blocks.solid[under], 1, `standing on something (${content().blocks.defOf(under).id})`);
  assert.ok(!content().blocks.hasTag(rt.world.getState(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)), 'hot'), 'not in magma');
  assert.ok(p.y > 1 && p.y < 128, `inside the caverns, not on the roof (${p.y})`);
  assert.notEqual(rt.world.getState(mark.x, mark.y, mark.z), S('lw:glass'));

  await h.server.shutdown();
  const h2 = await openHarness(store, await worldId(store));
  const c2 = await h2.join();
  await h2.run(5);
  assert.equal(c2.welcome?.dimension, 'lw:cinderdeep', 'rejoined in the realm');
  const p2 = me(h2);
  c2.send({ t: 'command', text: `/dimension overworld ${home.x.toFixed(1)} ${home.y.toFixed(1)} ${home.z.toFixed(1)}` });
  await h2.run(1);
  await h2.until(() => c2.position !== null, 'back in the overworld');
  await h2.until(() => h2.server.world.isLoaded(mark.x, mark.z), 'overworld chunk loaded');
  assert.equal(h2.server.world.getState(mark.x, mark.y, mark.z), S('lw:glass'), 'overworld blocks kept');
  assert.equal(p2.dim, 'lw:overworld');
  await h2.server.shutdown();
});

test('dimensions: unknown or malformed travel is refused without effect', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'dims-bad', 'D'));
  const c = await h.join();
  await h.run(5);
  for (const bad of ['/dimension nowhere', '/dimension driftlands', '/dimension lw:../../x', '/dimension cinderdeep 99999999999 0 0']) {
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
  const spawn = h.server.meta.spawn!;
  const cx = Math.round(spawn.x), cz = Math.round(spawn.z);
  h.server.setBorder('lw:overworld', { x: cx, z: cz, radius: 20 });
  const c = await h.join('Tester', 4);
  await h.run(10);
  const p = me(h);
  assert.deepEqual(c.border, { x: cx, z: cz, radius: 20 }, 'the client knows the border');
  const before = c.corrections;
  c.move(cx + 25, p.y, p.z);
  await h.run(2);
  assert.ok(c.corrections > before, 'a move past the border is corrected');
  c.send({ t: 'command', text: `/tp ${cx + 500} 200 ${cz - 500}` });
  await h.run(2);
  assert.ok(Math.abs(p.x - cx) <= 20 && Math.abs(p.z - cz) <= 20, 'teleport clamped');
  await h.run(40);
  for (const ch of h.server.world.allChunks()) assert.ok(Math.abs(ch.cx * 16 + 8 - cx) <= 20 + 32 + 16 && Math.abs(ch.cz * 16 + 8 - cz) <= 20 + 32 + 16, `chunk ${ch.cx},${ch.cz} is near the border`);
  const cr = h.server.creatures.spawn('lw:mossback', cx + 0.5, p.y + 1, cz + 0.5)!;
  cr.x = cx + 60;
  await h.run(12);
  assert.ok(Math.abs(cr.x - cx) <= 20, 'creatures cannot leave');
  c.send({ t: 'command', text: '/worldborder center 7999990 0' });
  await h.run(1);
  assert.ok(c.notices.some((n) => n.key === 'command.worldborder.too_far'));
  await h.server.shutdown();
  const h2 = await openHarness(store, await worldId(store));
  assert.deepEqual(h2.server.border('lw:overworld'), { x: cx, z: cz, radius: 20 }, 'saved');
  const c2 = await h2.join('Tester', 4);
  await h2.run(5);
  c2.send({ t: 'command', text: `/worldborder center ${cx + 100} ${cz}` });
  await h2.run(3);
  assert.ok(Math.abs(me(h2).x - (cx + 100)) <= 20, 'pushed inside the moved border');
  assert.ok(c2.notices.some((n) => n.key === 'border.pushed'));
  c2.send({ t: 'command', text: '/worldborder reset' });
  await h2.run(1);
  assert.equal(h2.server.border('lw:overworld').radius, content().dimensions.get('lw:overworld')!.borderRadius);
  await h2.server.shutdown();
});

test('dying where beds do not work brings you home to the overworld', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'dims-death', 'D', 'survive'));
  const c = await h.join();
  await h.run(5);
  c.send({ t: 'command', text: '/dimension cinderdeep 0 64 0' });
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

test('arriving over open sky builds a platform rather than dropping you into the void', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'dims-void', 'V', 'survive'));
  const g = createGenerator(content(), 'lw:stillvoid', parseSeed(h.server.meta.seed));
  let spot: { x: number; z: number } | null = null;
  for (let i = 0; i < 400 && !spot; i++) {
    const cx = (i % 20) * 3 - 30, cz = Math.floor(i / 20) * 3 - 30;
    if (Math.abs(cx) < 6 && Math.abs(cz) < 6) continue;
    let empty = true;
    for (let dz = -1; dz <= 1 && empty; dz++) {
      for (let dx = -1; dx <= 1 && empty; dx++) {
        const ch = g.generateChunk(cx + dx, cz + dz);
        for (let lz = 0; lz < 16 && empty; lz += 2) for (let lx = 0; lx < 16 && empty; lx += 2) for (let y = 20; y < 120 && empty; y++) if (ch.getState(lx, y, lz) !== air()) empty = false;
      }
    }
    if (empty) spot = { x: cx * 16 + 8, z: cz * 16 + 8 };
  }
  assert.ok(spot, 'found open sky');
  const c = await h.join();
  await h.run(5);
  c.send({ t: 'command', text: `/dimension stillvoid ${spot!.x} 80 ${spot!.z}` });
  await h.run(1);
  await h.until(() => c.position !== null, 'arrived');
  const p = me(h);
  const w = h.server.runtime('lw:stillvoid').world;
  assert.equal(w.getState(Math.floor(p.x), Math.floor(p.y) - 1, Math.floor(p.z)), S('lw:voidstone'), 'standing on a voidstone platform');
  assert.equal(p.flying, false);
  await h.server.shutdown();
});
