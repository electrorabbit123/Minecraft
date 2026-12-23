/** World files, backups, and a world saved by the first release of the save format. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { GameError } from '../src/core/errors.ts';
import { BACKUPS_KEPT, backupDue, listBackups, makeBackup, packWorld, restoreBackup, unpackWorld } from '../src/server/save/archive.ts';
import { MemoryStore } from '../src/server/save/store.ts';
import { deleteWorld, listWorlds } from '../src/server/save/worldStorage.ts';
import { zip } from '../tools/zip.ts';
import { content } from './helpers.ts';
import { newWorld, openHarness } from './serverHarness.ts';

const fixture = new Uint8Array(readFileSync(new URL('./fixtures/world-format-1.lwworld', import.meta.url)));
const HOUR = 3600_000;

test('a world saved in format 1 still opens, with everything in it', async () => {
  // Never regenerate the fixture to make this pass: it stands for the worlds players already have.
  const store = new MemoryStore();
  const meta = await unpackWorld(store, fixture);
  assert.equal(meta.name, 'Old Friend');
  const h = await openHarness(store, meta.id);
  const c = await h.join('Ann');
  await h.run(3);
  const p = h.server.allPlayers[0]!;
  assert.equal(p.isNew, false);
  assert.ok(Math.hypot(p.x - 32.5, p.y - 44, p.z + 15.5) < 2);
  assert.ok(c.count('lw:iron_pickaxe') === 1);
  assert.equal(h.server.meta.dayTime >= 6000 && h.server.meta.dayTime < 6100, true);
  const at = content().blocks.defOf(h.server.world.getState(34, 47, -16)).id;
  assert.equal(at, 'lw:chest');
  assert.deepEqual(h.server.blockEntities.get(34, 47, -16)!.container.slots[4], { item: 'lw:stone', count: 17 });
  assert.equal(content().blocks.defOf(h.server.world.getState(34, 48, -16)).id, 'lw:rune_table');
  await h.server.shutdown();
});

test('world files: a copy is complete and separate, and a damaged file changes nothing', async () => {
  const store = new MemoryStore();
  const id = await newWorld(store, 'pack', 'My World');
  const h = await openHarness(store, id);
  await h.join();
  await h.run(3);
  await h.server.shutdown();
  store.data.set(`worlds/${id}/quarantine/x.1`, new Uint8Array(5));
  const bytes = await packWorld(store, id);
  const copy = await unpackWorld(store, bytes, (n) => `${n} 2`);
  assert.notEqual(copy.id, id);
  assert.equal(copy.name, 'My World 2');
  const names = (w: string): string[] => [...store.data.keys()].filter((k) => k.startsWith(`worlds/${w}/`)).map((k) => k.slice(w.length + 8));
  assert.deepEqual(names(copy.id), names(id).filter((n) => !n.startsWith('quarantine')).sort((a, b) => names(copy.id).indexOf(a) - names(copy.id).indexOf(b)));

  const before = store.data.size;
  const refused = (data: Uint8Array): Promise<void> => assert.rejects(unpackWorld(store, data), (e: unknown) => e instanceof GameError && e.subsystem === 'save');
  await refused(new Uint8Array(0));
  await refused(new TextEncoder().encode('not a world at all, just some text'));
  for (let i = 0; i < 60; i++) {
    const bad = bytes.slice();
    bad[Math.floor((i / 60) * bad.length)]! ^= 0x41;
    await refused(bad);
    await refused(bytes.slice(0, Math.floor((i / 60) * bytes.length)));
  }
  // A name that points outside the world.
  const evil = bytes.slice();
  const text = new TextDecoder('latin1').decode(evil);
  evil.set(new TextEncoder().encode('../../'), text.indexOf('dim/lw'));
  await refused(evil);
  assert.equal(store.data.size, before, 'nothing was written');
});

test('backups: made when due, a few kept, restored beside the world, gone with it', async () => {
  assert.equal(backupDue(undefined, 0, false), true);
  assert.equal(backupDue(0, 23 * HOUR, false), false);
  assert.equal(backupDue(0, 25 * HOUR, false), true);
  assert.equal(backupDue(0, 1 * HOUR, true), false, 'not after every crash of a series');
  assert.equal(backupDue(0, 3 * HOUR, true), true);

  const store = new MemoryStore();
  const id = await newWorld(store, 'b', 'Kept');
  const h = await openHarness(store, id, { backups: true });
  await h.server.shutdown();
  assert.equal((await listBackups(store, id)).length, 1, 'opening made one');
  for (let i = 1; i <= 6; i++) await makeBackup(store, id, i);
  const kept = await listBackups(store, id);
  assert.equal(kept.length, BACKUPS_KEPT);
  assert.ok(kept[0]! > 6 && kept[1] === 6, 'the newest stay');
  // The world itself is ruined; the copy is not.
  store.data.set(`worlds/${id}/meta`, new Uint8Array(9));
  const back = await restoreBackup(store, id, kept[0]!, (n) => `${n} (copy)`);
  assert.deepEqual((await listWorlds(store)).map((w) => [w.meta?.name, w.error === null]).sort(), [['Kept (copy)', true], [undefined, false]].sort());
  await (await openHarness(store, back.id)).server.shutdown();
  await deleteWorld(store, id);
  assert.deepEqual(await listBackups(store, id), []);

  // A full disk must not keep anyone out of their world.
  const full = new MemoryStore();
  const w = await newWorld(full, 'f', 'Full');
  const put = full.putMany.bind(full);
  full.putMany = async (e) => {
    if (e.some(([k]) => k.startsWith('backups/'))) throw new GameError('disk full', { subsystem: 'save', code: 'save.write_failed' });
    return put(e);
  };
  await (await openHarness(full, w, { backups: true })).server.shutdown();
});

test('release zips are read by other programs', { skip: spawnSync('python3', ['--version']).status !== 0 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lw-zip-'));
  try {
    await writeFile(join(dir, 'a.zip'), zip([{ name: 'x/caf\u00e9.txt', data: new TextEncoder().encode('hello '.repeat(500)) }, { name: 'x/run.sh', data: new Uint8Array(0), executable: true }]));
    const code = "import zipfile,sys; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; print([(i.filename,i.file_size,oct(i.external_attr>>16)) for i in z.infolist()])";
    const r = spawnSync('python3', ['-c', code, join(dir, 'a.zip')], { encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf8' } });
    assert.equal(r.stdout.trim(), "[('x/caf\u00e9.txt', 3000, '0o100644'), ('x/run.sh', 0, '0o100755')]", r.stderr);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
