/** Players seeing, hurting and following each other, and what the server does about impossible movement. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ServerMessage } from '../src/net/protocol.ts';
import { SKINS } from '../src/entities/outfit.ts';
import { MemoryStore } from '../src/server/save/store.ts';
import { newWorld, openHarness, type TestClient } from './serverHarness.ts';

const got = <T extends ServerMessage['t']>(c: TestClient, t: T) => c.received.filter((m) => m.t === t) as Extract<ServerMessage, { t: T }>[];

const pair = async (mode: 'build' | 'survive', config = {}) => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'pair', 'Pair', mode), config);
  const a = await h.join('Ann');
  const b = await h.join('Bob');
  await h.run(3);
  const [pa, pb] = h.server.allPlayers;
  return { h, a, b, pa: pa!, pb: pb! };
};

test('players see each other come, move, hold things, hide and go', async () => {
  const { h, a, b, pb } = await pair('build');
  const seen = got(a, 'creatureSpawn').find((m) => m.name === 'Bob')!;
  assert.ok(seen.id < 0 && seen.kind === 'lw:player');
  assert.ok(got(b, 'creatureSpawn').some((m) => m.name === 'Ann'));
  assert.ok(!got(a, 'creatureSpawn').some((m) => m.name === 'Ann'), 'nobody sees themselves');
  b.send({ t: 'creativeSet', slot: 0, item: 'lw:stone' });
  b.send({ t: 'select', slot: 0 });
  const p = b.position!;
  b.move(p.x + 0.2, p.y, p.z, 2);
  await h.run(3);
  assert.deepEqual(got(a, 'playerLook').at(-1), { t: 'playerLook', id: seen.id, held: 'lw:stone', offhand: null, armor: [null, null, null, null], skin: SKINS.frost, blocking: false, crouching: true, sleeping: false });
  const move = got(a, 'creatureMove').filter((m) => m.data.includes(seen.id)).at(-1)!;
  assert.equal(move.data[move.data.indexOf(seen.id) + 1], p.x + 0.2);
  const moves = got(a, 'creatureMove').length;
  await h.run(5);
  assert.equal(got(a, 'creatureMove').filter((m, i) => i >= moves && m.data.includes(seen.id)).length, 0, 'nothing is sent for a player standing still');
  b.send({ t: 'command', text: '/gamemode spectator' });
  await h.run(3);
  assert.ok(got(a, 'creatureRemove').some((m) => m.ids.includes(seen.id) && !m.died), 'spectators are hidden');
  b.send({ t: 'command', text: '/gamemode creative' });
  await h.run(3);
  assert.equal(got(a, 'creatureSpawn').filter((m) => m.id === seen.id).length, 2);
  // Out of range, though still in a dimension both are in.
  pb.x += 5000;
  await h.run(2);
  assert.equal(got(a, 'creatureRemove').filter((m) => m.ids.includes(seen.id)).length, 2);
  await h.server.shutdown();
});

test('players can hurt each other, unless the server says not', async () => {
  for (const pvp of [true, false]) {
    const { h, a, b, pa, pb } = await pair('survive', { pvp });
    Object.assign(pb, { x: pa.x, y: pa.y, z: pa.z });
    a.send({ t: 'attack', id: pb.netId });
    await h.run(3);
    assert.equal(pb.vitals.health < 20, pvp);
    assert.equal(got(b, 'knockback').length, pvp ? 1 : 0);
    assert.equal(got(a, 'creatureEvent').some((m) => m.id === pb.netId && m.event === 'hurt'), pvp);
    a.send({ t: 'attack', id: pa.netId });
    await h.run(1);
    assert.equal(pa.vitals.health, 20, 'nobody can hit themselves');
    if (pvp) {
      pb.vitals.health = 0.5;
      pb.vitals.invulnerable = 0;
      a.send({ t: 'attack', id: pb.netId });
      await h.run(3);
      assert.deepEqual(got(b, 'death').at(-1), { t: 'death', cause: 'player', level: 0, by: 'Ann' });
      assert.ok(got(a, 'creatureRemove').some((m) => m.died && m.ids.includes(pb.netId)));
    }
    await h.server.shutdown();
  }
});

test('moves sent before a correction arrived are ignored, not corrected again', async () => {
  const { h, a, pa } = await pair('build');
  const home = { ...a.position! };
  a.move(home.x + 500, home.y, home.z);
  // Still on their way when the server refuses the first.
  for (let i = 1; i < 10; i++) a.move(home.x + 500 + i, home.y, home.z);
  await h.run(3);
  assert.equal(a.corrections, 1);
  assert.equal(pa.x, home.x);
  a.move(home.x + 0.1, home.y, home.z);
  await h.run(1);
  assert.equal(pa.x, home.x + 0.1);
  await h.server.shutdown();
});

test('many small moves are no faster than one, and nobody hovers', async () => {
  const { h, a, pa } = await pair('survive');
  // High above everything: only speed is judged, straight away.
  pa.y = 200;
  await h.run(2);
  const from = pa.x;
  for (let i = 1; i <= 60; i++) a.move(from + i, 200, pa.z);
  await h.run(2);
  assert.ok(pa.x - from < 30, `moved ${pa.x - from}`);
  assert.ok(h.server.auditLog.some((e) => e.event === 'moved_too_fast'));
  for (let i = 0; i < 60 && pa.y > 199; i++) {
    a.move(pa.x, pa.y, pa.z);
    await h.run(1);
  }
  assert.ok(h.server.auditLog.some((e) => e.event === 'hovering'));
  assert.ok(pa.y < 150, 'put on the ground');
  await h.server.shutdown();
});

test('the off hand: swapping, placing, eating, and a shield that stops hits from the front only', async () => {
  const { h, a, b, pa, pb } = await pair('survive', { pvp: true });
  const slots = pb.items.inventory.slots;
  slots.fill(null);
  slots[0] = { item: 'lw:shield', count: 1 };
  slots[1] = { item: 'lw:iron_sword', count: 1 };
  b.send({ t: 'select', slot: 0 });
  b.send({ t: 'swapHands' });
  b.send({ t: 'select', slot: 1 });
  await h.run(2);
  assert.deepEqual([slots[0], slots[40]?.item], [null, 'lw:shield']);
  assert.equal(got(a, 'playerLook').at(-1)!.offhand, 'lw:shield');

  // Bob looks north (-z) and raises the shield; Ann hits from the front, then from behind.
  Object.assign(pb, { yaw: 0 });
  b.send({ t: 'useItem', state: 'start', off: true });
  await h.run(2);
  assert.equal(got(a, 'playerLook').at(-1)!.blocking, true);
  const hit = async (dz: number): Promise<number> => {
    Object.assign(pa, { x: pb.x, y: pb.y, z: pb.z + dz });
    pb.vitals.health = 20;
    pb.vitals.invulnerable = 0;
    a.send({ t: 'attack', id: pb.netId });
    await h.run(1);
    return pb.vitals.health;
  };
  assert.equal(await hit(-1), 20, 'stopped');
  assert.ok((slots[40]?.data?.damage ?? 0) > 0, 'the shield wore');
  assert.ok((await hit(1)) < 20, 'not from behind');
  b.send({ t: 'useItem', state: 'stop', off: true });
  await h.run(1);
  assert.ok((await hit(-1)) < 20, 'not once lowered');

  // Eating from the off hand takes from there, and the sword stays in the other.
  slots[40] = { item: 'lw:apple', count: 2 };
  pb.vitals.food = 10;
  b.send({ t: 'useItem', state: 'start', off: true });
  await h.run(34);
  assert.deepEqual([slots[40], slots[1]?.item, pb.vitals.food], [{ item: 'lw:apple', count: 1 }, 'lw:iron_sword', 14]);
  b.send({ t: 'useItem', state: 'stop', off: true });

  // Placing with the off hand; claiming the block is in the main hand is refused.
  slots[40] = { item: 'lw:cobble', count: 3 };
  const { blocks } = h.server.content;
  const x = Math.floor(pb.x) + 2, z = Math.floor(pb.z), y = Math.floor(pb.y);
  h.server.setBlock(x, y - 1, z, blocks.stateOf('lw:stone'));
  for (let dy = 0; dy < 3; dy++) h.server.setBlock(x, y + dy, z, blocks.airState);
  const place = { t: 'place', x, y: y - 1, z, face: 1, hitY: 1, block: 'lw:cobble' } as const;
  b.send(place);
  await h.run(1);
  assert.equal(h.server.world.getState(x, y, z), blocks.airState);
  b.send({ ...place, off: true });
  await h.run(1);
  assert.equal(h.server.world.getState(x, y, z), blocks.stateOf('lw:cobble'));
  assert.equal(slots[40]?.count, 2);
  await h.server.shutdown();
});
