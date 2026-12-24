/**
 * Client game session.
 *
 * Owns (on the main thread): the mirror of the world received from the server, the predicted
 * player body, the mesh scheduler and the renderer. It never decides anything authoritative:
 * edits are predicted locally for responsiveness, sent as requests, and corrected by whatever
 * the server answers.
 *
 * Timing: player physics runs at the fixed simulation rate; rendering interpolates between the
 * previous and current physics state. Camera smoothing never feeds back into physics.
 */
import type { WorldMap } from './worldMap.ts';
import { HAND_ORIGIN, buildHand, resetHand } from './render/hand.ts';
import { Particles } from './render/particles.ts';
import { Timings } from '../core/timings.ts';
import { ambienceFor } from './ambience.ts';
import { hasVoice, type Sounds } from './sounds.ts';
import { DecalAtlas, type DecorInfo } from './render/decals.ts';

/** How long a block takes to slide out of a piston. */
const SLIDE_MS = 120;
const WHITE_RGB = [255, 255, 255];
interface PistonPiece {
  x: number;
  y: number;
  z: number;
  state: number;
  dx: number;
  dy: number;
  dz: number;
  hide: boolean;
}
import { dirFromYaw, lookVector, DIR_NAMES, type Direction } from '../core/coords.ts';
import { describeError } from '../core/errors.ts';
import { getLogger, logHub } from '../core/log.ts';
import { AABB, clamp, lerp } from '../core/math.ts';
import { PLAYER_ARMOR_START, PLAYER_OFFHAND } from '../items/inventory.ts';
import { canEat } from '../survival/vitals.ts';
import { DEFAULT_SKIN, type Outfit } from '../entities/outfit.ts';
import { addHeld } from './render/figure.ts';
import { FACING_STEP, resolvePlacement } from '../blocks/placement.ts';
import type { DimensionDef, GameContent } from '../content/content.ts';
import { MoveFlag, PROTOCOL_VERSION, type CommandInfo, type ClientMessage, type ServerMessage, type ServerStatsMsg, type VitalsMsg, type WindowMsg, type WireStack } from '../net/protocol.ts';
import { SURVIVAL, levelOf, type Difficulty } from '../survival/vitals.ts';
import { breakTicks } from '../items/mining.ts';
import { connectSocket } from '../net/socket.ts';
import { PortEndpoint } from '../net/transport.ts';
import { isSpaceFree, raycastBlocks, type RayHit } from '../physics/collision.ts';
import type { PhysicsConfig } from '../physics/config.ts';
import { isMortal, MOVE_STATE_NAMES, bodyBox, createBody, eyeHeight, stepPlayer, type GameMode, type PlayerBody } from '../physics/player.ts';
import type { HostRequest, HostResponse } from '../server/hostWorker.ts';
import { decodeChunk } from '../world/chunkCodec.ts';
import { LightEngine } from '../world/light.ts';
import { World } from '../world/world.ts';
import type { Input } from './input.ts';
import { MeshScheduler } from './mesh/meshScheduler.ts';
import { addBox, addCracks, addItemEntity, DynamicMeshBuilder, tintRgb } from './render/dynamicMesh.ts';
import { ModelKind, TintType } from '../blocks/registry.ts';
import { cameraBasis } from './render/mat4.ts';
import { ChestTracker } from './render/chests.ts';
import { addBobber, addCreature, addLine, addProjectile, rayHitsBox } from './render/creatureModel.ts';
import type { CreatureDef } from '../entities/creatures.ts';
import { Renderer, type RenderStats } from './render/renderer.ts';
import { computeFixedSky, computeSky, dayFraction, type Rgb } from './render/sky.ts';
import { PARTICLE_BUDGET, type Settings } from './settings.ts';

const log = getLogger('client');
const EDIT_REPEAT_MS = 210;
const SPAWN_READY_RADIUS = 2;

export interface ClientItemEntity {
  item: string;
  count: number;
  x: number;
  y: number;
  z: number;
  px: number;
  py: number;
  pz: number;
  spawnedAt: number;
  updatedAt: number;
}

export interface ClientCreature {
  id: number;
  def: CreatureDef;
  /** Latest server position and the one before it (for blending). */
  x: number;
  y: number;
  z: number;
  px: number;
  py: number;
  pz: number;
  yaw: number;
  pyaw: number;
  updatedAt: number;
  /** Last rendered position. */
  rx: number;
  ry: number;
  rz: number;
  walkPhase: number;
  walk: number;
  hurtAt: number;
  attackAt: number;
  loveAt: number;
  dyingAt: number | null;
  baby: boolean;
  tamed: boolean;
  /** A villager asleep in bed (drawn lying down). */
  sleeping?: boolean;
  /** Another player: their name, what they hold, and whether they crouch. */
  name?: string;
  held?: string | null;
  offhand?: string | null;
  armor?: (string | null)[];
  skin?: string;
  blocking?: boolean;
  crouching?: boolean;
  /** Distance moved since its last footstep. */
  stride?: number;
}

/** Reach for hitting creatures in survival. */
const MELEE_REACH = 3.5;
/** How long a dead creature stays on screen tipping over. */
const DEATH_MS = 900;

export type LoadStage = 'opening' | 'terrain' | 'meshing' | 'ready';

export interface GameCallbacks {
  onLoadProgress(stage: LoadStage, done: number, total: number): void;
  onNotice(level: 'info' | 'warn' | 'error', key: string, params?: Record<string, string | number>): void;
  onChat(from: string, text: string, whisper: boolean): void;
  /** The commands this player may use have arrived. */
  onCommands(): void;
  /** A frame was drawn, this many milliseconds after the last. */
  onFrame?(ms: number): void;
  /** Something shook the ground, 0..1. */
  onShake?(strength: number): void;
  /** The player's inventory or hotbar selection changed. */
  onInventoryChange(): void;
  /** A window opened, changed (msg) or closed (null). */
  onWindow(msg: WindowMsg | null): void;
  onModeChange(mode: GameMode): void;
  /** The player was hurt (screen flash). */
  onHurt(amount: number): void;
  /** The player died; the death screen stays up until respawn(). */
  onDeath(cause: string, level: number, by?: string): void;
  /** Got into (true) or out of (false) bed; `morning` when the night was slept through. */
  onSleep(sleeping: boolean, morning: boolean): void;
  /** Statistics arrived (after requestStats). */
  onStats(values: Record<string, number>): void;
  /** The server asks the player to write on a sign. */
  onEditSign(x: number, y: number, z: number, lines: string[]): void;
  /** The player opened a notebook or a signed book. */
  onOpenBook(view: { pages: string[]; title?: string; author?: string; editable: boolean }): void;
  /** The session cannot continue (worker crashed, rejected, world failed to open). */
  onFatal(key: string, detail: string): void;
  /** Every frame, for HUD parts that follow the view. */
  onView?(yaw: number): void;
  /** The player is travelling to another dimension (its terrain loads behind the loading screen). */
  onTravel?(dimension: string): void;
  /** A boss's health bar changed (or should go). */
  onBossBar?(bar: Extract<ServerMessage, { t: 'bossBar' }>): void;
}

export interface DebugInfo {
  fps: number;
  frameMs: number;
  x: number;
  y: number;
  z: number;
  facing: string;
  moveState: string;
  biome: string;
  skyLight: number;
  blockLight: number;
  target: string;
  chunksLoaded: number;
  meshQueue: number;
  avgMeshMs: number;
  render: RenderStats;
  server: ServerStatsMsg | null;
  dayTime: number;
  day: number;
}

export interface WorkerUrls {
  host: string;
  gen: string;
  mesh: string;
  /**
   * 'module' for separately served bundles; 'classic' for code embedded in the single-file build,
   * because browsers refuse module workers on pages opened from disk.
   */
  type: WorkerType;
}

export class ClientGame {
  readonly content: GameContent;
  readonly world: World;
  readonly renderer: Renderer;
  readonly scheduler: MeshScheduler;
  readonly body: PlayerBody = createBody(0, 0, 0);
  private readonly light: LightEngine;
  private readonly input: Input;
  private readonly callbacks: GameCallbacks;
  readonly canvas: HTMLCanvasElement;
  private settings: Settings;

  /** Playing on someone else's server. */
  readonly remote: boolean;
  /** The local world's server; null when playing on someone else's. */
  private readonly host: Worker | null = null;
  private readonly genWorkers: Worker[] = [];
  private endpoint: PortEndpoint<ClientMessage, ServerMessage> | null = null;

  mode: GameMode = 'build';
  /** Mirror of the server's inventory for this player (41 slots). */
  inventory: (WireStack | null)[] = new Array<WireStack | null>(41).fill(null);
  selectedSlot = 0;
  /** The open window, as last sent by the server. */
  window: WindowMsg | null = null;
  /** Dropped items in view: authoritative position plus the previous one for interpolation. */
  readonly entities = new Map<number, ClientItemEntity>();
  private readonly layerOf: ReadonlyMap<string, number>;
  private readonly entityMesh = new DynamicMeshBuilder();
  /** Creatures the client knows about, with interpolation and animation state. */
  readonly creatures = new Map<number, ClientCreature>();
  /** Projectiles in flight: last server state, extrapolated until the next. */
  readonly projectiles = new Map<number, { kind: string; x: number; y: number; z: number; vx: number; vy: number; vz: number; at: number }>();
  /** Camera shake from a nearby blast. */
  private shakeUntil = 0;
  private shakePower = 0;
  /** Creature being ridden and the seat height, or null. */
  riding: { id: number; seat: number } | null = null;
  /** When the held bow started being drawn (ms), or null. */
  drawingSince: number | null = null;
  /** Creature under the crosshair within melee reach (takes precedence over blocks). */
  targetCreature: ClientCreature | null = null;
  /** Attribute values from active effects (movement_speed, mining_speed, jump_boost, ...). */
  attributes: Record<string, number> = {};
  effects: { id: string; level: number; ticks: number; at: number }[] = [];
  weather: 'clear' | 'rain' | 'thunder' = 'clear';
  /** In bed (head cell), or null. */
  sleeping: { x: number; y: number; z: number } | null = null;
  private effectPhysics: PhysicsConfig | null = null;
  private effectPhysicsKey = '';
  /** Health, hunger, air and experience as last reported by the server. */
  vitals: VitalsMsg | null = null;
  dead = false;
  /** Eating has been asked for and not yet stopped. */
  private eatingRequested = false;
  /** Chest models and their lid animations. */
  readonly chests: ChestTracker;
  private lastDynamicAt = 0;
  private readonly overlayMesh = new DynamicMeshBuilder();
  private dig: { x: number; y: number; z: number; state: number; ticks: number; needed: number } | null = null;
  private digCooldown = 0;
  target: RayHit | null = null;
  worldName = '';
  /** Where the world starts, once the server has said. */
  worldSpawn: { x: number; y: number; z: number } | null = null;
  private stage: LoadStage = 'opening';
  private spawned = false;
  private running = false;
  private closing: Promise<{ ok: boolean; saved: number; failed: number }> | null = null;
  private rafId = 0;
  /** The server ended the session and said why. */
  private ended = false;

  private prevX = 0;
  private prevY = 0;
  private prevZ = 0;
  private prevEye = 1.62;
  private curEye = 1.62;
  private accumulator = 0;
  private lastFrame = 0;
  private tickMs = 50;
  private seq = 0;
  /** The server's last position message, acknowledged by every move. */
  private positionId = 0;
  private lastSent = '';
  private ticksSinceSend = 0;
  private nextEditAt = 0;

  private dayTime = 0;
  private dayTimeAt = 0;
  private timeFrozen = false;
  private dayLength = 24000;
  /** The dimension the player is in, and its world border (none until the server says). */
  private dim: DimensionDef;
  border: { x: number; z: number; radius: number } | null = null;
  private skyColor: Rgb = [0.5, 0.7, 0.95];
  private fogColor: Rgb = [0.75, 0.85, 0.95];
  private frameMsAvg = 16;
  private serverStats: ServerStatsMsg | null = null;
  /** Times the server overrode the predicted position (should stay at zero in normal play). */
  corrections = 0;
  private renderStats: RenderStats = { drawCalls: 0, triangles: 0, sectionsVisible: 0, sectionsTotal: 0, vertexBytes: 0 };

  readonly sounds: Sounds;
  /** Distance walked since the last footstep, and since the last swimming stroke. */
  private stride = 0;
  readonly particles = new Particles();
  /** Which way the camera looks at the player: from their eyes, over their shoulder, or into their face. */
  view: 'eyes' | 'behind' | 'front' = 'eyes';
  /** The camera eases after the mouse, for filming. */
  smoothCamera = false;
  /** Hidden along with the rest of the interface. */
  handHidden = false;
  /** How long the parts of a frame take, for the profiler. */
  readonly timings = new Timings();
  private lagX = 0;
  private lagY = 0;
  private camYaw = 0;
  /** The player's own body, drawn when the camera is outside it. */
  private readonly me: ClientCreature;
  private readonly handMesh = new DynamicMeshBuilder();
  private handItem: string | null = null;
  private handSince = 0;
  private digTicks = 0;
  private bossUntil = 0;
  /** Signs and banners the server has told us about, by "x,y,z". */
  readonly decor = new Map<string, DecorInfo>();
  private readonly decals = new DecalAtlas();

  constructor(canvas: HTMLCanvasElement, content: GameContent, tiles: readonly Uint8ClampedArray[], layerOf: ReadonlyMap<string, number>, settings: Settings, input: Input, sounds: Sounds, urls: WorkerUrls, callbacks: GameCallbacks, remote = false) {
    this.remote = remote;
    this.canvas = canvas;
    this.layerOf = layerOf;
    this.content = content;
    this.settings = settings;
    this.sounds = sounds;
    this.input = input;
    this.callbacks = callbacks;
    const dim = content.dimensions.get('lw:overworld')!;
    this.dim = dim;
    this.world = new World(content.blocks, dim);
    this.me = { id: 0, def: content.creatures.get('lw:player')!, x: 0, y: 0, z: 0, px: 0, py: 0, pz: 0, yaw: 0, pyaw: 0, updatedAt: 0, rx: 0, ry: 0, rz: 0, walkPhase: 0, walk: 0, hurtAt: -1e9, attackAt: -1e9, loveAt: -1e9, dyingAt: null, baby: false, tamed: false, sleeping: false };
    this.particles.budget = PARTICLE_BUDGET[settings.particles];
    this.light = new LightEngine(this.world);
    this.renderer = new Renderer(canvas, tiles, dim.minY, settings.anisotropy);
    // Leaving saves; opening the world again starts the graphics afresh.
    this.renderer.onLost = () => this.running && callbacks.onFatal('error.graphics_lost', '');
    const cores = navigator.hardwareConcurrency || 4;
    this.scheduler = new MeshScheduler(this.world, this.renderer, urls.mesh, urls.type, clamp(Math.floor(cores / 2), 1, 4));
    this.tickMs = 1000 / content.physics.ticksPerSecond;

    this.chests = new ChestTracker(content.blocks);
    this.world.onBlockChange((x, y, z, oldState, newState) => {
      this.chests.onBlockChange(x, y, z, newState);
      // Predict the lighting change so edits never flash dark while waiting for the server.
      this.light.onBlockChanged(x, y, z, oldState, newState);
      this.scheduler.markBlock(x, y, z);
      this.toPaint.add(`${Math.floor(x / 16)},${Math.floor(z / 16)}`);
      this.flushPredictedLight(Math.floor(x / 16), Math.floor(z / 16));
    });

    if (remote) return;
    this.host = new Worker(urls.host, { type: urls.type, name: 'server' });
    this.host.onerror = (ev) => {
      log.error('Server worker crashed', { message: ev.message });
      callbacks.onFatal('error.server_crashed', ev.message);
    };
    // One place forwards the worker's log records into the page's diagnostics buffer.
    this.host.addEventListener('message', (ev: MessageEvent<HostResponse>) => {
      if (ev.data.ctl === 'log') logHub.emit(ev.data.record);
    });
    const genCount = clamp(cores - 3, 1, 4);
    for (let i = 0; i < genCount; i++) this.genWorkers.push(new Worker(urls.gen, { type: urls.type, name: `gen-${i}` }));
  }

  /** Sends one control request to the host worker and resolves with the matching response. */
  private control<T extends HostResponse['ctl']>(req: HostRequest, expect: T, transfer: Transferable[] = []): Promise<Extract<HostResponse, { ctl: T }>> {
    const host = this.host!;
    return new Promise((resolve, reject) => {
      const listener = (ev: MessageEvent<HostResponse>): void => {
        const msg = ev.data;
        if (msg.ctl === 'log') return;
        if (msg.ctl === expect) {
          host.removeEventListener('message', listener);
          resolve(msg as Extract<HostResponse, { ctl: T }>);
        } else if (msg.ctl === 'error') {
          host.removeEventListener('message', listener);
          reject(Object.assign(new Error(String(msg.error.message ?? 'server error')), { details: msg.error }));
        }
      };
      host.addEventListener('message', listener);
      host.postMessage(req, transfer);
    });
  }

  /** Opens the world on the host worker and joins it. Rejects with a described error if it cannot be opened. */
  async start(worldId: string): Promise<void> {
    this.callbacks.onLoadProgress('opening', 0, 1);
    const game = new MessageChannel();
    const genPorts: MessagePort[] = [];
    for (const worker of this.genWorkers) {
      const channel = new MessageChannel();
      worker.postMessage({ port: channel.port1 }, [channel.port1]);
      genPorts.push(channel.port2);
    }
    const opened = await this.control({ ctl: 'open', worldId, gamePort: game.port2, genPorts }, 'opened', [game.port2, ...genPorts]);
    this.worldName = opened.worldName;
    this.begin(new PortEndpoint<ClientMessage, ServerMessage>(game.port1));
  }

  /** Joins a dedicated server; `token` proves the name is ours there. */
  async join(url: string, token: string): Promise<void> {
    this.callbacks.onLoadProgress('opening', 0, 1);
    this.begin(await connectSocket<ClientMessage, ServerMessage>(url), token);
  }

  private begin(endpoint: PortEndpoint<ClientMessage, ServerMessage>, token?: string): void {
    this.endpoint = endpoint;
    endpoint.onClose = () => {
      if (!this.closing && !this.ended) this.callbacks.onFatal('error.connection_lost', '');
    };
    this.endpoint.onMessage = (msg) => this.onServerMessage(msg);
    this.endpoint.send({ t: 'hello', protocol: PROTOCOL_VERSION, content: this.content.fingerprint, name: this.settings.playerName, skin: this.settings.skin, viewDistance: this.settings.renderDistance, ...(token ? { token } : {}) });
    this.stage = 'terrain';
    this.running = true;
    this.lastFrame = performance.now();
    this.rafId = requestAnimationFrame(this.frame);
  }

  /** Creates a world via the host worker (so spawn search never blocks the page). */
  async createWorld(name: string, seed: string, mode: GameMode, difficulty: Difficulty = 'normal'): Promise<string> {
    const created = await this.control({ ctl: 'create', options: { name, seed, mode, difficulty } }, 'created');
    return created.meta.id;
  }

  /** Piston moves being animated, and real blocks held back until their slide ends. */
  private readonly slides: { pieces: PistonPiece[]; start: number }[] = [];
  private readonly heldCells = new Map<string, number>();

  /** Draws blocks sliding out of (or back into) pistons; lands them when they arrive. */
  private buildSlides(em: DynamicMeshBuilder, now: number): void {
    const blocks = this.content.blocks;
    for (let i = this.slides.length - 1; i >= 0; i--) {
      const slide = this.slides[i]!;
      const t = (now - slide.start) / SLIDE_MS;
      if (t >= 1) {
        this.slides.splice(i, 1);
        for (const p of slide.pieces) {
          if (!p.hide) continue;
          const k = `${p.x},${p.y},${p.z}`;
          const s = this.heldCells.get(k);
          // A later slide may own this cell now; only the last one lands it.
          if (s === undefined || this.slides.some((o) => o.pieces.some((q) => q.hide && q.x === p.x && q.y === p.y && q.z === p.z))) continue;
          this.heldCells.delete(k);
          this.world.setState(p.x, p.y, p.z, s);
        }
        continue;
      }
      const back = 1 - Math.max(0, t);
      for (const p of slide.pieces) {
        const ox = p.x - p.dx * back, oy = p.y - p.dy * back, oz = p.z - p.dz * back;
        const light = this.world.getLight(p.x, p.y, p.z);
        const sky = light >> 4, blk = Math.max(light & 15, blocks.emission[p.state]!);
        const quads = blocks.modelKind[p.state] === ModelKind.Quads ? blocks.quadModel(p.state) : undefined;
        const cube = blocks.cubeModel(p.state);
        if (quads) {
          for (const q of quads) {
            const pts = q.positions.map((v, j) => v + (j % 3 === 0 ? ox : j % 3 === 1 ? oy : oz));
            em.quad(pts, q.uvs, q.layer, sky, blk, q.face, WHITE_RGB);
          }
        } else if (cube) addBox(em, ox + 0.5, oy, oz + 0.5, 0.5, 1, 0, cube.layers, cube.tints, sky, blk);
      }
    }
  }

  /** Shows signal levels over nearby wire and signal parts (F6). */
  circuitOverlay = false;
  private overlayCanvas: HTMLCanvasElement | null = null;
  private overlayWasOn = false;

  /** What the circuit overlay prints for a block, or null for nothing. */
  private circuitLabel(state: number): { text: string; on: boolean } | null {
    const b = this.content.blocks;
    const t = b.defOf(state).modelType;
    const p = (n: string): string => b.getProperty(state, n) ?? '';
    switch (t) {
      case 'wire':
        return { text: p('power'), on: p('power') !== '0' };
      case 'comparator':
        return { text: `${p('output')}${p('mode') === 'subtract' ? '−' : ''}`, on: p('output') !== '0' };
      case 'relay':
        return { text: `${p('powered') === 'true' ? '■' : '□'}${p('delay')}${p('locked') === 'true' ? 'L' : ''}`, on: p('powered') === 'true' };
      case 'sensor':
        return { text: p('power'), on: p('power') !== '0' };
      case 'lever':
      case 'button':
      case 'plate':
      case 'latch':
      case 'timer':
      case 'observer':
        return { text: p('powered') === 'true' ? 'ON' : 'off', on: p('powered') === 'true' };
      case 'signal_torch':
      case 'lamp':
        return { text: p('lit') === 'true' ? 'ON' : 'off', on: p('lit') === 'true' };
      case 'piston':
        return { text: p('extended') === 'true' ? 'OUT' : 'in', on: p('extended') === 'true' };
      case 'hopper':
      case 'chute':
        return p('enabled') === 'false' ? { text: 'LOCK', on: true } : null;
      default:
        return null;
    }
  }

  /** Where a point (relative to the camera) is on the canvas in CSS pixels, or null behind the camera. */
  private toScreen(px: number, py: number, pz: number): [number, number] | null {
    const m = this.renderer.lastViewProj;
    if (!m) return null;
    const cw = m[3]! * px + m[7]! * py + m[11]! * pz + m[15]!;
    if (cw <= 0.1) return null;
    return [(((m[0]! * px + m[4]! * py + m[8]! * pz + m[12]!) / cw) * 0.5 + 0.5) * this.canvas.clientWidth, (1 - (((m[1]! * px + m[5]! * py + m[9]! * pz + m[13]!) / cw) * 0.5 + 0.5)) * this.canvas.clientHeight];
  }

  private readonly nameTags = new Map<number, HTMLElement>();

  /** Names over the other players in sight. Crouching hides a name. */
  private drawNames(camX: number, camY: number, camZ: number): void {
    for (const [id, tag] of this.nameTags) {
      if (this.running && this.creatures.has(id)) continue;
      tag.remove();
      this.nameTags.delete(id);
    }
    for (const c of this.creatures.values()) {
      if (!c.name) continue;
      let tag = this.nameTags.get(c.id);
      if (!tag) {
        tag = document.createElement('div');
        tag.className = 'name-tag';
        tag.textContent = c.name;
        this.canvas.after(tag);
        this.nameTags.set(c.id, tag);
      }
      const dx = c.rx - camX, dy = c.ry + c.def.height + 0.3 - camY, dz = c.rz - camZ;
      const d = Math.hypot(dx, dy, dz) || 1;
      const at = c.crouching || c.dyingAt !== null || d > 48 || raycastBlocks(this.world, this.content.blocks, camX, camY, camZ, dx / d, dy / d, dz / d, d) ? null : this.toScreen(dx, dy, dz);
      tag.hidden = !at;
      if (at) tag.style.transform = `translate(${at[0].toFixed(1)}px, ${at[1].toFixed(1)}px) translate(-50%, -100%)`;
    }
  }

  private drawCircuitOverlay(camX: number, camY: number, camZ: number): void {
    if (!this.circuitOverlay && !this.overlayWasOn) return;
    if (!this.overlayCanvas) {
      const c = document.createElement('canvas');
      c.className = 'circuit-overlay';
      c.setAttribute('aria-hidden', 'true');
      Object.assign(c.style, { position: 'absolute', inset: '0', width: '100%', height: '100%', pointerEvents: 'none' });
      this.canvas.parentElement?.append(c);
      this.overlayCanvas = c;
    }
    const c = this.overlayCanvas;
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
    const ctx = c.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, w, h);
    this.overlayWasOn = this.circuitOverlay;
    const m = this.renderer.lastViewProj;
    if (!this.circuitOverlay || !m) return;
    ctx.font = 'bold 12px ui-monospace, Menlo, Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const R = 10;
    const bx = Math.floor(camX), by = Math.floor(camY), bz = Math.floor(camZ);
    for (let y = by - 5; y <= by + 4; y++) {
      for (let z = bz - R; z <= bz + R; z++) {
        for (let x = bx - R; x <= bx + R; x++) {
          const label = this.circuitLabel(this.world.getState(x, y, z));
          if (!label) continue;
          const at = this.toScreen(x + 0.5 - camX, y + 0.35 - camY, z + 0.5 - camZ);
          if (!at) continue;
          const [sx, sy] = at;
          if (sx < -20 || sy < -20 || sx > w + 20 || sy > h + 20) continue;
          const tw = ctx.measureText(label.text).width + 6;
          ctx.fillStyle = label.on ? 'rgba(150, 30, 20, 0.85)' : 'rgba(20, 20, 24, 0.7)';
          ctx.fillRect(sx - tw / 2, sy - 8, tw, 16);
          ctx.fillStyle = label.on ? '#ffe2c0' : '#c8c8cc';
          ctx.fillText(label.text, sx, sy);
        }
      }
    }
  }

  /** Chooses an offer in the open trade window. */
  selectTrade(index: number): void {
    if (this.window?.kind === 'trade' || this.window?.kind === 'runes') this.endpoint?.send({ t: 'tradeSelect', window: this.window.window, index });
  }

  saveSign(x: number, y: number, z: number, lines: string[]): void {
    this.endpoint?.send({ t: 'signText', x, y, z, lines });
  }

  saveBook(pages: string[], title?: string): void {
    this.endpoint?.send({ t: 'book', pages, ...(title ? { title } : {}) });
  }

  applySettings(settings: Settings): void {
    const distanceChanged = settings.renderDistance !== this.settings.renderDistance;
    this.settings = settings;
    this.renderer.setAnisotropy(settings.anisotropy);
    this.input.options.toggleCrouch = settings.toggleCrouch;
    this.input.options.toggleAttack = settings.toggleAttack;
    this.input.options.toggleSprint = settings.toggleSprint;
    this.particles.budget = PARTICLE_BUDGET[settings.particles];
    if (distanceChanged) this.endpoint?.send({ t: 'viewDistance', value: settings.renderDistance });
  }

  /** Eyes, over the shoulder, from the front, and round again. */
  nextView(): 'eyes' | 'behind' | 'front' {
    return (this.view = this.view === 'eyes' ? 'behind' : this.view === 'behind' ? 'front' : 'eyes');
  }

  /** Commands this player may use, as last told. */
  commands: readonly CommandInfo[] = [];

  requestCommands(): void {
    this.endpoint?.send({ t: 'requestCommands' });
  }

  say(text: string): void {
    this.endpoint?.send({ t: 'say', text });
  }

  sendCommand(text: string): void {
    this.endpoint?.send({ t: 'command', text });
  }

  get isReady(): boolean {
    return this.stage === 'ready';
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Server messages                                                                           */
  /* ---------------------------------------------------------------------------------------- */

  private onServerMessage(msg: ServerMessage): void {
    const blocks = this.content.blocks;
    switch (msg.t) {
      case 'welcome':
        this.worldName = msg.worldName;
        this.worldSpawn = msg.spawn;
        this.mode = msg.mode;
        this.dayLength = msg.dayLength;
        this.dim = this.content.dimensions.get(msg.dimension) ?? this.dim;
        this.callbacks.onModeChange(msg.mode);
        if (msg.recoveredFromCrash) this.callbacks.onNotice('warn', 'notice.recovered_from_crash');
        break;
      case 'reject':
        this.ended = true;
        this.callbacks.onFatal(`error.rejected.${msg.code}`, msg.detail);
        break;
      case 'position':
        this.positionId = msg.id;
        this.body.x = msg.x;
        this.body.y = msg.y;
        this.body.z = msg.z;
        this.body.vx = this.body.vy = this.body.vz = 0;
        this.body.fallDistance = 0;
        if (msg.reason !== 'correction') {
          this.body.yaw = msg.yaw;
          this.body.pitch = msg.pitch;
        }
        // Teleports reset interpolation so the camera does not streak across the world.
        this.prevX = msg.x;
        this.prevY = msg.y;
        this.prevZ = msg.z;
        this.lastSent = '';
        if (msg.reason === 'correction') {
          this.corrections++;
          log.warn('Server corrected the player position', { x: msg.x, y: msg.y, z: msg.z });
        }
        this.body.flying = msg.flying;
        this.body.onGround = false;
        if (msg.reason === 'spawn') this.spawned = true;
        break;
      case 'chunk': {
        try {
          const { chunk } = decodeChunk(msg.data, blocks, this.content.biomes);
          this.world.addChunk(chunk);
          this.chests.addChunk(chunk);
          this.scheduler.markChunk(msg.cx, msg.cz);
          this.toPaint.add(`${msg.cx},${msg.cz}`);
        } catch (e) {
          log.error('Received an undecodable chunk', { cx: msg.cx, cz: msg.cz, error: describeError(e) });
        }
        break;
      }
      case 'vitals':
        if (this.vitals && levelOf(msg.xp).level > levelOf(this.vitals.xp).level) this.sounds.playHere('level');
        this.vitals = msg;
        break;
      case 'effects': {
        const at = performance.now();
        this.effects = msg.effects.map((e) => ({ ...e, at }));
        this.attributes = msg.attributes;
        break;
      }
      case 'weather':
        this.weather = msg.kind;
        break;
      case 'sleep':
        this.sleeping = { x: msg.x, y: msg.y, z: msg.z };
        this.dig = null;
        this.callbacks.onSleep(true, false);
        break;
      case 'wake':
        this.sleeping = null;
        this.callbacks.onSleep(false, msg.morning);
        break;
      case 'playerStats':
        this.callbacks.onStats(msg.values);
        break;
      case 'hurt':
        if (msg.amount > 0) {
          this.sounds.playHere('hurt');
          this.me.hurtAt = performance.now();
          this.callbacks.onHurt(msg.amount);
        }
        break;
      case 'death':
        this.sounds.playHere('death');
        this.me.dyingAt = performance.now();
        this.dead = true;
        this.eatingRequested = false;
        this.dig = null;
        this.callbacks.onDeath(msg.cause, msg.level, msg.by);
        break;
      case 'chestLid':
        this.sounds.play(msg.open ? 'chest_open' : 'chest_close', msg.x + 0.5, msg.y + 0.5, msg.z + 0.5);
        this.chests.setOpen(msg.x, msg.y, msg.z, msg.open);
        break;
      case 'unload':
        this.unloadChunk(msg.cx, msg.cz);
        break;
      case 'dimension':
        this.travelTo(msg.id, msg.dayLength);
        break;
      case 'border':
        this.border = { x: msg.x, z: msg.z, radius: msg.radius };
        break;
      case 'bossBar':
        this.bossUntil = msg.visible ? Infinity : 0;
        this.callbacks.onBossBar?.(msg);
        break;
      case 'piston': {
        const now = performance.now();
        const pieces: PistonPiece[] = [];
        const p = msg.pieces;
        for (let i = 0; i + 7 < p.length; i += 8) {
          const piece: PistonPiece = { x: p[i]!, y: p[i + 1]!, z: p[i + 2]!, state: p[i + 3]!, dx: p[i + 4]!, dy: p[i + 5]!, dz: p[i + 6]!, hide: p[i + 7] === 1 };
          pieces.push(piece);
          if (piece.hide && !this.settings.reducedMotion) {
            // The sliding copy stands in for the block until it arrives.
            const k = `${piece.x},${piece.y},${piece.z}`;
            this.heldCells.set(k, piece.state);
            this.world.setState(piece.x, piece.y, piece.z, this.content.blocks.airState);
          }
        }
        if (!this.settings.reducedMotion) this.slides.push({ pieces, start: now });
        break;
      }
      case 'blocks': {
        const u = msg.updates;
        for (let i = 0; i + 3 < u.length; i += 4) {
          const held = `${u[i]},${u[i + 1]},${u[i + 2]}`;
          if (this.heldCells.has(held)) {
            // Lands when the slide finishes.
            this.heldCells.set(held, u[i + 3]!);
            continue;
          }
          const before = this.world.getState(u[i]!, u[i + 1]!, u[i + 2]!);
          if (u[i + 3] === this.content.blocks.airState && before !== u[i + 3] && u.length <= 32) this.chips(before, u[i]!, u[i + 1]!, u[i + 2]!, 14);
          if (before !== u[i + 3]) this.world.setState(u[i]!, u[i + 1]!, u[i + 2]!, u[i + 3]!);
        }
        break;
      }
      case 'light': {
        const chunk = this.world.getChunk(msg.cx, msg.cz);
        if (!chunk) break;
        for (const s of msg.sections) {
          const section = chunk.sections[s.sy];
          if (!section) continue;
          section.light = s.data;
          section.uniformLight = s.uniform;
          this.scheduler.markLightSection(msg.cx, s.sy, msg.cz);
        }
        break;
      }
      case 'time':
        this.dayTime = msg.dayTime;
        this.dayTimeAt = performance.now();
        this.timeFrozen = msg.frozen;
        break;
      case 'mode':
        this.mode = msg.mode;
        if (msg.mode === 'spectate') this.body.flying = true;
        this.callbacks.onModeChange(msg.mode);
        break;
      case 'notice':
        this.callbacks.onNotice(msg.level, msg.key, msg.params);
        break;
      case 'commands':
        this.commands = msg.list;
        this.callbacks.onCommands();
        break;
      case 'chat':
        this.callbacks.onChat(msg.from, msg.text, msg.whisper === true);
        break;
      case 'stats':
        this.serverStats = msg;
        break;
      case 'inventory':
        this.inventory = msg.slots;
        this.selectedSlot = msg.selected;
        this.callbacks.onInventoryChange();
        break;
      case 'window':
        this.window = msg;
        this.callbacks.onWindow(msg);
        break;
      case 'windowClosed':
        if (this.window?.window === msg.window) {
          this.window = null;
          this.callbacks.onWindow(null);
        }
        break;
      case 'entitySpawn':
        this.entities.set(msg.id, { item: msg.item, count: msg.count, x: msg.x, y: msg.y, z: msg.z, px: msg.x, py: msg.y, pz: msg.z, spawnedAt: performance.now(), updatedAt: performance.now() });
        break;
      case 'entityMove':
        for (let i = 0; i + 3 < msg.data.length; i += 4) {
          const e = this.entities.get(msg.data[i]!);
          if (!e) continue;
          e.px = e.x;
          e.py = e.y;
          e.pz = e.z;
          e.x = msg.data[i + 1]!;
          e.y = msg.data[i + 2]!;
          e.z = msg.data[i + 3]!;
          e.updatedAt = performance.now();
        }
        break;
      case 'entityRemove':
        for (const id of msg.ids) {
          const e = this.entities.get(id);
          // Gone from beside the player: into their pockets.
          if (e && Math.hypot(e.x - this.body.x, e.y - this.body.y - 0.5, e.z - this.body.z) < 2) this.sounds.playHere('pickup', 0.6);
          this.entities.delete(id);
        }
        break;
      case 'creatureSpawn': {
        const def = this.content.creatures.get(msg.kind);
        if (!def) break;
        const now = performance.now();
        this.creatures.set(msg.id, { id: msg.id, def, x: msg.x, y: msg.y, z: msg.z, px: msg.x, py: msg.y, pz: msg.z, yaw: msg.yaw, pyaw: msg.yaw, updatedAt: now, rx: msg.x, ry: msg.y, rz: msg.z, walkPhase: 0, walk: 0, hurtAt: -1e9, attackAt: -1e9, loveAt: -1e9, dyingAt: null, baby: msg.baby, tamed: msg.tamed, sleeping: msg.sleeping === true, name: msg.name });
        break;
      }
      case 'playerLook': {
        const c = this.creatures.get(msg.id);
        if (c) {
          const { t: _t, id: _id, ...look } = msg;
          Object.assign(c, look);
        }
        break;
      }
      case 'creatureMove': {
        const d = msg.data;
        const now = performance.now();
        for (let i = 0; i + 4 < d.length; i += 5) {
          const c = this.creatures.get(d[i]!);
          if (!c) continue;
          c.px = c.rx;
          c.py = c.ry;
          c.pz = c.rz;
          c.pyaw = c.yaw;
          c.x = d[i + 1]!;
          c.y = d[i + 2]!;
          c.z = d[i + 3]!;
          c.yaw = d[i + 4]!;
          c.updatedAt = now;
        }
        break;
      }
      case 'creatureRemove':
        for (const id of msg.ids) {
          const c = this.creatures.get(id);
          if (!c) continue;
          if (msg.died) {
            c.dyingAt = performance.now();
            this.voice(c, 'die');
            this.puff(14, c.rx, c.ry + c.def.height / 2, c.rz, c.def.width / 2, 1.2, [225, 225, 230], 0.9, 0.12, -1);
          }
          else this.creatures.delete(id);
        }
        break;
      case 'creatureEvent': {
        const c = this.creatures.get(msg.id);
        if (c && msg.event === 'hurt') {
          c.hurtAt = performance.now();
          this.voice(c, 'hurt');
          this.puff(6, c.rx, c.ry + c.def.height * 0.6, c.rz, c.def.width / 2, 2.2, [235, 215, 190], 0.4, 0.05, 9);
        }
        if (c && msg.event === 'attack') c.attackAt = performance.now();
        if (c && msg.event === 'love') c.loveAt = performance.now();
        if (c && msg.event === 'grown') c.baby = false;
        if (c && msg.event === 'sleep') c.sleeping = true;
        if (c && msg.event === 'wake') c.sleeping = false;
        break;
      }
      case 'projectiles': {
        const d = msg.data;
        const now = performance.now();
        for (let i = 0, k = 0; i + 6 < d.length; i += 7, k++) {
          const kind = msg.kinds[k];
          if (!this.projectiles.has(d[i]!) && kind !== 'bobber') this.sounds.play(kind === 'keg' ? 'fuse' : 'shoot', d[i + 1]!, d[i + 2]!, d[i + 3]!);
          this.projectiles.set(d[i]!, { kind: msg.kinds[k] ?? 'thorn', x: d[i + 1]!, y: d[i + 2]!, z: d[i + 3]!, vx: d[i + 4]!, vy: d[i + 5]!, vz: d[i + 6]!, at: now });
        }
        break;
      }
      case 'projectileRemove':
        for (const id of msg.ids) {
          const pr = this.projectiles.get(id);
          if (pr?.kind === 'arrow' || pr?.kind === 'thorn') this.sounds.play('arrow_hit', pr.x, pr.y, pr.z);
          this.projectiles.delete(id);
        }
        break;
      case 'riding':
        this.riding = msg.id === null ? null : { id: msg.id, seat: msg.seat };
        this.body.vx = this.body.vy = this.body.vz = 0;
        break;
      case 'editSign':
        this.callbacks.onEditSign(msg.x, msg.y, msg.z, msg.lines);
        break;
      case 'decor': {
        const k = `${msg.x},${msg.y},${msg.z}`;
        if (msg.lines || msg.banner) this.decor.set(k, { x: msg.x, y: msg.y, z: msg.z, lines: msg.lines, color: msg.color, banner: msg.banner });
        else {
          this.decor.delete(k);
          this.decals.prune(this.decor);
        }
        this.decals.invalidate(k);
        break;
      }
      case 'outline':
        if (msg.selection) this.selected = msg.box;
        else this.outlines.push({ box: msg.box, until: performance.now() + msg.seconds * 1000 });
        break;
      case 'sound':
        if (msg.name === 'eat' && Math.hypot(msg.x - this.body.x, msg.z - this.body.z) < 0.5) this.lastBiteAt = performance.now();
        this.sounds.play(msg.name, msg.x, msg.y, msg.z);
        break;
      case 'explosion': {
        this.sounds.play('explosion', msg.x, msg.y, msg.z);
        this.puff(40, msg.x, msg.y, msg.z, 1, 7, [120, 116, 110], 1.4, 0.28, -0.6);
        this.puff(24, msg.x, msg.y, msg.z, 0.6, 9, [255, 170, 60], 0.5, 0.2, 0, true);
        const d = Math.hypot(msg.x - this.body.x, msg.y - this.body.y, msg.z - this.body.z);
        const strength = Math.max(0, 1 - d / (msg.power * 5));
        if (strength > 0) {
          this.shakeUntil = performance.now() + 450;
          this.shakePower = this.settings.reducedMotion || this.settings.reducedFlashes ? 0 : strength * 0.25;
          this.callbacks.onShake?.(strength);
        }
        break;
      }
      case 'knockback':
        this.body.vx += msg.vx;
        this.body.vy = Math.max(this.body.vy, msg.vy);
        this.body.vz += msg.vz;
        this.body.onGround = false;
        break;
      case 'digProgress':
        break;
      case 'pong':
        break;
    }
  }

  /** Marks sections whose light the local prediction changed, so they are re-meshed. */
  private flushPredictedLight(cx: number, cz: number): void {
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const chunk = this.world.getChunk(cx + dx, cz + dz);
        if (!chunk || chunk.dirtySections === 0) continue;
        for (let sy = 0; sy < chunk.sectionCount; sy++) if (chunk.dirtySections & (1 << sy)) this.scheduler.markLightSection(chunk.cx, sy, chunk.cz);
        chunk.dirtySections = 0;
      }
    }
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Simulation tick (client prediction)                                                       */
  /* ---------------------------------------------------------------------------------------- */

  private tick(): void {
    this.tickDigging();
    const body = this.body;
    const cfg = this.physicsWithEffects();
    this.prevX = body.x;
    this.prevY = body.y;
    this.prevZ = body.z;
    this.prevEye = this.curEye;
    if (!this.spawned || this.stage !== 'ready') return;

    const input = this.input;
    // Double-tap jump toggles flight in build mode.
    if (input.consumeDoubleTap('jump') && this.mode === 'build') body.flying = !body.flying;
    const { forward, right: strafe } = input.move();
    // Double-tapping forward starts a sprint that lasts until forward is let go (or the player
    // crouches); the sprint key still works too.
    if (input.consumeDoubleTap('move_forward')) this.tapSprint = true;
    if (forward <= 0 || input.isDown('crouch')) this.tapSprint = false;
    // Eating or drawing a bow slows the player right down and stops any sprint.
    const using = this.eatingRequested;
    if (using) this.tapSprint = false;
    const sprinting = this.canSprint() && !using && (input.isDown('sprint') || this.tapSprint);
    // Never simulate into terrain that has not arrived yet.
    // In bed (or dead) the body stays where it is; riding, it sits on the mount and steers it.
    if (this.riding) {
      const mount = this.creatures.get(this.riding.id);
      if (mount) {
        body.x = mount.x;
        body.y = mount.y + this.riding.seat;
        body.z = mount.z;
      }
      body.vx = body.vy = body.vz = 0;
      if (input.consumePress('crouch', performance.now())) this.endpoint?.send({ t: 'dismount' });
      else this.endpoint?.send({ t: 'steer', forward, strafe, jump: input.isDown('jump'), yaw: body.yaw });
    } else if (this.sleeping || this.dead) {
      body.vx = body.vy = body.vz = 0;
    } else if (this.world.isLoaded(Math.floor(body.x), Math.floor(body.z))) {
      // A buffered press counts as a jump even if the key was released before this tick ran.
      const jump = input.consumePress('jump', performance.now()) || input.isDown('jump') || (this.settings.autoJump && this.stepAhead(forward, strafe));
      const wet = body.inWater, fell = body.fallDistance, falling = body.vy;
      stepPlayer(body, { forward, strafe, jump, sprint: sprinting, crouch: input.isDown('crouch'), using }, this.world, this.content.blocks, cfg, this.mode);
      this.keepInsideBorder();
      this.moveSounds(wet, fell, falling, sprinting);
    }
    this.curEye = eyeHeight(body, cfg);

    const flags = (sprinting ? MoveFlag.Sprint : 0) | (body.crouching ? MoveFlag.Crouch : 0) | (body.flying ? MoveFlag.Flying : 0);
    const stamp = `${body.x.toFixed(4)},${body.y.toFixed(4)},${body.z.toFixed(4)},${body.yaw.toFixed(3)},${body.pitch.toFixed(3)},${flags}`;
    if (stamp !== this.lastSent || ++this.ticksSinceSend >= 20) {
      this.lastSent = stamp;
      this.ticksSinceSend = 0;
      this.endpoint?.send({ t: 'move', seq: ++this.seq, ack: this.positionId, x: body.x, y: body.y, z: body.z, yaw: body.yaw, pitch: body.pitch, onGround: body.onGround, flags });
    }
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Sounds                                                                                    */
  /* ---------------------------------------------------------------------------------------- */

  /** A sound of the player's own work on a block. */
  private blockSound(what: 'dig' | 'break' | 'place', state: number): void {
    this.sounds.playHere(`${what}_${this.content.blocks.defOf(state).sound}`, 0.7);
  }

  private voice(c: ClientCreature, what: 'call' | 'hurt' | 'die'): void {
    if (hasVoice(c.def.id)) this.sounds.play(`${what}:${c.def.id}`, c.rx, c.ry + c.def.height * 0.8, c.rz);
    else if (c.name) this.sounds.play(what === 'die' ? 'death' : 'hurt', c.rx, c.ry + 1.5, c.rz);
  }

  /** The block a foot at this height stands on. */
  private ground(x: number, y: number, z: number): number {
    return this.world.getState(Math.floor(x), Math.floor(y - 0.05), Math.floor(z));
  }

  /** Walking into something one block high with room on top: time for a hop. */
  private stepAhead(forward: number, right: number): boolean {
    const b = this.body;
    const len = Math.hypot(forward, right);
    if (!b.onGround || b.flying || b.crouching || len < 0.4) return false;
    const { blocks, physics } = this.content;
    const dx = ((forward * Math.sin(b.yaw) + right * Math.cos(b.yaw)) / len) * 0.35;
    const dz = ((-forward * Math.cos(b.yaw) + right * Math.sin(b.yaw)) / len) * 0.35;
    const free = (x: number, y: number, z: number): boolean => isSpaceFree(this.world, blocks, bodyBox({ ...b, x: b.x + x, y: b.y + y, z: b.z + z }, physics));
    return !free(dx, physics.player.stepHeight + 0.01, dz) && free(0, 1.05, 0) && free(dx, 1.05, dz);
  }

  /** Footsteps, landings and splashes of the player's own body. */
  private moveSounds(wasWet: boolean, fell: number, vy: number, sprinting: boolean): void {
    const b = this.body;
    if (b.flying || this.mode === 'spectate') return;
    if (b.inWater && !wasWet && vy < -0.2) {
      this.sounds.playHere('splash', Math.min(1, -vy));
      this.puff(24, b.x, Math.floor(b.y) + 1, b.z, 0.35, 3, [170, 205, 245], 0.7, 0.06, 14);
    }
    this.stride += Math.hypot(b.x - this.prevX, b.z - this.prevZ);
    if (b.inWater) {
      if (this.stride > 1.4) {
        this.stride = 0;
        this.sounds.playHere('swim', 0.5);
      }
      return;
    }
    if (!b.onGround) return;
    if (fell > 1.2) {
      this.sounds.playHere('land', Math.min(1, fell / 6));
      this.chips(this.ground(b.x, b.y, b.z), Math.floor(b.x), Math.floor(b.y - 0.05), Math.floor(b.z), Math.min(20, Math.ceil(fell * 3)), 1);
    }
    // Running kicks up a little of what is underfoot.
    if (sprinting && Math.random() < 0.35) this.chips(this.ground(b.x, b.y, b.z), Math.floor(b.x), Math.floor(b.y - 0.05), Math.floor(b.z), 1, 1);
    // Crouching is silent.
    if (this.stride < (sprinting ? 2.1 : 1.7) || b.crouching) return;
    this.stride = 0;
    this.sounds.playHere(`step_${this.content.blocks.defOf(this.ground(b.x, b.y, b.z)).sound}`, 0.6);
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Particles                                                                                 */
  /* ---------------------------------------------------------------------------------------- */

  private puff(count: number, x: number, y: number, z: number, spread: number, speed: number, rgb: readonly number[], life: number, size: number, gravity: number, glow = false): void {
    this.particles.burst(count, { x, y, z, spread, speed }, { life, size, layer: this.layerOf.get('particle_dot')!, rgb, gravity, glow });
  }

  /** Bits of a block: from all of it, or off one face. */
  private chips(state: number, x: number, y: number, z: number, count: number, face?: number): void {
    const { blocks } = this.content;
    if (state === blocks.airState || blocks.fluid[state] === 1) return;
    const cube = blocks.cubeModel(state);
    // A grass block crumbles into dirt.
    const side = cube?.tints[2] === TintType.GrassMasked ? 0 : 2;
    const layer = cube ? cube.layers[side]! : (blocks.iconLayers[state] ?? blocks.quadModel(state)?.[0]?.layer);
    if (layer === undefined) return;
    const look = { life: 0.8, size: 0.06, layer, rgb: tintRgb(cube ? cube.tints[side]! : 0), gravity: 16, chip: true };
    if (face === undefined) return this.particles.burst(count, { x: x + 0.5, y: y + 0.5, z: z + 0.5, spread: 0.4, speed: 1.8 }, look);
    const n = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]][face]!;
    for (let i = 0; i < count; i++) {
      const at = [x, y, z].map((v, a) => v + 0.5 + (n[a] !== 0 ? n[a]! * 0.56 : Math.random() - 0.5));
      this.particles.burst(1, { x: at[0]!, y: at[1]!, z: at[2]!, spread: 0, speed: 1.2 }, look);
    }
  }

  /** Flames, smoke, drips of light and splashing rain from a random sample of the blocks around. */
  private emit(dt: number, camX: number, camY: number, camZ: number): void {
    if (this.particles.budget <= 0) return;
    const { blocks } = this.content;
    const R = 12;
    const tries = Math.min(500, Math.round(dt * 9000));
    for (let i = 0; i < tries; i++) {
      const x = Math.floor(camX + (Math.random() * 2 - 1) * R), y = Math.floor(camY + (Math.random() * 2 - 1) * 8), z = Math.floor(camZ + (Math.random() * 2 - 1) * R);
      const state = this.world.getState(x, y, z);
      if (blocks.emission[state] === 0) continue;
      const id = blocks.defOf(state).id;
      const px = x + 0.5, pz = z + 0.5;
      if (id === 'lw:torch') {
        // On a wall the flame hangs between the wall and the middle of the block.
        const [ax, az] = FACING_STEP[blocks.getProperty(state, 'attach') ?? 'down'] ?? [0, 0];
        const fx = px + ax * 0.2, fz = pz + az * 0.2, fy = ax || az ? 0.09 : 0;
        this.puff(1, fx, y + fy + 0.72, fz, 0.02, 0.15, [255, 190, 70], 0.5, 0.05, -1, true);
        this.puff(1, fx, y + fy + 0.8, fz, 0.03, 0.2, [70, 68, 66], 1.1, 0.04, -0.8);
      } else if (id === 'lw:fire') this.puff(2, px, y + 0.7, pz, 0.4, 0.4, [80, 76, 72], 1.4, 0.1, -1.5);
      else if (blocks.defOf(state).modelType === 'machine') this.puff(1, px, y + 1.05, pz, 0.2, 0.2, [110, 108, 105], 1.3, 0.07, -0.9);
      else if (id === 'lw:magma' && this.world.getState(x, y + 1, z) === blocks.airState) this.puff(1, px, y + 1, pz, 0.4, 2.2, [255, 130, 30], 0.9, 0.06, 7, true);
      else if (id === 'lw:rift') this.puff(1, px, y + 0.5, pz, 0.45, 0.6, [180, 90, 255], 1.2, 0.05, 0, true);
      else if (id === 'lw:rune_table') this.puff(1, px, y + 1.1, pz, 0.35, 0.3, [130, 200, 255], 1.4, 0.035, -0.4, true);
    }
    if (this.rainLevel < 0.1) return;
    for (let i = 0; i < Math.round(dt * 260 * this.rainLevel); i++) {
      const x = camX + (Math.random() * 2 - 1) * 9, z = camZ + (Math.random() * 2 - 1) * 9;
      const chunk = this.world.getChunk(Math.floor(x / 16), Math.floor(z / 16));
      if (!chunk || this.content.biomes.get(chunk.biomes[((Math.floor(z) & 15) << 4) | (Math.floor(x) & 15)]!).precipitation !== 'rain') continue;
      const y = this.world.getHeight(Math.floor(x), Math.floor(z)) + 1;
      if (Math.abs(y - camY) < 10) this.puff(1, x, y + 0.05, z, 0.02, 0.9, [160, 190, 235], 0.3, 0.03, 9);
    }
  }

  /** Soft round shadows on the ground under creatures and things. */
  private buildBlobs(om: DynamicMeshBuilder, camX: number, camZ: number): void {
    const layer = this.layerOf.get('shadow_blob')!;
    const { blocks } = this.content;
    const blob = (x: number, y: number, z: number, r: number): void => {
      if (Math.abs(x - camX) > 40 || Math.abs(z - camZ) > 40) return;
      for (let gy = Math.floor(y + 0.05); gy > y - 4; gy--) {
        const state = this.world.getState(Math.floor(x), gy - 1, Math.floor(z));
        if (blocks.solid[state] !== 1) continue;
        const boxes = blocks.collisionBoxes(state);
        let top = 0;
        for (let i = 0; i < boxes.length; i += 6) top = Math.max(top, boxes[i + 4]!);
        const at = gy - 1 + top + 0.01;
        // Smaller the higher its owner is.
        const s = r * Math.max(0, 1 - (y - at) / 4);
        if (s > 0.05) om.quad([x - s, at, z + s, x + s, at, z + s, x + s, at, z - s, x - s, at, z - s], [0, 1, 1, 1, 1, 0, 0, 0], layer, 15, 15, 1, [255, 255, 255]);
        return;
      }
    };
    for (const c of this.creatures.values()) if (c.dyingAt === null) blob(c.rx, c.ry, c.rz, c.def.width * (c.baby ? 0.4 : 0.75));
    if (this.view !== 'eyes' && this.mode !== 'spectate') blob(this.me.rx, this.me.ry, this.me.rz, 0.45);
    for (const e of this.entities.values()) blob(e.x, e.y, e.z, 0.18);
  }

  /** The held item or the bare arm, unless something else is being shown. */
  private buildHandMesh(now: number, camX: number, camY: number, camZ: number): void {
    const m = this.handMesh;
    resetHand(m);
    if (this.view !== 'eyes' || this.handHidden || this.dead || this.sleeping || this.mode === 'spectate' || this.eatingItem()) return;
    const item = this.heldStack()?.item ?? null;
    if (item !== this.handItem) {
      this.handItem = item;
      this.handSince = now;
    }
    const still = this.settings.reducedMotion;
    const swing = clamp((now - this.me.attackAt) / 260, 0, 1);
    const sway = still ? 0 : this.me.walk;
    const drawn = this.drawingSince !== null ? 0.12 : 0;
    const around = this.world.getLight(Math.floor(camX), Math.floor(camY), Math.floor(camZ));
    const light = (around & 0xf0) | Math.max(around & 15, Math.round(this.heldLight() * 15));
    // A raised shield comes up toward the middle.
    const raised = this.shieldUp ? 0.22 : 0;
    const offhand = this.inventory[PLAYER_OFFHAND]?.item ?? null;
    const bob = Math.sin(this.me.walkPhase) * 0.02 * sway, dip = -Math.abs(Math.cos(this.me.walkPhase)) * 0.025 * sway;
    if (offhand) buildHand(m, this.content.blocks, this.content.items, this.layerOf, { item: offhand, swing: 0, lowered: 0, swayX: bob + (this.usingOff ? raised : 0), swayY: dip + (this.usingOff ? raised : 0), left: true, skin: this.settings.skin }, light);
    buildHand(m, this.content.blocks, this.content.items, this.layerOf, { item, swing: swing < 1 ? swing : 0, lowered: still ? 0 : 1 - clamp((now - this.handSince) / 180, 0, 1), swayX: bob - drawn - (this.usingOff ? 0 : raised), swayY: dip + drawn + (this.usingOff ? 0 : raised), skin: this.settings.skin }, light);
  }

  private nextAmbientAt = 0;
  private ambienceAt = 0;

  /** Background sounds and music for where the player is. */
  private updateAmbience(now: number, x: number, y: number, z: number, submerged: boolean): void {
    this.sounds.listen(x, y, z, this.body.yaw, submerged);
    if (now < this.ambienceAt) return;
    this.ambienceAt = now + 250;
    const day = dayFraction(this.dayTime, this.dayLength);
    const a = ambienceFor({ dimension: this.dim.id, sky: this.world.getLight(Math.floor(x), Math.floor(y), Math.floor(z)) >> 4, day, rain: this.rainLevel, y, submerged, boss: now < this.bossUntil });
    this.sounds.setLoops(a.loops);
    this.sounds.updateMusic(a.mood);
    if (now < this.nextAmbientAt) return;
    if (this.nextAmbientAt > 0 && a.now.length > 0) this.sounds.playHere(a.now[Math.floor(Math.random() * a.now.length)]!, 0.4 + Math.random() * 0.6, 'ambience', Math.random() * 2 - 1);
    this.nextAmbientAt = now + a.every * 1000 * (0.4 + Math.random() * 1.2);
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Interaction                                                                               */
  /* ---------------------------------------------------------------------------------------- */

  private interact(now: number, eyeX: number, eyeY: number, eyeZ: number): void {
    const { blocks, items } = this.content;
    const look = lookVector(this.body.yaw, this.body.pitch);
    const reach = this.mode === 'build' ? this.content.physics.player.creativeReach : this.content.physics.player.reach;
    this.target = this.mode === 'spectate' ? null : raycastBlocks(this.world, blocks, eyeX, eyeY, eyeZ, look.x, look.y, look.z, reach);
    // A creature closer than the targeted block takes precedence (melee reach is shorter).
    this.targetCreature = null;
    if (this.mode !== 'spectate') {
      const melee = this.mode === 'build' ? reach : MELEE_REACH;
      let best = Math.min(melee, this.target ? this.target.distance : Infinity);
      for (const c of this.creatures.values()) {
        if (c.dyingAt !== null) continue;
        if (this.riding && c.id === this.riding.id) continue;
        const k = c.baby ? 0.55 : 1;
        const t = rayHitsBox(eyeX, eyeY, eyeZ, look.x, look.y, look.z, c.rx, c.ry, c.rz, c.def.width * k, c.def.height * k, melee);
        if (t < best) {
          best = t;
          this.targetCreature = c;
        }
      }
    }
    const input = this.input;

    for (let i = 0; i < 9; i++) if (input.consumePress(`hotbar_${i + 1}` as 'hotbar_1', now)) this.selectSlot(i);
    const wheel = input.takeWheel() + (input.consumePress('hotbar_next', now) ? 1 : 0) - (input.consumePress('hotbar_prev', now) ? 1 : 0);
    if (wheel !== 0) this.selectSlot((((this.selectedSlot + wheel) % 9) + 9) % 9);
    if (input.consumePress('swap_hands', now) && this.mode !== 'spectate') this.swapHands();
    if (input.consumePress('drop', now) && this.mode !== 'spectate') this.endpoint?.send({ t: 'dropHeld', all: input.isDown('sprint') });

    const attackPressed = input.consumePress('attack', now);
    const usePressed = input.consumePress('use', now);
    const pickPressed = input.consumePress('pick_block', now);
    const hit = this.target;
    if (this.mode === 'spectate' || this.dead) return;
    // Behind a raised shield there is no swinging.
    if (attackPressed && this.shieldUp) return;
    if (attackPressed) this.me.attackAt = now;
    if (attackPressed && this.targetCreature) {
      this.endpoint?.send({ t: 'attack', id: this.targetCreature.id });
      return;
    }
    if (usePressed && this.targetCreature && !this.targetCreature.name) {
      this.endpoint?.send({ t: 'interact', id: this.targetCreature.id });
      return;
    }
    // Rafts and fishing poles act on a single click.
    const { stack: held, off } = this.inUse();
    const hand = off ? { off } : {};
    const heldDef = items.get(held?.item ?? '');
    const heldTags = heldDef?.tags;
    // Hoes and compost act on the block looked at.
    const heldTool = heldDef?.tool;
    if (usePressed && hit && ((heldTool && heldTool.type === 'hoe') || heldTags?.has('fertilizer') || heldTags?.has('igniter'))) {
      this.endpoint?.send({ t: 'use', x: hit.x, y: hit.y, z: hit.z, ...hand });
      return;
    }
    if (usePressed && !off && heldTags?.has('book') && !(hit && (blocks.defOf(hit.state).interaction || blocks.defOf(hit.state).blockEntity) && !input.isDown('crouch'))) {
      const book = held!.data?.book;
      this.callbacks.onOpenBook({ pages: book?.pages ?? [''], title: book?.title, author: book?.author, editable: held!.item === 'lw:notebook' });
      return;
    }
    const pointingAtWindow = hit !== null && (() => {
      const d = blocks.defOf(hit.state);
      return (d.interaction !== '' || d.blockEntity !== '') && !input.isDown('crouch');
    })();
    if (usePressed && heldTags && !pointingAtWindow && ['fishing_pole', 'vehicle', 'bucket', 'bucket_full', 'flask'].some((x) => heldTags.has(x))) {
      this.endpoint?.send({ t: 'useItem', state: 'start', ...hand });
      return;
    }
    // Eating: hold the use button with food in hand (unless pointing at a block with a window).
    const heldFood = heldDef?.food;
    const heldBow = !!heldTags?.has('bow');
    const heldShield = !!heldTags?.has('shield');
    const hasArrows = this.mode === 'build' || this.inventory.some((st) => st && items.get(st.item)?.tags.has('arrow'));
    const wantEat = ((!!heldFood && isMortal(this.mode)) || (heldBow && hasArrows) || heldShield) && input.isDown('use') && !pointingAtWindow;
    if (wantEat && !this.eatingRequested && (usePressed || input.isDown('use'))) {
      this.eatingRequested = true;
      this.drawingSince = heldBow ? now : null;
      this.shieldUp = heldShield;
      this.usingOff = off;
      this.endpoint?.send({ t: 'useItem', state: 'start', ...hand });
    } else if (!wantEat && this.eatingRequested) {
      this.eatingRequested = false;
      this.drawingSince = null;
      this.shieldUp = false;
      this.endpoint?.send({ t: 'useItem', state: 'stop', ...(this.usingOff ? { off: true } : {}) });
    }
    if (wantEat) return;
    // Using a held piece of armor puts it on (swapping with whatever was worn), unless the target
    // is a block with its own window.
    if (usePressed && heldDef?.armor) {
      const targetDef = hit ? blocks.defOf(hit.state) : null;
      if (!targetDef || !(targetDef.interaction || targetDef.blockEntity) || input.isDown('crouch')) {
        this.endpoint?.send({ t: 'useItem', state: 'start', ...hand });
        return;
      }
    }
    if (!hit) return;

    if (pickPressed) {
      const def = blocks.defOf(hit.state);
      if (items.get(def.id)) {
        if (this.mode === 'build') this.endpoint?.send({ t: 'creativeSet', slot: this.selectedSlot, item: def.id });
        else {
          const slot = this.inventory.findIndex((s, i) => i < 9 && s?.item === def.id);
          if (slot >= 0) this.selectSlot(slot);
        }
      }
    }

    // Survival digging is handled per tick (it takes time); build mode breaks on click.
    if (this.mode === 'build') {
      const wantBreak = attackPressed || (input.isDown('attack') && now >= this.nextEditAt);
      if (wantBreak) {
        this.nextEditAt = now + EDIT_REPEAT_MS;
        // Predict, then ask. If the server disagrees it sends the true state back.
        this.blockSound('break', hit.state);
        this.chips(hit.state, hit.x, hit.y, hit.z, 24);
        this.world.setState(hit.x, hit.y, hit.z, blocks.airState);
        this.endpoint?.send({ t: 'break', x: hit.x, y: hit.y, z: hit.z });
        return;
      }
    }

    const wantUse = usePressed || (input.isDown('use') && now >= this.nextEditAt);
    if (!wantUse) return;
    this.nextEditAt = now + EDIT_REPEAT_MS;
    // Blocks with a window open it, unless crouching (which lets you place against them).
    const targetDef = blocks.defOf(hit.state);
    if ((targetDef.interaction || targetDef.blockEntity) && !input.isDown('crouch')) {
      if (usePressed) this.endpoint?.send({ t: 'use', x: hit.x, y: hit.y, z: hit.z, ...hand });
      return;
    }
    const def = blocks.defs.get(heldDef?.block ?? '');
    if (!def) return;
    const hitY = clamp(hit.hitY - hit.y, 0, 1);
    // Beds and doors cover two cells chosen by the server; ask without predicting.
    if (def.modelType === 'bed' || def.modelType === 'door') {
      this.endpoint?.send({ t: 'place', x: hit.x, y: hit.y, z: hit.z, face: hit.face, hitY, block: def.id, ...hand });
      return;
    }
    if (this.mode === 'adventure') return;
    const result = resolvePlacement(blocks, this.world, { x: hit.x, y: hit.y, z: hit.z, face: hit.face, hitY, def, yaw: this.body.yaw, pitch: this.body.pitch });
    if (!result) return;
    if (blocks.solid[result.state] === 1) {
      const me = bodyBox(this.body, this.content.physics);
      const boxes = blocks.collisionBoxes(result.state);
      for (let i = 0; i < boxes.length; i += 6) {
        if (me.intersectsBox(result.x + boxes[i]!, result.y + boxes[i + 1]!, result.z + boxes[i + 2]!, result.x + boxes[i + 3]!, result.y + boxes[i + 4]!, result.z + boxes[i + 5]!)) return;
      }
    }
    this.world.setState(result.x, result.y, result.z, result.state);
    this.blockSound('place', result.state);
    this.me.attackAt = now;
    this.endpoint?.send({ t: 'place', x: hit.x, y: hit.y, z: hit.z, face: hit.face, hitY, block: def.id, ...hand });
  }

  /** Survival digging, advanced once per simulation tick so its timing matches the server's. */
  private tickDigging(): void {
    const { blocks, items } = this.content;
    const hit = this.target;
    const holding = this.mode === 'survive' && this.isReady && this.input.isDown('attack') && hit !== null && this.targetCreature === null;
    if (!holding || !hit) {
      if (this.dig) {
        this.endpoint?.send({ t: 'dig', x: this.dig.x, y: this.dig.y, z: this.dig.z, action: 'abort' });
        this.dig = null;
      }
      return;
    }
    if (this.digCooldown > 0) {
      this.digCooldown--;
      return;
    }
    const state = this.world.getState(hit.x, hit.y, hit.z);
    if (!this.dig || this.dig.x !== hit.x || this.dig.y !== hit.y || this.dig.z !== hit.z || this.dig.state !== state) {
      if (this.dig) this.endpoint?.send({ t: 'dig', x: this.dig.x, y: this.dig.y, z: this.dig.z, action: 'abort' });
      this.dig = { x: hit.x, y: hit.y, z: hit.z, state, ticks: 0, needed: breakTicks(blocks, items, state, this.heldStack(), { submerged: this.body.eyesInWater, onGround: this.body.onGround, speedMultiplier: this.attributes.mining_speed ?? 1 }) };
      this.endpoint?.send({ t: 'dig', x: hit.x, y: hit.y, z: hit.z, action: 'start' });
    }
    const d = this.dig;
    if (this.digTicks++ % 4 === 0) {
      this.blockSound('dig', state);
      this.chips(state, hit.x, hit.y, hit.z, 2, hit.face);
      this.me.attackAt = performance.now();
    }
    if (!Number.isFinite(d.needed)) return;
    // Conditions can change mid-dig (jumping, entering water); re-evaluate each tick.
    d.needed = breakTicks(blocks, items, state, this.heldStack(), { submerged: this.body.eyesInWater, onGround: this.body.onGround, speedMultiplier: this.attributes.mining_speed ?? 1 });
    d.ticks++;
    if (d.ticks >= d.needed) {
      this.blockSound('break', state);
      this.chips(state, d.x, d.y, d.z, 24);
      this.world.setState(d.x, d.y, d.z, blocks.airState);
      this.endpoint?.send({ t: 'break', x: d.x, y: d.y, z: d.z });
      this.dig = null;
      // A short pause between blocks, as when digging by hand.
      this.digCooldown = d.needed === 0 ? 0 : 5;
    }
  }

  /** Breaking progress for the overlay: the block and a stage 0..9, or null. */
  digProgress(): { x: number; y: number; z: number; stage: number } | null {
    const d = this.dig;
    if (!d || !Number.isFinite(d.needed) || d.needed <= 0) return null;
    return { x: d.x, y: d.y, z: d.z, stage: Math.min(9, Math.floor((d.ticks / d.needed) * 10)) };
  }

  heldStack(): WireStack | null {
    return this.inventory[this.selectedSlot] ?? null;
  }

  /** The shield is raised, and whether the item in use is the one in the off hand. */
  private shieldUp = false;
  private usingOff = false;

  /** The item the use button works with: the main hand's, or the off hand's if the main one has no use. */
  private inUse(): { stack: WireStack | null; off: boolean } {
    const { items } = this.content;
    const main = this.heldStack();
    // Once started, a use stays with its hand.
    if (this.eatingRequested) return { stack: this.usingOff ? (this.inventory[PLAYER_OFFHAND] ?? null) : main, off: this.usingOff };
    const usable = (s: WireStack | null | undefined): boolean => {
      const d = s ? items.get(s.item) : undefined;
      if (!d) return false;
      if (d.food) return isMortal(this.mode) && (!this.vitals || canEat(this.vitals, d.food));
      return !!d.block || !!d.armor || d.tool?.type === 'hoe' || ['bow', 'shield', 'fertilizer', 'igniter', 'dye', 'book', 'fishing_pole', 'vehicle', 'bucket', 'bucket_full', 'flask'].some((x) => d.tags.has(x));
    };
    const second = this.inventory[PLAYER_OFFHAND] ?? null;
    return !usable(main) && usable(second) ? { stack: second, off: true } : { stack: main, off: false };
  }

  swapHands(): void {
    this.endpoint?.send({ t: 'swapHands' });
  }

  /** What the player wears and carries on the arm. */
  outfit(): Outfit {
    return { skin: this.settings.skin, armor: this.inventory.slice(PLAYER_ARMOR_START, PLAYER_ARMOR_START + 4).map((s) => s?.item ?? null), shield: this.holdsShield(this.inventory[PLAYER_OFFHAND]?.item) ? 'carried' : 'none' };
  }

  private holdsShield(item: string | null | undefined): boolean {
    return !!item && this.content.items.get(item)?.tags.has('shield') === true;
  }

  /** Light given off by what is in either hand, 0..1. */
  private heldLight(): number {
    const { blocks, items } = this.content;
    return Math.max(0, ...[this.heldStack(), this.inventory[PLAYER_OFFHAND]].map((s) => {
      const def = blocks.defs.get((s && items.get(s.item)?.block) || '');
      return def ? blocks.emission[def.defaultState]! / 15 : 0;
    }));
  }

  selectSlot(slot: number): void {
    if (slot === this.selectedSlot) return;
    this.selectedSlot = slot;
    this.endpoint?.send({ t: 'select', slot });
    this.callbacks.onInventoryChange();
  }

  /** Build mode: put any block or item into the selected hotbar slot. */
  setHotbarSlot(slot: number, itemId: string): void {
    this.endpoint?.send({ t: 'creativeSet', slot, item: itemId });
  }

  openInventory(): void {
    this.endpoint?.send({ t: 'openInventory' });
  }

  closeWindow(): void {
    if (this.window) this.endpoint?.send({ t: 'closeWindow', window: this.window.window });
  }

  /** Sends one inventory operation for the open window; the server answers with the new contents. */
  /** Physics with the player's movement attributes applied (speed, slowness, jump boost). */
  private physicsWithEffects(): PhysicsConfig {
    const speed = this.attributes.movement_speed ?? 1;
    const jump = this.attributes.jump_boost ?? 0;
    const gravity = this.dim.gravityScale * (this.attributes.gravity ?? 1);
    if (speed === 1 && jump === 0 && gravity === 1) return this.content.physics;
    const key = `${speed}|${jump}|${gravity}`;
    if (this.effectPhysicsKey !== key) {
      const base = this.content.physics;
      const m = base.movement;
      // A dimension's gravity scales how fast bodies fall (and the fastest they can).
      this.effectPhysics = { ...base, movement: { ...m, walkAcceleration: m.walkAcceleration * speed, jumpImpulse: m.jumpImpulse + jump, gravity: m.gravity * gravity, terminalVelocity: m.terminalVelocity * Math.sqrt(gravity) } };
      this.effectPhysicsKey = key;
    }
    return this.effectPhysics!;
  }

  /** Forgets one chunk and everything drawn from it. */
  private unloadChunk(cx: number, cz: number): void {
    this.world.removeChunk(cx, cz);
    for (const [k, d] of this.decor) if (Math.floor(d.x / 16) === cx && Math.floor(d.z / 16) === cz) this.decor.delete(k);
    this.decals.prune(this.decor);
    this.chests.removeChunk(cx, cz);
    this.scheduler.removeChunk(cx, cz);
  }

  /**
   * Off to another dimension: everything of the old one goes (terrain, creatures, items, signs),
   * and the new one loads behind the loading screen until the server places the player.
   */
  private travelTo(id: string, dayLength: number): void {
    const def = this.content.dimensions.get(id);
    if (!def) {
      log.error('The server sent an unknown dimension', { id });
      return;
    }
    for (const c of [...this.world.allChunks()]) this.unloadChunk(c.cx, c.cz);
    this.creatures.clear();
    this.entities.clear();
    this.particles.clear();
    this.projectiles.clear();
    this.decor.clear();
    this.decals.prune(this.decor);
    this.outlines = [];
    this.selected = [];
    this.dim = def;
    this.toPaint.clear();
    this.paintedFrom = '';
    this.dayLength = dayLength;
    this.border = null;
    this.spawned = false;
    this.stage = 'terrain';
    this.body.vx = this.body.vy = this.body.vz = 0;
    this.callbacks.onTravel?.(id);
  }

  /** Current dimension id. */
  get dimensionId(): string {
    return this.dim.id;
  }

  /** Keeps the body inside the world border (the server enforces it too; this avoids rubber-banding). */
  private keepInsideBorder(): void {
    const b = this.border;
    if (!b) return;
    const half = this.content.physics.player.width / 2;
    const r = b.radius - half;
    const body = this.body;
    if (body.x < b.x - r || body.x > b.x + r) {
      body.x = Math.max(b.x - r, Math.min(b.x + r, body.x));
      body.vx = 0;
    }
    if (body.z < b.z - r || body.z > b.z + r) {
      body.z = Math.max(b.z - r, Math.min(b.z + r, body.z));
      body.vz = 0;
    }
  }

  /** The explored map (set by the app once the world is open), and chunks waiting to be drawn on it. */
  map: WorldMap | null = null;
  private readonly toPaint = new Set<string>();
  private paintedFrom = '';

  /** Draws a waiting chunk or two on the map each frame. */
  private paintMap(): void {
    if (!this.map || !this.spawned) return;
    // Without a sky the map shows the floor around the player's height, so only what is near.
    const roofed = !this.dim.hasSkyLight;
    const px = Math.floor(this.body.x / 16);
    const pz = Math.floor(this.body.z / 16);
    const here = `${px},${pz},${Math.floor(this.body.y / 8)}`;
    if (roofed && here !== this.paintedFrom) {
      this.paintedFrom = here;
      for (let dz = -3; dz <= 3; dz++) for (let dx = -3; dx <= 3; dx++) this.toPaint.add(`${px + dx},${pz + dz}`);
    }
    let budget = 2;
    for (const key of this.toPaint) {
      this.toPaint.delete(key);
      const [cx, cz] = key.split(',').map(Number) as [number, number];
      if ((roofed && Math.max(Math.abs(cx - px), Math.abs(cz - pz)) > 3) || !this.world.hasChunk(cx, cz)) continue;
      this.map.paint(this.dim.id, this.world, cx, cz, roofed ? Math.floor(this.body.y) + 6 : undefined);
      if (--budget <= 0) break;
    }
  }

  /** Asks the server for the player's statistics (answered through onStats). */
  requestStats(): void {
    this.endpoint?.send({ t: 'requestStats' });
  }

  /** Gets out of bed. */
  leaveBed(): void {
    if (this.sleeping) this.endpoint?.send({ t: 'leaveBed' });
  }

  /** Boxes the server asked to outline (structure previews), with when they disappear. */
  /** The box selected with /edit, or empty. */
  private selected: number[] = [];
  private outlines: { box: number[]; until: number }[] = [];

  /** When the server last said this player took a bite (for the eating animation). */
  lastBiteAt = 0;

  /** The food this player is eating right now, or null. */
  eatingItem(): string | null {
    if (!this.eatingRequested || !this.vitals || this.vitals.eating <= 0 || !isMortal(this.mode)) return null;
    const held = this.inUse().stack;
    return held && this.content.items.get(held.item)?.food ? held.item : null;
  }

  /** Sprinting started by double-tapping forward. */
  private tapSprint = false;

  /** Survival players need some food in their stomach to sprint. */
  canSprint(): boolean {
    return !isMortal(this.mode) || !this.vitals || this.vitals.food > SURVIVAL.sprintMinFood;
  }

  /** Comes back to life after dying (the server picks the place). */
  respawn(): void {
    if (!this.dead) return;
    this.dead = false;
    this.me.dyingAt = null;
    this.endpoint?.send({ t: 'respawn' });
  }

  /** Recipe book: asks the server to fill the open window's grid with a recipe. */
  fillRecipe(recipe: string, all: boolean): void {
    if (!this.window) return;
    this.endpoint?.send({ t: 'fillRecipe', window: this.window.window, recipe, all });
  }

  windowOp(op: 'click' | 'shift' | 'swap' | 'drop' | 'collect' | 'dropCursor' | 'spread', slot: number, button = 0, hotbar = 0, all = false, slots?: number[]): void {
    if (!this.window) return;
    this.endpoint?.send(slots ? { t: 'windowOp', window: this.window.window, op, slot, button, hotbar, all, slots } : { t: 'windowOp', window: this.window.window, op, slot, button, hotbar, all });
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Frame                                                                                     */
  /* ---------------------------------------------------------------------------------------- */

  private updateLoadStage(): void {
    if (this.stage === 'ready' || this.stage === 'opening') return;
    const r = Math.min(SPAWN_READY_RADIUS, this.settings.renderDistance);
    const cx = Math.floor(this.body.x / 16);
    const cz = Math.floor(this.body.z / 16);
    let total = 0, loaded = 0, meshed = 0;
    for (let dz = -r; dz <= r; dz++) {
      for (let dx = -r; dx <= r; dx++) {
        total++;
        if (this.spawned && this.world.hasChunk(cx + dx, cz + dz)) {
          loaded++;
          if (this.scheduler.isChunkMeshed(cx + dx, cz + dz)) meshed++;
        }
      }
    }
    if (loaded < total) {
      this.stage = 'terrain';
      this.callbacks.onLoadProgress('terrain', loaded, total);
    } else if (meshed < total) {
      this.stage = 'meshing';
      this.callbacks.onLoadProgress('meshing', meshed, total);
    } else {
      // Only now is the world actually visible and safe to stand in.
      this.stage = 'ready';
      this.callbacks.onLoadProgress('ready', total, total);
    }
  }

  /** Keeps the player's own figure where the player is. */
  private moveSelf(x: number, y: number, z: number): void {
    const m = this.me;
    m.x = m.px = x;
    m.y = m.py = y;
    m.z = m.pz = z;
    m.yaw = m.pyaw = this.body.yaw;
    m.held = this.heldStack()?.item ?? null;
    m.offhand = this.inventory[PLAYER_OFFHAND]?.item ?? null;
    m.armor = this.outfit().armor as (string | null)[];
    m.skin = this.settings.skin;
    m.blocking = this.shieldUp;
    m.crouching = this.body.crouching;
    m.sleeping = this.sleeping !== null;
  }

  private readonly frame = (now: number): void => {
    if (!this.running) return;
    this.rafId = requestAnimationFrame(this.frame);
    const dt = Math.min(250, now - this.lastFrame);
    this.lastFrame = now;
    this.frameMsAvg += (dt - this.frameMsAvg) * 0.05;
    this.input.frameMs = dt;

    // Mouse look applies immediately; it is presentation of intent, the body turns with it.
    const look = this.input.takeLook();
    if (look.x !== 0 || look.y !== 0) {
      const s = 0.0023 * this.settings.sensitivity;
      this.lagX += look.x * s;
      this.lagY += look.y * s;
    }
    if (this.lagX !== 0 || this.lagY !== 0) {
      // At once, or a part of the way each frame for a gliding camera.
      const k = this.smoothCamera ? 1 - Math.exp(-dt / 260) : 1;
      const mx = this.lagX * k, my = this.lagY * k;
      this.lagX = Math.abs(this.lagX - mx) < 1e-4 ? 0 : this.lagX - mx;
      this.lagY = Math.abs(this.lagY - my) < 1e-4 ? 0 : this.lagY - my;
      this.body.yaw += mx;
      this.body.pitch = clamp(this.body.pitch + my * (this.settings.invertY ? 1 : -1), -Math.PI / 2 + 0.001, Math.PI / 2 - 0.001);
    }

    this.accumulator += dt;
    let steps = 0;
    while (this.accumulator >= this.tickMs && steps < 5) {
      this.timings.measure('simulation', () => this.tick());
      this.accumulator -= this.tickMs;
      steps++;
    }
    if (steps === 5) this.accumulator = 0;
    const alpha = this.accumulator / this.tickMs;

    const camXBase = lerp(this.prevX, this.body.x, alpha);
    const camZBase = lerp(this.prevZ, this.body.z, alpha);
    let camY = lerp(this.prevY, this.body.y, alpha) + lerp(this.prevEye, this.curEye, alpha);
    let ridingCam: { x: number; z: number } | null = null;
    if (this.riding) {
      const mount = this.creatures.get(this.riding.id);
      if (mount) {
        ridingCam = { x: mount.rx, z: mount.rz };
        camY = mount.ry + this.riding.seat + this.curEye;
      }
    }
    // A blast nearby shakes the view for a moment.
    const shake = now < this.shakeUntil ? this.shakePower * ((this.shakeUntil - now) / 450) : 0;
    let camX = (ridingCam ? ridingCam.x : camXBase) + (shake ? (Math.random() - 0.5) * shake : 0);
    let camZ = (ridingCam ? ridingCam.z : camZBase) + (shake ? (Math.random() - 0.5) * shake : 0);
    if (shake) camY += (Math.random() - 0.5) * shake;

    this.updateLoadStage();
    if (this.stage === 'ready') this.interact(now, camX, camY, camZ);
    // Reaching and digging go by the eyes; the camera may step back from them.
    this.moveSelf(camX, camY - lerp(this.prevEye, this.curEye, alpha), camZ);
    let camPitch = this.body.pitch;
    this.camYaw = this.body.yaw;
    if (this.view !== 'eyes') {
      if (this.view === 'front') {
        this.camYaw += Math.PI;
        camPitch = -camPitch;
      }
      const f = lookVector(this.camYaw, camPitch);
      // Back until something solid is in the way.
      let back = 0;
      while (back < 4 && this.content.blocks.solid[this.world.getState(Math.floor(camX - f.x * (back + 0.3)), Math.floor(camY - f.y * (back + 0.3)), Math.floor(camZ - f.z * (back + 0.3)))] !== 1) back += 0.1;
      camX -= f.x * back;
      camY -= f.y * back;
      camZ -= f.z * back;
    }
    this.timings.measure('meshing', () => this.scheduler.update(camX, camY, camZ));
    this.timings.measure('map', () => this.paintMap());
    this.callbacks.onView?.(this.body.yaw);

    // Sky follows the server clock, advanced smoothly between its updates.
    const elapsedTicks = this.timeFrozen ? 0 : clamp((now - this.dayTimeAt) / this.tickMs, 0, 40);
    const dayTime = this.dayTime + elapsedTicks;
    const bx = Math.floor(camX);
    const bz = Math.floor(camZ);
    const chunk = this.world.getChunk(Math.floor(bx / 16), Math.floor(bz / 16));
    if (chunk) {
      const biome = this.content.biomes.get(chunk.biomes[((bz & 15) << 4) | (bx & 15)]!);
      this.precipitation = biome.precipitation;
      const k = 1 - Math.exp(-dt / 900);
      for (let i = 0; i < 3; i++) {
        this.skyColor[i] = lerp(this.skyColor[i]!, biome.skyColor[i]! / 255, k);
        this.fogColor[i] = lerp(this.fogColor[i]!, biome.fogColor[i]! / 255, k);
      }
    }
    const sky =
      this.dim.sky.mode === 'fixed'
        ? computeFixedSky(this.dim.sky.light ?? 1, this.dim.sky.stars ?? 0, this.dim.sky.glow ?? 0, this.skyColor, this.fogColor)
        : computeSky(dayFraction(dayTime, this.dayLength), Math.floor(dayTime / this.dayLength), this.skyColor, this.fogColor);
    this.applyWeatherToSky(sky, now, dt);

    let submerged: { color: [number, number, number]; density: number } | null = null;
    const eyeState = this.world.getState(bx, Math.floor(camY), bz);
    // Inside a rift the world swims in violet.
    if (this.content.blocks.hasTag(eyeState, 'portal') || this.content.blocks.hasTag(this.world.getState(bx, Math.floor(camY - 1), bz), 'portal')) submerged = { color: [0.42, 0.16, 0.72], density: 9 };
    else if (this.content.blocks.fluid[eyeState] === 1 && chunk) {
      if (this.content.blocks.hasTag(eyeState, 'magma')) submerged = { color: [0.85, 0.3, 0.05], density: 3 };
      else {
        const w = this.content.biomes.get(chunk.biomes[((bz & 15) << 4) | (bx & 15)]!).waterColor;
        const l = 0.25 + 0.5 * sky.skyLight;
        submerged = { color: [(w[0] / 255) * l, (w[1] / 255) * l, (w[2] / 255) * l], density: 22 };
      }
    }

    this.updateAmbience(now, camX, camY, camZ, submerged !== null && this.content.blocks.fluid[eyeState] === 1);

    const hit = this.target;
    let selection: number[] | null = null;
    if (hit && this.stage === 'ready') {
      selection = [];
      const boxes = this.content.blocks.selectionBoxes(hit.state);
      for (let i = 0; i < boxes.length; i += 6) selection.push(hit.x + boxes[i]!, hit.y + boxes[i + 1]!, hit.z + boxes[i + 2]!, hit.x + boxes[i + 3]!, hit.y + boxes[i + 4]!, hit.z + boxes[i + 5]!);
    }
    // Outlines the server asked for (structure previews), until they expire.
    if (this.outlines.length > 0) {
      this.outlines = this.outlines.filter((o) => o.until > now);
      for (const o of this.outlines) (selection ??= []).push(...o.box);
    }
    if (this.selected.length > 0) (selection ??= []).push(...this.selected);
    // Nothing is drawn behind the loading screen: the time goes to building the world instead.
    if (this.stage !== 'ready') return;
    const sprinting = this.body.state === 1 && !this.settings.reducedMotion ? 4 : 0;
    this.timings.measure('moving things', () => this.buildDynamic(camX, camY, camZ, now));
    const blocks = this.content.blocks;
    const decals = this.decals.build(
      this.decor,
      camX,
      camY,
      camZ,
      (x, y, z) => {
        const st = this.world.getState(x, y, z);
        const type = blocks.defOf(st).modelType;
        return type === 'sign' || type === 'banner' ? { type, mount: blocks.getProperty(st, 'mount') ?? 'north' } : null;
      },
      (x, y, z) => {
        const l = this.world.getLight(x, y, z);
        return [(l >> 4) / 15, (l & 15) / 15];
      },
    );
    this.renderer.uploadDecals(this.decals.uploads);
    this.renderer.resize(this.settings.pixelRatio * Math.min(window.devicePixelRatio || 1, 2));
    this.renderStats = this.timings.measure('drawing', () => this.renderer.render({
      x: camX,
      y: camY,
      z: camZ,
      yaw: this.camYaw,
      pitch: camPitch,
      fovDegrees: this.settings.fov + sprinting,
      renderDistance: this.settings.renderDistance,
      time: now / 1000,
      sky,
      submerged,
      gamma: this.settings.gamma,
      reducedMotion: this.settings.reducedMotion,
      highContrast: this.settings.highContrast,
      shadows: this.settings.shadows === 'full',
      wet: this.wetness,
      heldLight: this.mode === 'spectate' ? 0 : this.heldLight(),
      rain: this.precipitation === 'none' ? 0 : this.rainLevel,
      fancyWater: this.settings.fancyWater,
      ambientOcclusion: this.settings.ambientOcclusion,
      clouds: this.settings.clouds && this.dim.sky.mode !== 'fixed' ? 0.42 + 0.33 * this.rainLevel : 0,
      hand: this.handMesh.quads > 0 ? { data: this.handMesh.data, quads: this.handMesh.quads, originX: HAND_ORIGIN, originY: HAND_ORIGIN, originZ: HAND_ORIGIN } : null,
      selection,
      border: this.border,
      entities: this.entityMesh.quads > 0 ? this.dynamicOf(this.entityMesh) : null,
      overlay: this.overlayMesh.quads > 0 ? this.dynamicOf(this.overlayMesh) : null,
      decals,
    }));
    this.callbacks.onFrame?.(dt);
    this.drawCircuitOverlay(camX, camY, camZ);
    this.drawNames(camX, camY, camZ);
  };

  private dynamicOf(m: DynamicMeshBuilder): { data: ArrayBuffer; quads: number; originX: number; originY: number; originZ: number } {
    return { data: m.data, quads: m.quads, originX: m.originX, originY: m.originY, originZ: m.originZ };
  }

  /** 0 clear .. 1 raining, eased so weather rolls in and out over a few seconds. */
  rainLevel = 0;
  private thunderLevel = 0;
  /** What falls from the sky where the camera is. */
  private precipitation: 'none' | 'rain' | 'snow' = 'none';
  /** 0 dry .. 1 soaked ground. It takes longer to dry than to get wet. */
  private wetness = 0;
  private nextFlashAt = 0;
  private flashUntil = 0;

  /** Grey, darker skies in rain; darker still and with lightning flashes in a thunderstorm. */
  private applyWeatherToSky(sky: ReturnType<typeof computeSky>, now: number, dt: number): void {
    const k = 1 - Math.exp(-dt / 2500);
    this.rainLevel += ((this.weather === 'clear' ? 0 : 1) - this.rainLevel) * k;
    this.thunderLevel += ((this.weather === 'thunder' ? 1 : 0) - this.thunderLevel) * k;
    const r = this.rainLevel;
    const soak = this.precipitation === 'rain' ? r : 0;
    this.wetness += (soak - this.wetness) * (1 - Math.exp(-dt / (soak > this.wetness ? 4000 : 15000)));
    if (r < 0.001) return;
    const dim = 1 - 0.3 * r - 0.25 * this.thunderLevel;
    sky.skyLight *= dim;
    sky.stars *= 1 - r;
    const grey = (c: Rgb): void => {
      const l = (c[0] * 0.3 + c[1] * 0.59 + c[2] * 0.11) * 0.75;
      for (let i = 0; i < 3; i++) c[i] = lerp(c[i]!, l, r * 0.8) * (0.55 + 0.45 * dim);
    };
    grey(sky.zenith);
    grey(sky.horizon);
    grey(sky.fog);
    // Lightning: a brief flash every few seconds during a thunderstorm.
    if (this.thunderLevel > 0.5) {
      if (now >= this.nextFlashAt) {
        this.flashUntil = now + 140;
        this.nextFlashAt = now + 4000 + Math.random() * 14000;
        // The sound of it arrives later.
        setTimeout(() => this.running && this.sounds.playHere('thunder', 0.5 + Math.random() * 0.5, 'ambience', Math.random() * 1.4 - 0.7), 500 + Math.random() * 2000);
      }
      if (now < this.flashUntil && !this.settings.reducedFlashes) {
        const f = this.settings.reducedMotion ? 0.25 : 0.7;
        sky.skyLight = lerp(sky.skyLight, 1, f);
        for (const c of [sky.zenith, sky.horizon, sky.fog]) for (let i = 0; i < 3; i++) c[i] = lerp(c[i]!, 0.9, f);
      }
    } else this.nextFlashAt = now + 3000;
  }

  /** Creatures: positions blended between server updates, walk cycle from actual movement. */
  private buildCreatures(em: DynamicMeshBuilder, camX: number, camY: number, camZ: number, now: number, dt: number): void {
    const time = this.settings.reducedMotion ? 0 : now / 1000;
    for (const c of [...this.creatures.values(), this.me]) {
      const self = c === this.me;
      if (c.dyingAt !== null && now - c.dyingAt > DEATH_MS) {
        this.creatures.delete(c.id);
        continue;
      }
      // `now` is when the frame began, which can be before the latest update arrived: never go below 0.
      // Over a network updates arrive unevenly; blending over two ticks hides that.
      const k = clamp((now - c.updatedAt) / (this.remote ? this.tickMs * 2 : this.tickMs), 0, 1);
      const x = c.px + (c.x - c.px) * k;
      const y = c.py + (c.y - c.py) * k;
      const z = c.pz + (c.z - c.pz) * k;
      let dyaw = c.yaw - c.pyaw;
      while (dyaw > Math.PI) dyaw -= Math.PI * 2;
      while (dyaw < -Math.PI) dyaw += Math.PI * 2;
      const yaw = c.pyaw + dyaw * k;
      const moved = Math.hypot(x - c.rx, z - c.rz);
      const speed = dt > 0 ? moved / dt : 0;
      c.walk += (Math.min(1, speed / 2.5) - c.walk) * Math.min(1, dt * 10);
      c.walkPhase += moved * 4.5;
      c.stride = (c.stride ?? 0) + moved;
      if (!self && c.stride > 1.7) {
        c.stride = 0;
        if (c.dyingAt === null && !c.crouching && c.def.category !== 'vehicle') this.sounds.play(`step_${this.content.blocks.defOf(this.ground(x, y, z)).sound}`, x, y, z);
      }
      if (c.dyingAt === null && !c.sleeping && !c.name && Math.random() < dt / 14) this.voice(c, 'call');
      const airborne = Math.abs(y - c.ry) > 0.004 && dt > 0;
      c.rx = x;
      c.ry = y;
      c.rz = z;
      if (Math.abs(x - camX) > 100 || Math.abs(z - camZ) > 100) continue;
      if (self && (this.view === 'eyes' || this.mode === 'spectate')) continue;
      const light = this.world.getLight(Math.floor(x), Math.floor(y + c.def.height * 0.5), Math.floor(z));
      const dying = c.dyingAt === null ? 0 : clamp((now - c.dyingAt) / (DEATH_MS * 0.6), 0, 1);
      const swing = now - c.attackAt < 350 ? Math.sin(((now - c.attackAt) / 350) * Math.PI) : 0;
      // Bosses and their crystals glow: they must stand out against a night sky.
      const block = c.def.boss || c.def.stationary ? 15 : light & 15;
      addCreature(em, c.def, this.layerOf, { x, y, z, yaw, walkPhase: c.walkPhase, walk: this.settings.reducedMotion ? 0 : c.walk, time, hurt: now - c.hurtAt < 300, dying, airborne, swing, scale: c.baby ? 0.55 : 1, love: now - c.loveAt < 1200, lying: c.sleeping === true, ...(self || c.name ? { outfit: { skin: c.skin ?? DEFAULT_SKIN, armor: c.armor ?? [], shield: c.blocking ? 'raised' : this.holdsShield(c.offhand) ? 'carried' : 'none' } } : {}) }, light >> 4, block);
      if (!c.sleeping && dying === 0) addHeld(em, { blocks: this.content.blocks, items: this.content.items, layerOf: this.layerOf }, c.held ?? null, c.offhand ?? null, x, y, z, yaw, swing, cameraBasis(this.camYaw, 0).right, light >> 4, block);
    }
    // Projectiles: a thin shaft pointing along its flight.
    for (const pr of this.projectiles.values()) {
      const t = clamp((now - pr.at) / this.tickMs, 0, 2);
      const x = pr.x + pr.vx * t;
      const y = pr.y + pr.vy * t;
      const z = pr.z + pr.vz * t;
      const light = this.world.getLight(Math.floor(x), Math.floor(y), Math.floor(z));
      if (pr.kind === 'keg' || pr.kind === 'keg_flash') {
        const kegState = this.content.blocks.stateOf('lw:blast_keg');
        const cube = this.content.blocks.cubeModel(kegState);
        if (!cube) continue;
        // The fuse makes it flash bright.
        const flash = pr.kind === 'keg_flash';
        addBox(em, pr.x, pr.y, pr.z, 0.49, 0.98, 0, cube.layers, cube.tints, flash ? 15 : light >> 4, flash ? 15 : light & 15);
        continue;
      }
      if (pr.kind === 'bobber' || pr.kind === 'bobber_bite') {
        const bl = this.layerOf.get('projectile_bobber');
        const line = this.layerOf.get('item_silk');
        if (bl === undefined || line === undefined) continue;
        // A bite pulls the float under for a moment.
        const by = pr.kind === 'bobber_bite' ? y - 0.18 : y + Math.sin(now / 400) * 0.02;
        addBobber(em, pr.x, by, pr.z, bl, light >> 4, light & 15);
        const look = cameraBasis(this.camYaw, 0).right;
        addLine(em, camX + look[0]! * 0.35, camY - 0.45, camZ + look[2]! * 0.35, pr.x, by + 0.12, pr.z, line, light >> 4, light & 15);
        continue;
      }
      const layer = this.layerOf.get(pr.kind === 'arrow' ? 'projectile_arrow' : 'projectile_thorn');
      if (layer === undefined) continue;
      addProjectile(em, x, y, z, pr.vx, pr.vy, pr.vz, layer, light >> 4, light & 15);
    }
  }

  /** Rain or snow streaks in the columns around the camera that are open to the sky. */
  private buildWeather(om: DynamicMeshBuilder, camX: number, camY: number, camZ: number, now: number): void {
    const level = this.rainLevel;
    if (level < 0.02) return;
    const rainLayer = this.layerOf.get('weather_rain');
    const snowLayer = this.layerOf.get('weather_snow');
    if (rainLayer === undefined || snowLayer === undefined) return;
    const right = cameraBasis(this.camYaw, 0).right;
    const time = now / 1000;
    const R = 13;
    // The wind leans the rain; both ends of a streak sit on its slanted path.
    const lean = 0.1 + 0.12 * this.thunderLevel;
    const cx = Math.floor(camX);
    const cz = Math.floor(camZ);
    for (let dz = -R; dz <= R; dz++) {
      for (let dx = -R; dx <= R; dx++) {
        // Nothing right in the face of the camera, where a streak would fill the view.
        if (dx * dx + dz * dz > R * R || dx * dx + dz * dz < 2) continue;
        const x = cx + dx;
        const z = cz + dz;
        // A stable per-column hash: which columns have a streak, and its phase.
        const h = (Math.imul(x, 73856093) ^ Math.imul(z, 19349663)) >>> 0;
        if ((h & 1023) / 1024 > level * (this.thunderLevel > 0.5 ? 1 : 0.8)) continue;
        const chunk = this.world.getChunk(Math.floor(x / 16), Math.floor(z / 16));
        if (!chunk) continue;
        const biome = this.content.biomes.get(chunk.biomes[((z & 15) << 4) | (x & 15)]!);
        if (biome.precipitation === 'none') continue;
        const ground = this.world.getHeight(x, z) + 1;
        const top = Math.floor(camY) + 10;
        const bottom = Math.max(ground, Math.floor(camY) - 8);
        if (bottom >= top) continue;
        const snow = biome.precipitation === 'snow';
        // Drops fall at slightly different speeds, so the curtain never looks like one sheet.
        const speed = snow ? 0.6 : 5 + ((h >>> 5) & 7) * 0.25;
        const phase = ((h >>> 10) & 1023) / 1024;
        const v0 = (((phase - time * speed) % 1) + 1) % 1;
        const height = (top - bottom) / (snow ? 1 : 2);
        const px = x + 0.5 + (((h >>> 20) & 15) / 16 - 0.5) * 0.6;
        const pz = z + 0.5 + (((h >>> 24) & 15) / 16 - 0.5) * 0.6;
        // A narrow quad, so the streaks in the texture are thin lines rather than bars.
        const w = snow ? 0.3 : 0.25;
        const slant = snow ? 0 : (top - bottom) * lean;
        const rx = right[0]! * w;
        const rz = right[2]! * w;
        const light = this.world.getLight(x, Math.max(bottom, Math.floor(camY)), z);
        // Rain takes the colour of the sky behind it.
        om.quad(
          [px - rx, bottom, pz - rz, px + rx, bottom, pz + rz, px + rx + slant, top, pz + rz, px - rx + slant, top, pz - rz],
          [0, v0 + height, 1, v0 + height, 1, v0, 0, v0],
          snow ? snowLayer : rainLayer,
          light >> 4,
          light & 15,
          1,
          snow ? [255, 255, 255] : [235, 242, 250],
        );
      }
    }
    // Rings where drops land. Each lives a moment; its place comes from its number and its turn.
    const ring = this.layerOf.get('weather_splash');
    if (ring === undefined || this.precipitation !== 'rain') return;
    const { blocks } = this.content;
    for (let i = 0; i < 90 * level; i++) {
      const t = time * 2.4 + i * 0.37;
      const h = Math.imul(Math.floor(t) * 97 + i, 2654435761) >>> 0;
      const x = camX + ((h & 1023) / 1023 - 0.5) * 18, z = camZ + (((h >>> 10) & 1023) / 1023 - 0.5) * 18;
      const bx = Math.floor(x), bz = Math.floor(z);
      const by = this.world.getHeight(bx, bz);
      const state = this.world.getState(bx, by, bz);
      const water = blocks.fluid[state] === 1;
      if (Math.abs(by - camY) > 12 || (!water && blocks.opaque[state] !== 1)) continue;
      const y = by + (water ? 0.9 : 1.01), s = (0.05 + 0.16 * (t % 1)) * (water ? 1.5 : 1);
      const light = this.world.getLight(bx, by + 1, bz);
      om.quad([x - s, y, z + s, x + s, y, z + s, x + s, y, z - s, x - s, y, z - s], [0, 1, 1, 1, 1, 0, 0, 0], ring, light >> 4, light & 15, 1, [205, 220, 240]);
    }
  }

  /** Rebuilds per-frame geometry: dropped items (interpolated between server updates) and cracks. */
  private buildDynamic(camX: number, camY: number, camZ: number, now: number): void {
    const { blocks, items } = this.content;
    const em = this.entityMesh;
    em.reset(camX, camY, camZ);
    const right = cameraBasis(this.camYaw, 0).right;
    const time = this.settings.reducedMotion ? 0 : now / 1000;
    for (const [id, e] of this.entities) {
      // Server positions arrive each tick; blend from the previous one over one tick.
      const k = clamp((now - e.updatedAt) / this.tickMs, 0, 1);
      const x = e.px + (e.x - e.px) * k;
      const y = e.py + (e.y - e.py) * k;
      const z = e.pz + (e.z - e.pz) * k;
      if (Math.abs(x - camX) > 100 || Math.abs(z - camZ) > 100) continue;
      const light = this.world.getLight(Math.floor(x), Math.floor(y + 0.2), Math.floor(z));
      addItemEntity(em, blocks, items, this.layerOf, e.item, e.count, x, y, z, time, id % 97, right, light >> 4, light & 15);
    }
    const dt = this.lastDynamicAt ? Math.min(0.1, (now - this.lastDynamicAt) / 1000) : 0;
    this.lastDynamicAt = now;
    this.buildCreatures(em, camX, camY, camZ, now, dt);
    this.buildSlides(em, now);
    this.chests.update(dt, this.settings.reducedMotion);
    this.emit(dt, camX, camY, camZ);
    this.particles.update(dt, (x, y, z) => blocks.solid[this.world.getState(Math.floor(x), Math.floor(y), Math.floor(z))] === 1);
    const basis = cameraBasis(this.camYaw, this.view === 'front' ? -this.body.pitch : this.body.pitch);
    this.particles.build(em, basis.right, basis.up, (x, y, z) => this.world.getLight(Math.floor(x), Math.floor(y), Math.floor(z)));
    this.buildHandMesh(now, camX, camY, camZ);
    this.chests.build(em, camX, camY, camZ, Math.min(120, this.settings.renderDistance * 16), (x, y, z) => this.world.getLight(x, y, z));
    const om = this.overlayMesh;
    om.reset(camX, camY, camZ);
    this.buildWeather(om, camX, camY, camZ, now);
    // Real shadows cover the same ground; where the device cannot do them, these stand in.
    if (this.settings.shadows === 'simple' || (this.settings.shadows === 'full' && this.renderer.limited)) this.buildBlobs(om, camX, camZ);
    const dig = this.digProgress();
    if (dig) {
      const layer = this.layerOf.get(`crack_${dig.stage}`);
      const state = this.world.getState(dig.x, dig.y, dig.z);
      const light = this.world.getLight(dig.x, dig.y + 1, dig.z);
      if (layer !== undefined) addCracks(om, blocks.selectionBoxes(state), dig.x, dig.y, dig.z, layer, light >> 4, light & 15);
    }
  }

  debugInfo(): DebugInfo {
    const b = this.body;
    const bx = Math.floor(b.x), by = Math.floor(b.y), bz = Math.floor(b.z);
    const chunk = this.world.getChunk(Math.floor(bx / 16), Math.floor(bz / 16));
    const light = this.world.getLight(bx, by, bz);
    const elapsed = this.timeFrozen ? 0 : (performance.now() - this.dayTimeAt) / this.tickMs;
    const dayTime = Math.floor(this.dayTime + elapsed);
    return {
      fps: 1000 / this.frameMsAvg,
      frameMs: this.frameMsAvg,
      x: b.x,
      y: b.y,
      z: b.z,
      facing: DIR_NAMES[dirFromYaw(b.yaw) as Direction]!,
      moveState: MOVE_STATE_NAMES[b.state]!,
      biome: chunk ? this.content.biomes.idOf(chunk.biomes[((bz & 15) << 4) | (bx & 15)]!) : '',
      skyLight: light >> 4,
      blockLight: light & 15,
      target: this.target ? `${this.content.blocks.stateToString(this.target.state)} @ ${this.target.x},${this.target.y},${this.target.z}` : '',
      chunksLoaded: this.world.chunkCount,
      meshQueue: this.scheduler.queueDepth,
      avgMeshMs: this.scheduler.avgMeshMs,
      render: this.renderStats,
      server: this.serverStats,
      dayTime: dayTime % this.dayLength,
      day: Math.floor(dayTime / this.dayLength),
    };
  }

  /** Whether the space the player occupies is free in the client mirror (used by tests). */
  bodyIsFree(): boolean {
    const box = AABB.fromFeet(this.body.x, this.body.y + 0.001, this.body.z, this.content.physics.player.width - 0.002, this.content.physics.player.height - 0.002);
    const blocks = this.content.blocks;
    for (let y = Math.floor(box.minY); y <= Math.floor(box.maxY); y++) {
      for (let z = Math.floor(box.minZ); z <= Math.floor(box.maxZ); z++) {
        for (let x = Math.floor(box.minX); x <= Math.floor(box.maxX); x++) if (blocks.fullCube[this.world.getState(x, y, z)] === 1) return false;
      }
    }
    return true;
  }

  /**
   * Leaves the world: asks the server to save and shut down, waits for confirmation, then frees
   * GPU and worker resources. The result says whether everything was saved.
   */
  stop(): Promise<{ ok: boolean; saved: number; failed: number }> {
    if (this.closing) return this.closing;
    this.running = false;
    cancelAnimationFrame(this.rafId);
    this.closing = (async () => {
      let result = { ok: false, saved: 0, failed: 0 };
      try {
        // On someone else's server there is nothing to save here: just leave.
        if (!this.host) return { ok: true, saved: 0, failed: 0 };
        const closed = await this.control({ ctl: 'shutdown' }, 'closed');
        result = { ok: closed.ok, saved: closed.saved, failed: closed.failed };
      } catch (e) {
        log.error('Server shutdown failed', { error: describeError(e) });
      } finally {
        for (const tag of this.nameTags.values()) tag.remove();
        this.endpoint?.close();
        this.host?.terminate();
        for (const w of this.genWorkers) w.terminate();
        this.scheduler.dispose();
        this.renderer.dispose();
        this.world.clear();
      }
      return result;
    })();
    return this.closing;
  }
}
