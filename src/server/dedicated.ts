/**
 * Dedicated headless server: hosts one world for players who connect over WebSocket, and serves
 * the built game itself over HTTP on the same port, so friends on the network only need a link.
 *
 *   node src/server/dedicated.ts [--config loamwright-server.json] [--import MyWorld.lwworld]
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { availableParallelism, networkInterfaces } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { MessageChannel, Worker } from 'node:worker_threads';
import { WebSocketServer, type WebSocket } from 'ws';
import { describeError } from '../core/errors.ts';
import { consoleSink, getLogger, logHub } from '../core/log.ts';
import { loadContent } from '../content/content.ts';
import { MAX_VIEW_DISTANCE, MIN_VIEW_DISTANCE, type ServerMessage } from '../net/protocol.ts';
import { DEFAULT_PORT, socketEndpoint, type SocketLike } from '../net/socket.ts';
import type { PortLike } from '../net/transport.ts';
import { GAME_MODES, type GameMode } from '../physics/player.ts';
import { DIFFICULTIES, type Difficulty } from '../survival/vitals.ts';
import { t } from '../client/i18n.ts';
import { AccessList } from './access.ts';
import { CONSOLE, registerAdminCommands, type AdminCaller } from './adminCommands.ts';
import { WorkerGenPool } from './chunkSource.ts';
import { CommandRegistry, PermissionLevel } from './commands.ts';
import { GameServer, type AuditEntry } from './gameServer.ts';
import { unpackWorld } from './save/archive.ts';
import { FsStore } from './save/fsStore.ts';
import { listWorlds } from './save/worldStorage.ts';
import { BUNDLED, DIST, staticFiles } from './staticFiles.ts';
import { startTicking } from './ticker.ts';

const log = getLogger('dedicated');

export interface DedicatedConfig {
  host: string;
  port: number;
  /** Name of the world; it is created with the seed, mode and difficulty below if it does not exist yet. */
  world: string;
  seed: string;
  mode: GameMode;
  difficulty: Difficulty;
  maxPlayers: number;
  viewDistance: number;
  /** Whether players can hurt each other. */
  pvp: boolean;
  /** Where worlds, player access and the audit log are kept. */
  dataDir: string;
  /** Certificate and key files (PEM). With both, the server speaks https and wss. */
  tlsCert: string;
  tlsKey: string;
}

export const DEFAULT_DEDICATED: DedicatedConfig = {
  host: '0.0.0.0',
  port: DEFAULT_PORT,
  world: 'World',
  seed: '',
  mode: 'survive',
  difficulty: 'normal',
  maxPlayers: 8,
  viewDistance: 8,
  pvp: true,
  dataDir: './server-data',
  tlsCert: '',
  tlsKey: '',
};

/** Checks a configuration read from a file; throws naming every problem, so a typo never passes silently. */
export const parseConfig = (raw: unknown): DedicatedConfig => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('The server configuration must be a JSON object');
  const c = { ...DEFAULT_DEDICATED, ...raw };
  const problems: string[] = [];
  const int = (key: 'port' | 'maxPlayers' | 'viewDistance', lo: number, hi: number): void => {
    if (!Number.isInteger(c[key]) || c[key] < lo || c[key] > hi) problems.push(`"${key}" must be a whole number from ${lo} to ${hi}`);
  };
  for (const key of Object.keys(raw)) if (!(key in DEFAULT_DEDICATED)) problems.push(`"${key}" is not a setting`);
  for (const [key, value] of Object.entries(DEFAULT_DEDICATED)) if (typeof value !== 'number' && typeof c[key as keyof DedicatedConfig] !== typeof value) problems.push(`"${key}" must be ${typeof value === 'string' ? 'text' : 'true or false'}`);
  int('port', 0, 65535);
  int('maxPlayers', 1, 100);
  int('viewDistance', MIN_VIEW_DISTANCE, MAX_VIEW_DISTANCE);
  if (!GAME_MODES.includes(c.mode)) problems.push(`"mode" must be one of ${GAME_MODES.join(', ')}`);
  if (!DIFFICULTIES.includes(c.difficulty)) problems.push(`"difficulty" must be one of ${DIFFICULTIES.join(', ')}`);
  if (typeof c.world === 'string' && (c.world.trim() === '' || c.world.length > 64)) problems.push('"world" must be 1 to 64 characters');
  if (!c.tlsCert !== !c.tlsKey) problems.push('"tlsCert" and "tlsKey" go together');
  if (problems.length > 0) throw new Error(`The server configuration has problems:\n  ${problems.join('\n  ')}`);
  return c;
};

/** Largest client frame: a full notebook is the longest legitimate message. */
const MAX_FRAME_BYTES = 128 * 1024;
/** Time to say hello before an idle connection is dropped. */
const HELLO_TIMEOUT_MS = 10_000;
const PING_INTERVAL_MS = 15_000;
/** Connections allowed from one address, and beyond the player cap in total. */
const MAX_PER_ADDRESS = 8;
const SPARE_CONNECTIONS = 16;
/** A client this far behind is not reading; it is dropped rather than buffered for. */
const MAX_QUEUED_BYTES = 32 * 1024 * 1024;

/** The audit log starts a new file at this size and keeps one old file. */
const MAX_AUDIT_BYTES = 5 * 1024 * 1024;

export interface Dedicated {
  server: GameServer;
  access: AccessList;
  port: number;
  /** Runs a line typed at the server's console and returns the replies. */
  command(line: string): string[];
  stop(): Promise<{ ok: boolean; saved: number; failed: number }>;
}

export const startDedicated = async (config: DedicatedConfig): Promise<Dedicated> => {
  const content = loadContent();
  const dataDir = resolve(config.dataDir);
  await mkdir(dataDir, { recursive: true });

  // Access list: written to a temporary file and renamed, one write at a time.
  const accessPath = join(dataDir, 'access.json');
  const stored: unknown = existsSync(accessPath) ? JSON.parse(await readFile(accessPath, 'utf8')) : null;
  let writing: Promise<void> = Promise.resolve();
  const access: AccessList = new AccessList(
    stored,
    (token) => createHash('sha256').update(token).digest('hex'),
    () => {
      writing = writing
        .then(async () => {
          await writeFile(`${accessPath}.tmp`, JSON.stringify(access.data, null, 2), { mode: 0o600 });
          await rename(`${accessPath}.tmp`, accessPath);
        })
        .catch((e: unknown) => log.error('The access list could not be saved', { error: describeError(e) }));
    },
  );

  // Audit log: one JSON object per line.
  const auditPath = join(dataDir, 'audit.log');
  let auditBytes = existsSync(auditPath) ? (await stat(auditPath)).size : 0;
  let auditing: Promise<void> = Promise.resolve();
  const onAudit = (entry: AuditEntry): void => {
    const line = `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`;
    auditing = auditing
      .then(async () => {
        if (auditBytes > MAX_AUDIT_BYTES) {
          await rename(auditPath, join(dataDir, 'audit.old.log'));
          auditBytes = 0;
        }
        await appendFile(auditPath, line, { mode: 0o600 });
        auditBytes += Buffer.byteLength(line);
      })
      .catch((e: unknown) => log.error('The audit log could not be written', { error: describeError(e) }));
  };

  const store = new FsStore(dataDir);
  const known = (await listWorlds(store)).find((w) => w.meta?.name === config.world);
  const worldId = known?.id ?? (await GameServer.createWorld(store, content, { name: config.world, seed: config.seed, mode: config.mode, difficulty: config.difficulty })).id;

  const workers: Worker[] = [];
  const ports: PortLike[] = [];
  for (let i = 0; i < Math.max(1, Math.min(4, availableParallelism() - 1)); i++) {
    const worker = new Worker(new URL(BUNDLED ? './nodeGenWorker.mjs' : './nodeGenWorker.ts', import.meta.url));
    worker.on('error', (e) => log.error('Generation worker failed', { error: describeError(e) }));
    const channel = new MessageChannel();
    worker.postMessage({ port: channel.port1 }, [channel.port1]);
    workers.push(worker);
    ports.push(channel.port2 as unknown as PortLike);
  }
  let pool: WorkerGenPool | null = null;
  const server = await GameServer.open(store, worldId, content, (seedText, dimension) => (pool ??= new WorkerGenPool(ports, seedText)).source(dimension), {
    allOperators: false,
    maxPlayers: config.maxPlayers,
    maxViewDistance: config.viewDistance,
    access,
    pvp: config.pvp,
    onAudit,
    backups: true,
  });

  const files = staticFiles();
  const http = config.tlsCert ? createHttpsServer({ cert: readFileSync(config.tlsCert), key: readFileSync(config.tlsKey) }, files) : createHttpServer(files);
  const sockets = new WebSocketServer({
    server: http,
    maxPayload: MAX_FRAME_BYTES,
    // Terrain and entity updates shrink a lot. No shared window: that costs memory per player.
    perMessageDeflate: { threshold: 1024, serverNoContextTakeover: true, clientNoContextTakeover: true, zlibDeflateOptions: { level: 3 } },
  });
  sockets.on('error', () => {
    /* reported by the http server below */
  });
  const alive = new WeakSet<WebSocket>();
  const perAddress = new Map<string, number>();
  sockets.on('connection', (ws, req) => {
    const address = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
    const count = (perAddress.get(address) ?? 0) + 1;
    ws.on('error', (e) => log.debug('Socket error', { address, message: e.message }));
    if (count > MAX_PER_ADDRESS || sockets.clients.size > config.maxPlayers + SPARE_CONNECTIONS) return ws.terminate();
    perAddress.set(address, count);
    alive.add(ws);
    ws.on('pong', () => alive.add(ws));
    ws.on('close', () => {
      const left = perAddress.get(address)! - 1;
      if (left > 0) perAddress.set(address, left);
      else perAddress.delete(address);
    });
    const player = server.connect(socketEndpoint<ServerMessage, never>(ws as unknown as SocketLike), address);
    setTimeout(() => {
      if (player.phase === 'handshake') ws.terminate();
    }, HELLO_TIMEOUT_MS).unref();
  });
  const pings = setInterval(() => {
    for (const ws of sockets.clients) {
      if (!alive.delete(ws) || ws.bufferedAmount > MAX_QUEUED_BYTES) ws.terminate();
      else ws.ping();
    }
  }, PING_INTERVAL_MS);

  const stopTicking = startTicking(server, content.physics.ticksPerSecond);
  let stopping: ReturnType<Dedicated['stop']> | null = null;
  const stop = (): ReturnType<Dedicated['stop']> =>
    (stopping ??= (async () => {
      stopTicking();
      clearInterval(pings);
      const result = await server.shutdown();
      sockets.close();
      http.close();
      for (const ws of sockets.clients) ws.close();
      http.closeAllConnections();
      await writing;
      await auditing;
      await Promise.all(workers.map((w) => w.terminate()));
      return result;
    })());

  const commands = new CommandRegistry<AdminCaller>();
  registerAdminCommands(commands, server.adminHost());
  const command = (line: string): string[] => {
    const replies: string[] = [];
    const ok = commands.execute(line, PermissionLevel.Developer, { caller: CONSOLE, origin: { x: 0, y: 0, z: 0 }, reply: (r) => replies.push(t(r.key, r.params)) });
    if (ok) server.record(CONSOLE.id, 'command', line.trim().slice(0, 80));
    return replies;
  };

  try {
    await new Promise<void>((ok, fail) => {
      http.once('error', fail);
      http.listen(config.port, config.host, ok);
    });
  } catch (e) {
    await stop();
    throw e;
  }
  return { server, access, port: (http.address() as AddressInfo).port, command, stop };
};

const main = async (): Promise<void> => {
  logHub.addSink(consoleSink);
  const at = process.argv.indexOf('--config');
  const path = resolve(at > 0 ? (process.argv[at + 1] ?? '') : 'loamwright-server.json');
  if (!existsSync(path)) {
    await writeFile(path, `${JSON.stringify(DEFAULT_DEDICATED, null, 2)}\n`);
    console.log(`Wrote the default configuration to ${path}`);
  }
  const config = parseConfig(JSON.parse(await readFile(path, 'utf8')));
  // A world file from the game (Worlds > Manage > Download) becomes this server's world.
  const file = process.argv.indexOf('--import');
  if (file > 0) {
    const store = new FsStore(resolve(config.dataDir));
    if ((await listWorlds(store)).some((w) => w.meta?.name === config.world)) throw new Error(`There is already a world called "${config.world}". Choose another "world" name in ${path} first.`);
    await unpackWorld(store, new Uint8Array(await readFile(resolve(process.argv[file + 1] ?? ''))), () => config.world);
    console.log(`Imported the world as "${config.world}".`);
  }
  const running = await startDedicated(config);
  const scheme = config.tlsCert ? 'https' : 'http';
  if (!existsSync(join(DIST, 'index.html'))) console.log('The game itself is not built yet, so the links below will not open. Run: npm run build:release');
  console.log(`"${config.world}" is open. Players on this network can join at:`);
  const lan = Object.values(networkInterfaces()).flatMap((list) => (list ?? []).filter((n) => n.family === 'IPv4' && !n.internal).map((n) => n.address));
  for (const address of ['localhost', ...lan]) console.log(`  ${scheme}://${address}:${running.port}/`);

  const quit = async (): Promise<void> => {
    console.log('Saving and closing...');
    const r = await running.stop();
    console.log(r.ok ? 'Saved.' : `${r.failed} parts of the world could not be saved.`);
    process.exit(r.ok ? 0 : 1);
  };
  process.on('uncaughtException', (e) => {
    log.error('Unexpected error; saving and closing', { error: describeError(e) });
    void quit();
  });
  process.on('SIGINT', () => void quit());
  process.on('SIGTERM', () => void quit());

  console.log('Commands: stop, list, say, msg, kick, ban, banip, pardon, role, allowlist. Make yourself an operator once you have joined: role <name> operator');
  createInterface({ input: process.stdin }).on('line', (line) => {
    if (/^\s*\/?stop\s*$/i.test(line)) void quit();
    else if (line.trim()) for (const reply of running.command(line)) console.log(reply);
  });
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
