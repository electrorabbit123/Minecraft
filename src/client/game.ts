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
import { dirFromYaw, lookVector, DIR_NAMES, type Direction } from '../core/coords.ts';
import { describeError } from '../core/errors.ts';
import { getLogger, logHub } from '../core/log.ts';
import { AABB, clamp, lerp } from '../core/math.ts';
import { resolvePlacement } from '../blocks/placement.ts';
import type { GameContent } from '../content/content.ts';
import { MoveFlag, PROTOCOL_VERSION, type ClientMessage, type ServerMessage, type ServerStatsMsg } from '../net/protocol.ts';
import { PortEndpoint } from '../net/transport.ts';
import { raycastBlocks, type RayHit } from '../physics/collision.ts';
import { MOVE_STATE_NAMES, bodyBox, createBody, eyeHeight, stepPlayer, type GameMode, type PlayerBody } from '../physics/player.ts';
import type { HostRequest, HostResponse } from '../server/hostWorker.ts';
import { decodeChunk } from '../world/chunkCodec.ts';
import { LightEngine } from '../world/light.ts';
import { World } from '../world/world.ts';
import type { Input } from './input.ts';
import { MeshScheduler } from './mesh/meshScheduler.ts';
import { Renderer, type RenderStats } from './render/renderer.ts';
import { computeSky, dayFraction, type Rgb } from './render/sky.ts';
import type { Settings } from './settings.ts';

const log = getLogger('client');
const EDIT_REPEAT_MS = 210;
const SPAWN_READY_RADIUS = 2;

export const DEFAULT_HOTBAR = ['lw:grass_block', 'lw:dirt', 'lw:stone', 'lw:cobble', 'lw:alder_planks', 'lw:alder_log', 'lw:glass', 'lw:torch', 'lw:stone_slab'];

export type LoadStage = 'opening' | 'terrain' | 'meshing' | 'ready';

export interface GameCallbacks {
  onLoadProgress(stage: LoadStage, done: number, total: number): void;
  onNotice(level: 'info' | 'warn' | 'error', key: string, params?: Record<string, string | number>): void;
  onHotbarChange(): void;
  onModeChange(mode: GameMode): void;
  /** The session cannot continue (worker crashed, rejected, world failed to open). */
  onFatal(key: string, detail: string): void;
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

  private readonly host: Worker;
  private readonly genWorkers: Worker[] = [];
  private endpoint: PortEndpoint<ClientMessage, ServerMessage> | null = null;

  mode: GameMode = 'build';
  hotbar: string[];
  selectedSlot = 0;
  target: RayHit | null = null;
  worldName = '';
  private stage: LoadStage = 'opening';
  private spawned = false;
  private running = false;
  private closing: Promise<{ ok: boolean; saved: number; failed: number }> | null = null;
  private rafId = 0;

  private prevX = 0;
  private prevY = 0;
  private prevZ = 0;
  private prevEye = 1.62;
  private curEye = 1.62;
  private accumulator = 0;
  private lastFrame = 0;
  private tickMs = 50;
  private seq = 0;
  private lastSent = '';
  private ticksSinceSend = 0;
  private nextEditAt = 0;

  private dayTime = 0;
  private dayTimeAt = 0;
  private timeFrozen = false;
  private dayLength = 24000;
  private skyColor: Rgb = [0.5, 0.7, 0.95];
  private fogColor: Rgb = [0.75, 0.85, 0.95];
  private frameMsAvg = 16;
  private serverStats: ServerStatsMsg | null = null;
  /** Times the server overrode the predicted position (should stay at zero in normal play). */
  corrections = 0;
  private renderStats: RenderStats = { drawCalls: 0, triangles: 0, sectionsVisible: 0, sectionsTotal: 0, vertexBytes: 0 };

  constructor(canvas: HTMLCanvasElement, content: GameContent, tiles: readonly Uint8ClampedArray[], settings: Settings, input: Input, urls: WorkerUrls, callbacks: GameCallbacks, hotbar: string[]) {
    this.canvas = canvas;
    this.content = content;
    this.settings = settings;
    this.input = input;
    this.callbacks = callbacks;
    this.hotbar = hotbar;
    const dim = content.dimensions.get('lw:overworld')!;
    this.world = new World(content.blocks, dim);
    this.light = new LightEngine(this.world);
    this.renderer = new Renderer(canvas, tiles, dim.minY, settings.anisotropy);
    const cores = navigator.hardwareConcurrency || 4;
    this.scheduler = new MeshScheduler(this.world, this.renderer, urls.mesh, urls.type, clamp(Math.floor(cores / 2), 1, 4));
    this.tickMs = 1000 / content.physics.ticksPerSecond;

    this.world.onBlockChange((x, y, z, oldState, newState) => {
      // Predict the lighting change so edits never flash dark while waiting for the server.
      this.light.onBlockChanged(x, y, z, oldState, newState);
      this.scheduler.markBlock(x, y, z);
      this.flushPredictedLight(Math.floor(x / 16), Math.floor(z / 16));
    });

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
    return new Promise((resolve, reject) => {
      const listener = (ev: MessageEvent<HostResponse>): void => {
        const msg = ev.data;
        if (msg.ctl === 'log') return;
        if (msg.ctl === expect) {
          this.host.removeEventListener('message', listener);
          resolve(msg as Extract<HostResponse, { ctl: T }>);
        } else if (msg.ctl === 'error') {
          this.host.removeEventListener('message', listener);
          reject(Object.assign(new Error(String(msg.error.message ?? 'server error')), { details: msg.error }));
        }
      };
      this.host.addEventListener('message', listener);
      this.host.postMessage(req, transfer);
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
    this.endpoint = new PortEndpoint<ClientMessage, ServerMessage>(game.port1);
    this.endpoint.onMessage = (msg) => this.onServerMessage(msg);
    this.endpoint.send({ t: 'hello', protocol: PROTOCOL_VERSION, content: this.content.fingerprint, name: this.settings.playerName, viewDistance: this.settings.renderDistance });
    this.stage = 'terrain';
    this.running = true;
    this.lastFrame = performance.now();
    this.rafId = requestAnimationFrame(this.frame);
  }

  /** Creates a world via the host worker (so spawn search never blocks the page). */
  async createWorld(name: string, seed: string, mode: GameMode): Promise<string> {
    const created = await this.control({ ctl: 'create', options: { name, seed, mode } }, 'created');
    return created.meta.id;
  }

  applySettings(settings: Settings): void {
    const distanceChanged = settings.renderDistance !== this.settings.renderDistance;
    this.settings = settings;
    this.renderer.setAnisotropy(settings.anisotropy);
    this.input.options.toggleCrouch = settings.toggleCrouch;
    this.input.options.toggleSprint = settings.toggleSprint;
    if (distanceChanged) this.endpoint?.send({ t: 'viewDistance', value: settings.renderDistance });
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
        this.mode = msg.mode;
        this.dayLength = msg.dayLength;
        this.callbacks.onModeChange(msg.mode);
        if (msg.recoveredFromCrash) this.callbacks.onNotice('warn', 'notice.recovered_from_crash');
        break;
      case 'reject':
        this.callbacks.onFatal(`error.rejected.${msg.code}`, msg.detail);
        break;
      case 'position':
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
          this.scheduler.markChunk(msg.cx, msg.cz);
        } catch (e) {
          log.error('Received an undecodable chunk', { cx: msg.cx, cz: msg.cz, error: describeError(e) });
        }
        break;
      }
      case 'unload':
        this.world.removeChunk(msg.cx, msg.cz);
        this.scheduler.removeChunk(msg.cx, msg.cz);
        break;
      case 'blocks': {
        const u = msg.updates;
        for (let i = 0; i + 3 < u.length; i += 4) {
          if (this.world.getState(u[i]!, u[i + 1]!, u[i + 2]!) !== u[i + 3]) this.world.setState(u[i]!, u[i + 1]!, u[i + 2]!, u[i + 3]!);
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
      case 'stats':
        this.serverStats = msg;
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
    const body = this.body;
    const cfg = this.content.physics;
    this.prevX = body.x;
    this.prevY = body.y;
    this.prevZ = body.z;
    this.prevEye = this.curEye;
    if (!this.spawned || this.stage !== 'ready') return;

    const input = this.input;
    // Double-tap jump toggles flight in build mode.
    if (input.consumeDoubleTap('jump') && this.mode === 'build') body.flying = !body.flying;
    const forward = (input.isDown('move_forward') ? 1 : 0) - (input.isDown('move_back') ? 1 : 0);
    const strafe = (input.isDown('move_right') ? 1 : 0) - (input.isDown('move_left') ? 1 : 0);
    // Never simulate into terrain that has not arrived yet.
    if (this.world.isLoaded(Math.floor(body.x), Math.floor(body.z))) {
      // A buffered press counts as a jump even if the key was released before this tick ran.
      const jump = input.consumePress('jump', performance.now()) || input.isDown('jump');
      stepPlayer(body, { forward, strafe, jump, sprint: input.isDown('sprint'), crouch: input.isDown('crouch') }, this.world, this.content.blocks, cfg, this.mode);
    }
    this.curEye = eyeHeight(body, cfg);

    const flags = (input.isDown('sprint') ? MoveFlag.Sprint : 0) | (body.crouching ? MoveFlag.Crouch : 0) | (body.flying ? MoveFlag.Flying : 0);
    const stamp = `${body.x.toFixed(4)},${body.y.toFixed(4)},${body.z.toFixed(4)},${body.yaw.toFixed(3)},${body.pitch.toFixed(3)},${flags}`;
    if (stamp !== this.lastSent || ++this.ticksSinceSend >= 20) {
      this.lastSent = stamp;
      this.ticksSinceSend = 0;
      this.endpoint?.send({ t: 'move', seq: ++this.seq, x: body.x, y: body.y, z: body.z, yaw: body.yaw, pitch: body.pitch, onGround: body.onGround, flags });
    }
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Interaction                                                                               */
  /* ---------------------------------------------------------------------------------------- */

  private interact(now: number, eyeX: number, eyeY: number, eyeZ: number): void {
    const blocks = this.content.blocks;
    const look = lookVector(this.body.yaw, this.body.pitch);
    this.target = this.mode === 'spectate' ? null : raycastBlocks(this.world, blocks, eyeX, eyeY, eyeZ, look.x, look.y, look.z, this.content.physics.player.creativeReach);
    const input = this.input;

    for (let i = 0; i < 9; i++) if (input.consumePress(`hotbar_${i + 1}` as 'hotbar_1', now)) this.selectSlot(i);
    const wheel = input.takeWheel();
    if (wheel !== 0) this.selectSlot((((this.selectedSlot + wheel) % 9) + 9) % 9);

    const attackPressed = input.consumePress('attack', now);
    const usePressed = input.consumePress('use', now);
    const pickPressed = input.consumePress('pick_block', now);
    const hit = this.target;
    if (!hit || this.mode !== 'build') return;

    if (pickPressed) {
      const def = blocks.defOf(hit.state);
      if (def.modelType !== 'none' && !def.tags.has('dev')) {
        this.hotbar[this.selectedSlot] = def.id;
        this.callbacks.onHotbarChange();
      }
    }
    const wantBreak = attackPressed || (input.isDown('attack') && now >= this.nextEditAt);
    const wantPlace = usePressed || (input.isDown('use') && now >= this.nextEditAt);
    if (wantBreak) {
      this.nextEditAt = now + EDIT_REPEAT_MS;
      // Predict, then ask. If the server disagrees it sends the true state back.
      this.world.setState(hit.x, hit.y, hit.z, blocks.airState);
      this.endpoint?.send({ t: 'break', x: hit.x, y: hit.y, z: hit.z });
    } else if (wantPlace) {
      this.nextEditAt = now + EDIT_REPEAT_MS;
      const def = blocks.defs.get(this.hotbar[this.selectedSlot] ?? '');
      if (!def) return;
      const hitY = clamp(hit.hitY - hit.y, 0, 1);
      const result = resolvePlacement(blocks, this.world, { x: hit.x, y: hit.y, z: hit.z, face: hit.face, hitY, def });
      if (!result) return;
      if (blocks.solid[result.state] === 1) {
        const me = bodyBox(this.body, this.content.physics);
        const boxes = blocks.collisionBoxes(result.state);
        for (let i = 0; i < boxes.length; i += 6) {
          if (me.intersectsBox(result.x + boxes[i]!, result.y + boxes[i + 1]!, result.z + boxes[i + 2]!, result.x + boxes[i + 3]!, result.y + boxes[i + 4]!, result.z + boxes[i + 5]!)) return;
        }
      }
      this.world.setState(result.x, result.y, result.z, result.state);
      this.endpoint?.send({ t: 'place', x: hit.x, y: hit.y, z: hit.z, face: hit.face, hitY, block: def.id });
    }
  }

  selectSlot(slot: number): void {
    if (slot === this.selectedSlot) return;
    this.selectedSlot = slot;
    this.callbacks.onHotbarChange();
  }

  setHotbarSlot(slot: number, blockId: string): void {
    this.hotbar[slot] = blockId;
    this.callbacks.onHotbarChange();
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
      this.body.yaw += look.x * s;
      this.body.pitch = clamp(this.body.pitch + look.y * s * (this.settings.invertY ? 1 : -1), -Math.PI / 2 + 0.001, Math.PI / 2 - 0.001);
    }

    this.accumulator += dt;
    let steps = 0;
    while (this.accumulator >= this.tickMs && steps < 5) {
      this.tick();
      this.accumulator -= this.tickMs;
      steps++;
    }
    if (steps === 5) this.accumulator = 0;
    const alpha = this.accumulator / this.tickMs;

    const camX = lerp(this.prevX, this.body.x, alpha);
    const camZ = lerp(this.prevZ, this.body.z, alpha);
    const camY = lerp(this.prevY, this.body.y, alpha) + lerp(this.prevEye, this.curEye, alpha);

    this.updateLoadStage();
    if (this.stage === 'ready') this.interact(now, camX, camY, camZ);
    this.scheduler.update(camX, camY, camZ);

    // Sky follows the server clock, advanced smoothly between its updates.
    const elapsedTicks = this.timeFrozen ? 0 : Math.min(40, (now - this.dayTimeAt) / this.tickMs);
    const dayTime = this.dayTime + elapsedTicks;
    const bx = Math.floor(camX);
    const bz = Math.floor(camZ);
    const chunk = this.world.getChunk(Math.floor(bx / 16), Math.floor(bz / 16));
    if (chunk) {
      const biome = this.content.biomes.get(chunk.biomes[((bz & 15) << 4) | (bx & 15)]!);
      const k = 1 - Math.exp(-dt / 900);
      for (let i = 0; i < 3; i++) {
        this.skyColor[i] = lerp(this.skyColor[i]!, biome.skyColor[i]! / 255, k);
        this.fogColor[i] = lerp(this.fogColor[i]!, biome.fogColor[i]! / 255, k);
      }
    }
    const sky = computeSky(dayFraction(dayTime, this.dayLength), Math.floor(dayTime / this.dayLength), this.skyColor, this.fogColor);

    let submerged: { color: [number, number, number]; density: number } | null = null;
    const eyeState = this.world.getState(bx, Math.floor(camY), bz);
    if (this.content.blocks.fluid[eyeState] === 1 && chunk) {
      if (this.content.blocks.hasTag(eyeState, 'magma')) submerged = { color: [0.85, 0.3, 0.05], density: 3 };
      else {
        const w = this.content.biomes.get(chunk.biomes[((bz & 15) << 4) | (bx & 15)]!).waterColor;
        const l = 0.25 + 0.5 * sky.skyLight;
        submerged = { color: [(w[0] / 255) * l, (w[1] / 255) * l, (w[2] / 255) * l], density: 22 };
      }
    }

    const hit = this.target;
    let selection: number[] | null = null;
    if (hit && this.stage === 'ready') {
      selection = [];
      const boxes = this.content.blocks.selectionBoxes(hit.state);
      for (let i = 0; i < boxes.length; i += 6) selection.push(hit.x + boxes[i]!, hit.y + boxes[i + 1]!, hit.z + boxes[i + 2]!, hit.x + boxes[i + 3]!, hit.y + boxes[i + 4]!, hit.z + boxes[i + 5]!);
    }
    // Nothing is drawn behind the loading screen: the time goes to building the world instead.
    if (this.stage !== 'ready') return;
    const sprinting = this.body.state === 1 && !this.settings.reducedMotion ? 4 : 0;
    this.renderer.resize(this.settings.pixelRatio * Math.min(window.devicePixelRatio || 1, 2));
    this.renderStats = this.renderer.render({
      x: camX,
      y: camY,
      z: camZ,
      yaw: this.body.yaw,
      pitch: this.body.pitch,
      fovDegrees: this.settings.fov + sprinting,
      renderDistance: this.settings.renderDistance,
      time: now / 1000,
      sky,
      submerged,
      gamma: this.settings.gamma,
      reducedMotion: this.settings.reducedMotion,
      selection,
    });
  };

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
        const closed = await this.control({ ctl: 'shutdown' }, 'closed');
        result = { ok: closed.ok, saved: closed.saved, failed: closed.failed };
      } catch (e) {
        log.error('Server shutdown failed', { error: describeError(e) });
      }
      this.endpoint?.close();
      this.host.terminate();
      for (const w of this.genWorkers) w.terminate();
      this.scheduler.dispose();
      this.renderer.dispose();
      this.world.clear();
      return result;
    })();
    return this.closing;
  }
}
