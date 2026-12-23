/** Random and damaged input: nothing a client, a file or a broken disk sends may take the game down. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GameError } from '../src/core/errors.ts';
import { logHub } from '../src/core/log.ts';
import { Random } from '../src/core/rng.ts';
import type { ClientMessage } from '../src/net/protocol.ts';
import { encodeFrame, socketEndpoint, type SocketLike } from '../src/net/socket.ts';
import { MemoryStore } from '../src/server/save/store.ts';
import { sanitizeSettings } from '../src/client/settings.ts';
import { content } from './helpers.ts';
import { newWorld, openHarness } from './serverHarness.ts';

const SEED = Number(process.env.FUZZ_SEED ?? 20261223);

/** Errors the server caught and only logged: a handler that throws is a bug even if nobody notices. */
const watchErrors = (): string[] => {
  const seen: string[] = [];
  logHub.addSink((r) => {
    if (r.level === 'error') seen.push(`${r.message} ${JSON.stringify(r.fields ?? {})}`.slice(0, 400));
  });
  return seen;
};

test('a client sending well-formed nonsense never breaks a handler', async () => {
  const rng = new Random(SEED);
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'fuzz', 'F', 'build'));
  const c = await h.join();
  await h.run(5);
  const p = h.server.allPlayers[0]!;
  const errors = watchErrors();
  const items = [...content().items.defs.values()].map((d) => d.id);
  const near = (v: number): number => Math.floor(v) + rng.int(9) - 4;
  const cell = () => ({ x: near(p.x), y: near(p.y), z: near(p.z) });
  const id = (): number => rng.pick([1, 2, 3, 7, 50, 1e6]);
  const make: (() => unknown)[] = [
    () => ({ t: 'break', ...cell() }),
    () => ({ t: 'dig', ...cell(), action: rng.pick(['start', 'abort']) }),
    () => ({ t: 'place', ...cell(), face: rng.int(6), hitY: rng.float(), block: rng.pick(items) }),
    () => ({ t: 'use', ...cell() }),
    () => ({ t: 'useItem', state: rng.pick(['start', 'stop']) }),
    () => ({ t: 'creativeSet', slot: rng.int(9), item: rng.pick(items) }),
    () => ({ t: 'select', slot: rng.int(9) }),
    () => ({ t: 'openInventory' }),
    () => ({ t: 'closeWindow', window: id() }),
    () => ({ t: 'windowOp', window: rng.int(40), op: rng.pick(['click', 'shift', 'swap', 'drop', 'collect', 'dropCursor', 'spread']), slot: rng.int(60) - 1, button: rng.int(2), hotbar: rng.int(9), all: rng.int(2) === 1, ...(rng.int(2) ? { slots: [rng.int(50), rng.int(50)] } : {}) }),
    () => ({ t: 'dropHeld', all: rng.int(2) === 1 }),
    () => ({ t: 'attack', id: rng.pick([id(), -1, -2]) }),
    () => ({ t: 'interact', id: id() }),
    () => ({ t: 'steer', forward: 1, strafe: 0, jump: true, yaw: rng.float() * 6 }),
    () => ({ t: 'dismount' }),
    () => ({ t: 'respawn' }),
    () => ({ t: 'leaveBed' }),
    () => ({ t: 'say', text: rng.pick(['hi', '<b>', '{name}', '@creature.lw.player']) }),
    () => ({ t: 'move', seq: ++c.seq, ack: c.ack, x: p.x + rng.float() - 0.5, y: p.y, z: p.z + rng.float() - 0.5, yaw: rng.float() * 6, pitch: rng.float() * 3 - 1.5, onGround: true, flags: rng.int(8) }),
    () => ({ t: 'command', text: rng.pick(['/gamemode creative', '/gamemode survival', '/gamemode adventure', '/gamemode spectator', '/kill', '/heal', '/clear', '/xp 100', '/weather thunder']) }),
  ];
  for (let i = 0; i < 6000; i++) {
    c.endpoint.send(rng.pick(make)() as ClientMessage);
    if (i % 12 === 0) await h.run(1);
  }
  await h.run(5);
  assert.deepEqual(errors, [], `seed ${SEED}`);
  for (const s of p.items.inventory.slots) assert.ok(s === null || (content().items.get(s.item) && s.count > 0 && s.count <= 64), JSON.stringify(s));
  assert.equal((await h.server.shutdown()).ok, true);
});

test('every command survives every kind of argument', async () => {
  const rng = new Random(SEED + 1);
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'cmd', 'C'));
  const c = await h.join();
  await h.run(5);
  const errors = watchErrors();
  c.send({ t: 'requestCommands' });
  await h.run(1);
  const list = c.received.flatMap((m) => (m.t === 'commands' ? m.list : []));
  assert.ok(list.length > 25);
  const values: Record<string, string[]> = { coord: ['~', '~3', '-7', '100', '1e9', '~~'], int: ['0', '1', '-5', '64', '99999999999', 'x'], number: ['0.5', '-1', 'NaN'], word: ['stone', 'mossback', 'Tester', 'constructor', '__proto__', 'village', 'cinderdeep', '..'], text: ['a b  c', '{x}'], blockstate: ['stone', 'alder_door[half=upper]', 'chest[facing=nowhere]', 'lw:water', '[]'] };
  for (let i = 0; i < 900; i++) {
    const cmd = rng.pick(list);
    if (cmd.name === 'boss' || cmd.name === 'dimension') continue; // covered in dimensions.test.ts, and slow
    const form = rng.pick(cmd.forms);
    const args = form.map((a) => rng.pick(rng.int(6) === 0 ? values.word! : a.type === 'enum' ? [...a.values!] : values[a.type]!));
    if (rng.int(8) === 0) args.pop();
    c.send({ t: 'command', text: `/${cmd.name} ${args.join(' ')}` });
    if (i % 3 === 0) await h.run(1);
  }
  await h.run(5);
  assert.deepEqual(errors, [], `seed ${SEED}`);
  assert.equal((await h.server.shutdown()).ok, true);
});

test('damaged network frames and settings are refused or repaired, never thrown', () => {
  const rng = new Random(SEED + 2);
  const good = [encodeFrame({ t: 'ping', time: 1 }), encodeFrame({ t: 'chunk', data: new Uint8Array(40), extra: new Float64Array(3) })];
  const socket = { send() {}, close() {} } as unknown as SocketLike & { onmessage(ev: { data: unknown }): void };
  let arrived = 0;
  socketEndpoint(socket).onMessage = () => void arrived++;
  const receive = (data: unknown): void => socket.onmessage({ data });
  for (let i = 0; i < 4000; i++) {
    const f = rng.pick(good);
    if (typeof f === 'string') receive(f.slice(0, rng.int(f.length)) + String.fromCharCode(rng.int(300)));
    else {
      const bytes = new Uint8Array(f as ArrayBuffer | Uint8Array).slice(0, rng.int(200));
      if (bytes.length > 0) bytes[rng.int(bytes.length)] = rng.int(256);
      receive(bytes.buffer);
    }
  }
  assert.equal(arrived, 4000, 'each arrives as something, if only as nothing readable');
  const junk = (): unknown => rng.pick([null, 1e308, -1, '', 'x'.repeat(500), [], {}, true, Number.NaN, ['KeyA', 5], { jump: 7 }]);
  const keys = Object.keys(sanitizeSettings(null));
  for (let i = 0; i < 500; i++) {
    const s = sanitizeSettings(Object.fromEntries(keys.map((k) => [k, junk()])));
    assert.deepEqual(sanitizeSettings(JSON.parse(JSON.stringify(s))), s, 'repaired settings are stable');
  }
});

test('a world with damaged bytes anywhere opens, or says what is wrong; and never loses the rest', async () => {
  const rng = new Random(SEED + 3);
  const store = new MemoryStore();
  const id = await newWorld(store, 'rot', 'Rot');
  const h = await openHarness(store, id);
  await h.join();
  await h.run(10);
  await h.server.shutdown();
  const clean = new Map([...store.data].map(([k, v]) => [k, v.slice()]));
  let opened = 0;
  for (let i = 0; i < 40; i++) {
    const sick = new MemoryStore();
    for (const [k, v] of clean) sick.data.set(k, v.slice());
    const key = rng.pick([...clean.keys()]);
    const bytes = sick.data.get(key)!;
    if (rng.int(4) === 0) sick.data.set(key, bytes.slice(0, rng.int(bytes.length)));
    else for (let k = 0; k < 3; k++) bytes[rng.int(bytes.length)]! ^= 1 << rng.int(8);
    try {
      const again = await openHarness(sick, id);
      const c = await again.join();
      await again.run(5);
      assert.ok(c.position || c.rejected, `player neither in nor refused (${key})`);
      await again.server.shutdown();
      opened++;
    } catch (e) {
      assert.ok(e instanceof GameError, `${key}: ${String(e)}`);
    }
    for (const [k] of clean) assert.ok(sick.data.has(k), `${k} is still there`);
  }
  assert.ok(opened > 20, `only ${opened} of 40 opened`);
});
