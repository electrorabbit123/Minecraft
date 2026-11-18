/**
 * Blob storage backends. World persistence is written against `KeyValueStore`; the backend
 * decides where bytes live (IndexedDB in the browser, files for the dedicated server, memory in
 * tests). Every backend guarantees that a `put` either fully replaces the previous value or
 * leaves it untouched: there is no observable half-written state.
 */
import { GameError } from '../../core/errors.ts';

const KEY_PATTERN = /^[a-z0-9_.-]+(\/[a-z0-9_.-]+)*$/;

/** Rejects anything that could escape the storage root or collide with temp files. */
export const assertValidKey = (key: string): void => {
  if (typeof key !== 'string' || key.length === 0 || key.length > 200 || !KEY_PATTERN.test(key) || key.split('/').some((p) => p === '.' || p === '..' || p.startsWith('.tmp'))) {
    throw new GameError(`Invalid storage key "${String(key).slice(0, 80)}"`, {
      subsystem: 'save',
      code: 'save.invalid_key',
      recovery: 'Storage keys may only contain lowercase letters, digits, "_", "-", "." and "/" separators.',
    });
  }
};

export interface KeyValueStore {
  get(key: string): Promise<Uint8Array | null>;
  /** Writes all entries. Each entry is atomic; backends that can make the whole batch atomic do so. */
  putMany(entries: readonly (readonly [string, Uint8Array])[]): Promise<void>;
  delete(keys: readonly string[]): Promise<void>;
  /** All keys starting with `prefix`. */
  list(prefix: string): Promise<string[]>;
  /**
   * Takes an exclusive named lock (one process/tab per world). Resolves to a release function,
   * or rejects with code `save.locked` if someone else holds it.
   */
  lock(name: string): Promise<() => Promise<void>>;
  close(): Promise<void>;
}

/** In-memory backend with fault injection, used by tests to simulate crashes and bad disks. */
export class MemoryStore implements KeyValueStore {
  readonly data = new Map<string, Uint8Array>();
  private readonly locks = new Set<string>();
  /** When set, the Nth upcoming put (1-based, counted per entry) throws before writing. */
  failAfterWrites = -1;
  writeCount = 0;

  async get(key: string): Promise<Uint8Array | null> {
    assertValidKey(key);
    const v = this.data.get(key);
    return v ? v.slice() : null;
  }

  async putMany(entries: readonly (readonly [string, Uint8Array])[]): Promise<void> {
    for (const [key] of entries) assertValidKey(key);
    // Stage first so a failure part-way leaves earlier values untouched (atomic batch).
    const staged: [string, Uint8Array][] = [];
    for (const [key, value] of entries) {
      if (this.failAfterWrites >= 0 && this.writeCount >= this.failAfterWrites) {
        throw new GameError('Injected write failure', { subsystem: 'save', code: 'save.write_failed', context: { key } });
      }
      this.writeCount++;
      staged.push([key, value.slice()]);
    }
    for (const [key, value] of staged) this.data.set(key, value);
  }

  async delete(keys: readonly string[]): Promise<void> {
    for (const k of keys) this.data.delete(k);
  }

  async list(prefix: string): Promise<string[]> {
    return [...this.data.keys()].filter((k) => k.startsWith(prefix)).sort();
  }

  async lock(name: string): Promise<() => Promise<void>> {
    if (this.locks.has(name)) {
      throw new GameError(`"${name}" is already open elsewhere`, {
        subsystem: 'save',
        code: 'save.locked',
        recovery: 'Close the other session that has this world open.',
      });
    }
    this.locks.add(name);
    return async () => {
      this.locks.delete(name);
    };
  }

  async close(): Promise<void> {}
}
