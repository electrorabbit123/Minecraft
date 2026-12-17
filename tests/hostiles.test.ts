import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryStore } from '../src/server/save/store.ts';
import { content } from './helpers.ts';
import { TestClient, newWorld, openHarness, type Harness } from './serverHarness.ts';

const me = (h: Harness) => h.server.players.find((p) => p.phase === 'playing')!;

/** A flat stone floor with open air above, around the player; returns its floor level (feet y). */
const arena = async (h: Harness, c: TestClient, roofed = false): Promise<{ x: number; y: number; z: number }> => {
  const p = me(h);
  const { blocks } = content();
  const x = Math.floor(p.x), z = Math.floor(p.z);
  const y = h.server.world.getHeight(x, z) + 1;
  for (let dx = -14; dx <= 14; dx++) {
    for (let dz = -8; dz <= 8; dz++) {
      h.server.setBlock(x + dx, y - 1, z + dz, blocks.stateOf('lw:stone'));
      for (let dy = 0; dy < 5; dy++) h.server.setBlock(x + dx, y + dy, z + dz, blocks.airState);
      if (roofed) h.server.setBlock(x + dx, y + 5, z + dz, blocks.stateOf('lw:stone'));
    }
  }
  c.send({ t: 'command', text: `/tp ${x + 0.5} ${y} ${z + 0.5}` });
  await h.run(5);
  return { x, y, z };
};

test('hostiles: melee attackers chase and hurt survival players (armor helps), knock them back, can kill', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'hostile-melee', 'S', 'survive'));
  const c = await h.join();
  await h.run(20);
  h.server.meta.rules.creatureSpawning = false;
  c.send({ t: 'command', text: '/kill creatures' });
  c.send({ t: 'command', text: '/time set midnight' });
  const a = await arena(h, c, true);
  const p = me(h);
  const g = h.server.creatures.spawn('lw:gloomwalker', a.x + 6.5, a.y, a.z + 0.5, { persistent: false })!;
  const hp0 = p.vitals.health;
  for (let i = 0; i < 200 && p.vitals.health === hp0; i++) await h.run(1);
  assert.ok(p.vitals.health < hp0, 'the gloomwalker reached the player and hit them');
  assert.equal(g.goal, 'attack');
  assert.ok(c.received.some((m) => m.t === 'knockback'), 'the player was knocked back');
  assert.ok(c.received.some((m) => m.t === 'creatureEvent' && m.event === 'attack' && m.id === g.id), 'the attack is shown');
  // Armor reduces the hits.
  c.send({ t: 'command', text: '/heal' });
  c.send({ t: 'command', text: '/give glimmer_cuirass' });
  await h.run(2);
  c.send({ t: 'select', slot: c.inventory.findIndex((s) => s?.item === 'lw:glimmer_cuirass') });
  c.send({ t: 'useItem', state: 'start' });
  await h.run(2);
  const before = p.vitals.health;
  for (let i = 0; i < 60 && p.vitals.health === before; i++) await h.run(1);
  assert.ok(before - p.vitals.health < 3 && before - p.vitals.health > 0, `armor softened the hit (${before - p.vitals.health})`);
  // Left alone, it kills: the death names the creature.
  p.vitals.health = 1;
  for (let i = 0; i < 100 && !p.dead; i++) await h.run(1);
  assert.equal(p.dead, true);
  const death = c.received.find((m) => m.t === 'death') as { cause: string; by?: string };
  assert.equal(death.cause, 'creature');
  assert.equal(death.by, 'lw:gloomwalker');
  // Creative players are ignored.
  c.send({ t: 'respawn' });
  await h.run(5);
  c.send({ t: 'command', text: '/gamemode creative' });
  await arena(h, c, true);
  await h.run(60);
  assert.notEqual(g.targetPlayer && h.server.creatures.all.has(g.id) ? g.goal : 'none', 'attack', 'no attacking creative players');
  await h.server.shutdown();
});

test('hostiles: ranged attackers shoot thorns; players shoot arrows; daylight burns; peaceful removes them', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'hostile-ranged', 'S', 'survive'));
  const c = await h.join();
  await h.run(20);
  h.server.meta.rules.creatureSpawning = false;
  c.send({ t: 'command', text: '/kill creatures' });
  c.send({ t: 'command', text: '/time set midnight' });
  const a = await arena(h, c, true);
  const p = me(h);
  const s = h.server.creatures.spawn('lw:thornslinger', a.x + 9.5, a.y, a.z + 0.5, { persistent: false })!;
  const hp0 = p.vitals.health;
  let sawThorn = false;
  for (let i = 0; i < 240 && p.vitals.health === hp0; i++) {
    await h.run(1);
    if (h.server.creatures.projectiles.size > 0) sawThorn = true;
  }
  assert.ok(sawThorn, 'a thorn was fired');
  assert.ok(c.received.some((m) => m.t === 'projectiles'), 'projectiles are sent to the client');
  assert.ok(p.vitals.health < hp0, 'a thorn hit the player');
  const killed = (c.received as { t: string; cause?: string }[]).filter((m) => m.t === 'death');
  assert.equal(killed.length, 0);

  // The player answers with a bow: draw for a second and let go.
  c.send({ t: 'command', text: '/heal' });
  c.send({ t: 'command', text: '/give shortbow' });
  c.send({ t: 'command', text: '/give thorn_arrow 16' });
  await h.run(3);
  c.send({ t: 'select', slot: c.inventory.findIndex((st) => st?.item === 'lw:shortbow') });
  const health0 = s.health;
  for (let shot = 0; shot < 6 && h.server.creatures.all.has(s.id) && s.health === health0; shot++) {
    // Aim straight at its chest.
    const dx = s.x - p.x, dz = s.z - p.z, dy = s.y + 1.2 - (p.y + 1.62);
    const yaw = Math.atan2(dx, -dz);
    const pitch = Math.atan2(dy, Math.hypot(dx, dz)) + 0.03;
    c.send({ t: 'move', seq: ++c.seq, x: p.x, y: p.y, z: p.z, yaw, pitch, onGround: true, flags: 0 });
    await h.run(1);
    c.send({ t: 'useItem', state: 'start' });
    await h.run(22);
    c.send({ t: 'useItem', state: 'stop' });
    await h.run(20);
  }
  assert.ok(!h.server.creatures.all.has(s.id) || s.health < health0, 'an arrow hit the thornslinger');
  assert.ok(c.count('lw:thorn_arrow') < 16, 'arrows were used');
  assert.ok((c.inventory.find((st) => st?.item === 'lw:shortbow')?.data?.damage ?? 0) > 0, 'the bow wore');

  // Daylight burns creatures of the dark that stand in the open.
  const { blocks } = content();
  for (let dx = -14; dx <= 14; dx++) for (let dz = -8; dz <= 8; dz++) h.server.setBlock(a.x + dx, a.y + 5, a.z + dz, blocks.airState);
  c.send({ t: 'command', text: '/time set noon' });
  c.send({ t: 'command', text: '/gamemode creative' });
  await h.run(5);
  const burner = h.server.creatures.spawn('lw:gloomwalker', a.x - 8.5, a.y, a.z + 0.5, { persistent: false })!;
  const b0 = burner.health;
  await h.run(60);
  assert.ok(!h.server.creatures.all.has(burner.id) || burner.health < b0, 'it burns in the sun');
  // Peaceful clears hostiles away.
  const another = h.server.creatures.spawn('lw:cave_skitter', a.x - 4.5, a.y, a.z + 0.5, { persistent: false })!;
  c.send({ t: 'command', text: '/difficulty peaceful' });
  await h.run(3);
  assert.equal(h.server.creatures.all.has(another.id), false, 'peaceful removes hostile creatures');
  await h.server.shutdown();
});

test('hostiles: only spawn in darkness', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'hostile-spawn', 'S', 'survive'));
  const c = await h.join();
  await h.run(20);
  const a = await arena(h, c, false);
  const cs = h.server.creatures;
  const defs = [...content().creatures.defs.values()].filter((d) => d.category === 'hostile' && d.spawn);
  // Daylight, open sky: nothing.
  let placed = 0;
  for (let i = 0; i < 30; i++) placed += cs.trySpawnHostile(defs, a.x + 3 + (i % 8), a.y, a.z + 3, true);
  assert.equal(placed, 0, 'no hostiles in daylight');
  // Night outdoors: some.
  for (let i = 0; i < 30 && placed === 0; i++) placed += cs.trySpawnHostile(defs, a.x + 3 + (i % 8), a.y, a.z + 3, false);
  assert.ok(placed > 0, 'hostiles at night');
  // A torch nearby keeps them away even at night.
  const { blocks } = content();
  for (const cr of [...cs.all.values()]) cs.remove(cr.id);
  h.server.setBlock(a.x - 6, a.y, a.z - 6, blocks.stateOf('lw:torch'));
  await h.run(3);
  let lit = 0;
  for (let i = 0; i < 20; i++) lit += cs.trySpawnHostile(defs, a.x - 6 + (i % 3), a.y, a.z - 5, false);
  assert.equal(lit, 0, 'not next to a torch');
  await h.server.shutdown();
});
