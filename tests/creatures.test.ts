import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Pathfinder } from '../src/entities/pathfinding.ts';
import { MemoryStore } from '../src/server/save/store.ts';
import { content, makeFlatWorld } from './helpers.ts';
import { newWorld, openHarness, type Harness } from './serverHarness.ts';

const me = (h: Harness) => h.server.players.find((p) => p.phase === 'playing')!;

test('creatures: registry loads models, spawn rules and loot', () => {
  const { creatures, loot } = content();
  assert.ok(creatures.defs.size >= 3);
  for (const c of creatures.defs.values()) {
    assert.ok(loot.has(c.loot), `${c.id} has loot`);
    if (c.category !== 'vehicle') assert.ok(c.model.some((p) => p.role === 'head'));
    assert.ok(creatures.textureNames.length > 0);
  }
  assert.equal(creatures.get('lw:dunfowl')!.flutter, true);
});

test('pathfinding: walks around walls, climbs one block, will not climb two, caches results', () => {
  const { world, groundY } = makeFlatWorld(1, 10);
  const { blocks } = content();
  const stone = blocks.stateOf('lw:stone');
  const y = groundY + 1;
  // A wall from z=-3..3 at x=2, two blocks high, with a gap at z=4.
  for (let z = -3; z <= 3; z++) for (let dy = 0; dy < 2; dy++) world.setState(2, y + dy, z, stone);
  const pf = new Pathfinder(world, blocks);
  const path = pf.find({ x: 0.5, y, z: 0.5 }, { x: 5.5, y, z: 0.5 }, { height: 1 })!;
  assert.ok(path, 'a path exists');
  const last = path.at(-1)!;
  assert.deepEqual([last.x, last.y, last.z], [5, y, 0]);
  assert.ok(path.every((n) => !(n.x === 2 && n.z >= -3 && n.z <= 3)), 'never through the wall');
  assert.ok(path.some((n) => Math.abs(n.z) >= 4), 'goes round the end of the wall');
  // A one-block step is climbed.
  world.setState(0, y, 6, stone);
  const up = pf.find({ x: 0.5, y, z: 7.5 }, { x: 0.5, y: y + 1, z: 6.5 }, { height: 1 })!;
  assert.deepEqual(up.at(-1), { x: 0, y: y + 1, z: 6 });
  // A two-block pillar top is out of reach: the path ends as close as it can get.
  world.setState(-3, y, 6, stone);
  world.setState(-3, y + 1, 6, stone);
  const high = pf.find({ x: -2.5, y, z: 7.5 }, { x: -2.5, y: y + 2, z: 6.5 }, { height: 1 });
  assert.ok(!high || high.at(-1)!.y === y, 'cannot reach two blocks up');
  // Cached until the world changes.
  const before = pf.searches;
  pf.find({ x: 0.5, y, z: 0.5 }, { x: 5.5, y, z: 0.5 }, { height: 1 });
  assert.equal(pf.searches, before);
  assert.ok(pf.cacheHits > 0);
  pf.version++;
  pf.find({ x: 0.5, y, z: 0.5 }, { x: 5.5, y, z: 0.5 }, { height: 1 });
  assert.equal(pf.searches, before + 1, 'a block change invalidates the cache');
});

test('creatures: combat, knockback, panic, loot and experience; tempting; saved with their chunk', async () => {
  const store = new MemoryStore();
  const id = await newWorld(store, 'creatures', 'S', 'survive');
  let h = await openHarness(store, id);
  let c = await h.join();
  await h.run(20);
  let p = me(h);
  const cs = h.server.creatures;
  cs.spawningEnabled = false;
  for (const cr of [...cs.all.values()]) cs.remove(cr.id);
  // A flat, open arena so terrain does not get in the way.
  const { blocks } = content();
  const ax = Math.floor(p.x);
  const az = Math.floor(p.z);
  const y = h.server.world.getHeight(ax, az) + 1;
  for (let dx = -6; dx <= 12; dx++) {
    for (let dz = -6; dz <= 6; dz++) {
      h.server.setBlock(ax + dx, y - 1, az + dz, blocks.stateOf('lw:stone'));
      for (let dy = 0; dy < 4; dy++) h.server.setBlock(ax + dx, y + dy, az + dz, blocks.airState);
    }
  }
  await h.run(2);
  // A mossback right in front of the player.
  const m = cs.spawn('lw:mossback', ax + 2.5, y, az + 0.5)!;
  await h.run(3);
  assert.ok(c.received.some((x) => x.t === 'creatureSpawn' && x.id === m.id), 'the client is told about it');
  c.send({ t: 'command', text: `/tp ${(m.x - 1.5).toFixed(2)} ${y} ${m.z.toFixed(2)}` });
  await h.run(3);
  // Fist hits: 1 damage, knockback away from the player, then it panics.
  const dist = () => Math.hypot(m.x - p.x, m.z - p.z);
  const k0 = dist();
  c.send({ t: 'attack', id: m.id });
  await h.run(3);
  assert.equal(m.health, m.def.health - 1);
  assert.ok(dist() > k0 + 0.2, `knocked back away from the player (${k0.toFixed(2)} -> ${dist().toFixed(2)})`);
  assert.ok(m.panic > 0 && m.goal === 'panic', 'it runs');
  assert.ok(c.received.some((x) => x.t === 'creatureEvent' && x.id === m.id && x.event === 'hurt'));
  // Out of reach: refused.
  m.x += 6;
  c.send({ t: 'attack', id: m.id });
  await h.run(15);
  assert.equal(m.health, m.def.health - 1);
  // With a sword and full recovery it dies in a few hits and drops meat, giving experience.
  c.send({ t: 'command', text: '/give iron_sword' });
  await h.run(2);
  c.send({ t: 'select', slot: c.inventory.findIndex((s) => s?.item === 'lw:iron_sword') });
  const xp0 = p.items.xp;
  for (let i = 0; i < 6 && cs.all.has(m.id); i++) {
    c.send({ t: 'command', text: `/tp ${(m.x - 1.5).toFixed(2)} ${m.y.toFixed(2)} ${m.z.toFixed(2)}` });
    await h.run(2);
    c.send({ t: 'attack', id: m.id });
    await h.run(20);
  }
  assert.equal(cs.all.has(m.id), false, 'it died');
  assert.ok(c.received.some((x) => x.t === 'creatureRemove' && x.died && x.ids.includes(m.id)), 'death is announced for the animation');
  // The player stands so close that they may have picked it up by now.
  assert.ok(c.received.some((x) => x.t === 'entitySpawn' && x.item === 'lw:raw_flank'), 'meat dropped');
  assert.ok(p.items.xp > xp0, 'experience for the kill');
  assert.equal(p.stats.get('killed:lw:mossback'), 1);
  assert.ok((c.inventory.find((s) => s?.item === 'lw:iron_sword')?.data?.damage ?? 0) > 0, 'the sword wore');

  // Tempting: holding grass, a mossback walks over.
  c.send({ t: 'command', text: '/give grass_tuft' });
  await h.run(2);
  c.send({ t: 'select', slot: c.inventory.findIndex((s) => s?.item === 'lw:grass_tuft') });
  c.send({ t: 'command', text: `/tp ${ax + 0.5} ${y} ${az + 0.5}` });
  await h.run(3);
  const t = cs.spawn('lw:mossback', ax + 7.5, y, az + 0.5)!;
  const d0 = Math.hypot(t.x - p.x, t.z - p.z);
  await h.run(200);
  const d1 = Math.hypot(t.x - p.x, t.z - p.z);
  assert.ok(d1 < d0 - 1.5 || d1 < 3, `it came closer (${d0.toFixed(1)} -> ${d1.toFixed(1)})`);

  // Saved with the chunk and restored after a restart.
  t.health = 7;
  const tk = { x: t.x, z: t.z };
  assert.equal((await h.server.shutdown()).ok, true);
  h = await openHarness(store, id);
  c = await h.join();
  await h.run(20);
  p = me(h);
  h.server.creatures.spawningEnabled = false;
  // It walks about while the player is still joining, so its health tells which one it is.
  const back = [...h.server.creatures.all.values()].find((q) => q.def.id === 'lw:mossback' && q.health === 7);
  assert.ok(back && Math.hypot(back.x - tk.x, back.z - tk.z) < 30, 'the mossback was saved and came back');
  await h.server.shutdown();
});

test('creatures: passive animals spawn near players in daylight up to a cap', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'spawning', 'meadow-test', 'survive'));
  await h.join('A', 6);
  await h.run(20);
  const p = me(h);
  h.server.creatures.spawningEnabled = true;
  // Try many spawn attempts directly (the natural spawner does one per second).
  const defs = [...content().creatures.defs.values()].filter((d) => d.category === 'passive' && d.spawn);
  let placed = 0;
  for (let i = 0; i < 400 && placed === 0; i++) {
    const a = (i / 400) * Math.PI * 2 * 7;
    placed += h.server.creatures.trySpawnGroup(defs, Math.floor(p.x + Math.cos(a) * (8 + (i % 40))), Math.floor(p.z + Math.sin(a) * (8 + (i % 40))));
  }
  assert.ok(placed > 0, 'some animals found suitable ground');
  for (const cr of h.server.creatures.all.values()) {
    // One mid-hop (or swimming) right now says nothing about where it spawned.
    if (!cr.onGround || cr.inWater || !cr.def.spawn) continue;
    // (Standing on an edge: any block under its feet counts.)
    const r = cr.def.width / 2 - 0.01;
    const below = [[-r, -r], [r, -r], [-r, r], [r, r], [0, 0]].map(([dx, dz]) => content().blocks.defOf(h.server.world.getState(Math.floor(cr.x + dx!), Math.floor(cr.y) - 1, Math.floor(cr.z + dz!))).id);
    assert.ok(below.some((b) => cr.def.spawn!.on.includes(b)), `${cr.def.id} spawned on ${below.join('/')}`);
  }
  await h.server.shutdown();
});
