/** Drives a real GameServer through the wire protocol, with a minimal client that mirrors the world. */
import { SKINS } from '../src/entities/outfit.ts';
import { PROTOCOL_VERSION, type ClientMessage, type MoveMsg, type ServerMessage, type WireStack } from '../src/net/protocol.ts';
import { LoopbackEndpoint, createLoopbackPair } from '../src/net/transport.ts';
import { InlineChunkSource } from '../src/server/chunkSource.ts';
import { GameServer, type ServerConfig } from '../src/server/gameServer.ts';
import type { KeyValueStore } from '../src/server/save/store.ts';
import { parseSeed } from '../src/core/rng.ts';
import { decodeChunk } from '../src/world/chunkCodec.ts';
import { World } from '../src/world/world.ts';
import { content } from './helpers.ts';

export class TestClient {
  readonly endpoint: LoopbackEndpoint<ClientMessage, ServerMessage>;
  readonly serverSide: LoopbackEndpoint<ServerMessage, ClientMessage>;
  readonly world: World;
  readonly received: ServerMessage[] = [];
  dimension = 'lw:overworld';
  border: { x: number; z: number; radius: number } | null = null;
  position: { x: number; y: number; z: number } | null = null;
  welcome: Extract<ServerMessage, { t: 'welcome' }> | null = null;
  rejected: Extract<ServerMessage, { t: 'reject' }> | null = null;
  notices: Extract<ServerMessage, { t: 'notice' }>[] = [];
  corrections = 0;
  seq = 0;
  /** Last position message seen; every move acknowledges it. */
  ack = 0;
  inventory: (WireStack | null)[] = [];
  selected = 0;
  readonly windows = new Map<number, Extract<ServerMessage, { t: 'window' }>>();
  readonly entities = new Map<number, { item: string; count: number; x: number; y: number; z: number }>();

  /** Total count of an item in the mirrored inventory. */
  count(item: string): number {
    return this.inventory.reduce((n, s) => n + (s && s.item === item ? s.count : 0), 0);
  }

  constructor() {
    const c = content();
    const [clientEnd, serverEnd] = createLoopbackPair<ClientMessage, ServerMessage>();
    this.endpoint = clientEnd;
    this.serverSide = serverEnd;
    this.world = new World(c.blocks, c.dimensions.get('lw:overworld')!);
    clientEnd.onMessage = (msg) => this.onMessage(msg);
  }

  private onMessage(msg: ServerMessage): void {
    const c = content();
    this.received.push(msg);
    switch (msg.t) {
      case 'welcome':
        this.welcome = msg;
        break;
      case 'reject':
        this.rejected = msg;
        break;
      case 'position':
        this.position = { x: msg.x, y: msg.y, z: msg.z };
        this.ack = msg.id;
        if (msg.reason === 'correction') this.corrections++;
        break;
      case 'chunk':
        this.world.addChunk(decodeChunk(msg.data, c.blocks, c.biomes).chunk);
        break;
      case 'unload':
        this.world.removeChunk(msg.cx, msg.cz);
        break;
      case 'dimension':
        // Like the real client: everything of the old dimension goes.
        for (const ch of [...this.world.allChunks()]) this.world.removeChunk(ch.cx, ch.cz);
        this.entities.clear();
        this.dimension = msg.id;
        this.position = null;
        break;
      case 'border':
        this.border = { x: msg.x, z: msg.z, radius: msg.radius };
        break;
      case 'blocks':
        for (let i = 0; i < msg.updates.length; i += 4) {
          const chunk = this.world.getChunk(Math.floor(msg.updates[i]! / 16), Math.floor(msg.updates[i + 2]! / 16));
          chunk?.setStateRaw(msg.updates[i]! & 15, msg.updates[i + 1]!, msg.updates[i + 2]! & 15, msg.updates[i + 3]!, c.blocks);
        }
        break;
      case 'light': {
        const chunk = this.world.getChunk(msg.cx, msg.cz);
        if (chunk) {
          for (const s of msg.sections) {
            chunk.sections[s.sy]!.light = s.data;
            chunk.sections[s.sy]!.uniformLight = s.uniform;
          }
        }
        break;
      }
      case 'notice':
        this.notices.push(msg);
        break;
      case 'inventory':
        this.inventory = msg.slots;
        this.selected = msg.selected;
        break;
      case 'window':
        this.windows.set(msg.window, msg);
        break;
      case 'windowClosed':
        this.windows.delete(msg.window);
        break;
      case 'entitySpawn':
        this.entities.set(msg.id, { item: msg.item, count: msg.count, x: msg.x, y: msg.y, z: msg.z });
        break;
      case 'entityMove':
        for (let i = 0; i < msg.data.length; i += 4) {
          const e = this.entities.get(msg.data[i]!);
          if (e) {
            e.x = msg.data[i + 1]!;
            e.y = msg.data[i + 2]!;
            e.z = msg.data[i + 3]!;
          }
        }
        break;
      case 'entityRemove':
        for (const id of msg.ids) this.entities.delete(id);
        break;
      default:
        break;
    }
  }

  send(msg: ClientMessage | Omit<MoveMsg, 'ack'>): void {
    this.endpoint.send(msg.t === 'move' ? { ack: this.ack, ...msg } : msg);
  }

  hello(name = 'Tester', viewDistance = 2): void {
    this.send({ t: 'hello', protocol: PROTOCOL_VERSION, content: content().fingerprint, name, viewDistance, token: name.padEnd(16, '_'), skin: SKINS.frost });
  }

  /** Holds `block` in hotbar slot 0 (build mode) and places it, as the real client does. */
  place(msg: { x: number; y: number; z: number; face: number; hitY: number; block: string }): void {
    this.send({ t: 'creativeSet', slot: 0, item: msg.block });
    this.send({ t: 'select', slot: 0 });
    this.send({ t: 'place', ...msg });
  }

  move(x: number, y: number, z: number, flags = 0): void {
    this.send({ t: 'move', seq: ++this.seq, x, y, z, yaw: 0, pitch: 0, onGround: true, flags });
  }
}

export interface Harness {
  server: GameServer;
  /** Runs server ticks, letting asynchronous storage/generation work complete between them. */
  run(ticks: number, clients?: TestClient[]): Promise<void>;
  /** Ticks (with real time passing, so background I/O can finish) until `done()` is true. */
  until(done: () => boolean, what: string, maxTicks?: number): Promise<void>;
  /** Connects a client and ticks until it has spawned. */
  join(name?: string, viewDistance?: number): Promise<TestClient>;
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) await new Promise<void>((r) => setImmediate(r));
};

export const openHarness = async (store: KeyValueStore, worldId: string, config: Partial<ServerConfig> = {}): Promise<Harness> => {
  const c = content();
  const server = await GameServer.open(store, worldId, c, (seedText, dim) => new InlineChunkSource(c, dim, parseSeed(seedText)), config);
  const clients: TestClient[] = [];
  const run = async (ticks: number, extra: TestClient[] = []): Promise<void> => {
    for (let i = 0; i < ticks; i++) {
      for (const cl of [...clients, ...extra]) cl.serverSide.pump();
      server.tick();
      await settle();
      for (const cl of [...clients, ...extra]) cl.endpoint.pump();
    }
  };
  const join = async (name = 'Tester', viewDistance = 2): Promise<TestClient> => {
    const client = new TestClient();
    clients.push(client);
    server.connect(client.serverSide);
    client.hello(name, viewDistance);
    for (let i = 0; i < 2000 && !client.position && !client.rejected; i++) {
      await run(1);
      // Ticks here cost no time, but unpacking saved chunks does: on a busy machine, wait for it.
      if (i > 20) await new Promise<void>((r) => setTimeout(r, 2));
    }
    return client;
  };
  const until = async (done: () => boolean, what: string, maxTicks = 600): Promise<void> => {
    for (let i = 0; i < maxTicks; i++) {
      if (done()) return;
      await run(1);
      await new Promise<void>((r) => setTimeout(r, 2));
    }
    throw new Error(`Timed out waiting for: ${what}`);
  };
  return { server, run, join, until };
};

export const newWorld = async (store: KeyValueStore, seed = 'harness', name = 'Test World', mode: 'build' | 'survive' = 'build'): Promise<string> => {
  const meta = await GameServer.createWorld(store, content(), { name, seed, mode });
  return meta.id;
};
