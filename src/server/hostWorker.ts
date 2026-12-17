/**
 * Local-host server worker (single-player).
 *
 * The page talks to this worker over two channels:
 *   - control messages on the worker itself (create/open/shutdown, log forwarding)
 *   - the game protocol on a dedicated MessagePort, exactly as a remote client would use
 *
 * Keeping the authoritative simulation here means world generation, lighting, saving and game
 * logic can never stall rendering, and single-player exercises the same client/server boundary
 * as multiplayer.
 */
import { GameError, describeError } from '../core/errors.ts';
import { logHub, type LogRecord } from '../core/log.ts';
import { parseSeed } from '../core/rng.ts';
import { loadContent } from '../content/content.ts';
import type { ServerMessage } from '../net/protocol.ts';
import { PortEndpoint } from '../net/transport.ts';
import { InlineChunkSource, WorkerGenPool } from './chunkSource.ts';
import { GameServer, type CreateWorldOptions } from './gameServer.ts';
import { IdbStore } from './save/idbStore.ts';
import type { WorldMeta } from './save/worldStorage.ts';

export type HostRequest =
  | { ctl: 'create'; options: CreateWorldOptions }
  | { ctl: 'open'; worldId: string; gamePort: MessagePort; genPorts: MessagePort[] }
  | { ctl: 'shutdown' };

export type HostResponse =
  | { ctl: 'created'; meta: WorldMeta }
  | { ctl: 'opened'; worldName: string; recoveredFromCrash: boolean }
  | { ctl: 'closed'; ok: boolean; saved: number; failed: number }
  | { ctl: 'error'; during: string; error: Record<string, unknown> }
  | { ctl: 'log'; record: LogRecord };

const scope = self as unknown as { onmessage: ((ev: MessageEvent<HostRequest>) => void) | null; postMessage(msg: HostResponse): void };
const send = (msg: HostResponse): void => scope.postMessage(msg);

// Everything logged in this worker is forwarded so the page keeps one diagnostics buffer.
logHub.addSink((record) => send({ ctl: 'log', record }));

const content = loadContent();
let server: GameServer | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let storePromise: Promise<IdbStore> | null = null;
const store = (): Promise<IdbStore> => (storePromise ??= IdbStore.open());

const startTicking = (s: GameServer): void => {
  const interval = 1000 / content.physics.ticksPerSecond;
  let next = performance.now() + interval;
  timer = setInterval(() => {
    // Catch up after a stall, but never spiral: at most a few ticks per wake-up.
    let ran = 0;
    const now = performance.now();
    while (now >= next && ran < 4) {
      s.tick();
      next += interval;
      ran++;
    }
    if (now - next > interval * 20) next = now + interval;
  }, interval / 2);
};

scope.onmessage = (ev) => {
  const req = ev.data;
  void (async () => {
    try {
      if (req.ctl === 'create') {
        const meta = await GameServer.createWorld(await store(), content, req.options);
        send({ ctl: 'created', meta });
      } else if (req.ctl === 'open') {
        if (server) throw new GameError('A world is already open in this host', { subsystem: 'server', code: 'server.already_open' });
        // One worker pool serves every dimension.
        let pool: WorkerGenPool | null = null;
        server = await GameServer.open(await store(), req.worldId, content, (seedText, dimension) =>
          req.genPorts.length > 0 ? (pool ??= new WorkerGenPool(req.genPorts, seedText)).source(dimension) : new InlineChunkSource(content, dimension, parseSeed(seedText)),
        );
        server.connect(new PortEndpoint<ServerMessage, never>(req.gamePort));
        startTicking(server);
        send({ ctl: 'opened', worldName: server.meta.name, recoveredFromCrash: server.recoveredFromCrash });
      } else if (req.ctl === 'shutdown') {
        if (timer !== null) clearInterval(timer);
        timer = null;
        const result = server ? await server.shutdown() : { ok: true, saved: 0, failed: 0 };
        server = null;
        send({ ctl: 'closed', ...result });
      }
    } catch (e) {
      send({ ctl: 'error', during: req.ctl, error: describeError(e) });
    }
  })();
};
