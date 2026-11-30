import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryStore } from '../src/server/save/store.ts';
import { content } from './helpers.ts';
import { TestClient, newWorld, openHarness, type Harness } from './serverHarness.ts';

const me = (h: Harness) => h.server.players.find((p) => p.phase === 'playing')!;

const arena = async (h: Harness, c: TestClient, water = false): Promise<{ x: number; y: number; z: number }> => {
  const p = me(h);
  const { blocks } = content();
  const x = Math.floor(p.x), z = Math.floor(p.z);
  const y = h.server.world.getHeight(x, z) + 1;
  for (let dx = -12; dx <= 12; dx++) {
    for (let dz = -8; dz <= 8; dz++) {
      h.server.setBlock(x + dx, y - 1, z + dz, blocks.stateOf('lw:stone'));
      for (let dy = 0; dy < 5; dy++) h.server.setBlock(x + dx, y + dy, z + dz, blocks.airState);
    }
  }
  if (water) {
    // A pond east of the player: two deep.
    for (let dx = 3; dx <= 11; dx++) for (let dz = -5; dz <= 5; dz++) {
      h.server.setBlock(x + dx, y - 2, z + dz, blocks.stateOf('lw:stone'));
      h.server.setBlock(x + dx, y - 1, z + dz, blocks.stateOf('lw:water'));
    }
  }
  c.send({ t: 'command', text: `/tp ${x + 0.5} ${y} ${z + 0.5}` });
  await h.run(5);
  return { x, y, z };
};

const lookAt = (c: TestClient, p: { x: number; y: number; z: number }, tx: number, ty: number, tz: number): void => {
  const dx = tx - p.x, dz = tz - p.z, dy = ty - (p.y + 1.62);
  c.send({ t: 'move', seq: ++c.seq, x: p.x, y: p.y, z: p.z, yaw: Math.atan2(dx, -dz), pitch: Math.atan2(dy, Math.hypot(dx, dz)), onGround: true, flags: 0 });
};

test('breeding: two fed adults make a baby that grows (faster when fed)', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'breeding', 'S', 'survive'));
  const c = await h.join();
  await h.run(20);
  h.server.meta.rules.creatureSpawning = false;
  c.send({ t: 'command', text: '/kill creatures' });
  const a = await arena(h, c);
  const cs = h.server.creatures;
  const m1 = cs.spawn('lw:bristlehog', a.x + 2.5, a.y, a.z + 1.5)!;
  const m2 = cs.spawn('lw:bristlehog', a.x + 3.5, a.y, a.z - 1.5)!;
  c.send({ t: 'command', text: '/give apple 8' });
  await h.run(2);
  c.send({ t: 'select', slot: c.inventory.findIndex((s) => s?.item === 'lw:apple') });
  await h.run(1);
  c.send({ t: 'interact', id: m1.id });
  c.send({ t: 'interact', id: m2.id });
  await h.run(2);
  assert.ok(m1.love > 0 && m2.love > 0, 'both are looking for a mate');
  assert.equal(c.count('lw:apple'), 6, 'one apple each');
  let baby: ReturnType<typeof cs.spawn> | undefined;
  for (let i = 0; i < 400 && !baby; i++) {
    await h.run(1);
    baby = [...cs.all.values()].find((x) => x.def.id === 'lw:bristlehog' && x.growth > 0) ?? undefined;
  }
  assert.ok(baby, 'a baby was born');
  assert.equal(m1.love, 0);
  assert.ok(m1.breedCooldown > 0, 'parents rest before breeding again');
  assert.ok(me(h).items.xp > 0, 'breeding gives experience');
  assert.ok(c.received.some((x) => x.t === 'creatureSpawn' && x.id === baby!.id && x.baby), 'the client draws it small');
  const g0 = baby!.growth;
  c.send({ t: 'interact', id: baby!.id });
  await h.run(2);
  assert.ok(baby!.growth < g0 - 1000, 'feeding a baby makes it grow faster');
  // Parents on cooldown are not interested.
  c.send({ t: 'interact', id: m1.id });
  await h.run(2);
  assert.equal(m1.love, 0);
  await h.server.shutdown();
});

test('taming: an emberfox follows its owner and fights what attacks them; mossbacks can be ridden', async () => {
  const store = new MemoryStore();
  const id = await newWorld(store, 'taming', 'S', 'survive');
  let h = await openHarness(store, id);
  let c = await h.join();
  await h.run(20);
  h.server.meta.rules.creatureSpawning = false;
  c.send({ t: 'command', text: '/kill creatures' });
  const a = await arena(h, c);
  const cs = h.server.creatures;
  const fox = cs.spawn('lw:emberfox', a.x + 2.5, a.y, a.z + 0.5)!;
  c.send({ t: 'command', text: '/give raw_fowl 30' });
  await h.run(2);
  c.send({ t: 'select', slot: c.inventory.findIndex((s) => s?.item === 'lw:raw_fowl') });
  for (let i = 0; i < 25 && !fox.owner; i++) {
    c.send({ t: 'command', text: `/tp ${(fox.x - 1.5).toFixed(2)} ${fox.y.toFixed(2)} ${fox.z.toFixed(2)}` });
    await h.run(2);
    c.send({ t: 'interact', id: fox.id });
    await h.run(2);
  }
  assert.equal(fox.owner, 'tester', 'tamed');
  assert.ok(c.notices.some((n) => n.key === 'creature.tamed'));
  // It follows: walk away and it comes after.
  c.send({ t: 'command', text: `/tp ${a.x - 9.5} ${a.y} ${a.z + 0.5}` });
  await h.run(200);
  const p = me(h);
  assert.ok(Math.hypot(fox.x - p.x, fox.z - p.z) < 6, 'the fox caught up');
  // A skitter attacks the owner: the fox fights back.
  c.send({ t: 'command', text: '/time set midnight' });
  const sk = cs.spawn('lw:cave_skitter', p.x + 3, a.y, p.z, { persistent: false })!;
  const sk0 = sk.health;
  for (let i = 0; i < 300 && cs.all.has(sk.id) && sk.health === sk0; i++) await h.run(1);
  assert.ok(!cs.all.has(sk.id) || sk.health < sk0, 'the fox defended its owner');

  // Riding: tame a mossback with apples, then climb on and steer it.
  c.send({ t: 'command', text: '/kill creatures' });
  await h.run(2);
  const m = cs.spawn('lw:mossback', p.x + 2, a.y, p.z)!;
  c.send({ t: 'command', text: '/give apple 30' });
  await h.run(2);
  c.send({ t: 'select', slot: c.inventory.findIndex((s) => s?.item === 'lw:apple') });
  for (let i = 0; i < 25 && !m.owner; i++) {
    c.send({ t: 'command', text: `/tp ${(m.x - 1.5).toFixed(2)} ${m.y.toFixed(2)} ${m.z.toFixed(2)}` });
    await h.run(2);
    c.send({ t: 'interact', id: m.id });
    await h.run(2);
  }
  assert.equal(m.owner, 'tester');
  c.send({ t: 'select', slot: c.inventory.findIndex((s) => s === null) });
  await h.run(1);
  c.send({ t: 'interact', id: m.id });
  await h.run(2);
  assert.equal(m.rider, 'tester', 'riding');
  assert.ok(c.received.some((x) => x.t === 'riding' && x.id === m.id));
  const start = { x: m.x, z: m.z };
  for (let i = 0; i < 40; i++) {
    c.send({ t: 'steer', forward: 1, strafe: 0, jump: false, yaw: Math.PI / 2 });
    await h.run(1);
  }
  assert.ok(m.x - start.x > 2, `the mossback went east (${(m.x - start.x).toFixed(2)})`);
  assert.ok(Math.abs(me(h).x - m.x) < 0.01, 'the rider moves with it');
  c.send({ t: 'dismount' });
  await h.run(2);
  assert.equal(m.rider, '');
  assert.equal(me(h).riding, 0);
  // Tamed creatures stay tamed after a restart.
  const foxId = { x: fox.x, z: fox.z };
  assert.equal((await h.server.shutdown()).ok, true);
  h = await openHarness(store, id);
  c = await h.join();
  await h.run(20);
  const tamed = [...h.server.creatures.all.values()].filter((x) => x.owner === 'tester');
  assert.ok(tamed.length >= 1, `tamed creatures were saved (${foxId.x.toFixed(0)})`);
  await h.server.shutdown();
});

test('rafts float and can be steered on water; fishing lands a catch on a bite', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'rafts', 'S', 'survive'));
  const c = await h.join();
  await h.run(20);
  h.server.meta.rules.creatureSpawning = false;
  c.send({ t: 'command', text: '/kill creatures' });
  const a = await arena(h, c, true);
  const p = me(h);
  const cs = h.server.creatures;
  c.send({ t: 'command', text: '/give raft' });
  c.send({ t: 'command', text: '/give fishing_pole' });
  await h.run(2);
  c.send({ t: 'select', slot: c.inventory.findIndex((s) => s?.item === 'lw:raft') });
  lookAt(c, p, a.x + 4.5, a.y - 0.5, a.z + 0.5);
  await h.run(1);
  c.send({ t: 'useItem', state: 'start' });
  await h.run(20);
  const raft = [...cs.all.values()].find((x) => x.def.id === 'lw:raft');
  assert.ok(raft, 'the raft was put down');
  assert.equal(c.count('lw:raft'), 0);
  assert.ok(raft!.inWater && raft!.y > a.y - 1.2 && raft!.y < a.y, `it floats (${raft!.y.toFixed(2)})`);
  c.send({ t: 'command', text: `/tp ${(raft!.x - 1.2).toFixed(2)} ${a.y} ${raft!.z.toFixed(2)}` });
  await h.run(2);
  c.send({ t: 'interact', id: raft!.id });
  await h.run(2);
  assert.equal(raft!.rider, 'tester');
  const x0 = raft!.x;
  for (let i = 0; i < 25; i++) {
    c.send({ t: 'steer', forward: 1, strafe: 0, jump: false, yaw: Math.PI / 2 });
    await h.run(1);
  }
  assert.ok(raft!.x - x0 > 1.5, 'it paddles across the water');
  c.send({ t: 'dismount' });
  await h.run(3);

  // Fishing: cast into the pond, wait for a bite, reel in.
  c.send({ t: 'command', text: `/tp ${a.x + 0.5} ${a.y} ${a.z + 0.5}` });
  await h.run(3);
  c.send({ t: 'select', slot: c.inventory.findIndex((s) => s?.item === 'lw:fishing_pole') });
  lookAt(c, me(h), a.x + 5.5, a.y, a.z + 0.5);
  await h.run(1);
  c.send({ t: 'useItem', state: 'start' });
  await h.run(40);
  const bobber = cs.bobberOf('tester');
  assert.ok(bobber, 'the line is out');
  assert.ok(Math.abs(bobber!.y - (a.y - 1 + 0.85)) < 0.3, `the float rests on the water (${bobber!.y.toFixed(2)})`);
  // Make the fish bite now rather than waiting.
  bobber!.biteAt = 1;
  await h.run(2);
  assert.ok(bobber!.biting > 0, 'a bite');
  assert.ok(c.received.some((x) => x.t === 'projectiles' && x.kinds.includes('bobber_bite')), 'the client sees the float dip');
  const items0 = h.server.itemEntities.count;
  c.send({ t: 'useItem', state: 'start' });
  await h.run(2);
  assert.equal(cs.bobberOf('tester'), null, 'reeled in');
  assert.ok(h.server.itemEntities.count > items0, 'something was caught');
  assert.equal(me(h).stats.get('fish_caught'), 1);
  await h.run(60);
  assert.ok((c.inventory.find((s) => s?.item === 'lw:fishing_pole')?.data?.damage ?? 0) > 0, 'the pole wore');
  await h.server.shutdown();
});
