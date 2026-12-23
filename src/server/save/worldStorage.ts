/**
 * World persistence on top of a KeyValueStore.
 *
 * Layout under `worlds/<worldId>/`:
 *   meta                         world metadata (seed, versions, time, spawn, session flag)
 *   players/<playerId>           per-player data, saved independently of chunks
 *   dim/<dimension>/r.<rx>.<rz>  region blob: up to 16x16 chunk records
 *   structures/<name>            structure templates saved with /structure save
 *   quarantine/...               damaged records moved aside for inspection, never deleted silently
 *
 * Every record is framed: magic, format version, CRC-32 of the payload, payload length, then the
 * DEFLATE-compressed payload. A record that fails its checks is reported and quarantined; it is
 * never treated as "no data".
 */
import { ByteReader, ByteWriter, crc32, deflate, inflate } from '../../core/binary.ts';
import { REGION_SIZE, WORLD_LIMIT, chunkToRegion, chunkToRegionLocal } from '../../core/coords.ts';
import { GameError } from '../../core/errors.ts';
import { getLogger } from '../../core/log.ts';
import { GAME_MODES, type GameMode } from '../../physics/player.ts';
import { DIFFICULTIES, type Difficulty } from '../../survival/vitals.ts';
import type { KeyValueStore } from './store.ts';

const log = getLogger('save');

/** Version of the on-disk layout and record schemas. Independent of protocol and generation versions. */
export const SAVE_FORMAT_VERSION = 1;
const WORLD_ID_PATTERN = /^[a-z0-9_-]{1,48}$/;
const MAGIC_RECORD = 0x5653574c; // "LWSV" little endian
const MAGIC_REGION = 0x4752574c; // "LWRG"
const MAX_RECORD_BYTES = 64 * 1024 * 1024;
const REGION_CACHE_LIMIT = 24;

export type RecordKind = 'meta' | 'player' | 'chunk' | 'structure';
const KIND_CODE: Record<RecordKind, number> = { meta: 1, player: 2, chunk: 3, structure: 4 };

export type WeatherKind = 'clear' | 'rain' | 'thunder';
const WEATHER_KINDS: readonly WeatherKind[] = ['clear', 'rain', 'thunder'];

export interface WorldMeta {
  formatVersion: number;
  id: string;
  name: string;
  /** Seed exactly as entered. */
  seed: string;
  generationVersion: number;
  contentFingerprint: string;
  createdAt: number;
  lastPlayedAt: number;
  playTimeTicks: number;
  worldTime: number;
  dayTime: number;
  timeFrozen: boolean;
  defaultMode: GameMode;
  difficulty: Difficulty;
  /** World rules that can be switched with /gamerule. */
  rules: { creatureSpawning: boolean; weatherCycle: boolean };
  /** Current weather and ticks until it changes. */
  weather: { kind: WeatherKind; ticks: number };
  spawn: { x: number; y: number; z: number } | null;
  /** True while a server has the world open; still true on load means the last session crashed. */
  sessionOpen: boolean;
  /** World borders set by command, by dimension id (others use the dimension's default). */
  borders?: Record<string, { x: number; z: number; radius: number }>;
  /** Lit portals by dimension: the lowest corner of each one's opening and its facing. */
  portals?: Record<string, { x: number; y: number; z: number; axis: 'x' | 'z' }[]>;
  /** Boss arenas (see bossSystem.ts). */
  arenas?: BossArenaRecord[];
}

export interface BossArenaRecord {
  id: string;
  dim: string;
  boss: string;
  status: 'alive' | 'defeated';
  x: number;
  y: number;
  z: number;
  pillars: { x: number; y: number; z: number; alive: boolean }[];
  test?: boolean;
}

export interface PlayerRecord {
  formatVersion: number;
  id: string;
  name: string;
  dimension: string;
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  mode: GameMode;
  flying: boolean;
  /** Inventory slots as saved; validated stack by stack when restored. */
  inventory?: unknown;
  selected?: number;
  xp?: number;
  /** Health, hunger and air as saved; validated when restored. */
  vitals?: unknown;
  dead?: boolean;
  effects?: unknown;
  stats?: unknown;
  spawnPoint?: unknown;
}

type Migration = (data: Record<string, unknown>) => Record<string, unknown>;
/** Migrations keyed by the version they upgrade FROM. Each one must be small and tested. */
export const META_MIGRATIONS: Record<number, Migration> = {};
export const PLAYER_MIGRATIONS: Record<number, Migration> = {};

const saveError = (message: string, code: string, context?: Record<string, unknown>, recovery?: string, cause?: unknown): GameError =>
  new GameError(message, { subsystem: 'save', code, context, recovery, cause });

export const isValidWorldId = (id: unknown): id is string => typeof id === 'string' && WORLD_ID_PATTERN.test(id);

/** Builds a storage-safe world id from a display name. */
export const makeWorldId = (name: string, salt: number): string => {
  const slug = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return `${slug || 'world'}-${(salt >>> 0).toString(36)}`;
};

/* ----------------------------------------- framing ----------------------------------------- */

export const frameRecord = async (kind: RecordKind, payload: Uint8Array): Promise<Uint8Array> => {
  const packed = await deflate(payload);
  const w = new ByteWriter(packed.length + 20);
  w.u32(MAGIC_RECORD).u8(KIND_CODE[kind]).u16(SAVE_FORMAT_VERSION).u32(crc32(payload)).u32(payload.length).bytes(packed);
  return w.finish();
};

export const unframeRecord = async (data: Uint8Array, kind: RecordKind): Promise<{ version: number; payload: Uint8Array }> => {
  const r = new ByteReader(data, `${kind} record`);
  let version: number, crc: number, length: number;
  try {
    if (r.u32() !== MAGIC_RECORD) throw saveError(`Not a ${kind} record (bad magic)`, 'save.bad_magic');
    const code = r.u8();
    if (code !== KIND_CODE[kind]) throw saveError(`Expected a ${kind} record, found kind ${code}`, 'save.wrong_kind');
    version = r.u16();
    crc = r.u32();
    length = r.u32();
  } catch (e) {
    if (e instanceof GameError && e.subsystem === 'save') throw e;
    throw saveError(`Truncated ${kind} record header`, 'save.truncated', undefined, undefined, e);
  }
  if (version > SAVE_FORMAT_VERSION) {
    throw saveError(`This ${kind} was saved by a newer version of the game (format ${version}, this build reads up to ${SAVE_FORMAT_VERSION})`, 'save.too_new', { version }, 'Update the game to open this world. Nothing was changed.');
  }
  if (length > MAX_RECORD_BYTES) throw saveError(`Implausible ${kind} record size ${length}`, 'save.truncated');
  let payload: Uint8Array;
  try {
    payload = await inflate(r.bytes(r.remaining));
  } catch (e) {
    throw saveError(`Damaged ${kind} record (cannot decompress)`, 'save.corrupt', undefined, undefined, e);
  }
  if (payload.length !== length || crc32(payload) !== crc) {
    throw saveError(`Damaged ${kind} record (checksum mismatch)`, 'save.checksum_mismatch', { expected: crc, length });
  }
  return { version, payload };
};

const encodeJson = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));
const decodeJson = (bytes: Uint8Array, what: string): Record<string, unknown> => {
  try {
    const v: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('not an object');
    return v as Record<string, unknown>;
  } catch (e) {
    throw saveError(`Damaged ${what} (invalid JSON)`, 'save.corrupt', undefined, undefined, e);
  }
};

const migrate = (data: Record<string, unknown>, migrations: Record<number, Migration>, what: string): Record<string, unknown> => {
  let version = typeof data.formatVersion === 'number' ? data.formatVersion : 0;
  let guard = 0;
  while (version < SAVE_FORMAT_VERSION) {
    const step = migrations[version];
    if (!step) {
      throw saveError(`No migration path for ${what} from format ${version}`, 'save.no_migration', { version }, 'This save is from an unsupported old version. Nothing was changed.');
    }
    data = step(data);
    const next = typeof data.formatVersion === 'number' ? data.formatVersion : version + 1;
    if (next <= version || ++guard > 100) throw saveError(`Migration of ${what} from format ${version} did not advance`, 'save.bad_migration');
    version = next;
  }
  return data;
};

const num = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const validMode = (v: unknown): GameMode => (GAME_MODES.includes(v as GameMode) ? (v as GameMode) : 'survive');

const parseMeta = (raw: Record<string, unknown>): WorldMeta => {
  const m = migrate(raw, META_MIGRATIONS, 'world metadata');
  if (!isValidWorldId(m.id) || typeof m.name !== 'string' || typeof m.seed !== 'string' || typeof m.generationVersion !== 'number') {
    throw saveError('World metadata is missing required fields', 'save.meta_invalid', undefined, 'Restore the world from a backup.');
  }
  const spawn = m.spawn as { x?: unknown; y?: unknown; z?: unknown } | null | undefined;
  return {
    formatVersion: SAVE_FORMAT_VERSION,
    id: m.id,
    name: m.name.slice(0, 64),
    seed: m.seed,
    generationVersion: m.generationVersion,
    contentFingerprint: typeof m.contentFingerprint === 'string' ? m.contentFingerprint : '',
    createdAt: num(m.createdAt, 0),
    lastPlayedAt: num(m.lastPlayedAt, 0),
    playTimeTicks: Math.max(0, num(m.playTimeTicks, 0)),
    worldTime: Math.max(0, num(m.worldTime, 0)),
    dayTime: Math.max(0, num(m.dayTime, 0)),
    timeFrozen: m.timeFrozen === true,
    defaultMode: validMode(m.defaultMode),
    rules: (() => {
      const r = (m.rules ?? {}) as Record<string, unknown>;
      return { creatureSpawning: r.creatureSpawning !== false, weatherCycle: r.weatherCycle !== false };
    })(),
    weather: (() => {
      const w = m.weather as { kind?: unknown; ticks?: unknown } | undefined;
      return w && WEATHER_KINDS.includes(w.kind as WeatherKind) && typeof w.ticks === 'number' && w.ticks > 0 ? { kind: w.kind as WeatherKind, ticks: Math.floor(w.ticks) } : { kind: 'clear' as WeatherKind, ticks: 12000 };
    })(),
    difficulty: (DIFFICULTIES as readonly unknown[]).includes(m.difficulty) ? (m.difficulty as Difficulty) : 'normal',
    spawn: spawn && typeof spawn.x === 'number' && typeof spawn.y === 'number' && typeof spawn.z === 'number' ? { x: spawn.x, y: spawn.y, z: spawn.z } : null,
    sessionOpen: m.sessionOpen === true,
    portals: (() => {
      const out: Record<string, { x: number; y: number; z: number; axis: 'x' | 'z' }[]> = {};
      const raw = m.portals;
      if (typeof raw !== 'object' || raw === null) return out;
      const int = (n: unknown, lim: number): n is number => Number.isInteger(n) && Math.abs(n as number) <= lim;
      for (const [id, list] of Object.entries(raw as Record<string, unknown>)) {
        if (!/^[a-z0-9_]+:[a-z0-9_]+$/.test(id) || !Array.isArray(list)) continue;
        out[id] = list
          .filter((p): p is { x: number; y: number; z: number; axis: 'x' | 'z' } => {
            const v = p as Record<string, unknown> | null;
            return !!v && int(v.x, WORLD_LIMIT) && int(v.y, 4096) && int(v.z, WORLD_LIMIT) && (v.axis === 'x' || v.axis === 'z');
          })
          .slice(0, 4096)
          .map((p) => ({ x: p.x, y: p.y, z: p.z, axis: p.axis }));
      }
      return out;
    })(),
    arenas: (() => {
      const raw = m.arenas;
      if (!Array.isArray(raw)) return [];
      const fin = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= WORLD_LIMIT;
      const out: BossArenaRecord[] = [];
      for (const a of raw.slice(0, 256)) {
        const v = a as Record<string, unknown> | null;
        if (!v || typeof v.id !== 'string' || typeof v.dim !== 'string' || typeof v.boss !== 'string' || !fin(v.x) || !fin(v.y) || !fin(v.z) || !Array.isArray(v.pillars)) continue;
        const pillars = (v.pillars as unknown[])
          .map((p) => p as Record<string, unknown> | null)
          .filter((p): p is Record<string, unknown> => !!p && fin(p.x) && fin(p.y) && fin(p.z))
          .slice(0, 16)
          .map((p) => ({ x: p.x as number, y: p.y as number, z: p.z as number, alive: p.alive === true }));
        out.push({ id: v.id.slice(0, 64), dim: v.dim.slice(0, 64), boss: v.boss.slice(0, 64), status: v.status === 'defeated' ? 'defeated' : 'alive', x: v.x, y: v.y, z: v.z, pillars, ...(v.test === true ? { test: true } : {}) });
      }
      return out;
    })(),
    borders: (() => {
      // Only well-formed borders inside the coordinate limit survive; the rest fall back to defaults.
      const out: Record<string, { x: number; z: number; radius: number }> = {};
      const raw = m.borders;
      if (typeof raw !== 'object' || raw === null) return out;
      for (const [id, b] of Object.entries(raw as Record<string, unknown>)) {
        const v = b as { x?: unknown; z?: unknown; radius?: unknown } | null;
        if (!v || !/^[a-z0-9_]+:[a-z0-9_]+$/.test(id)) continue;
        const ok = (n: unknown, lo: number, hi: number): n is number => typeof n === 'number' && Number.isFinite(n) && n >= lo && n <= hi;
        if (ok(v.x, -WORLD_LIMIT, WORLD_LIMIT) && ok(v.z, -WORLD_LIMIT, WORLD_LIMIT) && ok(v.radius, 16, WORLD_LIMIT)) out[id] = { x: v.x, z: v.z, radius: v.radius };
      }
      return out;
    })(),
  };
};

/* ------------------------------------------ regions ---------------------------------------- */

interface Region {
  /** Local chunk index -> framed chunk record. */
  entries: Map<number, Uint8Array>;
  lastUsed: number;
}

const encodeRegion = (region: Region): Uint8Array => {
  let size = 16;
  for (const v of region.entries.values()) size += v.length + 8;
  const w = new ByteWriter(size);
  w.u32(MAGIC_REGION).u8(1).u16(region.entries.size);
  for (const [index, bytes] of region.entries) w.u16(index).u32(bytes.length).bytes(bytes);
  return w.finish();
};

/** Parses a region blob. A truncated tail loses only the records it cut off; the rest stay usable. */
const decodeRegion = (data: Uint8Array, key: string): { region: Region; damaged: boolean } => {
  const region: Region = { entries: new Map(), lastUsed: 0 };
  const r = new ByteReader(data, 'region');
  let damaged = false;
  try {
    if (r.u32() !== MAGIC_REGION || r.u8() !== 1) throw new Error('bad region header');
    const count = r.u16();
    for (let i = 0; i < count; i++) {
      const index = r.u16();
      const length = r.u32();
      if (index >= REGION_SIZE * REGION_SIZE || length > MAX_RECORD_BYTES) throw new Error('bad region entry');
      region.entries.set(index, r.bytes(length).slice());
    }
  } catch (e) {
    damaged = true;
    log.error('Region file is damaged; readable chunk records were kept', { key, kept: region.entries.size, error: e });
  }
  return { region, damaged };
};

export interface ChunkWrite {
  cx: number;
  cz: number;
  /** Chunk in save-mode codec form (uncompressed). */
  data: Uint8Array;
}

export type ChunkLoadResult = { status: 'ok'; data: Uint8Array } | { status: 'missing' } | { status: 'corrupt'; error: GameError };

export class WorldStorage {
  readonly store: KeyValueStore;
  readonly worldId: string;
  private readonly prefix: string;
  private readonly regions = new Map<string, Promise<Region>>();
  private useCounter = 0;
  private release: (() => Promise<void>) | null = null;
  /** Serialises writes so a newer save can never be overwritten by an older one. */
  private writeChain: Promise<void> = Promise.resolve();
  /**
   * Chunks handed to saveChunks whose write has not completed yet. Loads consult this first, so
   * a chunk that is saved, unloaded and immediately requested again is never read stale.
   */
  private readonly pendingChunks = new Map<string, Uint8Array>();

  constructor(store: KeyValueStore, worldId: string) {
    if (!isValidWorldId(worldId)) throw saveError(`Invalid world id "${String(worldId).slice(0, 60)}"`, 'save.invalid_world_id');
    this.store = store;
    this.worldId = worldId;
    this.prefix = `worlds/${worldId}/`;
  }

  /** Takes the exclusive lock for this world; a second open of the same world fails clearly. */
  async acquire(): Promise<void> {
    this.release = await this.store.lock(`worlds/${this.worldId}`);
  }

  async releaseLock(): Promise<void> {
    const r = this.release;
    this.release = null;
    if (r) await r();
  }

  /* ------------------------------------------ meta ----------------------------------------- */

  async loadMeta(): Promise<WorldMeta | null> {
    const bytes = await this.store.get(`${this.prefix}meta`);
    if (!bytes) return null;
    const { payload } = await unframeRecord(bytes, 'meta');
    return parseMeta(decodeJson(payload, 'world metadata'));
  }

  async saveMeta(meta: WorldMeta): Promise<void> {
    await this.store.putMany([[`${this.prefix}meta`, await frameRecord('meta', encodeJson({ ...meta, formatVersion: SAVE_FORMAT_VERSION }))]]);
  }

  /* ----------------------------------------- players --------------------------------------- */

  /** Player reads and writes run one at a time, so a quick rejoin never loads what a save is about to replace. */
  private playerChain: Promise<unknown> = Promise.resolve();
  private inOrder<T>(job: () => Promise<T>): Promise<T> {
    const run = this.playerChain.then(job);
    this.playerChain = run.catch(() => {});
    return run;
  }

  loadPlayer(playerId: string): Promise<PlayerRecord | null> {
    return this.inOrder(() => this.readPlayer(playerId));
  }

  private async readPlayer(playerId: string): Promise<PlayerRecord | null> {
    const bytes = await this.store.get(`${this.prefix}players/${playerId}`);
    if (!bytes) return null;
    const { payload } = await unframeRecord(bytes, 'player');
    const p = migrate(decodeJson(payload, 'player data'), PLAYER_MIGRATIONS, 'player data');
    if (typeof p.x !== 'number' || typeof p.y !== 'number' || typeof p.z !== 'number' || ![p.x, p.y, p.z].every(Number.isFinite)) {
      throw saveError('Player data has an invalid position', 'save.player_invalid');
    }
    return {
      formatVersion: SAVE_FORMAT_VERSION,
      id: playerId,
      name: typeof p.name === 'string' ? p.name.slice(0, 32) : 'Player',
      dimension: typeof p.dimension === 'string' ? p.dimension : 'lw:overworld',
      x: p.x,
      y: p.y,
      z: p.z,
      yaw: num(p.yaw, 0),
      pitch: num(p.pitch, 0),
      mode: validMode(p.mode),
      flying: p.flying === true,
      inventory: p.inventory,
      selected: typeof p.selected === 'number' ? p.selected : 0,
      xp: typeof p.xp === 'number' ? p.xp : 0,
      vitals: p.vitals,
      dead: p.dead === true,
      effects: p.effects,
      stats: p.stats,
      spawnPoint: p.spawnPoint,
    };
  }

  savePlayer(record: PlayerRecord): Promise<void> {
    const json = encodeJson(record);
    return this.inOrder(async () => this.store.putMany([[`${this.prefix}players/${record.id}`, await frameRecord('player', json)]]));
  }

  /* --------------------------------------- structures -------------------------------------- */

  /** Every structure saved in this world, by name. A damaged one is reported and skipped. */
  async loadStructures(): Promise<Map<string, unknown>> {
    const out = new Map<string, unknown>();
    const folder = `${this.prefix}structures/`;
    for (const key of await this.store.list(folder)) {
      try {
        out.set(key.slice(folder.length), decodeJson((await unframeRecord((await this.store.get(key))!, 'structure')).payload, 'structure'));
      } catch (e) {
        log.error('A saved structure could not be read', { key, error: e });
      }
    }
    return out;
  }

  /** Stores a structure, or with null removes it. */
  async saveStructure(name: string, template: object | null): Promise<void> {
    const key = `${this.prefix}structures/${name}`;
    if (template) await this.store.putMany([[key, await frameRecord('structure', encodeJson(template))]]);
    else await this.store.delete([key]);
  }

  /* ------------------------------------------ chunks --------------------------------------- */

  private regionKey(dimension: string, rx: number, rz: number): string {
    return `${this.prefix}dim/${dimension.replace(':', '.')}/r.${rx}.${rz}`;
  }

  private loadRegion(key: string): Promise<Region> {
    let pending = this.regions.get(key);
    if (!pending) {
      pending = (async () => {
        const bytes = await this.store.get(key);
        if (!bytes) return { entries: new Map(), lastUsed: 0 } as Region;
        const { region, damaged } = decodeRegion(bytes, key);
        if (damaged) await this.quarantine(key, bytes);
        return region;
      })();
      this.regions.set(key, pending);
      pending.catch(() => this.regions.delete(key));
      this.evictRegions();
    }
    return pending.then((r) => {
      r.lastUsed = ++this.useCounter;
      return r;
    });
  }

  private evictRegions(): void {
    if (this.regions.size <= REGION_CACHE_LIMIT) return;
    void Promise.all([...this.regions.entries()].map(async ([key, p]) => [key, await p.catch(() => null)] as const)).then((loaded) => {
      const sorted = loaded.filter((e): e is readonly [string, Region] => e[1] !== null).sort((a, b) => a[1].lastUsed - b[1].lastUsed);
      for (let i = 0; i < sorted.length - REGION_CACHE_LIMIT; i++) this.regions.delete(sorted[i]![0]);
    });
  }

  /** Keeps a copy of damaged bytes under quarantine/ so nothing is lost by automatic recovery. */
  private async quarantine(key: string, bytes: Uint8Array): Promise<void> {
    const name = key.slice(this.prefix.length).replaceAll('/', '_');
    try {
      await this.store.putMany([[`${this.prefix}quarantine/${name}.${Date.now()}`, bytes]]);
    } catch (e) {
      log.error('Could not quarantine damaged data', { key, error: e });
    }
  }

  async loadChunk(dimension: string, cx: number, cz: number): Promise<ChunkLoadResult> {
    const key = this.regionKey(dimension, chunkToRegion(cx), chunkToRegion(cz));
    const pending = this.pendingChunks.get(`${dimension}/${cx}/${cz}`);
    if (pending) return { status: 'ok', data: pending };
    const region = await this.loadRegion(key);
    const index = chunkToRegionLocal(cz) * REGION_SIZE + chunkToRegionLocal(cx);
    const framed = region.entries.get(index);
    if (!framed) return { status: 'missing' };
    try {
      const { payload } = await unframeRecord(framed, 'chunk');
      return { status: 'ok', data: payload };
    } catch (e) {
      const error = e instanceof GameError ? e : saveError('Damaged chunk record', 'save.corrupt', undefined, undefined, e);
      log.error('Chunk record failed verification', { dimension, cx, cz, code: error.code });
      await this.quarantine(`${key}.chunk.${cx}.${cz}`, framed);
      return { status: 'corrupt', error };
    }
  }

  /**
   * Persists a batch of chunks. On failure the error is thrown, nothing in the affected region
   * files has changed on disk, and the caller keeps the chunks marked dirty for a later retry.
   */
  saveChunks(dimension: string, batch: readonly ChunkWrite[]): Promise<void> {
    for (const c of batch) this.pendingChunks.set(`${dimension}/${c.cx}/${c.cz}`, c.data);
    const settle = (): void => {
      // Only clear entries this call still owns; a newer save may have replaced them.
      for (const c of batch) {
        const k = `${dimension}/${c.cx}/${c.cz}`;
        if (this.pendingChunks.get(k) === c.data) this.pendingChunks.delete(k);
      }
    };
    const run = async (): Promise<void> => {
      const byRegion = new Map<string, { index: number; framed: Uint8Array }[]>();
      for (const c of batch) {
        const key = this.regionKey(dimension, chunkToRegion(c.cx), chunkToRegion(c.cz));
        let list = byRegion.get(key);
        if (!list) byRegion.set(key, (list = []));
        list.push({ index: chunkToRegionLocal(c.cz) * REGION_SIZE + chunkToRegionLocal(c.cx), framed: await frameRecord('chunk', c.data) });
      }
      const writes: [string, Uint8Array][] = [];
      const applied: { region: Region; previous: Map<number, Uint8Array | undefined> }[] = [];
      for (const [key, list] of byRegion) {
        const region = await this.loadRegion(key);
        const previous = new Map<number, Uint8Array | undefined>();
        for (const { index, framed } of list) {
          previous.set(index, region.entries.get(index));
          region.entries.set(index, framed);
        }
        applied.push({ region, previous });
        writes.push([key, encodeRegion(region)]);
      }
      try {
        await this.store.putMany(writes);
      } catch (e) {
        // Roll the in-memory region index back so it keeps matching what is on disk.
        for (const { region, previous } of applied) {
          for (const [index, old] of previous) {
            if (old) region.entries.set(index, old);
            else region.entries.delete(index);
          }
        }
        throw e;
      }
    };
    const result = this.writeChain.catch(() => {}).then(run).finally(settle);
    this.writeChain = result.catch(() => {});
    return result;
  }

  /** Resolves once every queued write has finished (successfully or not). */
  async idle(): Promise<void> {
    await this.writeChain.catch(() => {});
    await this.playerChain;
  }
}

/* ------------------------------------------- catalog ---------------------------------------- */

export interface WorldSummary {
  id: string;
  /** Present when the metadata could be read. */
  meta: WorldMeta | null;
  /** Present when it could not; the world is listed anyway so it can be inspected or removed. */
  error: string | null;
}

/** Lists saved worlds, newest first. A world with damaged metadata is still listed, with its error. */
export const listWorlds = async (store: KeyValueStore): Promise<WorldSummary[]> => {
  const keys = await store.list('worlds/');
  const ids = new Set<string>();
  for (const k of keys) {
    const id = k.split('/')[1];
    if (id && isValidWorldId(id)) ids.add(id);
  }
  const out: WorldSummary[] = [];
  for (const id of ids) {
    try {
      const meta = await new WorldStorage(store, id).loadMeta();
      out.push({ id, meta, error: meta ? null : 'missing metadata' });
    } catch (e) {
      out.push({ id, meta: null, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return out.sort((a, b) => (b.meta?.lastPlayedAt ?? 0) - (a.meta?.lastPlayedAt ?? 0));
};

export const deleteWorld = async (store: KeyValueStore, worldId: string): Promise<void> => {
  if (!isValidWorldId(worldId)) throw saveError('Invalid world id', 'save.invalid_world_id');
  const release = await store.lock(`worlds/${worldId}`);
  try {
    await store.delete([...(await store.list(`worlds/${worldId}/`)), ...(await store.list(`backups/${worldId}/`))]);
  } finally {
    await release();
  }
};
