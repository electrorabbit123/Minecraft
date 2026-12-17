/**
 * Server-side chunk streaming.
 *
 * Lifecycle of a chunk column (see ChunkStatus for the in-world states):
 *
 *   Unloaded -> Loading (disk read, then generation on a worker if nothing was saved)
 *            -> Generated (blocks exist)            requires: nothing
 *            -> Lit (light computed and stitched)   requires: all 8 neighbours >= Generated
 *            -> Ready (light final; simulated/sent) requires: all 8 neighbours >= Lit
 *   Ready + needsSave      = Dirty: picked up by autosave
 *   leaving every player's range -> Saving (if dirty) -> Unloaded
 *
 * To show a player chunks out to view distance R the client needs data to R+1 (meshing reads
 * neighbours). Those chunks must be Ready; the Lit and Generated rings around them are derived
 * from the neighbour requirements above rather than from fixed radii.
 *
 * Work is prioritised by distance and by whether the chunk lies ahead of the player's view, and
 * every stage has a per-tick budget so the simulation tick never stalls on world loading.
 */
import { chunkKey, isChunkInRange } from '../core/coords.ts';
import { describeError } from '../core/errors.ts';
import { getLogger } from '../core/log.ts';
import type { GameContent } from '../content/content.ts';
import { ChunkStatus, type Chunk } from '../world/chunk.ts';
import { decodeChunk, encodeChunk } from '../world/chunkCodec.ts';
import type { LightEngine } from '../world/light.ts';
import type { World } from '../world/world.ts';
import type { ChunkSource } from './chunkSource.ts';
import type { ChunkWrite, WorldStorage } from './save/worldStorage.ts';

const log = getLogger('chunks');

export interface ChunkLiveData {
  /** Copy live data into chunk.blockEntities / chunk.savedEntities (chunk stays loaded). */
  snapshot(chunk: Chunk): void;
  /** Move live data into the chunk records and stop simulating it (chunk is unloading). */
  detach(chunk: Chunk): void;
  /** Undo `detach` after a failed save: the chunk stays loaded. */
  reattach(chunk: Chunk): void;
  /** Take records loaded from disk back into live systems. */
  restore(chunk: Chunk): void;
  /** Whether any live data exists for the chunk (forces a save before unloading). */
  has(chunk: Chunk): boolean;
}

export interface StreamTarget {
  /** Chunk the viewer stands in. */
  cx: number;
  cz: number;
  viewDistance: number;
  /** Unit horizontal look direction; chunks ahead load first. */
  lookX: number;
  lookZ: number;
}

export interface StreamerBudgets {
  /** Disk reads + generation jobs in flight. */
  maxConcurrentLoads: number;
  /** Milliseconds of lighting work per tick. */
  lightMsPerTick: number;
  /** Chunks unloaded per tick. */
  unloadsPerTick: number;
  /** Extra rings kept loaded beyond what is required, to avoid thrash at the edge. */
  keepMargin: number;
  /** Hard cap on chunks in memory; beyond it the farthest non-required chunks go first. */
  maxLoadedChunks: number;
  /** Chunks written per save batch. */
  saveBatch: number;
}

export const DEFAULT_BUDGETS: StreamerBudgets = {
  maxConcurrentLoads: 8,
  lightMsPerTick: 8,
  unloadsPerTick: 24,
  keepMargin: 2,
  maxLoadedChunks: 2600,
  saveBatch: 48,
};

interface Wanted {
  cx: number;
  cz: number;
  /** Required status for this chunk. */
  level: number;
  priority: number;
}

export class ChunkStreamer {
  readonly world: World;
  private readonly content: GameContent;
  private readonly light: LightEngine;
  private readonly storage: WorldStorage;
  private readonly source: ChunkSource;
  private readonly dimension: string;
  readonly budgets: StreamerBudgets;

  private readonly loading = new Set<number>();
  /** Chunk positions wanted by at least one viewer -> required status. */
  private wanted = new Map<number, Wanted>();
  private queue: Wanted[] = [];
  private queueDirty = true;
  private lastTargetsKey = '';
  private stopped = false;
  private savesInFlight = 0;
  private readonly unloadingKeys = new Set<number>();

  /** Called when a chunk becomes Ready (safe to simulate and send). */
  onChunkReady: ((chunk: Chunk) => void) | null = null;
  /** Called just before a chunk leaves memory. */
  onChunkUnload: ((chunk: Chunk) => void) | null = null;
  /** Called when stored chunk data was damaged and the chunk had to be regenerated. */
  onChunkCorrupt: ((cx: number, cz: number, code: string) => void) | null = null;
  /**
   * Live per-chunk data owned by other systems (block entities, dropped items). The streamer asks
   * it to write that data into the chunk record before saving and to take it back after loading,
   * so chunk saves always carry the current state and unloading never loses it.
   */
  liveData: ChunkLiveData | null = null;
  /** Called when a save batch fails; the chunks stay dirty and are retried. */
  onSaveError: ((error: unknown, chunkCount: number) => void) | null = null;

  /* Counters for the performance dashboard. */
  lastLightMs = 0;
  generatedCount = 0;
  loadedFromDiskCount = 0;
  savedCount = 0;

  constructor(world: World, content: GameContent, light: LightEngine, storage: WorldStorage, source: ChunkSource, dimension: string, budgets: StreamerBudgets = DEFAULT_BUDGETS) {
    this.world = world;
    this.content = content;
    this.light = light;
    this.storage = storage;
    this.source = source;
    this.dimension = dimension;
    this.budgets = budgets;
  }

  get pendingLoads(): number {
    return this.loading.size;
  }

  get pendingSaves(): number {
    return this.savesInFlight;
  }

  /** Chunks this returns false for are never loaded or generated (the world border). */
  chunkFilter: ((cx: number, cz: number) => boolean) | null = null;

  /** The filter changed: work out the wanted chunks again on the next setTargets. */
  invalidateTargets(): void {
    this.lastTargetsKey = '';
  }

  /** Recomputes which chunks are wanted. Cheap to call every tick: it only rebuilds when viewers move. */
  setTargets(targets: readonly StreamTarget[]): void {
    const key = targets.map((t) => `${t.cx},${t.cz},${t.viewDistance},${Math.round(t.lookX * 2)},${Math.round(t.lookZ * 2)}`).join('|');
    if (key === this.lastTargetsKey) return;
    this.lastTargetsKey = key;
    const wanted = new Map<number, Wanted>();
    const want = (cx: number, cz: number, level: number, priority: number): void => {
      if (!isChunkInRange(cx, cz) || (this.chunkFilter && !this.chunkFilter(cx, cz))) return;
      const k = chunkKey(cx, cz);
      const prev = wanted.get(k);
      if (!prev) wanted.set(k, { cx, cz, level, priority });
      else {
        if (level > prev.level) prev.level = level;
        if (priority < prev.priority) prev.priority = priority;
      }
    };
    for (const t of targets) {
      const r = t.viewDistance + 1;
      for (let dz = -r; dz <= r; dz++) {
        for (let dx = -r; dx <= r; dx++) {
          const dist = Math.hypot(dx, dz);
          if (dist > r + 0.5) continue;
          // Chunks in front of the viewer are worth up to three rings of distance.
          const ahead = dist > 0 ? (dx * t.lookX + dz * t.lookZ) / dist : 0;
          want(t.cx + dx, t.cz + dz, ChunkStatus.Ready, dist - ahead * Math.min(3, dist * 0.5));
        }
      }
    }
    // A Ready chunk needs all eight neighbours Lit; a Lit chunk needs all eight Generated.
    // Deriving the outer rings from that rule keeps them exactly as large as necessary.
    const expand = (from: number, to: number): void => {
      for (const w of [...wanted.values()]) {
        if (w.level < from) continue;
        for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) if (dx !== 0 || dz !== 0) want(w.cx + dx, w.cz + dz, to, w.priority + 1.5);
      }
    };
    expand(ChunkStatus.Ready, ChunkStatus.Lit);
    expand(ChunkStatus.Lit, ChunkStatus.Generated);
    this.wanted = wanted;
    this.queueDirty = true;
  }

  /** Whether any viewer currently needs this chunk in memory. */
  isWanted(cx: number, cz: number): boolean {
    return this.wanted.has(chunkKey(cx, cz));
  }

  tick(tickNumber: number): void {
    if (this.stopped) return;
    if (this.queueDirty) {
      this.queue = [...this.wanted.values()].sort((a, b) => a.priority - b.priority);
      this.queueDirty = false;
    }
    this.startLoads();
    this.advanceLighting(tickNumber);
    this.unloadFarChunks();
  }

  private startLoads(): void {
    const limit = Math.min(this.budgets.maxConcurrentLoads, Math.max(2, this.source.capacity + 2));
    if (this.loading.size >= limit) return;
    for (const w of this.queue) {
      if (this.loading.size >= limit) break;
      const key = chunkKey(w.cx, w.cz);
      if (this.loading.has(key) || this.unloadingKeys.has(key) || this.world.hasChunk(w.cx, w.cz)) continue;
      this.loading.add(key);
      void this.loadChunk(w.cx, w.cz, key);
    }
  }

  private async loadChunk(cx: number, cz: number, key: number): Promise<void> {
    try {
      let chunk: Chunk | null = null;
      const stored = await this.storage.loadChunk(this.dimension, cx, cz);
      if (this.stopped) return;
      if (stored.status === 'ok') {
        try {
          const decoded = decodeChunk(stored.data, this.content.blocks, this.content.biomes);
          chunk = decoded.chunk;
          if (decoded.unknownStates.length > 0) {
            log.warn('Chunk contains blocks this build does not know; they were replaced by a visible marker block', {
              cx,
              cz,
              unknown: decoded.unknownStates.slice(0, 5),
            });
            chunk.needsSave = true;
          }
          // Saved chunks carry final light; anything less is relit below.
          chunk.status = decoded.hasLight && chunk.status >= ChunkStatus.Lit ? ChunkStatus.Lit : ChunkStatus.Generated;
          this.loadedFromDiskCount++;
        } catch (e) {
          log.error('Stored chunk could not be decoded; regenerating it from the seed', { cx, cz, error: e });
          this.onChunkCorrupt?.(cx, cz, 'chunk.malformed');
        }
      } else if (stored.status === 'corrupt') {
        this.onChunkCorrupt?.(cx, cz, stored.error.code);
      }
      if (!chunk) {
        const bytes = await this.source.generate(cx, cz);
        if (this.stopped) return;
        chunk = decodeChunk(bytes, this.content.blocks, this.content.biomes).chunk;
        chunk.status = ChunkStatus.Generated;
        chunk.needsSave = true;
        this.generatedCount++;
      }
      if (this.stopped) return;
      this.world.addChunk(chunk);
      if (chunk.status === ChunkStatus.Lit) this.light.stitchLoaded(chunk);
      if (chunk.blockEntities.size > 0 || chunk.savedEntities.length > 0) this.liveData?.restore(chunk);
    } catch (e) {
      if (!this.stopped) log.error('Chunk load failed', { cx, cz, error: describeError(e) });
    } finally {
      this.loading.delete(key);
    }
  }

  private neighboursAtLeast(chunk: Chunk, status: number): boolean {
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dz === 0) continue;
        const n = this.world.getChunk(chunk.cx + dx, chunk.cz + dz);
        if (!n || n.status < status) return false;
      }
    }
    return true;
  }

  private advanceLighting(tickNumber: number): void {
    const start = performance.now();
    const deadline = start + this.budgets.lightMsPerTick;
    let overBudget = false;
    for (const w of this.queue) {
      const chunk = this.world.getChunk(w.cx, w.cz);
      if (!chunk) continue;
      chunk.lastUsedTick = tickNumber;
      if (chunk.status >= w.level) continue;
      if (chunk.status === ChunkStatus.Generated && w.level >= ChunkStatus.Lit && !overBudget && this.neighboursAtLeast(chunk, ChunkStatus.Generated)) {
        this.light.lightChunk(chunk);
        if (performance.now() > deadline) overBudget = true;
      }
      if (chunk.status === ChunkStatus.Lit && w.level >= ChunkStatus.Ready && this.neighboursAtLeast(chunk, ChunkStatus.Lit)) {
        chunk.status = ChunkStatus.Ready;
        // Everything sent with the chunk is current; only later changes need separate updates.
        chunk.dirtySections = 0;
        this.onChunkReady?.(chunk);
      }
    }
    this.lastLightMs = performance.now() - start;
  }

  private unloadFarChunks(): void {
    const world = this.world;
    const overCap = world.chunkCount > this.budgets.maxLoadedChunks;
    const candidates: Chunk[] = [];
    for (const chunk of world.allChunks()) {
      const key = chunkKey(chunk.cx, chunk.cz);
      if (this.wanted.has(key) || this.unloadingKeys.has(key)) continue;
      if (!overCap && this.nearWanted(chunk.cx, chunk.cz)) continue;
      candidates.push(chunk);
    }
    if (candidates.length === 0) return;
    // Least recently needed first.
    candidates.sort((a, b) => a.lastUsedTick - b.lastUsedTick);
    const batch = candidates.slice(0, this.budgets.unloadsPerTick);
    const toSave: Chunk[] = [];
    for (const chunk of batch) {
      if (chunk.status >= ChunkStatus.Lit && this.liveData?.has(chunk)) chunk.needsSave = true;
      if (chunk.needsSave && chunk.status >= ChunkStatus.Lit) toSave.push(chunk);
      else this.dropChunk(chunk);
    }
    if (toSave.length > 0) {
      // Player-modified chunks stay in memory until the write is confirmed.
      for (const c of toSave) {
        this.unloadingKeys.add(chunkKey(c.cx, c.cz));
        this.liveData?.detach(c);
      }
      void this.saveChunks(toSave, true).then((ok) => {
        for (const c of toSave) {
          this.unloadingKeys.delete(chunkKey(c.cx, c.cz));
          if (ok && !this.wanted.has(chunkKey(c.cx, c.cz))) this.dropChunk(c);
          else {
            // Staying loaded (save failed, or wanted again meanwhile): bring its live data back.
            this.liveData?.reattach(c);
          }
        }
      });
    }
  }

  private nearWanted(cx: number, cz: number): boolean {
    const m = this.budgets.keepMargin;
    for (let dz = -m; dz <= m; dz++) for (let dx = -m; dx <= m; dx++) if (this.wanted.has(chunkKey(cx + dx, cz + dz))) return true;
    return false;
  }

  private dropChunk(chunk: Chunk): void {
    if (this.world.getChunk(chunk.cx, chunk.cz) !== chunk) return;
    this.onChunkUnload?.(chunk);
    this.world.removeChunk(chunk.cx, chunk.cz);
  }

  /**
   * Writes the given chunks. Bytes are snapshotted synchronously, so later edits during the
   * asynchronous write simply mark the chunk dirty again. Returns false if the write failed.
   */
  async saveChunks(chunks: readonly Chunk[], detached = false): Promise<boolean> {
    const writes: ChunkWrite[] = [];
    const saved: Chunk[] = [];
    for (const chunk of chunks) {
      if (!chunk.needsSave || chunk.status < ChunkStatus.Lit) continue;
      const status = chunk.status;
      // Ready is a runtime-only state; on disk the chunk is recorded as Lit.
      chunk.status = ChunkStatus.Lit;
      if (!detached) this.liveData?.snapshot(chunk);
      writes.push({ cx: chunk.cx, cz: chunk.cz, data: encodeChunk(chunk, this.content.blocks, this.content.biomes, 'save') });
      if (!detached) {
        // The live systems remain the owners while the chunk stays loaded.
        chunk.blockEntities.clear();
        chunk.savedEntities = [];
      }
      chunk.status = status;
      chunk.needsSave = false;
      saved.push(chunk);
    }
    if (writes.length === 0) return true;
    this.savesInFlight += writes.length;
    try {
      await this.storage.saveChunks(this.dimension, writes);
      this.savedCount += writes.length;
      return true;
    } catch (e) {
      // The previous copy on disk is intact; keep the chunks dirty so the next save retries.
      for (const chunk of saved) chunk.needsSave = true;
      log.error('Saving chunks failed; they remain in memory and will be retried', { count: writes.length, error: describeError(e) });
      this.onSaveError?.(e, writes.length);
      return false;
    } finally {
      this.savesInFlight -= writes.length;
    }
  }

  /** Saves dirty chunks in batches. `all` flushes everything (manual save, shutdown). */
  async saveDirty(all: boolean): Promise<{ saved: number; failed: number }> {
    const dirty: Chunk[] = [];
    for (const chunk of this.world.allChunks()) {
      if (chunk.status < ChunkStatus.Lit || this.unloadingKeys.has(chunkKey(chunk.cx, chunk.cz))) continue;
      // A full save also covers chunks whose only changes are live data such as dropped items.
      if (all && !chunk.needsSave && this.liveData?.has(chunk)) chunk.needsSave = true;
      if (chunk.needsSave) dirty.push(chunk);
    }
    // Player edits first: they are the data that cannot be regenerated.
    dirty.sort((a, b) => Number(b.playerModified) - Number(a.playerModified));
    let saved = 0;
    let failed = 0;
    const limit = all ? dirty.length : Math.min(dirty.length, this.budgets.saveBatch);
    for (let i = 0; i < limit; i += this.budgets.saveBatch) {
      const batch = dirty.slice(i, Math.min(limit, i + this.budgets.saveBatch));
      if (await this.saveChunks(batch)) saved += batch.length;
      else failed += batch.length;
    }
    return { saved, failed };
  }

  /** Stops starting new work. In-flight loads are discarded when they finish. */
  stop(): void {
    this.stopped = true;
    this.source.dispose();
  }
}
