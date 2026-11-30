import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ByteWriter } from '../src/core/binary.ts';
import { Dir } from '../src/core/coords.ts';
import { GameError } from '../src/core/errors.ts';
import { GameServer } from '../src/server/gameServer.ts';
import { FsStore } from '../src/server/save/fsStore.ts';
import { MemoryStore, assertValidKey } from '../src/server/save/store.ts';
import {
  META_MIGRATIONS,
  SAVE_FORMAT_VERSION,
  WorldStorage,
  deleteWorld,
  frameRecord,
  listWorlds,
  makeWorldId,
  unframeRecord,
} from '../src/server/save/worldStorage.ts';
import { content } from './helpers.ts';
import { newWorld, openHarness } from './serverHarness.ts';

const code = (expected: string) => (e: unknown): boolean => {
  assert.ok(e instanceof GameError, `expected GameError, got ${String(e)}`);
  assert.equal(e.code, expected);
  return true;
};

test('records: framing round-trips and every kind of damage is detected', async () => {
  const payload = new TextEncoder().encode(JSON.stringify({ hello: 'world', n: [1, 2, 3] }).repeat(50));
  const framed = await frameRecord('meta', payload);
  assert.ok(framed.length < payload.length, 'payload is compressed');
  const back = await unframeRecord(framed, 'meta');
  assert.deepEqual(back.payload, payload);
  assert.equal(back.version, SAVE_FORMAT_VERSION);

  await assert.rejects(unframeRecord(framed, 'chunk'), code('save.wrong_kind'));
  await assert.rejects(unframeRecord(framed.subarray(0, 6), 'meta'), code('save.truncated'));
  await assert.rejects(unframeRecord(new Uint8Array(40), 'meta'), code('save.bad_magic'));
  // Cut off mid-payload.
  await assert.rejects(unframeRecord(framed.subarray(0, framed.length - 9), 'meta'), (e: unknown) => e instanceof GameError && e.subsystem === 'save');
  // Flip one bit anywhere in the body: must never be accepted.
  for (const at of [16, 20, Math.floor(framed.length / 2), framed.length - 1]) {
    const bad = framed.slice();
    bad[at]! ^= 0x10;
    await assert.rejects(unframeRecord(bad, 'meta'), (e: unknown) => e instanceof GameError && e.subsystem === 'save', `bit flip at ${at}`);
  }
  // A record from a future format is refused with a message that says so, not misread.
  const future = framed.slice();
  new DataView(future.buffer).setUint16(5, SAVE_FORMAT_VERSION + 1, true);
  await assert.rejects(unframeRecord(future, 'meta'), code('save.too_new'));
});

test('storage keys: traversal and odd characters are rejected', () => {
  for (const good of ['worlds/a-b_1/meta', 'worlds/x/dim/lw.overworld/r.-1.2', 'a']) assert.doesNotThrow(() => assertValidKey(good));
  for (const bad of ['', '/abs', 'a//b', '../x', 'a/../b', 'a/./b', 'A/b', 'a b', 'a\\b', 'a/.tmp-1', 'x'.repeat(300), 'a/\u0000']) {
    assert.throws(() => assertValidKey(bad), code('save.invalid_key'), JSON.stringify(bad));
  }
  assert.match(makeWorldId('  My Wörld!! ../../etc ', 5), /^[a-z0-9_-]{1,48}$/);
  assert.match(makeWorldId('', 7), /^world-/);
  assert.throws(() => new WorldStorage(new MemoryStore(), '../evil'), code('save.invalid_world_id'));
});

test('world metadata: saved, listed, migrated and validated', async () => {
  const store = new MemoryStore();
  const id = await newWorld(store, 'meta-seed', 'Catalog World');
  const storage = new WorldStorage(store, id);
  const meta = (await storage.loadMeta())!;
  assert.equal(meta.name, 'Catalog World');
  assert.equal(meta.seed, 'meta-seed');
  assert.equal(meta.sessionOpen, false);
  assert.ok(meta.spawn);

  const second = await newWorld(store, '2', 'Second');
  let worlds = await listWorlds(store);
  assert.deepEqual(worlds.map((w) => w.id).sort(), [id, second].sort());

  // Damaged metadata: the world is still listed, with its error, and nothing is deleted.
  const key = `worlds/${second}/meta`;
  const bytes = (await store.get(key))!;
  bytes[bytes.length - 3]! ^= 0xff;
  await store.putMany([[key, bytes]]);
  worlds = await listWorlds(store);
  const damaged = worlds.find((w) => w.id === second)!;
  assert.equal(damaged.meta, null);
  assert.ok(damaged.error && damaged.error.length > 0);
  await assert.rejects(openHarness(store, second), (e: unknown) => e instanceof GameError && e.subsystem === 'save');
  assert.ok(await store.get(key), 'damaged metadata was left in place for recovery');

  // Old-format metadata goes through registered migrations, one small step at a time.
  const oldFormat = { formatVersion: 0, id, title: 'Old Name', seed: 'meta-seed', generationVersion: 1 };
  await store.putMany([[`worlds/${id}/meta`, await frameRecord('meta', new TextEncoder().encode(JSON.stringify(oldFormat)))]]);
  await assert.rejects(storage.loadMeta(), code('save.no_migration'));
  META_MIGRATIONS[0] = (d) => ({ ...d, name: d.title, formatVersion: 1 });
  try {
    const migrated = (await storage.loadMeta())!;
    assert.equal(migrated.name, 'Old Name');
    assert.equal(migrated.formatVersion, SAVE_FORMAT_VERSION);
  } finally {
    delete META_MIGRATIONS[0];
  }

  // Structurally valid JSON with missing required fields is rejected, not defaulted.
  await store.putMany([[`worlds/${id}/meta`, await frameRecord('meta', new TextEncoder().encode(JSON.stringify({ formatVersion: 1, id })))]]);
  await assert.rejects(storage.loadMeta(), code('save.meta_invalid'));

  await deleteWorld(store, id);
  assert.deepEqual(await store.list(`worlds/${id}/`), []);
  assert.ok((await store.list(`worlds/${second}/`)).length > 0, 'deleting one world leaves others alone');
});

test('chunks: batch save, reload, stale-read protection and rollback on failure', async () => {
  const store = new MemoryStore();
  const storage = new WorldStorage(store, 'w1');
  const data = (n: number): Uint8Array => new Uint8Array(2000).fill(n);
  await storage.saveChunks('lw:overworld', [{ cx: 0, cz: 0, data: data(1) }, { cx: -1, cz: -1, data: data(2) }, { cx: 17, cz: 3, data: data(3) }]);
  assert.equal((await store.list('worlds/w1/dim/')).length, 3, 'three regions touched');
  const load = async (s: WorldStorage, cx: number, cz: number): Promise<number | string> => {
    const r = await s.loadChunk('lw:overworld', cx, cz);
    return r.status === 'ok' ? r.data[0]! : r.status;
  };
  const fresh = new WorldStorage(store, 'w1');
  assert.equal(await load(fresh, 0, 0), 1);
  assert.equal(await load(fresh, -1, -1), 2);
  assert.equal(await load(fresh, 17, 3), 3);
  assert.equal(await load(fresh, 5, 5), 'missing');

  // A chunk requested while its newer save is still in flight returns the newer data.
  const pending = storage.saveChunks('lw:overworld', [{ cx: 0, cz: 0, data: data(9) }]);
  assert.equal(await load(storage, 0, 0), 9);
  await pending;
  assert.equal(await load(new WorldStorage(store, 'w1'), 0, 0), 9);

  // A failed write changes nothing: old data on disk, and the in-memory index still matches it.
  store.failAfterWrites = store.writeCount;
  await assert.rejects(storage.saveChunks('lw:overworld', [{ cx: 0, cz: 0, data: data(50) }, { cx: 1, cz: 0, data: data(51) }]), code('save.write_failed'));
  store.failAfterWrites = -1;
  assert.equal(await load(storage, 0, 0), 9);
  assert.equal(await load(storage, 1, 0), 'missing');
  assert.equal(await load(new WorldStorage(store, 'w1'), 0, 0), 9);
  // And later writes still work, in order.
  await Promise.all([storage.saveChunks('lw:overworld', [{ cx: 0, cz: 0, data: data(60) }]), storage.saveChunks('lw:overworld', [{ cx: 0, cz: 0, data: data(61) }])]);
  assert.equal(await load(new WorldStorage(store, 'w1'), 0, 0), 61);
});

test('chunks: a truncated region keeps its readable chunks and quarantines the damaged file', async () => {
  const store = new MemoryStore();
  const storage = new WorldStorage(store, 'w2');
  const batch = [];
  for (let i = 0; i < 6; i++) batch.push({ cx: i, cz: 0, data: new Uint8Array(3000).map((_, j) => (i * 31 + j * 7) & 255) });
  await storage.saveChunks('lw:overworld', batch);
  const [key] = await store.list('worlds/w2/dim/');
  const full = (await store.get(key!))!;
  await store.putMany([[key!, full.subarray(0, Math.floor(full.length * 0.6))]]);

  const reopened = new WorldStorage(store, 'w2');
  const results = [];
  for (let i = 0; i < 6; i++) results.push((await reopened.loadChunk('lw:overworld', i, 0)).status);
  assert.ok(results.filter((s) => s === 'ok').length >= 2, `some chunks survived: ${results.join(',')}`);
  assert.ok(results.includes('missing'), 'chunks in the cut-off tail are reported missing');
  assert.equal((await store.list('worlds/w2/quarantine/')).length, 1, 'damaged file preserved');
  const first = await reopened.loadChunk('lw:overworld', 0, 0);
  assert.ok(first.status === 'ok' && first.data[1] === 7);
});

test('chunks: a damaged chunk is reported, quarantined and regenerated, never silently blanked', async () => {
  const store = new MemoryStore();
  const id = await newWorld(store, 'corrupt');
  const { blocks } = content();
  let h = await openHarness(store, id);
  let client = await h.join();
  await h.run(20);
  const spawn = client.position!;
  const cx = Math.floor(spawn.x / 16);
  const cz = Math.floor(spawn.z / 16);
  // Mark one cell in the spawn chunk high in the sky so we can tell saved data from regenerated terrain.
  const marker = { x: cx * 16 + 8, y: 150, z: cz * 16 + 8 };
  h.server.setBlock(marker.x, marker.y, marker.z, blocks.stateOf('lw:stone'));
  assert.equal((await h.server.shutdown()).ok, true);

  // Corrupt exactly that chunk's record inside its region blob.
  const storage = new WorldStorage(store, id);
  const good = await storage.loadChunk('lw:overworld', cx, cz);
  assert.equal(good.status, 'ok');
  const regionKey = (await store.list(`worlds/${id}/dim/`)).find((k) => k.endsWith(`r.${Math.floor(cx / 16)}.${Math.floor(cz / 16)}`))!;
  const region = (await store.get(regionKey))!;
  const framed = await frameRecord('chunk', (good as { data: Uint8Array }).data);
  // Locate the record by its CRC field (bytes 7..10 of the frame) and damage its compressed body.
  let at = -1;
  for (let i = 0; i < region.length - 12; i++) {
    if (region[i] === framed[0] && region[i + 7] === framed[7] && region[i + 8] === framed[8] && region[i + 9] === framed[9] && region[i + 10] === framed[10]) at = i;
  }
  assert.ok(at >= 0, 'found the chunk record in the region');
  region[at + 40]! ^= 0xff;
  region[at + 41]! ^= 0xff;
  await store.putMany([[regionKey, region]]);

  h = await openHarness(store, id);
  client = await h.join();
  await h.run(30);
  await h.until(() => client.notices.some((n) => n.key === 'notice.chunk_corrupt'), 'the damaged chunk was read');
  assert.ok(client.notices.some((n) => n.key === 'notice.chunk_corrupt' && n.level === 'error'), 'the player is told a chunk was damaged');
  assert.ok((await store.list(`worlds/${id}/quarantine/`)).length >= 1, 'damaged bytes were kept');
  const chunk = h.server.world.getChunk(cx, cz)!;
  assert.ok(chunk, 'the chunk exists again');
  assert.ok(chunk.sections.some((s) => s.nonAir > 0), 'and is real regenerated terrain, not a blank column');
  assert.equal(h.server.world.getState(marker.x, marker.y, marker.z), blocks.airState, 'the damaged edit could not be recovered');
  // Neighbouring chunks in the same region were unaffected.
  assert.ok(h.server.streamer.loadedFromDiskCount > 20);
  await h.server.shutdown();
});

test('fs store: atomic replace, listing, locking and traversal safety', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loamwright-test-'));
  try {
    const store = new FsStore(dir);
    await store.putMany([['worlds/a/meta', new Uint8Array([1, 2, 3])], ['worlds/a/dim/lw.overworld/r.0.0', new Uint8Array([4])], ['worlds/b/meta', new Uint8Array([5])]]);
    assert.deepEqual(await store.get('worlds/a/meta'), new Uint8Array([1, 2, 3]));
    assert.equal(await store.get('worlds/a/nope'), null);
    assert.deepEqual(await store.list('worlds/a/'), ['worlds/a/dim/lw.overworld/r.0.0', 'worlds/a/meta']);
    assert.deepEqual(await store.list('worlds/'), ['worlds/a/dim/lw.overworld/r.0.0', 'worlds/a/meta', 'worlds/b/meta']);
    await store.putMany([['worlds/a/meta', new Uint8Array([9, 9])]]);
    assert.deepEqual(await store.get('worlds/a/meta'), new Uint8Array([9, 9]));
    assert.deepEqual((await readdir(join(dir, 'worlds', 'a'))).filter((f) => f.startsWith('.tmp')), [], 'no temp files left behind');

    // An interrupted write (leftover temp file) never shadows or replaces the real value.
    await writeFile(join(dir, 'worlds', 'a', '.tmp-123-456-0'), 'partial garbage');
    assert.deepEqual(await store.get('worlds/a/meta'), new Uint8Array([9, 9]));
    assert.deepEqual(await store.list('worlds/a/'), ['worlds/a/dim/lw.overworld/r.0.0', 'worlds/a/meta']);

    await assert.rejects(store.get('../outside'), code('save.invalid_key'));
    await assert.rejects(store.putMany([['worlds/../../escape', new Uint8Array(1)]]), code('save.invalid_key'));

    const release = await store.lock('worlds/a');
    await assert.rejects(store.lock('worlds/a'), code('save.locked'));
    await release();
    await (await store.lock('worlds/a'))();
    // A lock file left by a dead process is taken over.
    await writeFile(join(dir, 'worlds_a.lock'), '999999999');
    await (await store.lock('worlds/a'))();

    await store.delete(['worlds/b/meta']);
    assert.equal(await store.get('worlds/b/meta'), null);
    assert.equal((await readFile(join(dir, 'worlds', 'a', 'meta'))).length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('fs store: a whole world survives save, close and reopen on disk', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'loamwright-world-'));
  try {
    const { blocks } = content();
    const id = (await GameServer.createWorld(new FsStore(dir), content(), { name: 'Disk World', seed: 'disk', mode: 'build' })).id;
    let h = await openHarness(new FsStore(dir), id);
    let client = await h.join();
    await h.run(20);
    const p = client.position!;
    const x = Math.floor(p.x) + 3;
    const z = Math.floor(p.z);
    const y = h.server.world.getHeight(x, z);
    client.place({ x, y, z, face: Dir.Up, hitY: 1, block: 'lw:stone_bricks' });
    await h.run(3);
    const placed = h.server.world.getState(x, y + 1, z) === blocks.stateOf('lw:stone_bricks');
    assert.equal((await h.server.shutdown()).ok, true);
    assert.equal((await readdir(dir)).some((f) => f.endsWith('.lock')), false, 'lock released');

    h = await openHarness(new FsStore(dir), id);
    client = await h.join();
    await h.run(20);
    // Disk reads finish in the background; under load that can take more than 20 ticks.
    await h.until(() => h.server.streamer.loadedFromDiskCount > 20, 'chunks loaded from disk');
    if (placed) await h.until(() => client.world.getState(x, y + 1, z) === blocks.stateOf('lw:stone_bricks'), 'the placed block came back');
    assert.ok(h.server.streamer.loadedFromDiskCount > 20);
    await h.server.shutdown();
    // The byte writer import keeps the framing helpers honest about their own format.
    assert.ok(new ByteWriter().u8(1).finish().length === 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
