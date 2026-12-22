/** Socket framing, server addresses, access rules, and a real dedicated server over a real socket. */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PROTOCOL_VERSION, type ClientMessage, type ServerMessage } from '../src/net/protocol.ts';
import { connectSocket, decodeFrame, encodeFrame, serverUrl } from '../src/net/socket.ts';
import { AccessList } from '../src/server/access.ts';
import { DEFAULT_DEDICATED, parseConfig, startDedicated } from '../src/server/dedicated.ts';
import { content } from './helpers.ts';

const roundTrip = (msg: unknown): unknown => {
  const f = encodeFrame(msg);
  return decodeFrame(typeof f === 'string' ? f : f.buffer);
};

test('frames keep typed arrays, at any offset and alignment', () => {
  const big = new Uint8Array(64).map((_, i) => i);
  const msg = { t: 'x', text: 'héllo {"$bin":1}', a: big.subarray(3, 10), list: [{ data: Float64Array.from([1.5, -2]) }, { data: null }], n: Int32Array.from([-7]) };
  assert.deepEqual(roundTrip(msg), { ...msg, a: big.slice(3, 10) });
  assert.equal(typeof encodeFrame({ t: 'ping', time: 1 }), 'string');
});

test('server addresses', () => {
  assert.equal(serverUrl(' 192.168.1.20 ', false), 'ws://192.168.1.20:7710/');
  assert.equal(serverUrl('Play.Example.org:8000', true), 'wss://play.example.org:8000/');
  assert.equal(serverUrl('wss://example.org/game', false), 'wss://example.org/game');
  assert.equal(serverUrl('[::1]:99', false), 'ws://[::1]:99/');
  for (const bad of ['', 'http://x', 'a b', 'x:99999', 'x/../?q']) assert.equal(serverUrl(bad, false), null, bad);
});

test('configuration mistakes are all named', () => {
  assert.equal(parseConfig({ port: 1234 }).port, 1234);
  assert.throws(() => parseConfig({ prot: 1, maxPlayers: 0, mode: 'x', seed: 5, tlsCert: 'a' }), /"prot"[\s\S]*"seed"[\s\S]*"maxPlayers"[\s\S]*"mode"[\s\S]*"tlsCert"/);
});

test('names, bans, the allowlist and roles', () => {
  let saves = 0;
  const a = new AccessList(null, (t) => `#${t}`, () => saves++);
  const [mine, other] = ['m'.repeat(20), 'o'.repeat(20)];
  assert.equal(a.admit('ann', 'Ann', undefined, 'ip'), 'bad_hello');
  assert.equal(a.setRole('ann', 'operator'), false, 'a free name cannot hold a role');
  assert.equal(a.admit('ann', 'Ann', mine, 'ip'), null);
  assert.equal(a.admit('ann', 'Ann', other, 'ip'), 'name_taken');
  a.ban('ann', 'spam', 'console', 'ip');
  assert.equal(a.admit('ann2', 'Ann2', mine, 'ip2'), 'banned', 'a new name keeps the ban');
  assert.equal(a.admit('bob', 'Bob', other, 'ip'), 'banned', 'the address is banned');
  assert.equal(a.pardon('ann'), true);
  assert.equal(a.pardon('ann'), false);
  assert.equal(a.admit('bob', 'Bob', other, 'ip'), null);
  a.setAllowlist(true);
  assert.equal(a.admit('ann', 'Ann', mine, 'ip'), 'not_allowed');
  a.setAllowed('ann', true);
  assert.equal(a.admit('ann', 'Ann', mine, 'ip'), null);
  assert.equal(a.admit('constructor', 'x', other, 'ip'), 'not_allowed');
  assert.ok(saves > 5);
  // Survives storage; a damaged file is refused rather than read as "no bans".
  assert.deepEqual(new AccessList(JSON.parse(JSON.stringify(a.data)), (t) => t, () => {}).data, a.data);
  assert.throws(() => new AccessList({ players: 1 }, (t) => t, () => {}));
});

test('a dedicated server: join over a socket, come back, and who may not', { timeout: 60_000 }, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'lw-ded-'));
  const config = { ...DEFAULT_DEDICATED, host: '127.0.0.1', port: 0, seed: 'net', mode: 'build' as const, maxPlayers: 1, dataDir };
  let ded = await startDedicated(config);
  const join1 = async (name: string, token: string) => {
    const ep = await connectSocket<ClientMessage, ServerMessage>(`ws://127.0.0.1:${ded.port}/`);
    const seen: ServerMessage[] = [];
    let wake = (): void => {};
    ep.onMessage = (m) => {
      seen.push(m);
      wake();
    };
    const closed = new Promise<void>((r) => (ep.onClose = r));
    ep.send({ t: 'hello', protocol: PROTOCOL_VERSION, content: content().fingerprint, name, viewDistance: 2, token });
    const until = async <T extends ServerMessage['t']>(t: T): Promise<Extract<ServerMessage, { t: T }>> => {
      for (;;) {
        const m = seen.find((x) => x.t === t);
        if (m) return m as Extract<ServerMessage, { t: T }>;
        await new Promise<void>((r) => (wake = r));
      }
    };
    return { ep, until, closed };
  };
  const ann = 'a'.repeat(32);
  try {
    const first = await join1('Ann', ann);
    assert.equal((await first.until('welcome')).worldName, 'World');
    assert.ok((await first.until('chunk')).data instanceof Uint8Array);
    await first.until('position');
    assert.equal((await (await join1('Bob', 'b'.repeat(32))).until('reject')).code, 'server_full');
    assert.equal((await (await join1('Ann', 'c'.repeat(32))).until('reject')).code, 'name_taken');
    // Not an operator just for being there.
    first.ep.send({ t: 'command', text: '/time set noon' });
    assert.equal((await first.until('notice')).key, 'command.no_permission');
    // The owner of the name replaces their own old connection.
    const second = await join1('Ann', ann);
    await second.until('welcome');
    assert.equal((await first.until('reject')).code, 'replaced');
    await first.closed;
    // The console names the first operator, who can then use the game's commands.
    assert.deepEqual(ded.command('role ann operator'), ['ann is now: operator.']);
    assert.deepEqual(ded.command('list'), ['1 of 1 players: Ann']);
    second.ep.send({ t: 'command', text: '/time set noon' });
    assert.equal((await second.until('notice')).key, 'command.time.set');
    // Malformed and oversized frames do not hurt the server.
    second.ep.send({ t: 'nonsense' } as unknown as ClientMessage);
    second.ep.send({ t: 'command', text: 'x'.repeat(200_000) });
    await second.closed;
    assert.deepEqual(await ded.stop(), { ok: true, saved: (await ded.stop()).saved, failed: 0 });
    assert.ok(!(await readFile(join(dataDir, 'access.json'), 'utf8')).includes(ann), 'the token itself is not stored');
    const audit = (await readFile(join(dataDir, 'audit.log'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as { player: string; event: string; detail: string });
    assert.ok(audit.some((e) => e.player === '(console)' && e.detail === 'role ann operator'));
    assert.ok(audit.some((e) => e.player === 'ann' && e.event === 'joined'));
    // The same world and names after a restart.
    ded = await startDedicated(config);
    assert.equal((await (await join1('Ann', 'c'.repeat(32))).until('reject')).code, 'name_taken');
    const again = await join1('Ann', ann);
    await again.until('welcome');
    const stopped = ded.stop();
    assert.equal((await again.until('reject')).code, 'closing');
    await stopped;
  } finally {
    await ded.stop();
    await rm(dataDir, { recursive: true, force: true });
  }
});
