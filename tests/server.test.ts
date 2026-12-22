import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Dir } from '../src/core/coords.ts';
import { GameError } from '../src/core/errors.ts';
import { Random } from '../src/core/rng.ts';
import { PROTOCOL_VERSION, validateClientMessage } from '../src/net/protocol.ts';
import { GameServer } from '../src/server/gameServer.ts';
import { MemoryStore } from '../src/server/save/store.ts';
import { ChunkStatus } from '../src/world/chunk.ts';
import { content } from './helpers.ts';
import { TestClient, newWorld, openHarness } from './serverHarness.ts';

/**
 * Finds a column near (x,z) whose highest block is plain opaque ground with open sky above
 * (no tree canopy, no water), a few blocks away from the player so nothing overlaps them.
 */
const openGround = (server: GameServer, x: number, z: number): { x: number; y: number; z: number } => {
  const { blocks } = content();
  for (let ring = 2; ring <= 5; ring++) {
    for (let dz = -ring; dz <= ring; dz++) {
      for (let dx = -ring; dx <= ring; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== ring) continue;
        const y = server.world.getHeight(x + dx, z + dz);
        if (blocks.opaque[server.world.getState(x + dx, y, z + dz)] === 1) return { x: x + dx, y, z: z + dz };
      }
    }
  }
  throw new Error('no open ground near the player');
};

/** Places `block` on open ground near (x,z) and returns the cell it should occupy. */
const placeOnGround = (server: GameServer, client: TestClient, x: number, z: number, block: string): { x: number; y: number; z: number } => {
  const g = openGround(server, x, z);
  client.place({ x: g.x, y: g.y, z: g.z, face: Dir.Up, hitY: 1, block });
  return { x: g.x, y: g.y + 1, z: g.z };
};

/** The solid block the player is standing on. */
const groundNear = (client: TestClient): { x: number; y: number; z: number } => {
  const p = client.position!;
  return { x: Math.floor(p.x), y: Math.floor(p.y) - 1, z: Math.floor(p.z) };
};

test('server: world spawn is deterministic and on dry land', () => {
  const c = content();
  const a = GameServer.findWorldSpawn(c, 'spawn-seed');
  const b = GameServer.findWorldSpawn(c, 'spawn-seed');
  assert.deepEqual(a, b);
  assert.ok(a.y > c.overworld.seaLevel, `spawn y ${a.y} is above sea level`);
});

test('server: join streams ready chunks, spawns on solid ground, mirrors match', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store));
  const client = await h.join('Tester', 2);
  assert.ok(client.welcome, 'welcome received');
  assert.equal(client.welcome!.protocol, PROTOCOL_VERSION);
  assert.equal(client.welcome!.recoveredFromCrash, false);
  assert.ok(client.position, 'spawn position received');
  await h.run(40);

  const { blocks } = content();
  const g = groundNear(client);
  assert.equal(blocks.solid[client.world.getState(g.x, g.y, g.z)], 1, 'standing on something solid');
  assert.equal(blocks.solid[client.world.getState(g.x, g.y + 1, g.z)], 0, 'feet are free');
  assert.equal(blocks.solid[client.world.getState(g.x, g.y + 2, g.z)], 0, 'head is free');

  // View distance 2 means data out to 3 chunks, in a disc.
  assert.ok(client.world.chunkCount >= 29, `client holds ${client.world.chunkCount} chunks`);
  let compared = 0;
  for (const chunk of client.world.allChunks()) {
    const authoritative = h.server.world.getChunk(chunk.cx, chunk.cz)!;
    assert.equal(authoritative.status, ChunkStatus.Ready, 'only ready chunks are sent');
    for (let y = chunk.minY; y <= chunk.maxY; y += 3) {
      for (let i = 0; i < 16; i += 5) {
        assert.equal(chunk.getState(i, y, 15 - i), authoritative.getState(i, y, 15 - i));
        assert.equal(chunk.getLight(i, y, 15 - i), authoritative.getLight(i, y, 15 - i));
        compared++;
      }
    }
  }
  assert.ok(compared > 5000);
  assert.ok(client.received.some((m) => m.t === 'time'));
  assert.ok(client.received.some((m) => m.t === 'stats'));
  await h.server.shutdown();
});

test('server: break and place are applied, lit and replicated', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store));
  const client = await h.join();
  await h.run(30);
  const { blocks } = content();
  const g = groundNear(client);
  const air = blocks.airState;

  // Place a torch two blocks away on the ground, then a block, then break the block.
  const spot = openGround(h.server, g.x, g.z);
  const tx = spot.x;
  const ty = spot.y;
  g.z = spot.z;
  // Anything non-solid on top (a grass tuft) is replaceable, so the torch takes its place.
  client.place({ x: tx, y: ty, z: g.z, face: Dir.Up, hitY: 1, block: 'lw:torch' });
  await h.run(3);
  assert.equal(h.server.world.getState(tx, ty + 1, g.z), blocks.stateOf('lw:torch'));
  assert.equal(client.world.getState(tx, ty + 1, g.z), blocks.stateOf('lw:torch'), 'client received the block update');
  assert.equal(h.server.world.getBlockLight(tx, ty + 1, g.z), 14);
  assert.equal(client.world.getChunk(Math.floor(tx / 16), Math.floor(g.z / 16))!.getLight(tx & 15, ty + 1, g.z & 15) & 15, 14, 'client received the light update');
  assert.equal(h.server.world.getChunk(Math.floor(tx / 16), Math.floor(g.z / 16))!.playerModified, true);

  // Breaking the block under the torch removes the torch too (support rule), in the same tick batch.
  client.send({ t: 'break', x: tx, y: ty, z: g.z });
  await h.run(3);
  assert.equal(h.server.world.getState(tx, ty, g.z), air);
  assert.equal(h.server.world.getState(tx, ty + 1, g.z), air, 'unsupported torch was removed');
  assert.equal(client.world.getState(tx, ty + 1, g.z), air);
  assert.equal(h.server.world.getBlockLight(tx, ty + 1, g.z), 0);
  await h.server.shutdown();
});

test('server: invalid and hostile requests are refused and the client is resynchronised', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store));
  const client = await h.join();
  await h.run(30);
  const { blocks } = content();
  const g = groundNear(client);
  const server = h.server;
  const player = server.players[0]!;

  // Out of reach: refused, audited, and the true state is sent back.
  const far = { x: g.x + 30, y: g.y, z: g.z };
  const before = server.world.getState(far.x, far.y, far.z);
  const violations = player.violations;
  client.send({ t: 'break', ...far });
  await h.run(2);
  assert.equal(server.world.getState(far.x, far.y, far.z), before);
  assert.ok(player.violations > violations);
  assert.ok(server.auditLog.some((e) => e.event === 'reach'));

  // Placing a solid block inside the player is refused (the feet cell may hold a plant; it must not change).
  const atFeet = server.world.getState(g.x, g.y + 1, g.z);
  client.place({ x: g.x, y: g.y, z: g.z, face: Dir.Up, hitY: 1, block: 'lw:stone' });
  await h.run(2);
  assert.equal(server.world.getState(g.x, g.y + 1, g.z), atFeet);
  assert.notEqual(atFeet, blocks.stateOf('lw:stone'));

  // Unknown, dev-only and non-placeable blocks are refused.
  const open = openGround(server, g.x, g.z);
  const above = server.world.getState(open.x, open.y + 1, open.z);
  for (const block of ['lw:not_a_block', 'lw:unknown', 'lw:air']) {
    client.place({ x: open.x, y: open.y, z: open.z, face: Dir.Up, hitY: 1, block });
  }
  await h.run(2);
  assert.equal(server.world.getState(open.x, open.y + 1, open.z), above);

  // "Clicking" thin air is not a real interaction and is refused.
  client.place({ x: open.x, y: open.y + 3, z: open.z, face: Dir.Up, hitY: 1, block: 'lw:stone' });
  await h.run(2);
  assert.equal(server.world.getState(open.x, open.y + 3, open.z), blocks.airState);
  assert.equal(server.world.getState(open.x, open.y + 4, open.z), blocks.airState);
  assert.ok(server.auditLog.some((e) => e.event === 'bad_target'));

  // Teleport-style movement is rejected with a correction.
  const start = { ...client.position! };
  client.move(start.x + 500, start.y, start.z);
  await h.run(2);
  assert.ok(Math.abs(player.x - start.x) < 1, 'server position unchanged');
  assert.equal(client.corrections, 1);
  assert.ok(server.auditLog.some((e) => e.event === 'moved_too_fast'));

  // Moving into solid ground is rejected; a normal step is accepted.
  client.move(start.x, start.y - 2, start.z);
  await h.run(2);
  assert.ok(Math.abs(player.y - start.y) < 0.01);
  client.move(start.x, start.y + 0.5, start.z);
  await h.run(2);
  assert.ok(Math.abs(player.y - (start.y + 0.5)) < 0.01);

  // Spectators cannot change the world.
  client.send({ t: 'command', text: '/gamemode spectator' });
  await h.run(2);
  assert.equal(player.mode, 'spectate');
  const target = server.world.getState(g.x + 1, g.y, g.z);
  client.send({ t: 'break', x: g.x + 1, y: g.y, z: g.z });
  await h.run(2);
  assert.equal(server.world.getState(g.x + 1, g.y, g.z), target);

  // Malformed input never throws and never reaches a handler.
  const rng = new Random(5);
  const garbage: unknown[] = [null, 42, 'hello', [], {}, { t: 'move' }, { t: 'break', x: 1.5, y: 0, z: 0 }, { t: 'break', x: 1e300, y: 0, z: 0 }, { t: 'place', x: 0, y: 0, z: 0, face: 9, hitY: 0.5, block: 'lw:stone' }, { t: 'command', text: 'x'.repeat(5000) }, { t: 'command', text: 'tp\u0000 1 2 3' }, { t: 'move', seq: 1, x: Number.NaN, y: 0, z: 0, yaw: 0, pitch: 0, onGround: true, flags: 0 }];
  for (let i = 0; i < 40; i++) garbage.push({ t: rng.pick(['move', 'break', 'place', 'hello', 'viewDistance', 'zzz']), x: rng.float() * 1e12, y: rng.pick([undefined, 'a', -1e9]), z: {}, face: rng.int(99), block: rng.pick([7, 'a b', '../../x']) });
  for (const raw of garbage) assert.equal(validateClientMessage(raw), null, JSON.stringify(raw)?.slice(0, 60));
  const worldBefore = server.world.getState(g.x, g.y, g.z);
  for (const raw of garbage) client.endpoint.peer.inject(raw);
  await h.run(2);
  assert.equal(server.world.getState(g.x, g.y, g.z), worldBefore);
  assert.ok(server.auditLog.some((e) => e.event === 'malformed_message'));
  await server.shutdown();
});

test('server: edit rate limit and message flood protection', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store), { editsPerSecond: 10 });
  const client = await h.join();
  await h.run(30);
  const g = groundNear(client);
  const { blocks } = content();
  // 60 edits in one tick (alternately placing and breaking one block): only the burst allowance
  // of twice the per-second rate is processed, the rest are refused and audited.
  const spot = openGround(h.server, g.x, g.z);
  h.server.setBlock(spot.x, spot.y + 1, spot.z, blocks.airState);
  client.send({ t: 'creativeSet', slot: 0, item: 'lw:stone' });
  client.send({ t: 'select', slot: 0 });
  await h.run(1);
  for (let i = 0; i < 61; i++) {
    if (i % 2 === 0) client.send({ t: 'place', x: spot.x, y: spot.y, z: spot.z, face: Dir.Up, hitY: 1, block: 'lw:stone' });
    else client.send({ t: 'break', x: spot.x, y: spot.y + 1, z: spot.z });
  }
  await h.run(1);
  // 20 tokens: an even number of edits went through, so the cell is empty again; a 61st would have filled it.
  assert.equal(h.server.world.getState(spot.x, spot.y + 1, spot.z), blocks.airState);
  assert.equal(h.server.auditLog.filter((e) => e.event === 'edit_rate').length, 41);

  // A flood of valid messages in one tick is cut off.
  for (let i = 0; i < 500; i++) client.send({ t: 'ping', time: i });
  await h.run(1);
  const pongs = client.received.filter((m) => m.t === 'pong').length;
  assert.ok(pongs < 150, `answered ${pongs} of 500 pings in one tick`);
  assert.ok(h.server.auditLog.some((e) => e.event === 'rate_limit'));
  await h.server.shutdown();
});

test('server: handshake rejects wrong protocol, wrong content and duplicate players', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store));
  const first = await h.join('Same Name');
  assert.ok(first.position);

  const wrongProtocol = new TestClient();
  h.server.connect(wrongProtocol.serverSide);
  wrongProtocol.send({ t: 'hello', protocol: PROTOCOL_VERSION + 1, content: content().fingerprint, name: 'A', viewDistance: 2 });
  const wrongContent = new TestClient();
  h.server.connect(wrongContent.serverSide);
  wrongContent.send({ t: 'hello', protocol: PROTOCOL_VERSION, content: 'something-else', name: 'B', viewDistance: 2 });
  const duplicate = new TestClient();
  h.server.connect(duplicate.serverSide);
  duplicate.hello('Same Name');
  const early = new TestClient();
  h.server.connect(early.serverSide);
  early.send({ t: 'break', x: 0, y: 0, z: 0 });
  await h.run(3, [wrongProtocol, wrongContent, duplicate, early]);
  assert.equal(wrongProtocol.rejected?.code, 'protocol_mismatch');
  assert.equal(wrongContent.rejected?.code, 'content_mismatch');
  assert.equal(duplicate.rejected?.code, 'already_connected');
  assert.equal(early.welcome, null);
  assert.equal(h.server.players.filter((p) => p.phase === 'playing').length, 1);
  await h.server.shutdown();
});

test('server: commands are typed, validated and permission-checked', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store));
  const client = await h.join();
  await h.run(5);
  const server = h.server;
  const dayLength = server.dimension.dayLength;
  const lastNotice = (): string => client.notices[client.notices.length - 1]!.key;

  client.send({ t: 'command', text: '/time set noon' });
  await h.run(2);
  assert.equal(server.meta.dayTime % dayLength, 6000 + 2, 'set to noon, then two ticks elapsed');
  assert.equal(lastNotice(), 'command.time.set');
  const worldTime = server.meta.worldTime;
  client.send({ t: 'command', text: '/time freeze' });
  await h.run(1);
  const frozenAt = server.meta.dayTime;
  await h.run(10);
  assert.equal(server.meta.dayTime, frozenAt, 'day time stopped');
  assert.ok(server.meta.worldTime > worldTime + 10, 'world time keeps counting');
  client.send({ t: 'command', text: '/time add 500' });
  await h.run(2);
  assert.equal(server.meta.dayTime, frozenAt + 500);
  client.send({ t: 'command', text: '/time unfreeze' });
  client.send({ t: 'command', text: '/time set 99999999999' });
  client.send({ t: 'command', text: '/time set banana' });
  await h.run(2);
  assert.equal(lastNotice(), 'command.bad_arguments');
  client.send({ t: 'command', text: '/nonsense 1 2' });
  await h.run(2);
  assert.equal(lastNotice(), 'command.unknown');

  const p = server.players[0]!;
  const y = p.y;
  client.send({ t: 'command', text: '/tp ~10 ~ ~-4' });
  await h.run(2);
  assert.ok(Math.abs(p.y - y) < 1e-9);
  assert.equal(client.received.filter((m) => m.t === 'position' && m.reason === 'teleport').length, 1);
  client.send({ t: 'command', text: '/tp 99999999999 0 0' });
  await h.run(2);
  assert.equal(lastNotice(), 'command.bad_arguments');

  assert.deepEqual(server.commands.suggest('/ti', 3), ['time']);
  assert.deepEqual(server.commands.suggest('/time set n', 3), ['night', 'noon']);
  assert.deepEqual(server.commands.suggest('/ti', 0), [], 'operators only');
  // A non-operator is refused on the server, whatever the client UI shows.
  (server.config as { allOperators: boolean }).allOperators = false;
  client.send({ t: 'command', text: '/time set day' });
  await h.run(2);
  assert.equal(lastNotice(), 'command.no_permission');
  await server.shutdown();
});

test('persistence: edits, player position and time survive a clean restart', async () => {
  const store = new MemoryStore();
  const id = await newWorld(store, 'persist');
  const { blocks } = content();
  let h = await openHarness(store, id);
  let client = await h.join();
  await h.run(30);
  const g = groundNear(client);
  const placedAt = placeOnGround(h.server, client, g.x, g.z, 'lw:alder_planks');
  client.send({ t: 'command', text: '/time set night' });
  const moved = { x: client.position!.x + 0.4, y: client.position!.y + 3, z: client.position!.z };
  client.move(moved.x, moved.y, moved.z, 4);
  await h.run(5);
  assert.equal(h.server.world.getState(placedAt.x, placedAt.y, placedAt.z), blocks.stateOf('lw:alder_planks'));
  const dayTime = h.server.meta.dayTime;
  const result = await h.server.shutdown();
  assert.equal(result.ok, true);
  assert.ok(result.saved > 20);

  h = await openHarness(store, id);
  assert.equal(h.server.recoveredFromCrash, false);
  client = await h.join();
  await h.run(20);
  // Disk reads are asynchronous; under load they can take longer than 20 ticks.
  await h.until(() => h.server.streamer.loadedFromDiskCount > 30, 'chunks loaded from disk');
  // Everything that had been lit was saved and comes back from disk. Only the outermost ring,
  // which never held light or edits, is regenerated from the seed.
  assert.ok(h.server.streamer.loadedFromDiskCount > 30, `loaded ${h.server.streamer.loadedFromDiskCount} chunks from disk`);
  for (const chunk of client.world.allChunks()) assert.ok(h.server.world.getChunk(chunk.cx, chunk.cz), 'client chunk exists on the server');
  assert.equal(client.world.getState(placedAt.x, placedAt.y, placedAt.z), blocks.stateOf('lw:alder_planks'));
  assert.ok(Math.abs(client.position!.x - moved.x) < 1e-6 && Math.abs(client.position!.y - moved.y) < 1e-6, 'player returned to the saved position');
  // Time continues from the saved value: it advanced by the ticks run since reopening, no more.
  assert.ok(h.server.meta.dayTime >= dayTime && h.server.meta.dayTime <= dayTime + h.server.tickCount + 1, `time resumed (${dayTime} -> ${h.server.meta.dayTime} after ${h.server.tickCount} ticks)`);
  assert.equal(h.server.players[0]!.flying, true);
  await h.server.shutdown();
});

test('persistence: an abnormal shutdown is detected and the last saved state loads', async () => {
  const store = new MemoryStore();
  const id = await newWorld(store, 'crash');
  const { blocks } = content();
  let h = await openHarness(store, id);
  let client = await h.join();
  await h.run(30);
  const g = groundNear(client);
  const first = placeOnGround(h.server, client, g.x, g.z, 'lw:cobble');
  await h.run(3);
  client.send({ t: 'command', text: '/save' });
  await h.until(() => client.notices.some((n) => n.key === 'command.save.done'), 'manual save to finish');
  // After the save: one more edit that never reaches storage, then the process "dies".
  client.place({ x: first.x, y: first.y, z: first.z, face: Dir.Up, hitY: 1, block: 'lw:cobble' });
  await h.run(3);
  assert.equal(h.server.world.getState(first.x, first.y + 1, first.z), blocks.stateOf('lw:cobble'));
  await h.server.storage.releaseLock(); // simulate process death: no shutdown, lock vanishes with the process

  h = await openHarness(store, id);
  assert.equal(h.server.recoveredFromCrash, true);
  client = await h.join();
  await h.run(20);
  assert.equal(client.welcome!.recoveredFromCrash, true);
  // The chunk arrives once read from disk, which can take longer under load.
  await h.until(() => client.world.getState(first.x, first.y, first.z) !== 0 || client.world.getChunk(Math.floor(first.x / 16), Math.floor(first.z / 16)) !== undefined, 'the edited chunk arrived');
  assert.equal(client.world.getState(first.x, first.y, first.z), blocks.stateOf('lw:cobble'), 'saved edit survived');
  assert.equal(client.world.getState(first.x, first.y + 1, first.z), blocks.airState, 'unsaved edit is gone, nothing else is damaged');
  await h.server.shutdown();
  h = await openHarness(store, id);
  assert.equal(h.server.recoveredFromCrash, false, 'flag clears after a clean shutdown');
  await h.server.shutdown();
});

test('persistence: a failed write keeps chunks dirty, keeps the old copy and reports it', async () => {
  const store = new MemoryStore();
  const id = await newWorld(store, 'faults');
  const { blocks } = content();
  let h = await openHarness(store, id);
  let client = await h.join();
  await h.run(30);
  const g = groundNear(client);
  client.send({ t: 'command', text: '/save' });
  await h.until(() => client.notices.some((n) => n.key === 'command.save.done'), 'manual save to finish');
  const cell = placeOnGround(h.server, client, g.x, g.z, 'lw:glass');
  await h.run(3);
  assert.equal(h.server.world.getState(cell.x, cell.y, cell.z), blocks.stateOf('lw:glass'));

  store.failAfterWrites = store.writeCount; // every write from now on fails
  const failed = await h.server.save(true);
  assert.ok(failed.failed > 0);
  await h.run(1);
  assert.ok(client.notices.some((n) => n.key === 'notice.save_failed' && n.level === 'error'), 'player is told the save failed');
  const chunk = h.server.world.getChunk(Math.floor(cell.x / 16), Math.floor(cell.z / 16))!;
  assert.equal(chunk.needsSave, true, 'chunk stays dirty for a retry');

  // The disk recovers; the retry succeeds and nothing was lost.
  store.failAfterWrites = -1;
  const retried = await h.server.shutdown();
  assert.equal(retried.ok, true);
  h = await openHarness(store, id);
  client = await h.join();
  await h.run(20);
  assert.equal(client.world.getState(cell.x, cell.y, cell.z), blocks.stateOf('lw:glass'));
  await h.server.shutdown();
});

test('persistence: a world can only be opened once at a time', async () => {
  const store = new MemoryStore();
  const id = await newWorld(store);
  const h = await openHarness(store, id);
  await assert.rejects(openHarness(store, id), (e: unknown) => e instanceof GameError && e.code === 'save.locked');
  await h.server.shutdown();
  const again = await openHarness(store, id);
  await again.server.shutdown();
  await assert.rejects(openHarness(store, 'no-such-world'), (e: unknown) => e instanceof GameError && e.code === 'save.world_missing');
  await assert.rejects(openHarness(store, '../escape'), (e: unknown) => e instanceof GameError && e.code === 'save.invalid_world_id');
});

test('streaming: moving loads ahead, unloads behind and stays within the memory budget', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'travel'));
  const client = await h.join('Walker', 2);
  await h.run(20);
  const start = client.position!;
  const startChunk = { cx: Math.floor(start.x / 16), cz: Math.floor(start.z / 16) };
  let peak = 0;
  // Fly 20 chunks east, 0.8 blocks per tick.
  for (let step = 1; step <= 400; step++) {
    client.move(start.x + step * 0.8, start.y + 60, start.z, 4);
    await h.run(1);
    peak = Math.max(peak, h.server.world.chunkCount);
  }
  await h.run(40);
  assert.equal(client.corrections, 0, 'legitimate movement was never corrected');
  const endCx = Math.floor((start.x + 320) / 16);
  assert.ok(client.world.getChunk(endCx, startChunk.cz), 'chunk under the player is on the client');
  assert.equal(client.world.getChunk(startChunk.cx, startChunk.cz), undefined, 'far chunk was unloaded on the client');
  assert.equal(h.server.world.getChunk(startChunk.cx, startChunk.cz), undefined, 'and on the server');
  assert.ok(peak < 260, `peak loaded chunks ${peak}`);
  assert.ok(h.server.streamer.savedCount > 0, 'chunks were saved as they were unloaded');
  for (const chunk of client.world.allChunks()) {
    assert.ok(Math.hypot(chunk.cx - endCx, chunk.cz - startChunk.cz) <= 5.5, 'client holds nothing far outside its view');
  }
  await h.server.shutdown();
});
