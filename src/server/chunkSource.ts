/**
 * Where freshly generated chunks come from. Generation is a pure function of (seed, cx, cz), so
 * it can run anywhere; results always come back as encoded bytes, never as shared objects.
 */
import { GameError } from '../core/errors.ts';
import type { WorldSeed } from '../core/rng.ts';
import { createGenerator, type GameContent } from '../content/content.ts';
import type { PortLike } from '../net/transport.ts';
import { encodeChunk } from '../world/chunkCodec.ts';

export interface ChunkSource {
  /** Resolves to the chunk in net-codec form without light. */
  generate(cx: number, cz: number): Promise<Uint8Array>;
  /** Jobs handed out and not yet finished. */
  readonly pending: number;
  /** Suggested upper bound on concurrent jobs. */
  readonly capacity: number;
  dispose(): void;
}

/** Generates on the calling thread. Used by tests, tools and as the fallback when workers are unavailable. */
export class InlineChunkSource implements ChunkSource {
  private readonly content: GameContent;
  private readonly generator;
  pending = 0;
  readonly capacity = 2;

  constructor(content: GameContent, dimensionId: string, seed: WorldSeed) {
    this.content = content;
    this.generator = createGenerator(content, dimensionId, seed);
  }

  generate(cx: number, cz: number): Promise<Uint8Array> {
    try {
      const chunk = this.generator.generateChunk(cx, cz);
      return Promise.resolve(encodeChunk(chunk, this.content.blocks, this.content.biomes, chunk.blockEntities.size > 0 || chunk.savedEntities.length > 0 ? 'save' : 'net', false));
    } catch (e) {
      return Promise.reject(e);
    }
  }

  dispose(): void {
    this.generator.clearCaches();
  }
}

export interface GenRequest {
  t: 'init' | 'gen';
  id?: number;
  cx?: number;
  cz?: number;
  dimension?: string;
  seedText?: string;
}
export interface GenResponse {
  id: number;
  data?: Uint8Array;
  error?: string;
}

/**
 * Generation workers shared by every dimension: each request names its dimension, and a worker
 * keeps one generator per dimension it has been asked for.
 */
export class WorkerGenPool {
  private readonly ports: PortLike[];
  private readonly load: number[];
  private readonly waiting = new Map<number, { resolve: (d: Uint8Array) => void; reject: (e: Error) => void; dimension: string }>();
  private nextId = 1;
  private disposed = false;
  readonly capacity: number;

  constructor(ports: PortLike[], seedText: string) {
    if (ports.length === 0) {
      throw new GameError('WorkerGenPool needs at least one worker port', { subsystem: 'generation', code: 'gen.no_workers', severity: 'fatal' });
    }
    this.ports = ports;
    this.load = ports.map(() => 0);
    this.capacity = ports.length * 3;
    ports.forEach((port, index) => {
      port.onmessage = (ev: MessageEvent): void => {
        const msg = ev.data as GenResponse;
        const job = this.waiting.get(msg.id);
        if (!job) return;
        this.waiting.delete(msg.id);
        this.load[index]!--;
        if (msg.data) job.resolve(msg.data);
        else job.reject(new GameError(`Chunk generation failed: ${msg.error ?? 'unknown error'}`, { subsystem: 'generation', code: 'gen.worker_failed' }));
      };
      port.postMessage({ t: 'init', seedText } satisfies GenRequest, []);
    });
  }

  pendingFor(dimension: string): number {
    let n = 0;
    for (const j of this.waiting.values()) if (j.dimension === dimension) n++;
    return n;
  }

  generate(dimension: string, cx: number, cz: number): Promise<Uint8Array> {
    if (this.disposed) return Promise.reject(new GameError('Generation cancelled: world is closing', { subsystem: 'generation', code: 'gen.cancelled' }));
    let best = 0;
    for (let i = 1; i < this.ports.length; i++) if (this.load[i]! < this.load[best]!) best = i;
    const id = this.nextId++;
    this.load[best]!++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject, dimension });
      this.ports[best]!.postMessage({ t: 'gen', id, cx, cz, dimension } satisfies GenRequest, []);
    });
  }

  /** A chunk source for one dimension, drawing on this pool. */
  source(dimension: string): ChunkSource {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const pool = this;
    return {
      generate: (cx, cz) => pool.generate(dimension, cx, cz),
      get pending() {
        return pool.pendingFor(dimension);
      },
      capacity: pool.capacity,
      dispose: () => pool.dispose(),
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const job of this.waiting.values()) job.reject(new GameError('Generation cancelled: world is closing', { subsystem: 'generation', code: 'gen.cancelled' }));
    this.waiting.clear();
    for (const port of this.ports) {
      port.onmessage = null;
      port.close?.();
    }
  }
}
