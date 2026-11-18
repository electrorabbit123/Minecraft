/**
 * IndexedDB backend (browser main thread and workers). A batch is one transaction, so it is
 * atomic: after a crash the database holds either all of a save batch or none of it.
 */
import { GameError } from '../../core/errors.ts';
import { assertValidKey, type KeyValueStore } from './store.ts';

const STORE = 'kv';

const wrap = <T>(req: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

export class IdbStore implements KeyValueStore {
  private readonly db: IDBDatabase;

  private constructor(db: IDBDatabase) {
    this.db = db;
  }

  static async open(name = 'loamwright'): Promise<IdbStore> {
    if (typeof indexedDB === 'undefined') {
      throw new GameError('This browser does not provide IndexedDB, so worlds cannot be saved', {
        subsystem: 'save',
        code: 'save.backend_unavailable',
        severity: 'fatal',
        recovery: 'Use a browser profile that allows site storage (not a restricted private window).',
      });
    }
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
    };
    try {
      return new IdbStore(await wrap(req));
    } catch (e) {
      throw new GameError('Could not open the save database', { subsystem: 'save', code: 'save.backend_unavailable', severity: 'fatal', cause: e });
    }
  }

  async get(key: string): Promise<Uint8Array | null> {
    assertValidKey(key);
    const value = await wrap(this.db.transaction(STORE, 'readonly').objectStore(STORE).get(key) as IDBRequest<Uint8Array | undefined>);
    return value ?? null;
  }

  putMany(entries: readonly (readonly [string, Uint8Array])[]): Promise<void> {
    for (const [key] of entries) assertValidKey(key);
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      for (const [key, value] of entries) store.put(value, key);
      tx.oncomplete = () => resolve();
      const fail = (): void =>
        reject(
          new GameError('Could not write save data', {
            subsystem: 'save',
            code: 'save.write_failed',
            cause: tx.error,
            recovery: 'The browser may be out of storage space. Previously saved data is intact.',
          }),
        );
      tx.onerror = fail;
      tx.onabort = fail;
    });
  }

  delete(keys: readonly string[]): Promise<void> {
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      for (const key of keys) store.delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  async list(prefix: string): Promise<string[]> {
    const range = IDBKeyRange.bound(prefix, `${prefix}￿`);
    const keys = await wrap(this.db.transaction(STORE, 'readonly').objectStore(STORE).getAllKeys(range));
    return (keys as string[]).sort();
  }

  async lock(name: string): Promise<() => Promise<void>> {
    assertValidKey(name);
    const locks = (globalThis.navigator as Navigator | undefined)?.locks;
    if (!locks) return async () => {};
    return new Promise((resolve, reject) => {
      void locks.request(`loamwright:${name}`, { ifAvailable: true }, (lock) => {
        if (!lock) {
          reject(
            new GameError(`"${name}" is already open in another tab`, {
              subsystem: 'save',
              code: 'save.locked',
              recovery: 'Close the other tab that has this world open.',
            }),
          );
          return undefined;
        }
        // Holding the lock = keeping this promise pending until release() is called.
        return new Promise<void>((release) => resolve(async () => release()));
      });
    });
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
