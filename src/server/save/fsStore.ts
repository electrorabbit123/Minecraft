/**
 * Filesystem backend (Node only: dedicated server, tools, tests).
 * Writes go to a temporary file in the same directory, are flushed to disk, then renamed over
 * the destination. A crash at any point leaves either the old file or the new one, never a mix.
 */
import { mkdir, open, readFile, readdir, rename, rm, unlink } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { GameError } from '../../core/errors.ts';
import { assertValidKey, type KeyValueStore } from './store.ts';

export class FsStore implements KeyValueStore {
  private readonly root: string;
  private tmpCounter = 0;

  constructor(root: string) {
    this.root = resolve(root);
  }

  private pathOf(key: string): string {
    assertValidKey(key);
    const p = resolve(this.root, ...key.split('/'));
    // Defence in depth: the key pattern already forbids traversal.
    if (p !== this.root && !p.startsWith(this.root + sep)) {
      throw new GameError('Storage key escapes the save directory', { subsystem: 'save', code: 'save.invalid_key' });
    }
    return p;
  }

  async get(key: string): Promise<Uint8Array | null> {
    const path = this.pathOf(key);
    try {
      return new Uint8Array(await readFile(path));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new GameError(`Could not read "${key}"`, { subsystem: 'save', code: 'save.read_failed', cause: e, context: { key } });
    }
  }

  async putMany(entries: readonly (readonly [string, Uint8Array])[]): Promise<void> {
    for (const [key, value] of entries) {
      const dest = this.pathOf(key);
      const tmp = join(dirname(dest), `.tmp-${process.pid}-${Date.now()}-${this.tmpCounter++}`);
      try {
        await mkdir(dirname(dest), { recursive: true });
        const fh = await open(tmp, 'w');
        try {
          await fh.writeFile(value);
          await fh.sync();
        } finally {
          await fh.close();
        }
        await rename(tmp, dest);
      } catch (e) {
        await unlink(tmp).catch(() => {});
        throw new GameError(`Could not write "${key}"`, {
          subsystem: 'save',
          code: 'save.write_failed',
          cause: e,
          context: { key },
          recovery: 'Check free disk space and permissions. The previous version of this file is intact.',
        });
      }
    }
  }

  async delete(keys: readonly string[]): Promise<void> {
    for (const key of keys) await rm(this.pathOf(key), { force: true });
  }

  async list(prefix: string): Promise<string[]> {
    const out: string[] = [];
    const walk = async (dir: string, rel: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw e;
      }
      for (const ent of entries) {
        if (ent.name.startsWith('.tmp-') || ent.name.endsWith('.lock')) continue;
        const key = rel ? `${rel}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
          if (prefix.startsWith(key) || key.startsWith(prefix)) await walk(join(dir, ent.name), key);
        } else if (key.startsWith(prefix)) out.push(key);
      }
    };
    await walk(this.root, '');
    return out.sort();
  }

  async lock(name: string): Promise<() => Promise<void>> {
    assertValidKey(name);
    const path = join(this.root, `${name.replaceAll('/', '_')}.lock`);
    await mkdir(this.root, { recursive: true });
    try {
      const fh = await open(path, 'wx');
      await fh.writeFile(String(process.pid));
      await fh.close();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
        // A lock left by a process that no longer exists is stale and can be taken over.
        const pid = Number(await readFile(path, 'utf8').catch(() => ''));
        let alive = false;
        if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
          try {
            process.kill(pid, 0);
            alive = true;
          } catch {
            alive = false;
          }
        } else if (pid === process.pid) alive = true;
        if (alive) {
          throw new GameError(`"${name}" is already open in another process (pid ${pid})`, {
            subsystem: 'save',
            code: 'save.locked',
            recovery: 'Close the other process that has this world open.',
          });
        }
        await rm(path, { force: true });
        return this.lock(name);
      }
      throw e;
    }
    return async () => {
      await rm(path, { force: true });
    };
  }

  async close(): Promise<void> {}
}
