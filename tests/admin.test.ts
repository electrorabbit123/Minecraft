/** Chat, the commands about people, and adventure mode. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ServerMessage } from '../src/net/protocol.ts';
import { AccessList, type Role } from '../src/server/access.ts';
import { MemoryStore } from '../src/server/save/store.ts';
import { newWorld, openHarness, type TestClient } from './serverHarness.ts';

const got = <T extends ServerMessage['t']>(c: TestClient, t: T) => c.received.filter((m) => m.t === t) as Extract<ServerMessage, { t: T }>[];

/** A server with an access list, and one player of each role. */
const staffed = async () => {
  const store = new MemoryStore();
  const access = new AccessList(null, (t) => t, () => {});
  const h = await openHarness(store, await newWorld(store, 'staff', 'Staff', 'build'), { access, allOperators: false });
  const clients: Record<string, TestClient> = {};
  for (const [name, role] of [['Op', 'operator'], ['Mod', 'moderator'], ['Ann', 'player']] as [string, Role][]) {
    clients[name] = await h.join(name);
    access.setRole(name.toLowerCase(), role);
  }
  await h.run(3);
  const run = async (name: string, text: string): Promise<string | undefined> => {
    const before = got(clients[name]!, 'notice').length;
    clients[name]!.send({ t: 'command', text });
    await h.run(25);
    return got(clients[name]!, 'notice').slice(before).find((n) => !n.key.startsWith('server.'))?.key;
  };
  return { h, access, run, op: clients.Op!, mod: clients.Mod!, ann: clients.Ann! };
};

test('chat reaches everyone, whispers reach one, and floods are stopped', async () => {
  const { h, op, mod, ann } = await staffed();
  ann.send({ t: 'say', text: 'hello  <b>all</b>' });
  ann.send({ t: 'command', text: '/msg mod psst, over here' });
  await h.run(2);
  assert.deepEqual(got(op, 'chat').at(-1), { t: 'chat', from: 'Ann', text: 'hello  <b>all</b>' });
  assert.deepEqual(got(mod, 'chat').at(-1), { t: 'chat', from: 'Ann', text: 'psst, over here', whisper: true });
  assert.ok(!h.server.auditLog.some((e) => e.detail.includes('psst')), 'whispers are not logged');
  for (let i = 0; i < 30; i++) ann.send({ t: 'say', text: `spam ${i}` });
  await h.run(5);
  assert.ok(got(op, 'chat').length < 10);
  assert.ok(got(ann, 'notice').some((n) => n.key === 'chat.too_fast'));
  await h.server.shutdown();
});

test('nobody can act on their equals or betters, or hand out their own rank', async () => {
  const { h, access, run, ann } = await staffed();
  assert.equal(await run('Ann', '/kick mod'), 'command.no_permission');
  assert.equal(await run('Mod', '/kick op'), 'command.admin.outranked');
  assert.equal(await run('Mod', '/ban mod'), 'command.admin.outranked');
  assert.equal(await run('Mod', '/time set noon'), 'command.no_permission');
  assert.equal(await run('Mod', '/role ann moderator'), 'command.no_permission');
  assert.equal(await run('Op', '/role ann operator'), 'command.role.too_high');
  assert.equal(await run('Op', '/role stranger moderator'), 'command.role.unknown');
  assert.equal(await run('Op', '/role ann moderator'), 'command.role.done');
  assert.equal(access.permission('ann'), 1);
  assert.equal(await run('Op', '/role ann player'), 'command.role.done');
  assert.equal(await run('Mod', '/ban ann too much spam'), 'command.ban.done');
  assert.deepEqual([ann.rejected?.code, ann.rejected?.detail], ['banned', 'too much spam']);
  assert.equal(access.get('ann')?.ban?.by, 'Mod');
  assert.equal(await run('Mod', '/pardon ann'), 'command.pardon.done');
  assert.equal(await run('Mod', '/pardon ann'), 'command.pardon.none');
  assert.ok(h.server.auditLog.some((e) => e.player === 'mod' && e.detail === '/ban ann too much spam'));
  await h.server.shutdown();
});

test('operators can change modes and follow other players', async () => {
  const { h, run, ann } = await staffed();
  const [op, , a] = h.server.allPlayers;
  assert.equal(await run('Op', '/gamemode adventure ann'), 'command.gamemode.set_other');
  assert.equal(a!.mode, 'adventure');
  assert.equal(got(ann, 'mode').at(-1)?.mode, 'adventure');
  a!.x += 40;
  await h.run(2);
  await run('Op', '/tp ann');
  await h.run(40);
  assert.ok(Math.hypot(op!.x - a!.x, op!.z - a!.z) < 6);
  assert.equal(await run('Op', '/tp nobody'), 'command.admin.offline');
  await h.server.shutdown();
});

test('adventurers have health and limits but cannot dig, build or scoop', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'adv', 'Adv', 'survive'));
  const c = await h.join('Ann');
  const p = h.server.allPlayers[0]!;
  c.send({ t: 'command', text: '/give stone 5' });
  c.send({ t: 'command', text: '/gamemode adventure' });
  await h.run(3);
  const x = Math.floor(p.x), y = Math.floor(p.y) - 1, z = Math.floor(p.z);
  const ground = h.server.world.getState(x, y, z);
  assert.notEqual(ground, 0);
  c.send({ t: 'dig', x, y, z, action: 'start' });
  await h.run(200);
  c.send({ t: 'break', x, y, z });
  await h.run(2);
  assert.equal(h.server.world.getState(x, y, z), ground);
  const beside = h.server.world.getState(x + 1, y + 1, z);
  c.send({ t: 'place', x: x + 1, y, z, face: 1, hitY: 0.5, block: 'lw:stone' });
  await h.run(2);
  assert.equal(h.server.world.getState(x + 1, y + 1, z), beside);
  assert.equal(c.count('lw:stone'), 5);
  c.send({ t: 'command', text: '/kill' });
  await h.run(3);
  assert.ok(p.dead, 'adventurers can die');
  await h.server.shutdown();
  // The mode survives a restart.
  const again = await openHarness(store, (await import('../src/server/save/worldStorage.ts').then((m) => m.listWorlds(store)))[0]!.id);
  await again.join('Ann');
  assert.equal(again.server.allPlayers[0]!.mode, 'adventure');
  await again.server.shutdown();
});
