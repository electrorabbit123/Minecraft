/**
 * Decides which sections to (re)mesh and when.
 *
 * Section mesh states: Clean -> Dirty (blocks or light changed) -> Meshing (job on a worker)
 * -> Clean (uploaded). A section that changes again while Meshing goes back to Dirty when the
 * job returns, so the newest state always wins.
 *
 * A section is only meshed when its chunk and all eight neighbours are present; otherwise it
 * stays Dirty and is picked up as soon as the missing neighbour arrives. This is what prevents
 * permanent wrong geometry at the edge of the loaded area.
 *
 * Thread ownership: runs on the main thread, which owns the client World. Workers only ever
 * receive copies made by extractSection.
 */
import { chunkKey } from '../../core/coords.ts';
import { getLogger } from '../../core/log.ts';
import type { World } from '../../world/world.ts';
import type { Renderer } from '../render/renderer.ts';
import { canMesh, extractSection } from './meshInput.ts';
import type { MeshOutput } from './mesher.ts';
import type { MeshJob, MeshResult } from './meshWorker.ts';

const log = getLogger('mesh');
const EMPTY: MeshOutput = {
  opaque: { data: new ArrayBuffer(0), quads: 0 },
  cutout: { data: new ArrayBuffer(0), quads: 0 },
  translucent: { data: new ArrayBuffer(0), quads: 0 },
};

interface Pending {
  /** The job whose result this waits for (an older job for the same section is stale). */
  id: number;
  cx: number;
  sy: number;
  cz: number;
  version: number;
}

export class MeshScheduler {
  private readonly world: World;
  private readonly renderer: Renderer;
  private readonly workers: Worker[] = [];
  private readonly busy: number[] = [];
  /** Dirty sections: key -> version counter at the time it was last dirtied. */
  private readonly dirty = new Map<number, number>();
  private readonly inFlight = new Map<number, Pending>();
  private readonly jobKeys = new Map<number, number>();
  /** Sections that have been meshed at least once (even if the result was empty). */
  private readonly meshed = new Set<number>();
  private nextJob = 1;
  private versionCounter = 1;
  private readonly maxPerWorker = 3;
  /** Dirty section keys in priority order, consumed from orderPos. */
  private readonly order: number[] = [];
  private readonly orderDist = new Map<number, number>();
  private orderPos = 0;
  private orderStale = true;
  private orderX = 0;
  private orderY = 0;
  private orderZ = 0;
  /** Rolling average of worker meshing time in milliseconds. */
  avgMeshMs = 0;
  meshedCount = 0;

  constructor(world: World, renderer: Renderer, workerUrl: string, workerType: WorkerType, workerCount: number) {
    this.world = world;
    this.renderer = renderer;
    for (let i = 0; i < workerCount; i++) {
      const worker = new Worker(workerUrl, { type: workerType, name: `mesh-${i}` });
      worker.onmessage = (ev: MessageEvent<MeshResult>) => this.onResult(i, ev.data);
      worker.onerror = (ev) => log.error('Mesh worker error', { message: ev.message });
      this.workers.push(worker);
      this.busy.push(0);
    }
  }

  private static key(cx: number, sy: number, cz: number): number {
    return chunkKey(cx, cz) * 64 + sy;
  }

  get queueDepth(): number {
    return this.dirty.size + this.inFlight.size;
  }

  markSection(cx: number, sy: number, cz: number): void {
    if (sy < 0 || sy >= this.world.dim.sectionCount) return;
    this.dirty.set(MeshScheduler.key(cx, sy, cz), this.versionCounter++);
    this.orderStale = true;
  }

  /** A whole chunk arrived or changed: it and the facing sections of its neighbours need meshing. */
  markChunk(cx: number, cz: number): void {
    const n = this.world.dim.sectionCount;
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (!this.world.hasChunk(cx + dx, cz + dz)) continue;
        for (let sy = 0; sy < n; sy++) this.markSection(cx + dx, sy, cz + dz);
      }
    }
  }

  /** A block changed: its section, plus neighbours it touches (faces, edges and corners matter for lighting). */
  markBlock(x: number, y: number, z: number): void {
    const cx = Math.floor(x / 16);
    const cz = Math.floor(z / 16);
    const sy = (y - this.world.dim.minY) >> 4;
    const lx = x & 15, ly = (y - this.world.dim.minY) & 15, lz = z & 15;
    const xs = lx === 0 ? [-1, 0] : lx === 15 ? [0, 1] : [0];
    const ys = ly === 0 ? [-1, 0] : ly === 15 ? [0, 1] : [0];
    const zs = lz === 0 ? [-1, 0] : lz === 15 ? [0, 1] : [0];
    for (const dx of xs) for (const dy of ys) for (const dz of zs) this.markSection(cx + dx, sy + dy, cz + dz);
  }

  /** Light of a section changed: it and all touching sections (smooth lighting samples across borders). */
  markLightSection(cx: number, sy: number, cz: number): void {
    for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) this.markSection(cx + dx, sy + dy, cz + dz);
  }

  removeChunk(cx: number, cz: number): void {
    const n = this.world.dim.sectionCount;
    for (let sy = 0; sy < n; sy++) {
      const key = MeshScheduler.key(cx, sy, cz);
      this.dirty.delete(key);
      this.meshed.delete(key);
      // A job still running for it would bring back the old terrain: its result is dropped.
      this.inFlight.delete(key);
    }
    this.renderer.removeChunk(cx, cz, n);
    // Neighbours lose a side: their border sections wait (dirty) until a chunk is there again.
  }

  /** Whether every section of the chunk has been meshed at least once and none is waiting. */
  isChunkMeshed(cx: number, cz: number): boolean {
    const n = this.world.dim.sectionCount;
    for (let sy = 0; sy < n; sy++) {
      const key = MeshScheduler.key(cx, sy, cz);
      if (!this.meshed.has(key) || this.dirty.has(key) || this.inFlight.has(key)) return false;
    }
    return true;
  }

  /**
   * Called once per frame with the camera position: rebuilds the priority order (nearest first)
   * when the dirty set changed, then fills the workers.
   */
  update(camX: number, camY: number, camZ: number): void {
    if (this.dirty.size === 0) return;
    const movedFar = Math.abs(camX - this.orderX) + Math.abs(camY - this.orderY) + Math.abs(camZ - this.orderZ) > 12;
    if (this.orderStale || movedFar || this.orderPos >= this.order.length) {
      const minY = this.world.dim.minY;
      const order = this.order;
      const dist = this.orderDist;
      order.length = 0;
      dist.clear();
      for (const key of this.dirty.keys()) {
        if (this.inFlight.has(key)) continue;
        const sy = key % 64;
        const ck = Math.floor(key / 64);
        const cz = (ck % (1 << 21)) - (1 << 20);
        const cx = Math.floor(ck / (1 << 21)) - (1 << 20);
        const dx = cx * 16 + 8 - camX;
        const dy = minY + sy * 16 + 8 - camY;
        const dz = cz * 16 + 8 - camZ;
        dist.set(key, dx * dx + dy * dy + dz * dz);
        order.push(key);
      }
      order.sort((a, b) => dist.get(a)! - dist.get(b)!);
      this.orderPos = 0;
      this.orderStale = false;
      this.orderX = camX;
      this.orderY = camY;
      this.orderZ = camZ;
    }
    this.pump();
  }

  /**
   * Hands out work until every worker is full. Also runs whenever a worker finishes, so meshing
   * throughput depends on the workers and not on how fast frames are being drawn.
   */
  private pump(): void {
    let capacity = 0;
    for (const b of this.busy) capacity += this.maxPerWorker - b;
    const order = this.order;
    // Sections with nothing in them need no worker; a bounded number are settled per call.
    let cheap = 400;
    while (this.orderPos < order.length && (capacity > 0 || cheap > 0)) {
      const key = order[this.orderPos]!;
      const version = this.dirty.get(key);
      if (version === undefined || this.inFlight.has(key)) {
        this.orderPos++;
        continue;
      }
      const sy = key % 64;
      const ck = Math.floor(key / 64);
      const cz = (ck % (1 << 21)) - (1 << 20);
      const cx = Math.floor(ck / (1 << 21)) - (1 << 20);
      const chunk = this.world.getChunk(cx, cz);
      if (!chunk) {
        this.dirty.delete(key);
        this.orderPos++;
        continue;
      }
      if (!canMesh(this.world, cx, cz)) {
        // Cannot be meshed correctly yet. When the missing neighbour arrives, markChunk queues
        // this section again, so it does not need to wait in the queue.
        this.dirty.delete(key);
        this.orderPos++;
        continue;
      }
      if (chunk.sections[sy]!.nonAir === 0) {
        this.dirty.delete(key);
        this.orderPos++;
        this.renderer.setSectionMesh(cx, sy, cz, EMPTY);
        this.meshed.add(key);
        cheap--;
        continue;
      }
      if (capacity <= 0) break;
      this.dirty.delete(key);
      this.orderPos++;
      let worker = 0;
      for (let i = 1; i < this.busy.length; i++) if (this.busy[i]! < this.busy[worker]!) worker = i;
      const id = this.nextJob++;
      const input = extractSection(this.world, cx, sy, cz);
      this.inFlight.set(key, { id, cx, sy, cz, version });
      this.jobKeys.set(id, key);
      this.busy[worker]!++;
      capacity--;
      const job: MeshJob = { id, input };
      this.workers[worker]!.postMessage(job, [input.states.buffer, input.light.buffer, input.biomes.buffer]);
    }
  }

  private onResult(worker: number, result: MeshResult): void {
    this.busy[worker]!--;
    const key = this.jobKeys.get(result.id);
    if (key === undefined) return;
    this.jobKeys.delete(result.id);
    const pending = this.inFlight.get(key);
    // Only the latest job for a section counts; an older one (the section was removed, or
    // changed and queued again) is stale.
    if (!pending || pending.id !== result.id) {
      this.pump();
      return;
    }
    this.inFlight.delete(key);
    if (result.error || !result.output) {
      log.error('Meshing failed', { cx: pending.cx, sy: pending.sy, cz: pending.cz, error: result.error });
      this.pump();
      return;
    }
    this.avgMeshMs += (result.ms - this.avgMeshMs) * 0.05;
    this.meshedCount++;
    // The chunk may have been unloaded while the job was running.
    if (!this.world.hasChunk(pending.cx, pending.cz)) {
      this.pump();
      return;
    }
    this.renderer.setSectionMesh(pending.cx, pending.sy, pending.cz, result.output);
    this.meshed.add(key);
    this.pump();
  }

  dispose(): void {
    for (const w of this.workers) w.terminate();
    this.workers.length = 0;
    this.dirty.clear();
    this.inFlight.clear();
    this.meshed.clear();
  }
}
