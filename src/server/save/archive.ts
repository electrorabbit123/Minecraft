/**
 * A whole world as one file (.lwworld), for downloading, moving between devices and backups:
 * magic, version, then every stored record with its name, length and checksum. The records are kept
 * exactly as stored (already compressed and framed), so nothing is lost or reinterpreted.
 *
 * Importing always makes a new world. Nothing is ever written over an existing one, and nothing at
 * all is written until the whole file has been checked.
 */
import { ByteReader, ByteWriter, crc32 } from '../../core/binary.ts';
import { GameError, describeError } from '../../core/errors.ts';
import { getLogger } from '../../core/log.ts';
import { MemoryStore, assertValidKey, type KeyValueStore } from './store.ts';
import { WorldStorage, frameRecord, isValidWorldId, makeWorldId, unframeRecord, type WorldMeta } from './worldStorage.ts';

const log = getLogger('backup');

const MAGIC = 0x5257574c; // "LWWR" little endian
const VERSION = 1;
const MAX_RECORDS = 200_000;

const damaged = (detail: string, cause?: unknown): GameError =>
  new GameError(`This is not a readable world file (${detail})`, { subsystem: 'save', code: 'save.bad_archive', recovery: 'Try downloading or copying the file again. Nothing was changed.', cause });

/** Packs a stored world. Take the world's lock first if anything could be writing to it. */
export const packWorld = async (store: KeyValueStore, worldId: string): Promise<Uint8Array> => {
  if (!isValidWorldId(worldId)) throw new GameError('Invalid world id', { subsystem: 'save', code: 'save.invalid_world_id' });
  const prefix = `worlds/${worldId}/`;
  const records: [Uint8Array, Uint8Array][] = [];
  // shortcut: the whole world is held in memory; write in pieces if worlds grow past some hundred megabytes.
  for (const key of await store.list(prefix)) {
    const name = key.slice(prefix.length);
    if (name.startsWith('quarantine/')) continue;
    const bytes = await store.get(key);
    if (bytes) records.push([new TextEncoder().encode(name), bytes]);
  }
  const w = new ByteWriter(records.reduce((n, [k, v]) => n + k.length + v.length + 10, 16));
  w.u32(MAGIC).u8(VERSION).u32(records.length);
  for (const [name, bytes] of records) w.u16(name.length).bytes(name).u32(bytes.length).u32(crc32(bytes)).bytes(bytes);
  return w.finish();
};

/** Checks a world file and stores it as a new world. `rename` gives the copy its name. */
export const unpackWorld = async (store: KeyValueStore, data: Uint8Array, rename: (name: string) => string = (n) => n): Promise<WorldMeta> => {
  const records = new Map<string, Uint8Array>();
  try {
    const r = new ByteReader(data, 'world file');
    if (r.u32() !== MAGIC) throw new Error('wrong kind of file');
    const version = r.u8();
    if (version > VERSION) throw new GameError('This world file was made by a newer version of the game', { subsystem: 'save', code: 'save.too_new', recovery: 'Update the game to open it. Nothing was changed.' });
    const count = r.u32();
    if (count > MAX_RECORDS) throw new Error('too many records');
    for (let i = 0; i < count; i++) {
      const name = new TextDecoder().decode(r.bytes(r.u16()));
      const length = r.u32();
      const crc = r.u32();
      const bytes = r.bytes(length).slice();
      if (crc32(bytes) !== crc) throw new Error(`"${name.slice(0, 60)}" is damaged`);
      // Names from outside must not reach anything but this world's own records.
      assertValidKey(`worlds/x/${name}`);
      records.set(name, bytes);
    }
  } catch (e) {
    if (e instanceof GameError && e.code === 'save.too_new') throw e;
    throw damaged(e instanceof Error ? e.message : String(e), e);
  }
  const framed = records.get('meta');
  if (!framed) throw damaged('it has no world description');
  records.delete('meta');
  const old = JSON.parse(new TextDecoder().decode((await unframeRecord(framed, 'meta')).payload)) as Partial<WorldMeta>;
  const name = rename(String(old.name ?? 'World')).slice(0, 64);
  const id = makeWorldId(name, (Date.now() ^ Math.floor(Math.random() * 0xffffffff)) >>> 0);
  const description = [`worlds/${id}/meta`, await frameRecord('meta', new TextEncoder().encode(JSON.stringify({ ...old, id, name, sessionOpen: false })))] as const;
  // Read back through the same checks and migrations as any other world's, before anything is stored.
  const trial = new MemoryStore();
  await trial.putMany([description]);
  const meta = (await new WorldStorage(trial, id).loadMeta())!;
  // The description goes last, so a half-written copy is never offered as a world.
  await store.putMany([...[...records].map(([n, bytes]) => [`worlds/${id}/${n}`, bytes] as const), description]);
  return meta;
};

/* ------------------------------------------ backups ---------------------------------------- */

export const BACKUPS_KEPT = 4;
const DAY = 24 * 3600_000;
const backupKey = (worldId: string, at: number): string => `backups/${worldId}/${at}`;

/** When backups of a world were made, newest first. */
export const listBackups = async (store: KeyValueStore, worldId: string): Promise<number[]> =>
  (await store.list(`backups/${worldId}/`)).map((k) => Number(k.split('/')[2])).filter(Number.isFinite).sort((a, b) => b - a);

/** Once a day of play; sooner after a crash, but not on every one, or the good copies would be pushed out. */
export const backupDue = (newest: number | undefined, now: number, crashed: boolean): boolean => newest === undefined || now - newest > (crashed ? DAY / 12 : DAY);

export const makeBackup = async (store: KeyValueStore, worldId: string, now = Date.now()): Promise<void> => {
  await store.putMany([[backupKey(worldId, now), await packWorld(store, worldId)]]);
  await store.delete((await listBackups(store, worldId)).slice(BACKUPS_KEPT).map((at) => backupKey(worldId, at)));
};

/** Makes a backup if it is time. Failing (a full disk) is reported but never keeps a world from opening. */
export const backupIfDue = async (store: KeyValueStore, worldId: string, crashed: boolean): Promise<void> => {
  try {
    if (backupDue((await listBackups(store, worldId))[0], Date.now(), crashed)) await makeBackup(store, worldId);
  } catch (e) {
    log.error('The world could not be backed up', { world: worldId, error: describeError(e) });
  }
};

/** Brings a backup back as a new world beside the current one. */
export const restoreBackup = async (store: KeyValueStore, worldId: string, at: number, rename: (name: string) => string): Promise<WorldMeta> => {
  const bytes = await store.get(backupKey(worldId, at));
  if (!bytes) throw damaged('the backup is gone');
  return unpackWorld(store, bytes, rename);
};
