/**
 * The authoritative game server.
 *
 * Thread ownership: one GameServer instance lives on one thread (a Web Worker for single-player,
 * the Node main thread for tests and the dedicated server). It is the only code allowed to mutate
 * the authoritative World. Clients send intents; the server validates them against game rules and
 * broadcasts the resulting state. Nothing a client sends is trusted.
 *
 * The host drives `tick()` at the fixed rate from data/physics.json (20 per second).
 */
import { runeLevel } from '../items/runes.ts';
import { DIR_NAMES, blockToChunk, chunkKey, chunkKeyX, chunkKeyZ, dirFromYaw, isBlockPosValid, lookVector, type Direction, WORLD_LIMIT } from '../core/coords.ts';
import { DEFAULT_SKIN } from '../entities/outfit.ts';
import { GameError, describeError } from '../core/errors.ts';
import { getLogger } from '../core/log.ts';
import { AABB } from '../core/math.ts';
import { parseSeed } from '../core/rng.ts';
import { FACING_STEP, canSurvive, resolvePlacement } from '../blocks/placement.ts';
import { connectedState, isConnectingType } from '../blocks/shapes.ts';
import { PLAYER_ARMOR_START, PLAYER_OFFHAND, addToPlayer } from '../items/inventory.ts';
import { applyWear, breakTicks, canHarvest, wearFor } from '../items/mining.ts';
import { Random, streamSeed } from '../core/rng.ts';
import { BlockEntities } from './blockEntities.ts';
import { ItemEntities } from './itemEntities.ts';
import { ItemSystem, PlayerItemState, type ItemPlayer } from './playerItems.ts';
import { OVERWORLD, createOverworld, dimensionEnabled, type DimensionDef, type GameContent } from '../content/content.ts';
import { GENERATION_VERSION } from '../gen/overworld.ts';
import {
  MAX_VIEW_DISTANCE,
  MIN_VIEW_DISTANCE,
  MoveFlag,
  PROTOCOL_VERSION,
  validateClientMessage,
  type ClientMessage,
  type LightSection,
  type NoticeMsg,
  type RejectCode,
  type ServerMessage,
} from '../net/protocol.ts';
import type { Endpoint } from '../net/transport.ts';
import { isSpaceFree, raycastBlocks } from '../physics/collision.ts';
import { isMortal, type GameMode } from '../physics/player.ts';

/** Argument names accepted by /gamemode, mapped to the internal mode ids. */
const GAMEMODE_ARGS: Record<string, GameMode> = { survival: 'survive', creative: 'build', adventure: 'adventure', spectator: 'spectate' };
import { ChunkStatus, type Chunk } from '../world/chunk.ts';
import { encodeChunk } from '../world/chunkCodec.ts';
import { LightEngine } from '../world/light.ts';
import { DIFFICULTIES, newVitals, sanitizeVitals, serializeVitals, type Difficulty, type Vitals } from '../survival/vitals.ts';
import { SurvivalSystem } from './survivalSystem.ts';
import { CreatureSystem, restoreVillager } from './creatureSystem.ts';
import { FluidSystem } from './fluids.ts';
import { GrowthSystem } from './growth.ts';
import { FireSystem } from './fire.ts';
import { ExplosionSystem, blastDamage } from './explosions.ts';
import { SignalSystem } from './signals.ts';
import { DYE_COLOURS, sanitizeBanner, sanitizeBook, sanitizeSignLines, type BannerDesign } from '../items/decor.ts';
import { Machines } from './machines.ts';
import { rotateXZ, resolveTemplates, rotatedSize, type Placement, type RawTemplate, type StructureLayer, type Template } from '../gen/structures.ts';
import { Hoppers } from './hoppers.ts';
import { Trading } from './trading.ts';
import { BossSystem, type BossArena, type BossPlayer } from './bossSystem.ts';
import { GATE_RING, connectedRift, findFrame, findGate, frameCells, riftAt, type PortalFrame } from './portals.ts';
import { addExhaustion } from '../survival/vitals.ts';

const addExhaustionFor = (s: SurvivalSystem, p: ServerPlayer, amount: number): void => {
  if (isMortal(p.mode)) addExhaustion(p.vitals, amount, s.difficulty);
};
import { EFFECT_IDS, EffectSet, type EffectId } from '../survival/effects.ts';
import type { ItemStack } from '../items/items.ts';
import { Stats } from '../survival/stats.ts';
import { advancementProgress } from '../survival/advancements.ts';
import { BED_HEIGHT } from '../blocks/registry.ts';
import type { WeatherKind } from './save/worldStorage.ts';
import { World } from '../world/world.ts';
import type { ChunkSource } from './chunkSource.ts';
import { ChunkStreamer, DEFAULT_BUDGETS, type StreamTarget, type StreamerBudgets } from './chunkStreamer.ts';
import { CommandRegistry, PermissionLevel, type CommandContext } from './commands.ts';
import type { AccessList } from './access.ts';
import { backupIfDue } from './save/archive.ts';
import { Timings } from '../core/timings.ts';
import { WorldEditor, boxOf, templateOf, turnCells, volumeOf, type Cell, type EditWorld } from './editor.ts';
import { playerIdOf, registerAdminCommands, type AdminHost } from './adminCommands.ts';
import type { KeyValueStore } from './save/store.ts';
import { SAVE_FORMAT_VERSION, WorldStorage, makeWorldId, type PlayerRecord, type WorldMeta } from './save/worldStorage.ts';

const log = getLogger('server');

const BUILD_STARTER = ['lw:grass_block', 'lw:dirt', 'lw:stone', 'lw:cobble', 'lw:alder_planks', 'lw:alder_log', 'lw:glass', 'lw:torch', 'lw:stone_slab'];
const MAX_MESSAGES_PER_TICK = 96;
const MAX_VIOLATIONS = 200;
/** Commands that say "only on a dedicated server" anywhere else, so they are not suggested there. */
const DEDICATED_ONLY = ['allowlist', 'ban', 'banip', 'kick', 'pardon', 'role'];
/** The creature definition other players are drawn with, and how far away they are shown. */
const PLAYER_KIND = 'lw:player';
const PLAYER_VIEW_RANGE = 100;
/** Chat lines and commands a player may send in one go. */
const TALK_BURST = 6;
/** How many ticks' worth of movement can arrive at once after a network stall. */
const MOVE_BURST_TICKS = 40;
/** Fastest sustained speed on foot (blocks per tick): twice a sprint, for slopes, pushes and knockback. */
const MAX_FOOT_SPEED = 0.6;
const CHUNK_BACKLOG_BYTES = 512 * 1024;
const CHUNK_SENDS_PER_TICK = 8;
/** Cells whose connections may change when a block changes: itself, the four sides, and rails one up or down. */
const CONNECT_NEIGHBOURS = [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [1, 1, 0], [-1, 1, 0], [0, 1, 1], [0, 1, -1], [1, -1, 0], [-1, -1, 0], [0, -1, 1], [0, -1, -1]] as const;
const NEIGHBOUR_UPDATE_BUDGET = 4096;
/** Creature damage to players by difficulty. */
const DIFFICULTY_DAMAGE: Record<Difficulty, number> = { peaceful: 0.5, easy: 0.6, normal: 1, hard: 1.5 };
/** Most blocks one /fill may change. */
const FILL_LIMIT = 32768;
const MAX_SAVED_STRUCTURES = 100;
/** Ticks everyone must have been in bed before the night passes. */
/** Ticks after arriving in a dimension before a portal will take you again. */
const PORTAL_COOLDOWN_TICKS = 100;
/** Ticks standing in a rift before it carries you (survival; builders go at once). */
const PORTAL_WAIT_TICKS = 60;
/** The end realm, reached by gate; and the frame block of portals. */
const STILLVOID = 'lw:stillvoid';
const PORTAL_FRAME = 'lw:scorchstone';
/** How far (in the destination's blocks) a traveller looks for a portal already there. */
const PORTAL_LINK_RANGE = 128;
const SLEEP_TICKS = 100;

export interface ServerConfig {
  /** Ticks between automatic saves. */
  autosaveIntervalTicks: number;
  budgets: StreamerBudgets;
  /** Largest view distance a client may request. */
  maxViewDistance: number;
  /** Block edits a player may make per second (sustained); bursts up to twice this. */
  editsPerSecond: number;
  /** Local single-player host: every player is an operator. */
  allOperators: boolean;
  /** Most players at once. */
  maxPlayers: number;
  /** Name ownership, roles and bans (dedicated servers). Without it anyone may join, under any free name. */
  access: AccessList | null;
  /** Whether players can hurt each other. */
  pvp: boolean;
  /** Keeps dated copies of the world, made when it is opened. */
  backups: boolean;
  /** Receives every audit entry, to keep them (dedicated servers). */
  onAudit: ((entry: AuditEntry) => void) | null;
}

export interface AuditEntry {
  tick: number;
  player: string;
  event: string;
  detail: string;
}

export const DEFAULT_SERVER_CONFIG: ServerConfig = {
  autosaveIntervalTicks: 600,
  budgets: DEFAULT_BUDGETS,
  maxViewDistance: MAX_VIEW_DISTANCE,
  editsPerSecond: 40,
  allOperators: true,
  maxPlayers: 8,
  access: null,
  pvp: true,
  backups: false,
  onAudit: null,
};

type PlayerPhase = 'handshake' | 'loading' | 'spawning' | 'playing' | 'closed';

export class ServerPlayer implements ItemPlayer {
  id = '';
  /** The dimension the player is in. */
  dim = OVERWORLD;
  /** Advancements already announced; null until the first check, which only takes stock. */
  earned: Set<string> | null = null;
  /** No portal travel until this tick (after arriving somewhere). */
  portalCooldownUntil = 0;
  name = '';
  phase: PlayerPhase = 'handshake';
  readonly endpoint: Endpoint<ServerMessage, never>;
  /** Network address, for bans and the audit log ('' for the local player). */
  address = '';
  x = 0;
  y = 0;
  z = 0;
  yaw = 0;
  pitch = 0;
  mode: GameMode = 'build';
  flying = false;
  crouching = false;
  viewDistance = 8;
  /** What other clients know this player by. */
  netId = 0;
  /** Hurt and attack events for the other players watching. */
  readonly events: ('hurt' | 'attack')[] = [];
  /** Other players this client knows about, with the look last sent. */
  readonly watching = new Map<number, string>();
  sentX = NaN;
  sentY = 0;
  sentZ = 0;
  sentYaw = 0;
  /** True until a saved position has been validated or a fresh spawn point chosen. */
  isNew = true;
  /** Chunks this client currently holds. */
  readonly sent = new Set<number>();
  /** Chunk keys the client should hold, nearest first; rebuilt when the player changes chunk. */
  needed: { key: number; cx: number; cz: number }[] = [];
  neededFor = '';
  editTokens = 0;
  talkTokens = TALK_BURST;
  messagesThisTick = 0;
  /** Count of rejected or malformed messages; recorded for administrators. */
  violations = 0;
  lastMoveTick = 0;
  /** Blocks this player may still move sideways; refills with time, so many small moves are no faster than one. */
  moveCredit = 0;
  /** Latest position message sent; moves that do not acknowledge it are ignored. */
  positionId = 0;
  /** Where and when the player last stood on, hung from or swam in something (survival only). */
  support: { y: number; tick: number } | null = null;
  dirty = false;
  onGround = true;
  readonly items = new PlayerItemState();
  /** Survival dig in progress: target block and the tick it started. */
  dig: { x: number; y: number; z: number; tick: number } | null = null;
  vitals: Vitals = newVitals();
  readonly effects = new EffectSet();
  effectsStamp = '';
  readonly stats = new Stats();
  /** Bed to respawn at, and the dimension it is in (the overworld when not given). */
  spawnPoint: { x: number; y: number; z: number; dim?: string } | null = null;
  /** Just arrived in a dimension: if nowhere safe is found, a platform is built to stand on. */
  arriving = false;
  /** How they are arriving: through a portal (with its facing, and whether a lit one is waiting there). */
  arrival: { kind: 'portal'; axis: 'x' | 'z'; linked: boolean } | null = null;
  /** Ticks spent standing in a rift; locked after arriving in one until they step out. */
  portalTicks = 0;
  portalLocked = false;
  sleeping: { x: number; y: number; z: number; since: number } | null = null;
  dead = false;
  /** Creature being ridden (0 when on foot). */
  riding = 0;
  /** Tick the bow started being drawn, or -1. */
  drawingSince = -1;
  /** Inventory slot of the shield being held up, or -1. */
  shieldSlot = -1;
  /** Colours of their skin. */
  skin = DEFAULT_SKIN;
  /** Tick of the last melee swing (attack recovery). */
  lastAttackTick = -1000;
  /** Item held in the main hand, for creatures that follow food. */
  heldItem(): string | null {
    return this.items.held()?.item ?? null;
  }
  /** Waiting to be placed at a spawn point after dying. */
  respawning = false;
  eating: { slot: number; item: string; done: number; total: number } | null = null;
  vitalsStamp = '';

  constructor(endpoint: Endpoint<ServerMessage, never>) {
    this.endpoint = endpoint;
  }

  send(msg: ServerMessage): void {
    this.endpoint.send(msg);
  }

  get cx(): number {
    return blockToChunk(Math.floor(this.x));
  }

  get cz(): number {
    return blockToChunk(Math.floor(this.z));
  }
}

export interface CreateWorldOptions {
  name: string;
  seed: string;
  mode: GameMode;
  difficulty?: Difficulty;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** Everything that exists once per dimension: its world, chunk streaming and world systems. */
export interface DimRuntime {
  readonly def: DimensionDef;
  readonly world: World;
  readonly light: LightEngine;
  readonly streamer: ChunkStreamer;
  readonly itemEntities: ItemEntities;
  readonly creatures: CreatureSystem;
  readonly fluids: FluidSystem;
  readonly growth: GrowthSystem;
  readonly fire: FireSystem;
  readonly signals: SignalSystem;
  readonly machines: Machines;
  readonly hoppers: Hoppers;
  readonly explosions: ExplosionSystem;
  readonly blockEntities: BlockEntities;
  readonly itemSystem: ItemSystem;
  readonly survival: SurvivalSystem;
  readonly bosses: BossSystem;
  /** Block changes waiting to be sent (x, y, z, state) and neighbour updates waiting to run. */
  readonly blockUpdates: number[];
  readonly neighbourQueue: number[];
}

export class GameServer {
  readonly content: GameContent;
  readonly storage: WorldStorage;
  readonly meta: WorldMeta;
  readonly config: ServerConfig;
  readonly commands = new CommandRegistry<ServerPlayer>();
  /** Everyone connected, in every dimension. */
  readonly allPlayers: ServerPlayer[] = [];
  /** One runtime per dimension that has been visited (created on first use). */
  private readonly runtimes = new Map<string, DimRuntime>();
  /** The dimension being ticked or acted in right now (see inDim); the overworld at rest. */
  private rt!: DimRuntime;
  private readonly makeSource: (seedText: string, dimension: string) => ChunkSource;
  /** True when the world was found with its session flag still set (previous run did not shut down cleanly). */
  readonly recoveredFromCrash: boolean;
  readonly trading: Trading;
  private readonly editor = new WorldEditor();
  /** Structures saved in this world with /structure save. */
  private readonly structures = new Map<string, Template>();
  /** Gameplay randomness (drops, scatter). Seeded from the world, separate from generation streams. */
  readonly random: Random;

  tickCount = 0;
  private currentEditor: ServerPlayer | null = null;
  private saving = false;
  private nextNetId = -1;
  private saveChain: Promise<unknown> = Promise.resolve();
  private shuttingDown = false;
  private readonly timings = new Timings();
  private tickMsAvg = 0;
  private tickMsMax = 0;
  /** Ticks run per second of real time, measured since the statistics were last sent. */
  private tps = 0;
  private statsAt = 0;
  /** Suspicious-event log for administrators (bounded). */
  readonly auditLog: AuditEntry[] = [];

  // The current dimension's world and systems (see DimRuntime).
  get dimension(): DimensionDef {
    return this.rt.def;
  }
  get world(): World {
    return this.rt.world;
  }
  get light(): LightEngine {
    return this.rt.light;
  }
  get streamer(): ChunkStreamer {
    return this.rt.streamer;
  }
  get itemEntities(): ItemEntities {
    return this.rt.itemEntities;
  }
  get creatures(): CreatureSystem {
    return this.rt.creatures;
  }
  get fluids(): FluidSystem {
    return this.rt.fluids;
  }
  get growth(): GrowthSystem {
    return this.rt.growth;
  }
  get fire(): FireSystem {
    return this.rt.fire;
  }
  get signals(): SignalSystem {
    return this.rt.signals;
  }
  get machines(): Machines {
    return this.rt.machines;
  }
  get hoppers(): Hoppers {
    return this.rt.hoppers;
  }
  get explosions(): ExplosionSystem {
    return this.rt.explosions;
  }
  get blockEntities(): BlockEntities {
    return this.rt.blockEntities;
  }
  get itemSystem(): ItemSystem {
    return this.rt.itemSystem;
  }
  get survival(): SurvivalSystem {
    return this.rt.survival;
  }
  get bosses(): BossSystem {
    return this.rt.bosses;
  }
  private get blockUpdates(): number[] {
    return this.rt.blockUpdates;
  }
  private get neighbourQueue(): number[] {
    return this.rt.neighbourQueue;
  }
  /** Players in the current dimension. */
  get players(): ServerPlayer[] {
    const id = this.rt.def.id;
    return this.allPlayers.filter((p) => p.dim === id);
  }

  /** Runs `fn` with `rt` as the current dimension, restoring the previous one after. */
  inDim<T>(rt: DimRuntime, fn: () => T): T {
    const prev = this.rt;
    this.rt = rt;
    try {
      return fn();
    } finally {
      this.rt = prev;
    }
  }

  /** The runtime of a dimension, created (and its chunks streamed) on first use. */
  runtime(id: string): DimRuntime {
    return this.runtimes.get(id) ?? this.createRuntime(this.dimensionDef(id));
  }

  /** A dimension that exists and is enabled in this build. */
  dimensionDef(id: string): DimensionDef {
    const def = this.content.dimensions.get(id);
    if (!def || !dimensionEnabled(def)) throw new GameError(`Unknown dimension "${id}"`, { subsystem: 'server', code: 'server.unknown_dimension' });
    return def;
  }

  /** The dimension runtime a player is in. */
  runtimeOf(player: ServerPlayer): DimRuntime {
    return this.runtime(player.dim);
  }

  private constructor(content: GameContent, storage: WorldStorage, meta: WorldMeta, makeSource: (seedText: string, dimension: string) => ChunkSource, config: ServerConfig, recovered: boolean) {
    this.content = content;
    this.storage = storage;
    this.meta = meta;
    this.config = config;
    this.recoveredFromCrash = recovered;
    this.makeSource = makeSource;
    this.random = new Random(streamSeed(parseSeed(meta.seed), 'server/gameplay') ^ (meta.worldTime | 0));
    this.trading = new Trading(content.trades);
    this.rt = this.createRuntime(content.dimensions.get(OVERWORLD)!);
    this.registerCommands();
  }

  /**
   * Builds a dimension's world and every system that lives in it, wired to this server. While it
   * is built the new runtime is current, so the hooks below (which read this.world, this.creatures
   * and so on) are written exactly as for a single world; they run later with their own dimension
   * current, because the server only ever ticks or acts in one dimension at a time (see inDim).
   */
  private createRuntime(def: DimensionDef): DimRuntime {
    const content = this.content;
    const world = new World(content.blocks, def);
    const light = new LightEngine(world);
    const streamer = new ChunkStreamer(world, content, light, this.storage, this.makeSource(this.meta.seed, def.id), def.id, this.config.budgets);
    const rt = { def, world, light, streamer, blockUpdates: [], neighbourQueue: [] } as unknown as Mutable<DimRuntime>;
    streamer.chunkFilter = (cx, cz) => this.inDim(rt, () => this.chunkAllowed(cx, cz));
    this.runtimes.set(def.id, rt);
    const prev = this.rt as DimRuntime | undefined;
    this.rt = rt;
    this.streamer.onChunkUnload = (chunk) => this.handleChunkUnload(chunk);
    this.streamer.onChunkCorrupt = (cx, cz, code) => {
      this.broadcast({ t: 'notice', level: 'error', key: 'notice.chunk_corrupt', params: { cx, cz, code } });
    };
    this.streamer.onSaveError = (_e, count) => {
      this.broadcast({ t: 'notice', level: 'error', key: 'notice.save_failed', params: { count } });
    };
    rt.itemEntities = new ItemEntities(this.world, content.blocks, content.items);
    rt.creatures = new CreatureSystem(content, this.world, this.itemEntities, this.random);
    rt.fire = new FireSystem(this.world, content.blocks, this.random, {
      setBlock: (x, y, z, state) => void this.setBlock(x, y, z, state),
      rainingAt: (x, y, z) => this.rainingAt(x, y, z),
      // Fire reaching a blast keg lights its fuse instead of burning it.
      burned: (x, y, z, state) => {
        if (!this.content.blocks.hasTag(state, 'explosive')) return false;
        this.setBlock(x, y, z, this.content.blocks.airState);
        this.creatures.primeKeg(x, y, z, 80);
        return true;
      },
    });
    rt.signals = new SignalSystem(this.world, content.blocks, {
      setBlock: (x, y, z, state) => void this.setBlock(x, y, z, state),
      sound: (name, x, y, z) => this.playSound(name, x, y, z),
      occupied: (x, y, z, kind) => this.cellOccupied(x, y, z, kind),
      containerSignal: (x, y, z) => this.containerSignal(x, y, z),
      daylight: (x, y, z) => {
        const sky = this.world.getLight(x, y, z) >> 4;
        const len = this.dimension.dayLength;
        const f = (((this.meta.dayTime % len) + len) % len) / len;
        // Brightest at noon (f = 0.25), nothing at night.
        const sun = f < 0.5 ? Math.sin(f * 2 * Math.PI) : 0;
        const weather = this.meta.weather.kind === 'clear' ? 1 : this.meta.weather.kind === 'rain' ? 0.75 : 0.5;
        return Math.round(sky * Math.min(1, sun * 1.4) * weather);
      },
      prime: (x, y, z) => {
        this.setBlock(x, y, z, this.content.blocks.airState);
        this.creatures.primeKeg(x, y, z, 80);
      },
    });
    this.streamer.onChunkReady = (chunk) => this.signals.chunkReady(chunk);
    rt.explosions = new ExplosionSystem(this.world, content.blocks, this.random, {
      setBlock: (x, y, z, state) => void this.setBlock(x, y, z, state),
      destroyed: (x, y, z, state, power) => {
        const blocks = this.content.blocks;
        // Kegs caught in a blast go off a moment later rather than dropping.
        if (blocks.hasTag(state, 'explosive')) {
          this.setBlock(x, y, z, blocks.airState);
          this.creatures.primeKeg(x, y, z, 10 + Math.floor(this.random.float() * 20));
          return;
        }
        for (const drop of this.content.loot.blockDrops(state, { random: this.random, explosionRadius: power }, true)) this.itemEntities.spawnAtBlock(drop, x, y, z, this.random);
      },
    });
    rt.growth = new GrowthSystem(this.world, content, this.random, {
      setBlock: (x, y, z, state) => void this.setBlock(x, y, z, state),
      magmaTick: (x, y, z) => {
        // Magma now and then lights something flammable near it.
        for (let n = 0; n < 2; n++) {
          const fx = x + Math.floor(this.random.float() * 3) - 1;
          const fy = y + 1 + Math.floor(this.random.float() * 2);
          const fz = z + Math.floor(this.random.float() * 3) - 1;
          const near = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].some(([dx, dy, dz]) => this.fire.flammability(this.world.getState(fx + dx!, fy + dy!, fz + dz!)) > 0);
          if (near) this.fire.ignite(fx, fy, fz);
        }
      },
    });
    rt.fluids = new FluidSystem(this.world, content.blocks, {
      setBlock: (x, y, z, state) => void this.setBlock(x, y, z, state),
      washedAway: (x, y, z, state) => {
        for (const drop of this.content.loot.blockDrops(state, { random: this.random }, true)) this.itemEntities.spawnAtBlock(drop, x, y, z, this.random);
      },
    });
    this.creatures.onNotify = (playerId, key, params) => this.players.find((q) => q.id === playerId)?.endpoint.send({ t: 'notice', level: 'info', key, params });
    this.creatures.onBred = (playerId) => {
      const p = this.players.find((q) => q.id === playerId);
      if (!p) return;
      p.items.xp += 1 + Math.floor(this.random.float() * 4);
      p.stats.add('animals_bred');
    };
    this.creatures.onSetBlock = (x, y, z, state) => void this.setBlock(x, y, z, state);
    this.creatures.onDoor = (x, y, z, open) => {
      const state = this.world.getState(x, y, z);
      if (this.content.blocks.getProperty(state, 'open') !== String(open)) this.toggleOpening(x, y, z, state, null);
    };
    this.creatures.onRemoved = (c) => {
      if (c.container) this.itemSystem.closeContainer(this.players, c.container);
    };
    this.creatures.onDismount = (playerId) => {
      const p = this.players.find((q) => q.id === playerId);
      if (p) this.dismount(p);
    };
    this.creatures.onExplode = (x, y, z, power) => this.explode(x, y, z, power);
    this.creatures.onHitPlayer = (playerId, damage, by, kind, fromX, fromZ) => {
      const p = this.players.find((q) => q.id === playerId);
      if (!p || p.phase !== 'playing') return;
      if (kind === 'player_shot') return void this.hitPlayer(p, damage, kind, this.players.find((q) => q.id === by)?.name ?? by, fromX, fromZ);
      this.creatures.ownerHurtBy(p.id, by, fromX, fromZ);
      this.hitPlayer(p, damage, kind, by, fromX, fromZ);
    };
    this.creatures.onKill = (playerId, c, xp) => {
      const p = this.players.find((q) => q.id === playerId);
      if (!p) return;
      p.items.xp += xp;
      p.dirty = true;
      p.stats.add('creatures_killed');
      p.stats.addFor('killed', c.def.id);
    };
    rt.blockEntities = new BlockEntities(this.world, content.blocks, content.items, content.recipes);
    this.blockEntities.rollLoot = (table, seed) => this.content.loot.roll(table, { random: new Random(seed) });
    rt.machines = new Machines(this.world, content, this.blockEntities, this.random, {
      setBlock: (x, y, z, state) => void this.setBlock(x, y, z, state),
      sound: (name, x, y, z) => this.playSound(name, x, y, z),
      breakBlock: (x, y, z, state) => {
        for (const drop of this.content.loot.blockDrops(state, { random: this.random }, true)) this.itemEntities.spawnAtBlock(drop, x, y, z, this.random);
      },
      shoveBodies: (cells, d) => this.shoveBodies(cells, d),
      throwItem: (stack, x, y, z, vx, vy, vz) => void this.itemEntities.spawn(stack, x, y, z, vx, vy, vz),
      shootArrow: (x, y, z, dx, dy, dz) => void this.creatures.fireArrow('', x, y, z, dx, dy, dz, 0.7),
      primeKeg: (x, y, z) => void this.creatures.primeKeg(x, y, z, 80),
      fertilize: (x, y, z) => this.growth.fertilize(x, y, z),
      ignite: (x, y, z) => this.fire.ignite(x, y, z),
      animate: (pieces) => {
        if (pieces.length === 0) return;
        const flat = pieces.flatMap((q) => [q.x, q.y, q.z, q.state, q.d[0], q.d[1], q.d[2], q.hide ? 1 : 0]);
        const key = chunkKey(blockToChunk(pieces[0]!.x), blockToChunk(pieces[0]!.z));
        for (const p of this.players) if (p.sent.has(key)) p.endpoint.send({ t: 'piston', pieces: flat });
      },
      placeCart: (creature, x, y, z) => {
        const t = this.content.blocks.defOf(this.world.getState(x, y, z)).modelType;
        if (t !== 'rail' && t !== 'rail_powered') return false;
        return this.creatures.spawn(creature, x + 0.5, y, z + 0.5, { persistent: true }) !== null;
      },
    });
    rt.hoppers = new Hoppers(this.world, content, this.blockEntities, {
      creatureStorage: (x, y, z) => {
        for (const c of this.creatures.all.values()) if (c.container && Math.floor(c.x) === x && Math.floor(c.y + 0.1) === y && Math.floor(c.z) === z) return c.container;
        return null;
      },
      takeItems: (minX, minY, minZ, maxX, maxY, maxZ, take) => {
        for (const e of [...this.itemEntities.all.values()]) {
          if (e.x < minX || e.x >= maxX || e.y < minY || e.y >= maxY || e.z < minZ || e.z >= maxZ) continue;
          const n = take(e.stack);
          if (n <= 0) continue;
          if (n >= e.stack.count) this.itemEntities.remove(e.id);
          else e.stack = { ...e.stack, count: e.stack.count - n };
          break;
        }
      },
      throwItem: (stack, x, y, z) => void this.itemEntities.spawn(stack, x, y, z, 0, -0.2, 0, 4),
    });
    for (const t of ['piston', 'facing6', 'hopper', 'chute']) this.signals.machineTypes.add(t);
    this.signals.hooks.machine = (x, y, z, state, power) => {
      const t = this.content.blocks.defOf(state).modelType;
      if (t === 'hopper' || t === 'chute') this.hoppers.onPower(x, y, z, state, power, (ax, ay, az, st) => void this.setBlock(ax, ay, az, st));
      else this.machines.onPower(x, y, z, state, power);
    };
    rt.itemSystem = new ItemSystem(content, this.itemEntities, this.blockEntities);
    this.itemSystem.trading = this.trading;
    this.creatures.onVillagerWork = (c) => {
      if (c.villager) this.trading.restock(c.villager);
    };
    this.itemSystem.onTraded = (p, villager, index, times) => {
      this.trading.traded(villager, index, times, this.random);
      // A little experience for the player too, and a statistic.
      p.items.xp += 2 * times;
      (p as ServerPlayer).stats.add('trades', times);
    };
    this.blockEntities.onChanged = (be) => {
      this.itemSystem.onBlockEntityChanged(this.players, be);
      this.signals.containerChanged(be.x, be.y, be.z);
    };
    this.itemSystem.onContainerEdited = (be) => this.signals.containerChanged(be.x, be.y, be.z);
    rt.survival = new SurvivalSystem(content, this.world, this.itemSystem, this.itemEntities, this.random, this.meta.difficulty, {
      onLand: (_p, x, y, z) => this.growth.trample(x, y, z),
      sound: (name, x, y, z) => this.playSound(name, x, y, z),
      onDeath: (p, cause, by) => {
        const params: Record<string, string> = { name: p.name, ...(by ? { creature: this.content.creatures.get(by) ? `@creature.${by.replace(':', '.')}` : by } : {}) };
        for (const other of this.allPlayers) if (other !== p && other.phase === 'playing') other.endpoint.send({ t: 'notice', level: 'info', key: `deaths.${cause}`, params });
        log.info('Player died', { player: p.id, cause });
      },
    });
    this.survival.rainingAt = (x, y, z) => this.rainingAt(x, y, z);
    this.itemSystem.onCrafted = (p, stacks) => {
      for (const st of stacks) (p as ServerPlayer).stats.addFor('crafted', st.item, st.count);
    };
    this.itemSystem.onChestOpenChanged = (be, open) => {
      const key = chunkKey(blockToChunk(be.x), blockToChunk(be.z));
      for (const p of this.players) if (p.sent.has(key)) p.endpoint.send({ t: 'chestLid', x: be.x, y: be.y, z: be.z, open });
    };
    this.blockEntities.onLitChanged = (be) => {
      const state = this.world.getState(be.x, be.y, be.z);
      const lit = this.content.blocks.withProperty(state, 'lit', be.lit ? 'true' : 'false');
      if (lit !== state) this.setBlock(be.x, be.y, be.z, lit);
    };
    this.blockEntities.onRemoved = (be) => {
      this.itemSystem.onBlockEntityRemoved(this.players, be);
      if (be.type === 'sign' || be.type === 'banner') this.sendDecor(be.x, be.y, be.z, null);
    };
    const items = this.itemEntities;
    const bes = this.blockEntities;
    const creatures = this.creatures;
    // Saved entities of each chunk: dropped items and creatures, each restored by its own system.
    const restoreAll = (chunk: Chunk, report: boolean): void => {
      const recs = chunk.savedEntities;
      const a = items.restore(recs.filter((r) => r.type !== 'lw:creature'));
      const b = creatures.restore(recs.filter((r) => r.type === 'lw:creature'));
      if (report && a.skipped + b.skipped > 0) log.warn('Skipped saved entities this build does not understand', { cx: chunk.cx, cz: chunk.cz, skipped: a.skipped + b.skipped });
      chunk.savedEntities = [];
    };
    this.streamer.liveData = {
      has: (chunk) => bes.has(chunk) || items.snapshotChunk(chunk.cx, chunk.cz).length > 0 || creatures.snapshotChunk(chunk.cx, chunk.cz).length > 0,
      snapshot: (chunk) => {
        bes.snapshot(chunk);
        chunk.savedEntities = [...items.snapshotChunk(chunk.cx, chunk.cz), ...creatures.snapshotChunk(chunk.cx, chunk.cz)];
      },
      detach: (chunk) => {
        bes.detach(chunk);
        chunk.savedEntities = [...items.captureChunk(chunk.cx, chunk.cz), ...creatures.captureChunk(chunk.cx, chunk.cz)];
      },
      reattach: (chunk) => {
        bes.restore(chunk);
        restoreAll(chunk, false);
      },
      restore: (chunk) => {
        bes.restore(chunk);
        restoreAll(chunk, true);
      },
    };
    this.world.onBlockChange((x, y, z, oldState, newState) => this.handleBlockChange(x, y, z, oldState, newState));
    this.meta.arenas ??= [];
    // A boss's effects always land in its own dimension, whoever set them off.
    rt.bosses = new BossSystem(this.creatures, world, content.blocks, def.id, this.meta.arenas as BossArena[], {
      setBlock: (x, y, z, state) => void this.inDim(rt, () => this.setBlock(x, y, z, state)),
      hitPlayer: (id, damage, by, fromX, fromZ, throwUp) => {
        this.creatures.onHitPlayer?.(id, damage, by, 'creature', fromX, fromZ);
        const p = this.players.find((q) => q.id === id);
        if (p && !p.dead) p.endpoint.send({ t: 'knockback', vx: 0, vy: throwUp, vz: 0 });
      },
      sound: (name, x, y, z) => this.inDim(rt, () => this.playSound(name, x, y, z)),
      notice: (players, key, params) => {
        for (const p of players) p.send({ t: 'notice', level: 'warn', key, ...(params ? { params } : {}) });
      },
      defeated: (arena) => this.inDim(rt, () => this.bossDefeated(arena)),
    });
    this.creatures.bossBrain = (c, players) => this.bosses.think(c, players as unknown as readonly BossPlayer[]);
    // Physics and life that differ by realm.
    this.creatures.gravityScale = def.gravityScale;
    this.creatures.spawnCategories = new Set(def.spawnCategories);
    this.creatures.brightSky = def.sky.mode === 'fixed' && (def.sky.light ?? 0) >= 0.5;
    this.itemEntities.gravityScale = def.gravityScale;
    this.survival.gravityScale = def.gravityScale;
    if (prev) this.rt = prev;
    if (def.id !== OVERWORLD) log.info('Dimension loaded', { dimension: def.id });
    return rt;
  }

  /* ---------------------------------------------------------------------------------------- */
  /* World creation and opening                                                                */
  /* ---------------------------------------------------------------------------------------- */

  /** Creates and stores metadata for a new world, including a stable spawn point on dry land. */
  static async createWorld(store: KeyValueStore, content: GameContent, options: CreateWorldOptions): Promise<WorldMeta> {
    const name = options.name.trim().slice(0, 64) || 'New World';
    const seedText = options.seed.trim() === '' ? String(Math.floor(Math.random() * 2 ** 48)) : options.seed.trim().slice(0, 64);
    const now = Date.now();
    const meta: WorldMeta = {
      formatVersion: SAVE_FORMAT_VERSION,
      id: makeWorldId(name, (now ^ Math.floor(Math.random() * 0xffffffff)) >>> 0),
      name,
      seed: seedText,
      generationVersion: GENERATION_VERSION,
      contentFingerprint: content.fingerprint,
      createdAt: now,
      lastPlayedAt: now,
      playTimeTicks: 0,
      worldTime: 0,
      dayTime: 1000,
      timeFrozen: false,
      defaultMode: options.mode,
      difficulty: options.difficulty ?? 'normal',
      weather: { kind: 'clear', ticks: 12000 },
      rules: { creatureSpawning: true, weatherCycle: true },
      spawn: GameServer.findWorldSpawn(content, seedText),
      sessionOpen: false,
    };
    await new WorldStorage(store, meta.id).saveMeta(meta);
    return meta;
  }

  /**
   * Picks the world spawn: the nearest column to the origin that is dry land. Uses the generator's
   * analytic queries, so no chunks need to exist yet and the result depends only on the seed.
   */
  static findWorldSpawn(content: GameContent, seedText: string): { x: number; y: number; z: number } {
    const gen = createOverworld(content, parseSeed(seedText));
    const sea = content.overworld.seaLevel;
    const avoid = new Set(['ocean', 'shore', 'river']);
    let fallback: { x: number; y: number; z: number } | null = null;
    for (let ring = 0; ring <= 96; ring++) {
      for (let i = -ring; i <= ring; i++) {
        for (const [dx, dz] of ring === 0 ? [[0, 0]] : [[i, -ring], [i, ring], [-ring, i], [ring, i]]) {
          const x = dx! * 24 + 8;
          const z = dz! * 24 + 8;
          const column = gen.debugColumn(x, z);
          if (column.targetHeight < sea + 2) continue;
          const y = gen.surfaceYAt(x, z);
          if (y < sea + 1) continue;
          const spot = { x: x + 0.5, y: y + 1, z: z + 0.5 };
          fallback ??= spot;
          const category = content.biomes.defs.require(column.biome).category;
          if (!avoid.has(category) && column.roughness < 9) return spot;
        }
      }
    }
    // An all-ocean neighbourhood: any land found, otherwise the sea surface at the origin.
    return fallback ?? { x: 8.5, y: sea + 1, z: 8.5 };
  }

  /** Opens an existing world. Fails with a clear error if it is missing, locked, damaged or too new. */
  static async open(
    store: KeyValueStore,
    worldId: string,
    content: GameContent,
    makeSource: (seedText: string, dimension: string) => ChunkSource,
    config: Partial<ServerConfig> = {},
  ): Promise<GameServer> {
    const storage = new WorldStorage(store, worldId);
    await storage.acquire();
    try {
      const meta = await storage.loadMeta();
      if (!meta) {
        throw new GameError(`World "${worldId}" does not exist`, { subsystem: 'save', code: 'save.world_missing', recovery: 'Pick another world or create a new one.' });
      }
      if (meta.generationVersion > GENERATION_VERSION) {
        throw new GameError(`World "${meta.name}" was generated by a newer version of the game`, {
          subsystem: 'save',
          code: 'save.generation_too_new',
          context: { world: meta.generationVersion, supported: GENERATION_VERSION },
          recovery: 'Update the game to open this world. Nothing was changed.',
        });
      }
      const recovered = meta.sessionOpen;
      if (recovered) log.warn('World was not shut down cleanly last time; loading the last saved state', { world: meta.id });
      if (config.backups) await backupIfDue(store, worldId, recovered);
      meta.sessionOpen = true;
      meta.lastPlayedAt = Date.now();
      await storage.saveMeta(meta);
      const server = new GameServer(content, storage, meta, makeSource, { ...DEFAULT_SERVER_CONFIG, ...config }, recovered);
      for (const [name, raw] of await storage.loadStructures()) {
        try {
          server.structures.set(name, resolveTemplates({ templates: { [name]: raw as RawTemplate }, sets: [] }, content.blocks).get(name)!);
        } catch (e) {
          log.error('A saved structure does not fit this version of the game', { name, error: describeError(e) });
        }
      }
      log.info('World opened', { world: meta.id, seed: '[hidden]', generationVersion: meta.generationVersion, worldTime: meta.worldTime });
      return server;
    } catch (e) {
      await storage.releaseLock();
      throw e;
    }
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Connections                                                                               */
  /* ---------------------------------------------------------------------------------------- */

  /** Accepts any endpoint; inbound data is treated as unknown and validated before use. */
  connect(endpoint: Endpoint<ServerMessage, never>, address = ''): ServerPlayer {
    const player = new ServerPlayer(endpoint);
    player.address = address;
    player.netId = this.nextNetId--;
    player.editTokens = this.config.editsPerSecond;
    this.allPlayers.push(player);
    endpoint.onClose = () => this.disconnect(player);
    endpoint.onMessage = (raw: unknown) => this.receive(player, raw);
    return player;
  }

  private disconnect(player: ServerPlayer): void {
    this.inDim(this.runtimeOf(player), () => this.disconnectHere(player));
  }

  private disconnectHere(player: ServerPlayer): void {
    if (player.riding) {
      const c = this.creatures.all.get(player.riding);
      if (c) this.creatures.dismount(c);
      player.riding = 0;
    }
    this.creatures.forgetPlayer(player.id);
    if (player.phase === 'closed') return;
    this.editor.forget(player.id);
    const wasPlaying = player.phase === 'playing' || player.phase === 'spawning';
    player.phase = 'closed';
    const i = this.allPlayers.indexOf(player);
    if (i >= 0) this.allPlayers.splice(i, 1);
    // Crafting grids and the cursor go back into the inventory before it is saved.
    this.itemSystem.closeAll(player);
    if (wasPlaying && !player.isNew) void this.savePlayer(player).catch((e) => log.error('Saving player on disconnect failed', { player: player.id, error: describeError(e) }));
    if (player.id) log.info('Player left', { player: player.id });
    if (wasPlaying) {
      this.record(player.id, 'left', '');
      this.announce(player, 'server.left');
    }
  }

  /** Adds to the audit log: refused actions, commands, joins, and who removed whom. */
  record(who: string, event: string, detail: string): void {
    const entry = { tick: this.tickCount, player: who, event, detail };
    this.auditLog.push(entry);
    if (this.auditLog.length > 500) this.auditLog.splice(0, this.auditLog.length - 500);
    this.config.onAudit?.(entry);
  }

  private audit(player: ServerPlayer, event: string, detail: string): void {
    player.violations++;
    this.record(player.id || `(${player.address || 'handshake'})`, event, detail);
    log.debug('Rejected client action', { player: player.id, event, detail });
    if (player.violations > MAX_VIOLATIONS) {
      log.warn('Disconnecting client after repeated invalid messages', { player: player.id, violations: player.violations });
      player.endpoint.close();
    }
  }

  private receive(player: ServerPlayer, raw: unknown): void {
    if (player.phase === 'closed' || this.shuttingDown) return;
    if (++player.messagesThisTick > MAX_MESSAGES_PER_TICK) {
      if (player.messagesThisTick === MAX_MESSAGES_PER_TICK + 1) this.audit(player, 'rate_limit', 'too many messages in one tick');
      return;
    }
    const msg = validateClientMessage(raw);
    if (!msg) {
      this.audit(player, 'malformed_message', typeof raw === 'object' && raw !== null ? String((raw as { t?: unknown }).t).slice(0, 24) : typeof raw);
      return;
    }
    try {
      // Everything a player does happens in the dimension they are in.
      player.items.usingOff = 'off' in msg && msg.off === true;
      this.inDim(this.runtimeOf(player), () => this.handle(player, msg));
    } catch (e) {
      // A handler bug must not take the server down or be triggerable into a crash loop by a client.
      log.error('Message handler failed', { type: msg.t, player: player.id, error: describeError(e) });
    } finally {
      player.items.usingOff = false;
    }
  }

  private handle(player: ServerPlayer, msg: ClientMessage): void {
    if (player.phase === 'handshake') {
      if (msg.t === 'hello') this.handleHello(player, msg);
      else this.audit(player, 'out_of_order', `${msg.t} before hello`);
      return;
    }
    // The dead can only come back, talk to the server about the session, or use commands.
    if (player.dead && !['respawn', 'ping', 'viewDistance', 'command', 'closeWindow'].includes(msg.t)) return;
    // Riding: the mount carries the player; only the look direction comes from their moves.
    if (player.riding && msg.t === 'move') {
      player.yaw = msg.yaw;
      player.pitch = msg.pitch;
      return;
    }
    // In bed the player stays put until they get up.
    if (player.sleeping && ['move', 'break', 'place', 'dig', 'use', 'useItem', 'dropHeld', 'openInventory'].includes(msg.t)) return;
    if (msg.t === 'attack' || msg.t === 'place' || (msg.t === 'break' && player.mode === 'build')) player.events.push('attack');
    switch (msg.t) {
      case 'hello':
        this.audit(player, 'out_of_order', 'duplicate hello');
        break;
      case 'respawn':
        if (player.phase === 'playing') this.handleRespawn(player);
        break;
      case 'attack':
        if (player.phase === 'playing') this.handleAttack(player, msg.id);
        break;
      case 'interact':
        if (player.phase === 'playing') this.handleInteract(player, msg.id);
        break;
      case 'steer': {
        const c = player.riding ? this.creatures.all.get(player.riding) : undefined;
        if (c && c.rider === player.id) c.steer = { forward: msg.forward, strafe: msg.strafe, jump: msg.jump, yaw: msg.yaw };
        break;
      }
      case 'dismount':
        this.dismount(player);
        break;
      case 'signText':
        if (player.phase === 'playing') this.editSign(player, msg.x, msg.y, msg.z, msg.lines);
        break;
      case 'tradeSelect':
        if (player.phase !== 'playing') break;
        if (this.itemSystem.setRune(player, msg.window, msg.index)) {
          player.stats.add('runes_set');
          this.playSound('portal', player.x, player.y + 1, player.z);
        } else this.itemSystem.selectTrade(player, msg.window, msg.index);
        break;
      case 'book':
        if (player.phase === 'playing') this.writeBook(player, msg.pages, msg.title);
        break;
      case 'leaveBed':
        if (player.sleeping) this.wake(player, false);
        break;
      case 'requestCommands':
        player.endpoint.send({ t: 'commands', list: this.commands.describe(this.permissionOf(player)).filter((c) => this.config.access || !DEDICATED_ONLY.includes(c.name)) });
        break;
      case 'requestStats':
        player.endpoint.send({ t: 'playerStats', values: player.stats.serialize() });
        break;
      case 'move':
        if (player.phase === 'playing') this.handleMove(player, msg);
        break;
      case 'break':
        if (player.phase === 'playing') this.handleBreak(player, msg.x, msg.y, msg.z);
        break;
      case 'place':
        if (player.phase === 'playing') this.handlePlace(player, msg);
        break;
      case 'viewDistance':
        player.viewDistance = Math.max(MIN_VIEW_DISTANCE, Math.min(this.config.maxViewDistance, msg.value));
        player.neededFor = '';
        break;
      case 'say':
        if (this.mayTalk(player)) this.chat(player.name, msg.text.trim());
        break;
      case 'command':
        this.handleCommand(player, msg.text);
        break;
      case 'ping':
        player.endpoint.send({ t: 'pong', time: msg.time });
        break;
      case 'dig':
        if (player.phase !== 'playing') break;
        if (msg.action === 'abort') player.dig = null;
        else if (isMortal(player.mode)) player.dig = { x: msg.x, y: msg.y, z: msg.z, tick: this.tickCount };
        break;
      case 'select':
        player.items.selected = msg.slot;
        player.dig = null;
        break;
      case 'use':
        if (player.phase === 'playing') this.handleUse(player, msg.x, msg.y, msg.z);
        break;
      case 'fillRecipe':
        // A refused fill (e.g. the ingredients were used up a moment ago) is normal play, not abuse.
        if (player.phase === 'playing') this.itemSystem.fillRecipe(player, msg.window, msg.recipe, msg.all);
        break;
      case 'useItem':
        if (player.phase !== 'playing' || player.mode === 'spectate') break;
        if (msg.state === 'stop') {
          this.survival.stopEating(player);
          this.releaseBow(player);
          player.shieldSlot = -1;
        } else if (!this.itemSystem.useHeld(player) && !this.raiseShield(player) && !this.startBow(player) && !this.useFishingPole(player) && !this.placeRaft(player) && !this.useBucket(player)) this.survival.startEating(player);
        break;
      case 'swapHands':
        if (player.phase !== 'playing' || player.mode === 'spectate') break;
        this.survival.stopEating(player);
        player.drawingSince = -1;
        player.shieldSlot = -1;
        player.dig = null;
        this.itemSystem.swapHands(player);
        break;
      case 'openInventory':
        if (player.phase === 'playing' && player.mode !== 'spectate') this.itemSystem.openInventory(player);
        break;
      case 'closeWindow':
        this.itemSystem.close(player, msg.window);
        break;
      case 'windowOp':
        if (player.phase === 'playing' && !this.itemSystem.applyOp(player, msg)) {
          // Rejected or no-op: the client gets the true contents back on the next flush.
        }
        break;
      case 'dropHeld':
        if (player.phase === 'playing' && player.mode !== 'spectate') this.itemSystem.dropHeld(player, msg.all);
        break;
      case 'creativeSet': {
        if (player.mode !== 'build') {
          this.audit(player, 'creative_set', 'creativeSet outside build mode');
          break;
        }
        const def = this.content.items.get(msg.item);
        if (!def) break;
        player.items.inventory.slots[msg.slot] = { item: def.id, count: def.maxStack };
        player.items.inventory.markChanged();
        break;
      }
    }
  }

  /** Tells a client why it has to go, then closes the connection. */
  endSession(player: ServerPlayer, code: RejectCode, detail: string): void {
    this.record(player.id || `(${player.address})`, code, detail);
    player.endpoint.send({ t: 'reject', code, detail });
    player.endpoint.close();
  }

  private handleHello(player: ServerPlayer, msg: Extract<ClientMessage, { t: 'hello' }>): void {
    const reject = (code: RejectCode, detail: string): void => this.endSession(player, code, detail);
    if (msg.protocol !== PROTOCOL_VERSION) return reject('protocol_mismatch', `server ${PROTOCOL_VERSION}, client ${msg.protocol}`);
    if (msg.content !== this.content.fingerprint) return reject('content_mismatch', 'content packs differ');
    const id = playerIdOf(msg.name);
    if (id.length === 0) return reject('bad_hello', 'name has no usable characters');
    const access = this.config.access;
    const refused = access?.admit(id, msg.name, msg.token, player.address);
    if (refused) return reject(refused, access?.get(id)?.ban?.reason ?? '');
    const same = this.allPlayers.find((p) => p !== player && p.id === id);
    if (same) {
      // The same person coming back after a dropped connection takes over from the old one. Only
      // tokens prove that; without them the first one stays.
      if (!access) return reject('already_connected', 'that player is already connected');
      this.endSession(same, 'replaced', '');
    }
    if (this.allPlayers.filter((p) => p.phase !== 'handshake').length >= this.config.maxPlayers) return reject('server_full', `${this.config.maxPlayers} players`);

    player.id = id;
    player.name = msg.name;
    player.skin = msg.skin ?? DEFAULT_SKIN;
    player.viewDistance = Math.max(MIN_VIEW_DISTANCE, Math.min(this.config.maxViewDistance, msg.viewDistance));
    player.mode = this.meta.defaultMode;
    player.phase = 'loading';
    const spawn = this.meta.spawn ?? { x: 8.5, y: this.dimension.seaLevel + 1, z: 8.5 };
    player.x = spawn.x;
    player.y = spawn.y;
    player.z = spawn.z;

    void this.storage
      .loadPlayer(id)
      .then(
        (record) => record,
        (e: unknown) => {
          // Damaged player data is reported and the player starts at the world spawn; the bad record stays on disk.
          log.error('Player data could not be read; using the world spawn', { player: id, error: describeError(e) });
          player.endpoint.send({ t: 'notice', level: 'error', key: 'notice.player_data_damaged' });
          return null;
        },
      )
      .then((record) => {
        if (player.phase !== 'loading') return;
        if (record) {
          player.x = record.x;
          player.y = record.y;
          player.z = record.z;
          player.yaw = record.yaw;
          player.pitch = record.pitch;
          player.mode = record.mode;
          player.flying = record.flying && !isMortal(record.mode);
          player.vitals = sanitizeVitals(record.vitals);
          player.effects.restore(record.effects);
          player.stats.restore(record.stats);
          const sp = record.spawnPoint as { x?: unknown; y?: unknown; z?: unknown } | null | undefined;
          const spDim = (sp as { dim?: unknown } | null | undefined)?.dim;
          player.spawnPoint =
            sp && Number.isInteger(sp.x) && Number.isInteger(sp.y) && Number.isInteger(sp.z)
              ? { x: sp.x as number, y: sp.y as number, z: sp.z as number, ...(typeof spDim === 'string' && spDim !== OVERWORLD ? { dim: spDim } : {}) }
              : null;
          // Back in the dimension they left from, if this build still has it.
          const saved = this.content.dimensions.get(record.dimension);
          if (saved && dimensionEnabled(saved)) player.dim = saved.id;
          else if (record.dimension !== OVERWORLD) {
            log.warn('Player was in a dimension this build does not have; starting at the world spawn', { player: id, dimension: record.dimension });
            player.x = spawn.x;
            player.y = spawn.y;
            player.z = spawn.z;
          }
          if (record.dead) {
            // Quit while dead: come back to life at the world spawn.
            player.dim = OVERWORLD;
            player.vitals = newVitals();
            player.x = spawn.x;
            player.y = spawn.y;
            player.z = spawn.z;
          }
          const rejected = this.itemSystem.restore(player.items, record);
          if (rejected > 0) log.warn('Some saved inventory stacks were invalid and were removed', { player: id, rejected });
          player.isNew = false;
        }
        player.phase = 'spawning';
        const def = this.runtimeOf(player).def;
        player.endpoint.send({
          t: 'welcome',
          protocol: PROTOCOL_VERSION,
          playerId: player.id,
          worldName: this.meta.name,
          dimension: def.id,
          mode: player.mode,
          viewDistance: player.viewDistance,
          ticksPerSecond: this.content.physics.ticksPerSecond,
          dayLength: def.dayLength,
          recoveredFromCrash: this.recoveredFromCrash,
          spawn: this.meta.spawn,
        });
        this.sendTime(player);
        player.endpoint.send({ t: 'weather', kind: def.hasWeather ? this.meta.weather.kind : 'clear' });
        this.sendBorder(player);
        log.info('Player joined', { player: player.id, returning: !player.isNew });
        this.record(player.id, 'joined', player.address);
        this.announce(player, 'server.joined');
      });
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Spawning                                                                                  */
  /* ---------------------------------------------------------------------------------------- */

  private playerBox(x: number, y: number, z: number, shrink = 0): AABB {
    const p = this.content.physics.player;
    const box = AABB.fromFeet(x, y, z, p.width - shrink * 2, p.height - shrink);
    return box;
  }

  /**
   * Finds a collision-free standing position at or near (x,z), preferring `preferY`.
   * The search is deterministic: outward in rings, and upward within a column.
   */
  findSafePosition(x: number, preferY: number, z: number): { x: number; y: number; z: number } | null {
    const blocks = this.content.blocks;
    const world = this.world;
    for (let ring = 0; ring <= 8; ring++) {
      for (let dz = -ring; dz <= ring; dz++) {
        for (let dx = -ring; dx <= ring; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== ring) continue;
          const bx = Math.floor(x) + dx;
          const bz = Math.floor(z) + dz;
          if (!world.isLoaded(bx, bz)) continue;
          // Inside the dimension's playable band (never on top of a realm's roof).
          const def = this.dimension;
          const lo = Math.max(world.dim.minY + 1, def.buildMinY + 1);
          const hi = Math.min(world.maxY - 2, Math.min(world.getHeight(bx, bz), def.buildMaxY - 2) + 2, def.buildMaxY - 1);
          const startY = Math.max(lo, Math.min(Math.floor(preferY), hi));
          // Out from the asked height, up then down by turns (a cave floor below is as good as above).
          for (let k = 0; k <= hi - lo; k++) {
            for (const y of k === 0 ? [startY] : [startY + k, startY - k]) {
              if (y < lo || y > hi) continue;
              const below = world.getState(bx, y - 1, bz);
              if (blocks.solid[below] !== 1 || blocks.hasTag(below, 'hot')) continue;
              if (blocks.fluid[world.getState(bx, y, bz)] === 1) continue;
              if (isSpaceFree(world, blocks, this.playerBox(bx + 0.5, y, bz + 0.5))) return { x: bx + 0.5, y, z: bz + 0.5 };
            }
          }
        }
      }
    }
    return null;
  }

  private trySpawn(player: ServerPlayer): void {
    const chunk = this.world.getChunk(player.cx, player.cz);
    if (!chunk || chunk.status !== ChunkStatus.Ready) return;
    const blocks = this.content.blocks;
    let pos: { x: number; y: number; z: number } | null = null;
    if (!player.isNew && !player.respawning && (player.mode === 'spectate' || isSpaceFree(this.world, blocks, this.playerBox(player.x, player.y, player.z, 0.01)))) {
      pos = { x: player.x, y: player.y, z: player.z };
    } else if (player.arrival?.kind === 'portal') {
      pos = this.arriveByPortal(player, player.arrival.axis, player.arrival.linked);
      player.portalLocked = true;
    } else {
      pos = this.findSafePosition(player.x, player.y, player.z);
      // Arriving in a realm with nothing to stand on (open sky): a platform to stand on, never terrain.
      if (!pos && player.arriving && player.mode !== 'spectate') pos = this.buildPlatform(player.x, player.y, player.z);
      // Nothing to stand on nearby (open ocean, void): start hovering above the column instead of inside terrain.
      if (!pos) {
        pos = { x: player.x, y: Math.max(this.world.getHeight(Math.floor(player.x), Math.floor(player.z)) + 2, this.dimension.seaLevel + 2), z: player.z };
        player.flying = true;
      }
    }
    player.arriving = false;
    player.arrival = null;
    player.x = pos.x;
    player.y = pos.y;
    player.z = pos.z;
    if (player.isNew && player.mode === 'build') {
      // A new builder starts with a useful palette; survival players start empty-handed.
      BUILD_STARTER.forEach((item, i) => {
        if (this.content.items.get(item)) player.items.inventory.slots[i] = { item, count: this.content.items.maxStack(item) };
      });
      player.items.inventory.markChanged();
    }
    player.isNew = false;
    player.phase = 'playing';
    player.lastMoveTick = this.tickCount;
    player.dirty = true;
    if (player.mode === 'spectate') player.flying = true;
    this.correct(player, 'spawn');
    if (!player.respawning) player.endpoint.send({ t: 'mode', mode: player.mode });
    player.respawning = false;
  }

  /**
   * Back to life at the bed they last slept in, or the world spawn. Both may be in another
   * dimension (dying in a realm without beds brings you home).
   */
  private handleRespawn(player: ServerPlayer): void {
    if (!this.survival.respawn(player)) return;
    const bedDim = player.spawnPoint?.dim ?? OVERWORLD;
    const bedDef = this.content.dimensions.get(bedDim);
    const home = player.spawnPoint && bedDef && dimensionEnabled(bedDef) ? bedDim : OVERWORLD;
    if (home !== player.dim) {
      const bed = home === bedDim ? player.spawnPoint : null;
      const to = bed ? { x: bed.x + 0.5, y: bed.y + 1, z: bed.z + 0.5 } : (this.meta.spawn ?? { x: 8.5, y: 41, z: 8.5 });
      this.moveToDimension(player, home, to.x, to.y, to.z);
      player.respawning = true;
      return;
    }
    let spawn = this.meta.spawn ?? { x: 8.5, y: this.dimension.seaLevel + 1, z: 8.5 };
    const bed = player.spawnPoint;
    if (bed) {
      // A bed that is known to be gone (its chunk is loaded and it is not there) no longer counts.
      const loaded = this.world.isLoaded(bed.x, bed.z);
      if (loaded && this.content.blocks.defOf(this.world.getState(bed.x, bed.y, bed.z)).modelType !== 'bed') {
        player.spawnPoint = null;
        player.endpoint.send({ t: 'notice', level: 'warn', key: 'bed.missing' });
      } else spawn = { x: bed.x + 0.5, y: bed.y + 1, z: bed.z + 0.5 };
    }
    player.x = spawn.x;
    player.y = spawn.y;
    player.z = spawn.z;
    player.flying = player.mode === 'spectate';
    player.lastMoveTick = this.tickCount;
    player.dirty = true;
    this.survival.resetFall(player);
    // Placed like a joining player: once the chunk there is ready, at a free spot near it.
    player.respawning = true;
    player.phase = 'spawning';
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Movement                                                                                  */
  /* ---------------------------------------------------------------------------------------- */

  private correct(player: ServerPlayer, reason: 'spawn' | 'teleport' | 'correction' = 'correction'): void {
    player.support = null;
    if (reason !== 'correction') player.moveCredit = 1.5;
    player.endpoint.send({ t: 'position', id: ++player.positionId, x: player.x, y: player.y, z: player.z, yaw: player.yaw, pitch: player.pitch, flying: player.flying, reason });
  }

  /** In the air for two seconds without having come down: nothing on foot does that. */
  private hovering(player: ServerPlayer, at: { x: number; y: number; z: number }): boolean {
    const blocks = this.content.blocks;
    let held = !isSpaceFree(this.world, blocks, this.playerBox(at.x, at.y - 0.1, at.z, -0.05));
    for (const dy of [0, 0.9, 1.7]) {
      const s = this.world.getState(Math.floor(at.x), Math.floor(at.y + dy), Math.floor(at.z));
      held ||= blocks.fluid[s] === 1 || blocks.hasTag(s, 'climbable');
    }
    if (held || !player.support) player.support = { y: at.y, tick: this.tickCount };
    const gravity = this.dimension.gravityScale * player.effects.attributes.value('gravity');
    if (this.tickCount - player.support.tick < 40 / Math.max(0.1, gravity) || at.y < player.support.y - 1) return false;
    return true;
  }

  private handleMove(player: ServerPlayer, msg: Extract<ClientMessage, { t: 'move' }>): void {
    // Made before the client saw where the server put it: not judged, or one correction would cause the next.
    if (msg.ack !== player.positionId) return;
    const m = this.content.physics.movement;
    const ticks = Math.max(1, Math.min(20, this.tickCount - player.lastMoveTick));
    const dx = msg.x - player.x;
    const dy = msg.y - player.y;
    const dz = msg.z - player.z;
    // Fastest legitimate motion: sprint-flying horizontally, terminal velocity vertically.
    const perTick = (isMortal(player.mode) ? MAX_FOOT_SPEED : m.flySpeed * m.flySprintMultiplier + 0.3) * Math.max(1, player.effects.attributes.value('movement_speed'));
    player.moveCredit = Math.min(perTick * MOVE_BURST_TICKS + 1.5, player.moveCredit + perTick * Math.max(0, this.tickCount - player.lastMoveTick));
    player.lastMoveTick = this.tickCount;
    const maxH = player.moveCredit;
    const maxV = (m.terminalVelocity + 0.3) * ticks + 1.5;
    if (Math.hypot(dx, dz) > maxH || Math.abs(dy) > maxV) {
      this.audit(player, 'moved_too_fast', `${Math.hypot(dx, dz).toFixed(2)} blocks in ${ticks} ticks`);
      return this.correct(player);
    }
    if (msg.y < this.dimension.minY - 64 || msg.y > this.world.maxY + 256 || !this.world.isLoaded(Math.floor(msg.x), Math.floor(msg.z))) {
      return this.correct(player);
    }
    // The world border: no stepping past it (moving back in from outside is always allowed).
    const half = this.content.physics.player.width / 2;
    if (!this.insideBorder(msg.x, msg.z, half - 0.05) && Math.max(Math.abs(msg.x - this.border().x), Math.abs(msg.z - this.border().z)) > Math.max(Math.abs(player.x - this.border().x), Math.abs(player.z - this.border().z))) {
      return this.correct(player);
    }
    if (player.mode !== 'spectate') {
      // A player may not end a move inside solid blocks (unless already stuck, e.g. after a block was placed on them).
      const blocks = this.content.blocks;
      if (!isSpaceFree(this.world, blocks, this.playerBox(msg.x, msg.y, msg.z, 0.05)) && isSpaceFree(this.world, blocks, this.playerBox(player.x, player.y, player.z, 0.05))) {
        this.audit(player, 'moved_into_block', `${msg.x.toFixed(1)},${msg.y.toFixed(1)},${msg.z.toFixed(1)}`);
        return this.correct(player);
      }
    }
    if (isMortal(player.mode) && this.hovering(player, msg)) {
      this.audit(player, 'hovering', `at ${msg.x.toFixed(1)},${msg.y.toFixed(1)},${msg.z.toFixed(1)}`);
      // Put on the ground: sending them back to where they hang would change nothing.
      Object.assign(player, this.findSafePosition(player.x, player.y, player.z) ?? {});
      this.survival.resetFall(player);
      return this.correct(player);
    }
    player.moveCredit -= Math.hypot(dx, dz);
    const from = { x: player.x, y: player.y, z: player.z };
    player.x = msg.x;
    player.y = msg.y;
    player.z = msg.z;
    player.yaw = msg.yaw;
    player.pitch = msg.pitch;
    // Flight is a build/spectate ability; a survival client claiming it is corrected.
    const flying = (msg.flags & MoveFlag.Flying) !== 0;
    if (flying && isMortal(player.mode)) {
      this.audit(player, 'illegal_flight', 'flying in survival');
      player.flying = false;
      return this.correct(player);
    }
    player.flying = flying;
    player.onGround = msg.onGround;
    player.crouching = (msg.flags & MoveFlag.Crouch) !== 0;
    player.dirty = true;
    this.survival.onMove(player, from, (msg.flags & MoveFlag.Sprint) !== 0 && this.survival.canSprint(player));
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Block interaction                                                                         */
  /* ---------------------------------------------------------------------------------------- */

  /** Sends the true state of the given cells back to one player, undoing a mispredicted edit. */
  private resync(player: ServerPlayer, cells: readonly (readonly [number, number, number])[]): void {
    const updates = new Int32Array(cells.length * 4);
    cells.forEach(([x, y, z], i) => {
      updates[i * 4] = x;
      updates[i * 4 + 1] = y;
      updates[i * 4 + 2] = z;
      updates[i * 4 + 3] = this.world.getState(x, y, z);
    });
    player.endpoint.send({ t: 'blocks', updates });
  }

  /** Common checks for any block edit: mode, rate, position validity, chunk state and reach. */
  private canEdit(player: ServerPlayer, x: number, y: number, z: number): boolean {
    // Adventurers use the world as it is: no digging or building.
    if (player.mode === 'spectate' || player.mode === 'adventure') return false;
    if (player.editTokens < 1) {
      this.audit(player, 'edit_rate', 'block edits faster than allowed');
      return false;
    }
    if (!isBlockPosValid(x, y, z) || !this.world.inYRange(y)) return false;
    // The dimension's build limits and its world border.
    if (y < this.dimension.buildMinY || y > this.dimension.buildMaxY || !this.insideBorder(x + 0.5, z + 0.5, 0.5)) return false;
    const chunk = this.world.getChunk(blockToChunk(x), blockToChunk(z));
    if (!chunk || chunk.status !== ChunkStatus.Ready) return false;
    const p = this.content.physics.player;
    const eyeY = player.y + (player.crouching ? p.crouchEyeHeight : p.eyeHeight);
    // Distance from the eye to the nearest point of the block, with a small allowance for movement since the last update.
    const nx = Math.max(x, Math.min(player.x, x + 1));
    const ny = Math.max(y, Math.min(eyeY, y + 1));
    const nz = Math.max(z, Math.min(player.z, z + 1));
    const reach = player.mode === 'build' ? p.creativeReach : p.reach;
    if (Math.hypot(nx - player.x, ny - eyeY, nz - player.z) > reach + 1.5) {
      this.audit(player, 'reach', `edit at ${x},${y},${z} from ${player.x.toFixed(1)},${player.y.toFixed(1)},${player.z.toFixed(1)}`);
      return false;
    }
    return true;
  }

  private handleBreak(player: ServerPlayer, x: number, y: number, z: number): void {
    if (!this.canEdit(player, x, y, z)) return this.resync(player, [[x, y, z]]);
    const { blocks, items } = this.content;
    const state = this.world.getState(x, y, z);
    if (state === blocks.airState || blocks.fluid[state] === 1) return;
    const held = player.items.held();
    if (isMortal(player.mode)) {
      // The dig must have started on this block and lasted as long as the mining rules say,
      // with a margin for network latency. The client's own timing is never trusted.
      const needed = breakTicks(blocks, items, state, held, { submerged: this.isSubmerged(player), onGround: player.onGround, speedMultiplier: player.effects.attributes.value('mining_speed') });
      if (!Number.isFinite(needed)) return this.resync(player, [[x, y, z]]);
      const dig = player.dig;
      const elapsed = dig && dig.x === x && dig.y === y && dig.z === z ? this.tickCount - dig.tick : -1;
      if (needed > 0 && elapsed < Math.floor(needed * 0.7) - 2) {
        this.audit(player, 'fast_break', `${blocks.stateToString(state)} after ${elapsed} of ${needed} ticks`);
        return this.resync(player, [[x, y, z]]);
      }
      player.dig = null;
      player.editTokens--;
      this.setBlock(x, y, z, blocks.airState, player);
      this.blockSound('break', state, x, y, z, player);
      player.stats.addFor('mined', blocks.defOf(state).id);
      const def = blocks.defOf(state);
      for (const drop of this.content.loot.blockDrops(state, { random: this.random, tool: held, enchantments: { silk_touch: runeLevel(held, 'gentle'), ore_bonus: runeLevel(held, 'bounty') } }, canHarvest(items, def, held))) {
        this.itemEntities.spawnAtBlock(drop, x, y, z, this.random);
      }
      this.survival.onDig(player);
      const wear = wearFor(items, held, needed === 0 ? 'mine_instant' : 'mine');
      if (held && wear > 0) this.itemSystem.setHeld(player, applyWear(items, held, wear));
      return;
    }
    // Build mode: instant, no drops, nothing consumed.
    player.editTokens--;
    this.setBlock(x, y, z, blocks.airState, player);
    this.blockSound('break', state, x, y, z, player);
  }

  private isSubmerged(player: ServerPlayer): boolean {
    const eye = player.y + this.content.physics.player.eyeHeight;
    return this.content.blocks.fluid[this.world.getState(Math.floor(player.x), Math.floor(eye), Math.floor(player.z))] === 1;
  }

  /** Right click on a block: opens its window if it has one. */
  private handleUse(player: ServerPlayer, x: number, y: number, z: number): void {
    if (player.mode === 'spectate' || !isBlockPosValid(x, y, z) || !this.world.isLoaded(x, z)) return;
    const reach = player.mode === 'build' ? this.content.physics.player.creativeReach : this.content.physics.player.reach;
    if (Math.hypot(x + 0.5 - player.x, y + 0.5 - (player.y + 1.6), z + 0.5 - player.z) > reach + 2) {
      this.audit(player, 'reach', `use at ${x},${y},${z}`);
      return;
    }
    const state = this.world.getState(x, y, z);
    if (this.content.blocks.defOf(state).interaction === 'bed') return this.useBed(player, x, y, z, state);
    if (this.content.blocks.defOf(state).interaction === 'door') return this.toggleOpening(x, y, z, state, player);
    if (this.content.blocks.defOf(state).interaction === 'signal' && this.signals.use(x, y, z)) return;
    if (this.content.blocks.defOf(state).interaction === 'bell') {
      this.playSound('bell', x + 0.5, y + 0.5, z + 0.5);
      return;
    }
    if (this.content.blocks.defOf(state).interaction === 'sign') {
      if (player.mode === 'adventure') return;
      const be = this.blockEntities.ensureFor(x, y, z);
      if (be?.type !== 'sign') return;
      // A dye recolours the writing; anything else opens the editor.
      const held = player.items.held();
      const dye = held && this.content.items.get(held.item)?.tags.has('dye') ? /^lw:(\w+)_dye$/.exec(held.item)?.[1] : undefined;
      if (held && dye && dye in DYE_COLOURS) {
        if (be.color === dye) return;
        be.color = dye;
        be.container.markChanged();
        this.sendDecor(x, y, z, be);
        if (isMortal(player.mode)) this.itemSystem.setHeld(player, held.count > 1 ? { ...held, count: held.count - 1 } : null);
        return;
      }
      player.endpoint.send({ t: 'editSign', x, y, z, lines: be.lines });
      return;
    }
    // Tools used on blocks: a hoe tills soil, compost feeds plants.
    const held = player.items.held();
    const heldDef = held ? this.content.items.get(held.item) : undefined;
    if (player.mode === 'adventure' && (heldDef?.tool?.type === 'hoe' || heldDef?.tags.has('igniter') || heldDef?.tags.has('fertilizer'))) return;
    if (held && heldDef?.tool?.type === 'hoe') {
      if (this.growth.till(x, y, z) && isMortal(player.mode)) this.itemSystem.setHeld(player, applyWear(this.content.items, held, 1));
      return;
    }
    if (held && heldDef?.tags.has('igniter')) {
      const blocks = this.content.blocks;
      if (blocks.hasTag(state, 'explosive')) {
        this.setBlock(x, y, z, blocks.airState, player);
        this.creatures.primeKeg(x, y, z, 80);
      } else {
        // Light the open side of the block that faces the player.
        const eye = { x: player.x, y: player.y + this.content.physics.player.eyeHeight, z: player.z };
        const sides = [[0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, -1, 0]] as const;
        const open = sides
          .map(([dx, dy, dz]) => ({ x: x + dx, y: y + dy, z: z + dz, d: Math.hypot(x + dx + 0.5 - eye.x, y + dy + 0.5 - eye.y, z + dz + 0.5 - eye.z) }))
          .filter((c) => this.world.getState(c.x, c.y, c.z) === blocks.airState)
          .sort((a, b) => a.d - b.d);
        const best = open[0];
        if (!best) return;
        // Striking any block of a complete portal frame opens a rift instead of starting a fire.
        if (!open.some((c) => this.tryLightPortal(c.x, c.y, c.z)) && !this.fire.ignite(best.x, best.y, best.z)) return;
      }
      if (isMortal(player.mode)) this.itemSystem.setHeld(player, applyWear(this.content.items, held, 1));
      return;
    }
    if (this.content.blocks.hasTag(state, 'gate_frame')) {
      if (held?.item === 'lw:void_key') this.tryOpenGate(player, x, y, z);
      else player.endpoint.send({ t: 'notice', level: 'info', key: 'gate.no_key' });
      return;
    }
    if (held && heldDef?.tags.has('fertilizer')) {
      if (this.growth.fertilize(x, y, z) && isMortal(player.mode)) this.itemSystem.setHeld(player, held.count > 1 ? { ...held, count: held.count - 1 } : null);
      return;
    }
    this.itemSystem.openBlock(player, x, y, z, state);
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Beds and sleep                                                                            */
  /* ---------------------------------------------------------------------------------------- */

  /** The cell of a bed's other half. */
  private bedPartner(x: number, y: number, z: number, state: number): { x: number; y: number; z: number } {
    const blocks = this.content.blocks;
    const facing = blocks.getProperty(state, 'facing') ?? 'north';
    const [dx, dz] = ({ north: [0, -1], south: [0, 1], west: [-1, 0], east: [1, 0] } as Record<string, [number, number]>)[facing]!;
    const sign = blocks.getProperty(state, 'part') === 'head' ? -1 : 1;
    return { x: x + dx * sign, y, z: z + dz * sign };
  }

  /** Rain is falling on this cell: wet weather, a rainy biome, and open sky above. */
  rainingAt(x: number, y: number, z: number): boolean {
    if (this.meta.weather.kind === 'clear' || !this.dimension.hasWeather || !this.world.isLoaded(x, z)) return false;
    const chunk = this.world.getChunk(blockToChunk(x), blockToChunk(z));
    if (!chunk || this.content.biomes.get(chunk.biomes[((z & 15) << 4) | (x & 15)]!).precipitation !== 'rain') return false;
    return this.world.getHeight(x, z) < y;
  }

  /**
   * A blast: breaks the blocks its rays reach, then hurts and pushes every body by how exposed it
   * is to the centre (players through the damage pipeline, creatures, and dropped items).
   */
  explode(x: number, y: number, z: number, power: number): void {
    this.explosions.explode(x, y, z, power);
    for (const p of this.players) {
      if (p.phase !== 'playing' || p.dead || p.mode === 'spectate') continue;
      if (Math.abs(p.x - x) < 24 && Math.abs(p.z - z) < 24) p.endpoint.send({ t: 'explosion', x, y, z, power });
      const hit = this.explosions.bodyHit(x, y, z, power, p.x, p.y, p.z, 0.6, 1.8);
      if (!hit) continue;
      this.survival.damage(p, blastDamage(hit.impact, power), 'explosion');
      if (!p.dead) p.endpoint.send({ t: 'knockback', vx: hit.dx * hit.impact * 1.2, vy: Math.max(0.2, hit.dy * hit.impact * 1.2), vz: hit.dz * hit.impact * 1.2 });
    }
    for (const c of [...this.creatures.all.values()]) {
      const hit = this.explosions.bodyHit(x, y, z, power, c.x, c.y, c.z, c.def.width, c.def.height);
      if (!hit) continue;
      c.hurt = 0;
      this.creatures.damage(c, blastDamage(hit.impact, power));
      c.vx += hit.dx * hit.impact * 1.2;
      c.vy += Math.max(0.2, hit.dy * hit.impact);
      c.vz += hit.dz * hit.impact * 1.2;
    }
    for (const e of this.itemEntities.all.values()) {
      const d = Math.hypot(e.x - x, e.y - y, e.z - z);
      if (d > power * 2) continue;
      const k = (1 - d / (power * 2)) * 0.8;
      e.vx += ((e.x - x) / (d || 1)) * k;
      e.vy += 0.2 + k * 0.5;
      e.vz += ((e.z - z) / (d || 1)) * k;
      e.onGround = false;
    }
  }

  /** The sun is up (creatures that need daylight, spawning). */
  isDaylight(): boolean {
    // A fixed sky has no sun to burn creatures of the dark.
    if (this.dimension.sky.mode !== 'celestial') return false;
    const f = (((this.meta.dayTime % this.dimension.dayLength) + this.dimension.dayLength) % this.dimension.dayLength) / this.dimension.dayLength;
    return f < 0.5;
  }

  /**
   * Melee hit on a creature. Reach and line of sight are checked on the server; damage comes from
   * the held weapon and is reduced when swinging again before it has recovered.
   */
  /** Hurts a player and knocks them away from the hit. `by` is a creature id or another player's name. */
  private hitPlayer(p: ServerPlayer, damage: number, kind: 'creature' | 'projectile' | 'player' | 'player_shot', by: string, fromX: number, fromZ: number): number {
    const shield = p.dead ? null : this.shieldOf(p);
    const ahead = lookVector(p.yaw, 0);
    // A raised shield stops whatever comes from the front, and wears by how hard it was hit.
    if (shield && ahead.x * (fromX - p.x) + ahead.z * (fromZ - p.z) > 0) {
      if (isMortal(p.mode)) {
        p.items.inventory.slots[p.shieldSlot] = applyWear(this.content.items, shield, Math.max(1, Math.ceil(damage)));
        p.items.inventory.markChanged();
      }
      this.playSound('place_wood', p.x, p.y + 1, p.z);
      return 0;
    }
    const dealt = this.survival.damage(p, damage, kind, by);
    if (dealt > 0) p.events.push('hurt');
    if (dealt <= 0 || p.dead) return dealt;
    const dx = p.x - fromX;
    const dz = p.z - fromZ;
    const len = Math.hypot(dx, dz) || 1;
    p.endpoint.send({ t: 'knockback', vx: (dx / len) * 0.4, vy: 0.3, vz: (dz / len) * 0.4 });
    if (p.sleeping) this.wake(p, false);
    return dealt;
  }

  private handleAttack(player: ServerPlayer, id: number): void {
    if (player.mode === 'spectate') return;
    player.shieldSlot = -1;
    const rival = id < 0 && id !== player.netId ? this.players.find((p) => p.netId === id && p.phase === 'playing' && !p.dead && p.mode !== 'spectate') : undefined;
    if (rival && !this.config.pvp) return;
    const c = this.creatures.all.get(id);
    const target = rival ? { x: rival.x, y: rival.y, z: rival.z, def: this.content.physics.player } : c;
    if (!target) return;
    const eyeY = player.y + this.content.physics.player.eyeHeight;
    const reach = (player.mode === 'build' ? this.content.physics.player.creativeReach : 3.5) + 1;
    const cx = Math.max(target.x - target.def.width / 2, Math.min(player.x, target.x + target.def.width / 2));
    const cy = Math.max(target.y, Math.min(eyeY, target.y + target.def.height));
    const cz = Math.max(target.z - target.def.width / 2, Math.min(player.z, target.z + target.def.width / 2));
    if (Math.hypot(cx - player.x, cy - eyeY, cz - player.z) > reach) {
      this.audit(player, 'reach', `attack creature ${id}`);
      return;
    }
    const held = player.items.held();
    const tool = held ? this.content.items.get(held.item)?.tool : null;
    const cooldown = Math.max(1, Math.round(20 / (tool?.attackSpeed ?? 4)));
    const charge = Math.min(1, (this.tickCount - player.lastAttackTick) / cooldown);
    player.lastAttackTick = this.tickCount;
    const base = (tool?.damage ?? 1) + runeLevel(held, 'keen');
    const amount = base * (0.2 + 0.8 * charge * charge);
    const dealt = rival ? this.hitPlayer(rival, amount, 'player', player.name, player.x, player.z) : this.creatures.damage(c!, amount, { playerId: player.id, fromX: player.x, fromZ: player.z, knockback: 0.4 * (0.5 + 0.5 * charge) });
    if (dealt <= 0) {
      if (c) this.bosses.explainShield(c, player);
      return;
    }
    const searing = runeLevel(held, 'searing');
    if (searing > 0 && rival) rival.vitals.burning = Math.max(rival.vitals.burning, searing * 80);
    if (searing > 0 && c && !c.def.fireproof) c.burning = Math.max(c.burning, searing * 80);
    player.stats.add('damage_dealt', Math.round(dealt * 10));
    addExhaustionFor(this.survival, player, 0.1);
    if (isMortal(player.mode) && held && tool) {
      const wear = wearFor(this.content.items, held, 'attack');
      if (wear > 0) this.itemSystem.setHeld(player, applyWear(this.content.items, held, wear));
    }
  }

  /** Right click on a creature: feeding, taming, breeding and mounting. */
  private handleInteract(player: ServerPlayer, id: number): void {
    if (player.mode === 'spectate' || player.riding) return;
    const c = this.creatures.all.get(id);
    if (!c) return;
    if (Math.hypot(c.x - player.x, c.y - player.y, c.z - player.z) > 6) {
      this.audit(player, 'reach', `interact creature ${id}`);
      return;
    }
    const held = player.items.held();
    const r = this.creatures.interact(c, player.id, held?.item ?? null, player.mode === 'build');
    if (r.consume && held) this.itemSystem.setHeld(player, held.count > 1 ? { ...held, count: held.count - 1 } : null);
    if (r.trade && c.villager) {
      this.survival.stopEating(player);
      if (!this.trading.ensureOffers(c.villager, this.random)) {
        player.endpoint.send({ t: 'notice', level: 'info', key: 'villager.no_trades' });
        return;
      }
      const where = { get x() { return Math.floor(c.x); }, get y() { return Math.floor(c.y); }, get z() { return Math.floor(c.z); } };
      this.itemSystem.openTrade(player, c.villager, where);
      return;
    }
    if (r.open && c.container) {
      this.survival.stopEating(player);
      const where = { get x() { return Math.floor(c.x); }, get y() { return Math.floor(c.y); }, get z() { return Math.floor(c.z); } };
      this.itemSystem.openContainer(player, c.container, where);
      return;
    }
    if (r.mount) {
      this.itemSystem.closeAll(player);
      this.survival.stopEating(player);
      this.creatures.mount(c, player.id);
      player.riding = c.id;
      player.flying = false;
      player.endpoint.send({ t: 'riding', id: c.id, seat: c.def.ride?.seat ?? 0.5 });
      player.endpoint.send({ t: 'notice', level: 'info', key: 'creature.dismount_hint' });
    }
  }

  /** Gets a player off whatever they ride, standing beside it. */
  private dismount(player: ServerPlayer): void {
    if (!player.riding) return;
    const c = this.creatures.all.get(player.riding);
    player.riding = 0;
    if (c) this.creatures.dismount(c);
    const pos = this.findSafePosition(player.x + 1, player.y, player.z);
    if (pos) {
      player.x = pos.x;
      player.y = pos.y;
      player.z = pos.z;
    }
    player.lastMoveTick = this.tickCount;
    player.dirty = true;
    this.survival.resetFall(player);
    this.correct(player, 'teleport');
    player.endpoint.send({ t: 'riding', id: null, seat: 0 });
  }

  /** Shows players to each other: who is in view, how they move, what they hold. Travels as creatures with ids below zero. */
  private replicatePlayers(playing: readonly ServerPlayer[]): void {
    for (const o of playing) if (o.dig && this.tickCount % 7 === 0) o.events.push('attack');
    for (const p of playing) {
      const gone: number[] = [];
      const died: number[] = [];
      const moves: number[] = [];
      const visible = new Set<number>();
      for (const o of playing) {
        if (o === p) continue;
        const shown = o.mode !== 'spectate' && p.sent.has(chunkKey(o.cx, o.cz)) && Math.hypot(o.x - p.x, o.z - p.z) < PLAYER_VIEW_RANGE;
        if (o.dead && p.watching.delete(o.netId)) died.push(o.netId);
        if (!shown || o.dead) continue;
        visible.add(o.netId);
        const look = { held: o.heldItem(), offhand: o.items.inventory.slots[PLAYER_OFFHAND]?.item ?? null, armor: o.items.inventory.slots.slice(PLAYER_ARMOR_START, PLAYER_ARMOR_START + 4).map((s) => s?.item ?? null), skin: o.skin, blocking: this.shieldOf(o) !== null, crouching: o.crouching, sleeping: o.sleeping !== null };
        const stamp = JSON.stringify(look);
        const known = p.watching.get(o.netId);
        if (known === undefined) p.send({ t: 'creatureSpawn', id: o.netId, kind: PLAYER_KIND, name: o.name, x: o.x, y: o.y, z: o.z, yaw: o.yaw, health: 20, baby: false, tamed: false });
        else if (o.x !== o.sentX || o.y !== o.sentY || o.z !== o.sentZ || o.yaw !== o.sentYaw) moves.push(o.netId, o.x, o.y, o.z, o.yaw);
        if (known !== stamp) p.send({ t: 'playerLook', id: o.netId, ...look });
        p.watching.set(o.netId, stamp);
        for (const event of o.events) p.send({ t: 'creatureEvent', id: o.netId, event });
      }
      for (const id of p.watching.keys()) if (!visible.has(id)) gone.push(id);
      for (const id of gone) p.watching.delete(id);
      if (moves.length > 0) p.send({ t: 'creatureMove', data: Float64Array.from(moves) });
      if (gone.length > 0) p.send({ t: 'creatureRemove', ids: gone, died: false });
      if (died.length > 0) p.send({ t: 'creatureRemove', ids: died, died: true });
    }
    for (const o of playing) {
      o.events.length = 0;
      o.sentX = o.x;
      o.sentY = o.y;
      o.sentZ = o.z;
      o.sentYaw = o.yaw;
    }
  }

  /** Keeps riders in their seats. */
  private tickRiders(): void {
    for (const p of this.players) {
      if (!p.riding) continue;
      const c = this.creatures.all.get(p.riding);
      if (!c || c.rider !== p.id || p.dead) {
        this.dismount(p);
        continue;
      }
      p.x = c.x;
      p.y = c.y + (c.def.ride?.seat ?? 0.5);
      p.z = c.z;
      p.lastMoveTick = this.tickCount;
      p.dirty = true;
      this.survival.resetFall(p);
    }
  }

  /** A held fishing pole casts a line, or reels in the one that is out. */
  private useFishingPole(player: ServerPlayer): boolean {
    const held = player.items.held();
    if (!held || !this.content.items.get(held.item)?.tags.has('fishing_pole')) return false;
    if (this.creatures.bobberOf(player.id)) {
      const r = this.creatures.reel(player.id, player.x, player.y + 1, player.z);
      if (r.caught) {
        player.items.xp += 1 + Math.floor(this.random.float() * 3);
        player.stats.add('fish_caught');
      }
      if (player.mode !== 'build' && r.wear > 0) this.itemSystem.setHeld(player, applyWear(this.content.items, held, r.wear));
    } else {
      const look = lookVector(player.yaw, player.pitch);
      this.creatures.cast(player.id, player.x, player.y + this.content.physics.player.eyeHeight, player.z, look.x, look.y, look.z);
    }
    return true;
  }

  /**
   * Buckets: an empty one scoops up a fluid source the player looks at; a full one pours its fluid
   * into the space in front of the first solid block (or the replaceable block) they look at.
   */
  private useBucket(player: ServerPlayer): boolean {
    const held = player.items.held();
    const def = held ? this.content.items.get(held.item) : undefined;
    if (!held || !def || !(def.tags.has('bucket') || def.tags.has('flask') || def.places)) return false;
    const look = lookVector(player.yaw, player.pitch);
    const blocks = this.content.blocks;
    const eye = { x: player.x, y: player.y + this.content.physics.player.eyeHeight, z: player.z };
    const reach = player.mode === 'build' ? this.content.physics.player.creativeReach : this.content.physics.player.reach;
    let prev: { x: number; y: number; z: number } | null = null;
    for (let d = 0.3; d <= reach; d += 0.1) {
      const c = { x: Math.floor(eye.x + look.x * d), y: Math.floor(eye.y + look.y * d), z: Math.floor(eye.z + look.z * d) };
      if (prev && c.x === prev.x && c.y === prev.y && c.z === prev.z) continue;
      if (!this.world.isLoaded(c.x, c.z) || !this.world.inYRange(c.y)) return true;
      const s = this.world.getState(c.x, c.y, c.z);
      if (def.tags.has('flask')) {
        // A flask takes so little that the water stays.
        if (blocks.defOf(s).id === 'lw:water') {
          this.itemSystem.setHeld(player, held.count > 1 ? { ...held, count: held.count - 1 } : null);
          this.itemSystem.give(player, { item: 'lw:water_flask', count: 1 });
          return true;
        }
        if (blocks.solid[s] === 1) return true;
      } else if (def.tags.has('bucket')) {
        // Empty: the first fluid source along the look.
        if (player.mode === 'adventure') return true;
        if (blocks.fluid[s] === 1 && Number(blocks.getProperty(s, 'level') ?? 0) === 0) {
          const fluidId = blocks.defOf(s).id;
          const full = [...this.content.items.defs.values()].find((i) => i.places === fluidId);
          if (!full) return true;
          this.setBlock(c.x, c.y, c.z, blocks.airState, player);
          if (player.mode !== 'build') {
            this.itemSystem.setHeld(player, held.count > 1 ? { ...held, count: held.count - 1 } : { item: full.id, count: 1 });
            if (held.count > 1) this.itemSystem.give(player, { item: full.id, count: 1 });
          }
          return true;
        }
        if (blocks.solid[s] === 1) return true;
      } else {
        // Full: into the first replaceable cell before something solid.
        if (blocks.solid[s] === 1) {
          if (prev) this.pour(player, held, def.places, prev);
          return true;
        }
        if (blocks.replaceable[s] === 1 && blocks.fluid[s] !== 1 && s !== blocks.airState) {
          this.pour(player, held, def.places, c);
          return true;
        }
      }
      prev = c;
    }
    return true;
  }

  private pour(player: ServerPlayer, held: ItemStack, fluid: string, at: { x: number; y: number; z: number }): void {
    if (!this.canEdit(player, at.x, at.y, at.z)) return;
    const blocks = this.content.blocks;
    const s = this.world.getState(at.x, at.y, at.z);
    if (s !== blocks.airState && blocks.replaceable[s] !== 1) return;
    player.editTokens--;
    this.setBlock(at.x, at.y, at.z, blocks.stateOf(fluid), player);
    if (player.mode !== 'build') this.itemSystem.setHeld(player, { item: 'lw:bucket', count: 1 });
  }

  /** A held raft is put down on the water (or ground) the player looks at, within reach. */
  private placeRaft(player: ServerPlayer): boolean {
    const held = player.items.held();
    const heldDef = held ? this.content.items.get(held.item) : undefined;
    if (!held || !heldDef?.tags.has('vehicle')) return false;
    const look = lookVector(player.yaw, player.pitch);
    const blocks = this.content.blocks;
    const eye = { x: player.x, y: player.y + this.content.physics.player.eyeHeight, z: player.z };
    for (let d = 0.5; d <= 5; d += 0.2) {
      const x = eye.x + look.x * d, y = eye.y + look.y * d, z = eye.z + look.z * d;
      const s = this.world.getState(Math.floor(x), Math.floor(y), Math.floor(z));
      // Carts go on rails only, set down on the rail's centre.
      if (heldDef.tags.has('rail_vehicle')) {
        if (blocks.defOf(s).modelType !== 'rail') {
          if (blocks.solid[s] === 1) return true;
          continue;
        }
        const c = this.creatures.spawn(heldDef.spawns || 'lw:cart', Math.floor(x) + 0.5, Math.floor(y), Math.floor(z) + 0.5, { persistent: true, yaw: player.yaw });
        if (c && player.mode !== 'build') this.itemSystem.setHeld(player, held.count > 1 ? { ...held, count: held.count - 1 } : null);
        return true;
      }
      const water = blocks.fluid[s] === 1 && !blocks.hasTag(s, 'hot');
      if (!water && blocks.solid[s] !== 1) continue;
      const top = water ? Math.floor(y) + 0.6 : Math.floor(y) + 1;
      const c = this.creatures.spawn(heldDef.spawns || 'lw:raft', x, top, z, { persistent: true, yaw: player.yaw });
      if (c && player.mode !== 'build') this.itemSystem.setHeld(player, held.count > 1 ? { ...held, count: held.count - 1 } : null);
      return true;
    }
    return true;
  }

  /** Holds up the shield in the hand being used. */
  private raiseShield(player: ServerPlayer): boolean {
    if (!this.isShield(player.items.held())) return false;
    player.shieldSlot = player.items.hand;
    return true;
  }

  private isShield(stack: ItemStack | null): boolean {
    return !!stack && !!this.content.items.get(stack.item)?.tags.has('shield');
  }

  /** The raised shield, as long as it is still in a hand. */
  private shieldOf(player: ServerPlayer): ItemStack | null {
    const slot = player.shieldSlot;
    if (slot !== PLAYER_OFFHAND && slot !== player.items.selected) return null;
    const stack = player.items.inventory.slots[slot] ?? null;
    return this.isShield(stack) ? stack : null;
  }

  /** Starts drawing a held bow if the player has arrows (or is in creative). */
  private startBow(player: ServerPlayer): boolean {
    const held = player.items.held();
    if (!held || !this.content.items.get(held.item)?.tags.has('bow')) return false;
    if (player.mode !== 'build' && !player.items.inventory.slots.some((s) => s && this.content.items.get(s.item)?.tags.has('arrow'))) return false;
    player.drawingSince = this.tickCount;
    return true;
  }

  /** Letting go of the use button fires the drawn bow; power grows over the first second. */
  private releaseBow(player: ServerPlayer): void {
    const since = player.drawingSince;
    player.drawingSince = -1;
    if (since < 0) return;
    const held = player.items.held();
    if (!held || !this.content.items.get(held.item)?.tags.has('bow')) return;
    const ticks = this.tickCount - since;
    if (ticks < 3) return;
    const power = Math.min(1, ticks / 20);
    if (player.mode !== 'build') {
      const inv = player.items.inventory;
      const i = inv.slots.findIndex((s) => s && this.content.items.get(s.item)?.tags.has('arrow'));
      if (i < 0) return;
      const a = inv.slots[i]!;
      inv.slots[i] = a.count > 1 ? { ...a, count: a.count - 1 } : null;
      inv.markChanged();
      const worn = applyWear(this.content.items, held, 1);
      this.itemSystem.setHeld(player, worn);
    }
    const look = lookVector(player.yaw, player.pitch);
    this.creatures.fireArrow(player.id, player.x, player.y + this.content.physics.player.eyeHeight, player.z, look.x, look.y, look.z, power, 1 + 0.25 * runeLevel(held, 'force'));
  }

  /** Night (the sun well below the horizon) or a thunderstorm. */
  canSleepNow(): boolean {
    const f = (((this.meta.dayTime % this.dimension.dayLength) + this.dimension.dayLength) % this.dimension.dayLength) / this.dimension.dayLength;
    return (f >= 0.53 && f <= 0.97) || this.meta.weather.kind === 'thunder';
  }

  /** Using a bed sets the spawn point there and, at night, lies down in it. */
  private useBed(player: ServerPlayer, x: number, y: number, z: number, state: number): void {
    const blocks = this.content.blocks;
    const head = blocks.getProperty(state, 'part') === 'head' ? { x, y, z } : this.bedPartner(x, y, z, state);
    if (blocks.defOf(this.world.getState(head.x, head.y, head.z)).modelType !== 'bed') return;
    // Some realms have no rest: the bed will not take you.
    if (!this.dimension.respawnHere) {
      player.endpoint.send({ t: 'notice', level: 'warn', key: 'bed.wrong_dimension' });
      return;
    }
    const sp = player.spawnPoint;
    const dim = this.dimension.id === OVERWORLD ? undefined : this.dimension.id;
    if (!sp || sp.x !== head.x || sp.y !== head.y || sp.z !== head.z || sp.dim !== dim) {
      player.spawnPoint = dim ? { ...head, dim } : head;
      player.dirty = true;
      player.endpoint.send({ t: 'notice', level: 'info', key: 'bed.spawn_set' });
    }
    if (!this.canSleepNow()) {
      player.endpoint.send({ t: 'notice', level: 'info', key: 'bed.not_night' });
      return;
    }
    for (const c of this.creatures.all.values()) {
      if (c.def.category === 'hostile' && Math.hypot(c.x - head.x - 0.5, c.y - head.y, c.z - head.z - 0.5) < 8) {
        player.endpoint.send({ t: 'notice', level: 'warn', key: 'bed.monsters' });
        return;
      }
    }
    if (this.players.some((p) => p !== player && p.sleeping && p.sleeping.x === head.x && p.sleeping.y === head.y && p.sleeping.z === head.z)) {
      player.endpoint.send({ t: 'notice', level: 'info', key: 'bed.occupied' });
      return;
    }
    this.itemSystem.closeAll(player);
    this.survival.stopEating(player);
    player.sleeping = { ...head, since: this.tickCount };
    player.dig = null;
    player.stats.add('times_slept');
    player.x = head.x + 0.5;
    player.y = head.y + BED_HEIGHT;
    player.z = head.z + 0.5;
    player.flying = false;
    this.survival.resetFall(player);
    this.correct(player, 'teleport');
    player.endpoint.send({ t: 'sleep', ...head });
  }

  /** Gets a player out of bed, standing beside it if there is room. */
  private wake(player: ServerPlayer, morning: boolean): void {
    const bed = player.sleeping;
    if (!bed) return;
    player.sleeping = null;
    const pos = this.findSafePosition(bed.x + 0.5, bed.y + 1, bed.z + 0.5);
    if (pos) {
      player.x = pos.x;
      player.y = pos.y;
      player.z = pos.z;
    }
    player.lastMoveTick = this.tickCount;
    player.dirty = true;
    this.survival.resetFall(player);
    this.correct(player, 'teleport');
    player.endpoint.send({ t: 'wake', morning });
  }

  /** When everyone who can sleep has been in bed a moment, the night passes. */
  private tickSleep(): void {
    const awake = this.players.filter((p) => p.phase === 'playing' && p.mode !== 'spectate' && !p.dead);
    const sleepers = awake.filter((p) => p.sleeping);
    for (const p of sleepers) {
      const b = p.sleeping!;
      // The bed was broken under them, or day came: get up.
      if (this.content.blocks.defOf(this.world.getState(b.x, b.y, b.z)).modelType !== 'bed' || !this.canSleepNow()) this.wake(p, false);
    }
    const still = awake.filter((p) => p.sleeping);
    if (still.length === 0 || still.length < awake.length) return;
    if (!still.every((p) => this.tickCount - p.sleeping!.since >= SLEEP_TICKS)) return;
    const len = this.dimension.dayLength;
    this.meta.dayTime = (Math.floor(this.meta.dayTime / len) + 1) * len + Math.floor(len * 0.01);
    if (this.meta.weather.kind !== 'clear') this.setWeather('clear', this.randomWeatherTicks('clear'));
    for (const p of this.allPlayers) if (p.phase === 'playing' || p.phase === 'spawning') this.sendTime(p);
    for (const p of still) this.wake(p, true);
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Weather                                                                                   */
  /* ---------------------------------------------------------------------------------------- */

  private randomWeatherTicks(kind: WeatherKind): number {
    return kind === 'clear' ? 12000 + Math.floor(this.random.float() * 36000) : 6000 + Math.floor(this.random.float() * 12000);
  }

  setWeather(kind: WeatherKind, ticks: number): void {
    const changed = this.meta.weather.kind !== kind;
    this.meta.weather = { kind, ticks: Math.max(1, Math.floor(ticks)) };
    // Realms without weather stay clear.
    if (changed) for (const p of this.allPlayers) if ((p.phase === 'playing' || p.phase === 'spawning') && this.runtimeOf(p).def.hasWeather) p.endpoint.send({ t: 'weather', kind });
  }

  private tickWeather(): void {
    const w = this.meta.weather;
    if (!this.meta.rules.weatherCycle) return;
    if (--w.ticks > 0) return;
    if (w.kind === 'clear') {
      const next: WeatherKind = this.random.float() < 0.25 ? 'thunder' : 'rain';
      this.setWeather(next, this.randomWeatherTicks(next));
    } else this.setWeather('clear', this.randomWeatherTicks('clear'));
  }

  private handlePlace(player: ServerPlayer, msg: Extract<ClientMessage, { t: 'place' }>): void {
    const blocks = this.content.blocks;
    const fail = (): void => {
      const f = msg.face;
      this.resync(player, [
        [msg.x, msg.y, msg.z],
        [msg.x + (f === 5 ? 1 : f === 4 ? -1 : 0), msg.y + (f === 1 ? 1 : f === 0 ? -1 : 0), msg.z + (f === 3 ? 1 : f === 2 ? -1 : 0)],
      ]);
    };
    if (!this.canEdit(player, msg.x, msg.y, msg.z)) return fail();
    // What is placed is decided by the held item, never by the client's claim.
    const held = player.items.held();
    const heldDef = held ? this.content.items.get(held.item) : undefined;
    if (!held || !heldDef?.block || heldDef.block !== msg.block) {
      this.audit(player, 'place_mismatch', `placing ${msg.block} while holding ${held?.item ?? 'nothing'}`);
      return fail();
    }
    const def = blocks.defs.get(heldDef.block);
    if (!def || def.modelType === 'none' || def.tags.has('dev')) return fail();
    // The targeted block must be one a ray could hit; "clicking" air or fluid is not a real interaction.
    if (blocks.selectionBoxes(this.world.getState(msg.x, msg.y, msg.z)).length === 0) {
      this.audit(player, 'bad_target', `place against untargetable block at ${msg.x},${msg.y},${msg.z}`);
      return fail();
    }
    const result = resolvePlacement(blocks, this.world, { x: msg.x, y: msg.y, z: msg.z, face: msg.face as Direction, hitY: msg.hitY, def, yaw: player.yaw, pitch: player.pitch });
    if (!result || !this.world.inYRange(result.y)) return fail();
    if (def.modelType === 'bed') return this.placeBed(player, result.x, result.y, result.z, held, fail);
    if (def.modelType === 'door') return this.placeDoor(player, result.x, result.y, result.z, result.state, held, fail);
    const targetChunk = this.world.getChunk(blockToChunk(result.x), blockToChunk(result.z));
    if (!targetChunk || targetChunk.status !== ChunkStatus.Ready) return fail();
    // A solid block may not be placed inside any player.
    if (blocks.solid[result.state] === 1) {
      const boxes = blocks.collisionBoxes(result.state);
      for (const other of this.players) {
        if (other.phase !== 'playing' || other.mode === 'spectate') continue;
        const body = this.playerBox(other.x, other.y, other.z);
        for (let i = 0; i < boxes.length; i += 6) {
          if (body.intersectsBox(result.x + boxes[i]!, result.y + boxes[i + 1]!, result.z + boxes[i + 2]!, result.x + boxes[i + 3]!, result.y + boxes[i + 4]!, result.z + boxes[i + 5]!)) return fail();
        }
      }
    }
    player.editTokens--;
    this.setBlock(result.x, result.y, result.z, result.state, player);
    this.blockSound('place', result.state, result.x, result.y, result.z, player);
    if (def.blockEntity === 'banner' || def.blockEntity === 'sign') {
      const be = this.blockEntities.ensureFor(result.x, result.y, result.z);
      if (be?.type === 'banner' && held.data?.banner) be.design = sanitizeBanner(held.data.banner);
      if (be?.type === 'sign' || be?.type === 'banner') {
        be.container.markChanged();
        this.sendDecor(be.x, be.y, be.z, be);
        if (be.type === 'sign') player.endpoint.send({ t: 'editSign', x: be.x, y: be.y, z: be.z, lines: be.lines });
      }
    }
    player.stats.add('blocks_placed');
    player.stats.addFor('placed', def.id);
    if (isMortal(player.mode)) this.itemSystem.setHeld(player, held.count > 1 ? { ...held, count: held.count - 1 } : null);
  }

  /** A door takes two cells: the lower half where it was placed and the upper half above. */
  private placeDoor(player: ServerPlayer, x: number, y: number, z: number, lower: number, held: ItemStack, fail: () => void): void {
    const blocks = this.content.blocks;
    if (!this.world.inYRange(y + 1) || blocks.replaceable[this.world.getState(x, y + 1, z)] !== 1) return fail();
    // The hinge goes on the side away from a door already beside it, so pairs open outward.
    const facing = blocks.getProperty(lower, 'facing') ?? 'north';
    const [fx, fz] = FACING_STEP[facing]!;
    // Left of someone facing (fx, fz) is (fz, -fx).
    const left = this.world.getState(x + fz, y, z - fx);
    const hinge = blocks.defOf(left).modelType === 'door' && blocks.getProperty(left, 'hinge') === 'left' ? 'right' : 'left';
    lower = blocks.withProperty(lower, 'hinge', hinge);
    const upper = blocks.withProperty(lower, 'half', 'upper');
    for (const other of this.players) {
      if (other.phase !== 'playing' || other.mode === 'spectate') continue;
      const body = this.playerBox(other.x, other.y, other.z);
      if (body.intersectsBox(x, y, z, x + 1, y + 2, z + 1)) return fail();
    }
    player.editTokens--;
    this.setBlock(x, y, z, lower, player);
    this.setBlock(x, y + 1, z, upper, player);
    this.blockSound('place', lower, x, y, z);
    player.stats.add('blocks_placed');
    player.stats.addFor('placed', blocks.defOf(lower).id);
    if (isMortal(player.mode)) this.itemSystem.setHeld(player, held.count > 1 ? { ...held, count: held.count - 1 } : null);
  }

  /** Carries every body overlapping these cells one block along d (pistons pushing). */
  private shoveBodies(cells: readonly (readonly [number, number, number])[], d: readonly [number, number, number]): void {
    const hits = (minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): boolean =>
      cells.some(([x, y, z]) => maxX > x && minX < x + 1 && maxY > y && minY < y + 1 && maxZ > z && minZ < z + 1);
    for (const p of this.players) {
      if (p.phase !== 'playing' || p.dead || p.mode === 'spectate') continue;
      if (!hits(p.x - 0.3, p.y, p.z - 0.3, p.x + 0.3, p.y + 1.8, p.z + 0.3)) continue;
      p.x += d[0];
      p.y += d[1];
      p.z += d[2];
      this.survival.resetFall(p);
      this.correct(p, 'teleport');
    }
    for (const c of this.creatures.all.values()) {
      const w = c.def.width / 2;
      if (!hits(c.x - w, c.y, c.z - w, c.x + w, c.y + c.def.height, c.z + w)) continue;
      c.x += d[0];
      c.y += d[1];
      c.z += d[2];
    }
    for (const e of this.itemEntities.all.values()) {
      if (!hits(e.x - 0.125, e.y, e.z - 0.125, e.x + 0.125, e.y + 0.25, e.z + 0.125)) continue;
      e.x += d[0];
      e.y += d[1];
      e.z += d[2];
    }
  }

  /** A generator used only to answer questions about structures (the real one may be in a worker). */
  private structureProbe: StructureLayer | null | undefined;

  private structureLayer(): StructureLayer | null {
    if (this.structureProbe === undefined) this.structureProbe = createOverworld(this.content, parseSeed(this.meta.seed)).structures;
    return this.structureProbe;
  }

  /**
   * /structure locate <set or template>   nearest one, with its distance and position
   * /structure place <template> [x y z]   builds it here (or at x y z), facing where you look
   * /structure preview <template> [x y z] outlines where it would go, without building
   */
  private structureCommand(ctx: CommandContext<ServerPlayer>, action: string, name: string, ax?: number, ay?: number, az?: number): void {
    if (action === 'save' || action === 'delete' || action === 'list') return this.savedStructureCommand(ctx, action, name);
    const layer = this.structureLayer();
    if (!layer) return ctx.reply({ level: 'error', key: 'command.structure.none' });
    const p = ctx.caller;
    if (action === 'locate') {
      const found = layer.locate(name, p.x, p.z);
      if (!found) return ctx.reply({ level: 'warn', key: 'command.structure.not_found', params: { name } });
      const y = found.pieces[0]?.y ?? found.y;
      return ctx.reply({ level: 'info', key: 'command.structure.located', params: { name: found.id, x: found.cx, y, z: found.cz, distance: Math.round(Math.hypot(found.cx - p.x, found.cz - p.z)) } });
    }
    if (name === 'village' && action === 'place') return void this.undoable(p, () => this.placeVillage(ctx, layer, ax ?? p.x, az ?? p.z));
    const template = this.structures.get(name) ?? layer.templates.get(name.includes(':') ? name.split(':')[1]! : name);
    if (!template || (action !== 'place' && action !== 'preview')) return ctx.reply({ level: 'error', key: 'command.structure.unknown', params: { name: name.slice(0, 40) } });
    // Facing the caller: rotate so the template's front (its north side) points back at them.
    const look = dirFromYaw(p.yaw);
    const rot = ({ 2: 2, 3: 0, 4: 1, 5: 3 } as Record<number, number>)[look] ?? 0;
    const { w, d } = rotatedSize(template, rot);
    const x0 = Math.floor(ax ?? p.x + lookVector(p.yaw, 0).x * (Math.max(w, d) / 2 + 2)) - (w >> 1);
    const z0 = Math.floor(az ?? p.z + lookVector(p.yaw, 0).z * (Math.max(w, d) / 2 + 2)) - (d >> 1);
    const y0 = Math.floor(ay ?? p.y) - template.sink;
    if (action === 'preview') {
      p.endpoint.send({ t: 'outline', box: [x0, y0, z0, x0 + w, y0 + template.h, z0 + d], seconds: 10 });
      return ctx.reply({ level: 'info', key: 'command.structure.preview', params: { name: template.id, w, h: template.h, d } });
    }
    const chunk = this.world.getChunk(blockToChunk(x0), blockToChunk(z0));
    const category = chunk ? this.content.biomes.get(chunk.biomes[((z0 & 15) << 4) | (x0 & 15)]!).category : 'temperate';
    const piece = { template, x: x0, y: y0, z: z0, rot, seed: (Math.random() * 0x7fffffff) | 0 };
    let placed = 0;
    this.undoable(p, () => {
      for (const c of layer.pieceCells(piece, category)) {
        if (!this.world.inYRange(c.y) || !this.world.isLoaded(c.x, c.z)) continue;
        this.setBlock(c.x, c.y, c.z, c.state, p);
        placed++;
        if (c.loot) {
          const be = this.blockEntities.ensureFor(c.x, c.y, c.z);
          if (be?.type === 'chest' && this.blockEntities.rollLoot) {
            const stacks = this.blockEntities.rollLoot(c.loot, piece.seed ^ (c.x * 31 + c.z));
            stacks.slice(0, be.container.size).forEach((st, i) => (be.container.slots[i * 3 % be.container.size] = st));
            be.container.markChanged();
          }
        }
      }
    });
    ctx.reply({ level: 'info', key: 'command.structure.placed', params: { name: template.id, count: placed } });
  }

  /** Builds a whole village (plaza, roads, houses, farms) planned around x, z, with its villagers. */
  private placeVillage(ctx: CommandContext<ServerPlayer>, layer: StructureLayer, x: number, z: number): void {
    const set = layer.setById('villages');
    // Try the spot asked for, then nearby ones, until a village fits.
    let plan: Placement | null = null;
    for (let r = 0; r <= 80 && !plan && set && layer.planVillage; r += 16) {
      for (let a = 0; a < (r === 0 ? 1 : 8) && !plan; a++) {
        const ang = (a / 8) * Math.PI * 2;
        plan = layer.planVillage(Math.floor(x + Math.cos(ang) * r), Math.floor(z + Math.sin(ang) * r), new Random((Math.random() * 0x7fffffff) | 0), { ...set, maxSlope: 8 });
      }
    }
    if (!plan) return ctx.reply({ level: 'warn', key: 'command.structure.no_room' });
    const b = this.content.blocks;
    for (let i = 0; i + 2 < plan.paths.length; i += 3) {
      const px = plan.paths[i]!, pz = plan.paths[i + 1]!, py = plan.paths[i + 2]!;
      if (!this.world.isLoaded(px, pz)) continue;
      this.setBlock(px, py, pz, b.stateOf('lw:gravel'));
      // As in generation: clear anything standing on the road (plants, trees, a bank of earth).
      for (let dy = 1; dy <= 3; dy++) {
        const cur = this.world.getState(px, py + dy, pz);
        if (cur !== b.airState && b.fluid[cur] !== 1) this.setBlock(px, py + dy, pz, b.airState);
      }
    }
    let villagers = 0;
    for (const piece of plan.pieces) {
      const chunk = this.world.getChunk(blockToChunk(piece.x), blockToChunk(piece.z));
      const category = chunk ? this.content.biomes.get(chunk.biomes[((piece.z & 15) << 4) | (piece.x & 15)]!).category : 'temperate';
      // Trees and plants in the footprint go first (the template's own cells are written after).
      const t = piece.template;
      for (let tz = 0; tz < t.d; tz++) for (let tx = 0; tx < t.w; tx++) {
        const [ox, oz] = rotateXZ(t, tx, tz, piece.rot);
        for (let dy = t.sink; dy < t.h + 6; dy++) {
          const x = piece.x + ox, y = piece.y + dy, z = piece.z + oz;
          if (!this.world.inYRange(y) || !this.world.isLoaded(x, z)) continue;
          const cur = this.world.getState(x, y, z);
          if (b.hasTag(cur, 'leaves') || b.hasTag(cur, 'log') || b.hasTag(cur, 'plant')) this.setBlock(x, y, z, b.airState);
        }
      }
      for (const c of layer.pieceCells(piece, category)) {
        if (!this.world.inYRange(c.y) || !this.world.isLoaded(c.x, c.z)) continue;
        this.setBlock(c.x, c.y, c.z, c.state);
        // Foundations down to the ground.
        if (c.bottom && piece.template.foundation >= 0 && c.state !== b.airState) {
          for (let fy = c.y - 1; fy > c.y - 12 && this.world.inYRange(fy); fy--) {
            const cur = this.world.getState(c.x, fy, c.z);
            if (b.solid[cur] === 1 && b.replaceable[cur] !== 1) break;
            this.setBlock(c.x, fy, c.z, piece.template.foundation);
          }
        }
      }
      for (const sp of layer.pieceSpawns(piece)) {
        const v = this.creatures.spawn(sp.kind, sp.x, sp.y, sp.z, { persistent: true });
        if (v?.villager) {
          restoreVillager(v.villager, { home: [sp.x, sp.y, sp.z], profession: sp.profession ?? 'none' });
          villagers++;
        }
      }
    }
    ctx.reply({ level: 'info', key: 'command.structure.village', params: { houses: plan.pieces.filter((q) => q.template.id.startsWith('house_')).length, villagers } });
  }

  /** Bodies on pressure plates and carts on detector rails press them. */
  private tickPlates(): void {
    const b = this.content.blocks;
    const press = (x: number, y: number, z: number): void => {
      const s = this.world.getState(Math.floor(x), Math.floor(y + 0.01), Math.floor(z));
      if (b.defOf(s).modelType === 'plate') this.signals.stepOn(Math.floor(x), Math.floor(y + 0.01), Math.floor(z));
    };
    for (const p of this.players) if (p.phase === 'playing' && !p.dead && p.mode !== 'spectate') press(p.x, p.y, p.z);
    for (const c of this.creatures.all.values()) {
      if (c.def.ride?.rails) {
        const r = this.creatures.railUnder(c);
        if (r && b.hasTag(this.world.getState(r.x, r.y, r.z), 'detector')) this.signals.stepOn(r.x, r.y, r.z);
      } else press(c.x, c.y, c.z);
    }
    if (this.tickCount % 5 === 0) for (const e of this.itemEntities.all.values()) press(e.x, e.y, e.z);
  }

  /** Is a body on this plate (or a cart on this detector rail)? */
  private cellOccupied(x: number, y: number, z: number, kind: 'plate' | 'detector'): boolean {
    const inCell = (px: number, py: number, pz: number): boolean => Math.floor(px) === x && Math.floor(pz) === z && py >= y - 0.01 && py < y + 0.5;
    if (kind === 'detector') {
      for (const c of this.creatures.all.values()) {
        if (!c.def.ride?.rails) continue;
        const r = this.creatures.railUnder(c);
        if (r && r.x === x && r.y === y && r.z === z) return true;
      }
      return false;
    }
    if (this.players.some((p) => p.phase === 'playing' && !p.dead && p.mode !== 'spectate' && inCell(p.x, p.y, p.z))) return true;
    for (const c of this.creatures.all.values()) if (!c.def.ride?.rails && inCell(c.x, c.y, c.z)) return true;
    for (const e of this.itemEntities.all.values()) if (inCell(e.x, e.y, e.z)) return true;
    return false;
  }

  /** How full a container block is, as a comparator reads it (0..15), or -1 when it has no storage. */
  containerSignal(x: number, y: number, z: number): number {
    const be = this.blockEntities.get(x, y, z);
    if (!be) return -1;
    let fill = 0;
    for (const s of be.container.slots) if (s) fill += s.count / (this.content.items.get(s.item)?.maxStack ?? 64);
    if (fill === 0) return 0;
    return Math.floor(1 + (fill / be.container.size) * 14);
  }

  private decorMessage(be: { x: number; y: number; z: number; type: string; lines?: string[]; color?: string; design?: BannerDesign }): ServerMessage {
    return be.type === 'sign' ? { t: 'decor', x: be.x, y: be.y, z: be.z, lines: be.lines, color: be.color ?? 'black' } : { t: 'decor', x: be.x, y: be.y, z: be.z, banner: be.design };
  }

  /** Tells players who have this chunk about a sign or banner (or that it is gone, with null). */
  private sendDecor(x: number, y: number, z: number, be: { x: number; y: number; z: number; type: string; lines?: string[]; color?: string; design?: BannerDesign } | null): void {
    const key = chunkKey(blockToChunk(x), blockToChunk(z));
    const msg: ServerMessage = be ? this.decorMessage(be) : { t: 'decor', x, y, z };
    for (const p of this.players) if (p.sent.has(key)) p.endpoint.send(msg);
  }

  /** A player wrote on a sign within reach. */
  private editSign(player: ServerPlayer, x: number, y: number, z: number, lines: string[]): void {
    if (player.mode === 'spectate' || Math.hypot(x + 0.5 - player.x, y + 0.5 - player.y, z + 0.5 - player.z) > 8) return;
    const be = this.blockEntities.get(x, y, z);
    if (be?.type !== 'sign') return;
    be.lines = sanitizeSignLines(lines);
    be.container.markChanged();
    this.sendDecor(x, y, z, be);
  }

  /** Saves the held notebook, or signs it into a finished book with the player as author. */
  private writeBook(player: ServerPlayer, pages: string[], title?: string): void {
    const held = player.items.held();
    if (!held || held.item !== 'lw:notebook') return;
    const book = sanitizeBook({ pages, title, author: player.name });
    if (!book) return;
    this.itemSystem.setHeld(player, book.title ? { item: 'lw:signed_book', count: 1, data: { book } } : { item: 'lw:notebook', count: 1, data: { book } });
  }

  /** Tells players near a place to play a sound there. */
  playSound(name: string, x: number, y: number, z: number, except?: ServerPlayer): void {
    for (const p of this.players) {
      if (p.phase !== 'playing' || p === except) continue;
      if (Math.abs(p.x - x) <= 24 && Math.abs(p.y - y) <= 24 && Math.abs(p.z - z) <= 24) p.endpoint.send({ t: 'sound', name, x, y, z });
    }
  }

  /** The sound of a block being broken or placed. Whoever did it already heard it from their own game. */
  private blockSound(what: 'break' | 'place', state: number, x: number, y: number, z: number, except?: ServerPlayer): void {
    this.playSound(`${what}_${this.content.blocks.defOf(state).sound}`, x + 0.5, y + 0.5, z + 0.5, except);
  }

  /** Opens or closes a door (both halves) or a trapdoor. */
  private toggleOpening(x: number, y: number, z: number, state: number, player: ServerPlayer | null): void {
    const blocks = this.content.blocks;
    const open = blocks.getProperty(state, 'open') === 'true' ? 'false' : 'true';
    this.setBlock(x, y, z, blocks.withProperty(state, 'open', open), player);
    if (blocks.defOf(state).modelType === 'door') {
      const oy = blocks.getProperty(state, 'half') === 'upper' ? y - 1 : y + 1;
      const other = this.world.getState(x, oy, z);
      if (blocks.blockIndex[other] === blocks.blockIndex[state]) this.setBlock(x, oy, z, blocks.withProperty(other, 'open', open), player);
    }
    const kind = blocks.defOf(state).modelType === 'door' ? 'door' : 'trapdoor';
    this.playSound(`${kind}_${open === 'true' ? 'open' : 'close'}`, x + 0.5, y + 0.5, z + 0.5);
  }

  /** A bed takes two cells: the foot where it was placed and the head one step further on. */
  private placeBed(player: ServerPlayer, x: number, y: number, z: number, held: ItemStack, fail: () => void): void {
    const blocks = this.content.blocks;
    const facing = DIR_NAMES[dirFromYaw(player.yaw) as Direction]!;
    const foot = blocks.withProps(blocks.stateOf('lw:bed'), { facing, part: 'foot' });
    const head = blocks.withProperty(foot, 'part', 'head');
    const h = this.bedPartner(x, y, z, foot);
    if (!this.world.isLoaded(h.x, h.z) || blocks.replaceable[this.world.getState(h.x, h.y, h.z)] !== 1) return fail();
    if (!canSurvive(blocks, this.world, h.x, h.y, h.z, head) || !canSurvive(blocks, this.world, x, y, z, foot)) return fail();
    for (const other of this.players) {
      if (other.phase !== 'playing' || other.mode === 'spectate') continue;
      const body = this.playerBox(other.x, other.y, other.z);
      for (const c of [{ x, y, z }, h]) if (body.intersectsBox(c.x, c.y, c.z, c.x + 1, c.y + BED_HEIGHT, c.z + 1)) return fail();
    }
    player.editTokens--;
    this.setBlock(x, y, z, foot, player);
    this.setBlock(h.x, h.y, h.z, head, player);
    this.blockSound('place', foot, x, y, z);
    player.stats.add('blocks_placed');
    player.stats.addFor('placed', 'lw:bed');
    if (isMortal(player.mode)) this.itemSystem.setHeld(player, held.count > 1 ? { ...held, count: held.count - 1 } : null);
  }

  /**
   * The single entry point for authoritative block mutation. Lighting, replication, neighbour
   * updates and dirty tracking all hang off the world's change notification.
   */
  setBlock(x: number, y: number, z: number, state: number, editor: ServerPlayer | null = null): boolean {
    this.currentEditor = editor;
    if (this.editor.active && this.world.isLoaded(x, z) && this.world.inYRange(y)) {
      this.editor.touch(this.editWorld(), x, y, z);
      // Kept for undo, so not spilled on the ground.
      if (this.world.getState(x, y, z) !== state) this.blockEntities.drop(x, y, z);
    }
    try {
      return this.world.setState(x, y, z, state);
    } finally {
      this.currentEditor = null;
    }
  }

  /** The current dimension as the editor sees it. */
  private editWorld(editor: ServerPlayer | null = this.currentEditor): EditWorld {
    return {
      dim: this.dimension.id,
      read: (x, y, z) => ({ x, y, z, state: this.world.getState(x, y, z), data: this.blockEntities.read(x, y, z) }),
      write: (c) => this.putCell(c, editor),
    };
  }

  private putCell(c: Cell, editor: ServerPlayer | null): void {
    if (!this.world.isLoaded(c.x, c.z) || !this.world.inYRange(c.y)) return;
    this.setBlock(c.x, c.y, c.z, c.state, editor);
    const be = c.data && this.blockEntities.write(c.x, c.y, c.z, c.data);
    if (be && (be.type === 'sign' || be.type === 'banner')) this.sendDecor(c.x, c.y, c.z, be);
  }

  /** Runs a command's block changes so that /edit undo can take them back. */
  private undoable(player: ServerPlayer, edit: () => void): number {
    return this.editor.change(this.editor.session(player.id), this.editWorld(player), edit);
  }

  /** The block a player looks at (up to 100 away), or the one they stand in. */
  private pointedAt(p: ServerPlayer): { x: number; y: number; z: number } {
    const look = lookVector(p.yaw, p.pitch);
    const hit = raycastBlocks(this.world, this.content.blocks, p.x, p.y + this.content.physics.player.eyeHeight, p.z, look.x, look.y, look.z, 100);
    return hit ? { x: hit.x, y: hit.y, z: hit.z } : { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
  }

  /** A block typed by a player, as a state; null (after telling them) if there is none. */
  private typedState(ctx: CommandContext<ServerPlayer>, raw: string): number | null {
    const full = raw.includes(':') ? raw : `lw:${raw}`;
    const def = this.content.blocks.defs.get(full.split('[')[0]!);
    const state = !def || def.tags.has('dev') ? -1 : full.includes('[') ? this.content.blocks.parseState(full) : def.defaultState;
    if (state >= 0) return state;
    ctx.reply({ level: 'error', key: 'command.fill.unknown', params: { block: raw.slice(0, 40) } });
    return null;
  }

  /** Everything the server knows about the creature or block a player looks at. */
  private inspect(p: ServerPlayer): string {
    const look = lookVector(p.yaw, p.pitch);
    const eyeY = p.y + this.content.physics.player.eyeHeight;
    const at = this.pointedAt(p);
    const wall = Math.hypot(at.x + 0.5 - p.x, at.y + 0.5 - eyeY, at.z + 0.5 - p.z);
    let nearest: { d: number; text: string } | null = null;
    for (const c of this.creatures.all.values()) {
      const dx = c.x - p.x, dy = c.y + c.def.height / 2 - eyeY, dz = c.z - p.z;
      const d = Math.hypot(dx, dy, dz);
      const along = dx * look.x + dy * look.y + dz * look.z;
      if (d > 40 || d > wall + 1 || (nearest && d >= nearest.d) || along <= 0 || Math.sqrt(Math.max(0, d * d - along * along)) > Math.max(c.def.width, c.def.height) / 2) continue;
      nearest = { d, text: `${c.def.id} #${c.id}  health ${c.health.toFixed(1)}/${c.def.health}  at ${c.x.toFixed(1)} ${c.y.toFixed(1)} ${c.z.toFixed(1)}${c.villager ? `  ${c.villager.profession} level ${c.villager.level}` : ''}` };
    }
    if (nearest) return nearest.text;
    const { blocks } = this.content;
    const state = this.world.getState(at.x, at.y, at.z);
    const def = blocks.defOf(state);
    const light = this.world.getLight(at.x, at.y + 1, at.z);
    const chunk = this.world.getChunk(blockToChunk(at.x), blockToChunk(at.z));
    const biome = chunk ? this.content.biomes.idOf(chunk.biomes[((at.z & 15) << 4) | (at.x & 15)]!) : '?';
    const data = this.blockEntities.read(at.x, at.y, at.z);
    return `${blocks.stateToString(state)} (state ${state}) at ${at.x} ${at.y} ${at.z}  light above ${light >> 4} sky, ${light & 15} block  hardness ${def.hardness}  ${biome}  tags ${[...def.tags].join(' ') || '-'}${data ? `  ${JSON.stringify(data.data).slice(0, 300)}` : ''}`;
  }

  private editCommand(ctx: CommandContext<ServerPlayer>, action: string, a: Record<string, string | number>): void {
    const p = ctx.caller;
    const s = this.editor.session(p.id);
    const say = (key: string, params?: Record<string, string | number>): void => ctx.reply({ level: 'info', key, params });
    const no = (key: string, params?: Record<string, string | number>): void => ctx.reply({ level: 'error', key, params });
    const { blocks } = this.content;
    if (action === 'clear') {
      s.a = s.b = null;
      p.endpoint.send({ t: 'outline', box: [], seconds: 0, selection: true });
      return say('command.edit.cleared');
    }
    if (action === 'pos1' || action === 'pos2') {
      const at = a.x === undefined ? this.pointedAt(p) : { x: Math.floor(a.x as number), y: Math.floor(a.y as number), z: Math.floor(a.z as number) };
      if (s.dim !== p.dim) s.a = s.b = null;
      s.dim = p.dim;
      s[action === 'pos1' ? 'a' : 'b'] = at;
      const b = boxOf(s.a ?? at, s.b ?? at);
      p.endpoint.send({ t: 'outline', box: [b.x0, b.y0, b.z0, b.x1 + 1, b.y1 + 1, b.z1 + 1], seconds: 0, selection: true });
      return say('command.edit.corner', { n: action === 'pos1' ? 1 : 2, ...at, count: volumeOf(b) });
    }
    if (action === 'undo' || action === 'redo') {
      const n = this.editor.step(s, this.editWorld(p), action);
      return n === null ? no(action === 'undo' ? 'command.edit.nothing_undo' : 'command.edit.nothing_redo') : say(action === 'undo' ? 'command.edit.undone' : 'command.edit.redone', { count: n });
    }
    const feet = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
    if (action === 'paste' || action === 'rotate') {
      if (!s.clipboard) return no('command.edit.nothing_copied');
      if (action === 'rotate') {
        s.clipboard = turnCells(blocks, s.clipboard);
        return say('command.edit.rotated');
      }
      const placed = s.clipboard.map((c) => ({ ...c, x: c.x + feet.x, y: c.y + feet.y, z: c.z + feet.z }));
      const count = this.undoable(p, () => {
        for (const c of placed) this.putCell(c, p);
        for (const c of placed) if (this.world.getState(c.x, c.y, c.z) !== c.state) this.putCell(c, p);
      });
      return say('command.edit.pasted', { count });
    }
    const box = s.box(p.dim);
    if (!box) return no('command.edit.no_selection');
    const volume = volumeOf(box);
    if (volume > FILL_LIMIT) return no('command.fill.too_big', { volume, limit: FILL_LIMIT });
    const each = (visit: (x: number, y: number, z: number) => void): void => {
      for (let y = box.y0; y <= box.y1; y++) for (let z = box.z0; z <= box.z1; z++) for (let x = box.x0; x <= box.x1; x++) if (this.world.isLoaded(x, z) && this.world.inYRange(y)) visit(x, y, z);
    };
    if (action === 'copy') {
      const cells: Cell[] = [];
      const world = this.editWorld(p);
      each((x, y, z) => void cells.push({ ...world.read(x, y, z), x: x - feet.x, y: y - feet.y, z: z - feet.z }));
      s.clipboard = cells;
      return say('command.edit.copied', { count: cells.length });
    }
    const to = this.typedState(ctx, String(a.block));
    if (to === null) return;
    const from = action === 'replace' ? this.typedState(ctx, String(a.from)) : null;
    if (action === 'replace' && from === null) return;
    // A block named without properties stands for all of its states.
    const any = !String(a.from ?? '').includes('[');
    let count = 0;
    this.undoable(p, () =>
      each((x, y, z) => {
        if (action === 'walls' && x !== box.x0 && x !== box.x1 && z !== box.z0 && z !== box.z1) return;
        const now = this.world.getState(x, y, z);
        if (from !== null && now !== from && !(any && blocks.blockIndex[now] === blocks.blockIndex[from])) return;
        if (this.setBlock(x, y, z, to, p)) count++;
      }),
    );
    say('command.fill.done', { count });
  }

  /** Saves the selection as a structure of this world, lists them, or removes one. */
  private savedStructureCommand(ctx: CommandContext<ServerPlayer>, action: string, name: string): void {
    const p = ctx.caller;
    if (action === 'list') return ctx.reply({ level: 'info', key: 'command.structure.list', params: { names: [...(this.structureLayer()?.templates.keys() ?? []), ...this.structures.keys()].join(', ') } });
    const failed = (e: unknown): void => {
      log.error('Saving a structure failed', { name, error: describeError(e) });
      ctx.reply({ level: 'error', key: 'command.structure.save_failed', params: { name } });
    };
    if (action === 'delete') {
      if (!this.structures.delete(name)) return ctx.reply({ level: 'error', key: 'command.structure.not_saved', params: { name: name.slice(0, 40) } });
      this.storage.saveStructure(name, null).then(() => ctx.reply({ level: 'info', key: 'command.structure.deleted', params: { name } }), failed);
      return;
    }
    if (!/^[a-z0-9_-]{1,32}$/.test(name) || name === 'village' || this.structureLayer()?.templates.has(name)) return ctx.reply({ level: 'error', key: 'command.structure.bad_name' });
    if (!this.structures.has(name) && this.structures.size >= MAX_SAVED_STRUCTURES) return ctx.reply({ level: 'error', key: 'command.structure.too_many', params: { limit: MAX_SAVED_STRUCTURES } });
    const box = this.editor.session(p.id).box(p.dim);
    if (!box) return ctx.reply({ level: 'error', key: 'command.edit.no_selection' });
    const volume = volumeOf(box);
    if (volume > FILL_LIMIT) return ctx.reply({ level: 'error', key: 'command.fill.too_big', params: { volume, limit: FILL_LIMIT } });
    const raw = templateOf(this.content.blocks, box, (x, y, z) => this.world.getState(x, y, z));
    this.structures.set(name, resolveTemplates({ templates: { [name]: raw }, sets: [] }, this.content.blocks).get(name)!);
    this.storage.saveStructure(name, raw).then(() => ctx.reply({ level: 'info', key: 'command.structure.saved', params: { name, count: volume } }), failed);
  }

  private handleBlockChange(x: number, y: number, z: number, oldState: number, newState: number): void {
    this.light.onBlockChanged(x, y, z, oldState, newState);
    this.creatures.onBlockChange();
    this.fluids.onBlockChange(x, y, z);
    this.fire.onBlockChange(x, y, z);
    this.signals.onBlockChange(x, y, z, oldState, newState);
    this.machines.onBlockChange(x, y, z, oldState, newState);
    this.blockUpdates.push(x, y, z, newState);
    // A removed container spills its contents into the world, unless undo keeps them.
    for (const s of this.blockEntities.onBlockChanged(x, y, z, oldState, newState)) if (!this.editor.active) this.itemEntities.spawnAtBlock(s, x, y, z, this.random);
    // New signs and banners, however they appeared, are announced to clients.
    const decorType = this.content.blocks.defOf(newState).blockEntity;
    if ((decorType === 'sign' || decorType === 'banner') && this.content.blocks.defOf(oldState).blockEntity !== decorType) {
      const be = this.blockEntities.ensureFor(x, y, z);
      if (be?.type === 'sign' || be?.type === 'banner') this.sendDecor(x, y, z, be);
    }
    const chunk = this.world.getChunk(blockToChunk(x), blockToChunk(z));
    if (chunk && this.currentEditor) chunk.playerModified = true;
    const blocks = this.content.blocks;
    // A rift lasts only while its frame does.
    if ((blocks.hasTag(oldState, 'portal') || blocks.defs.indexOf(PORTAL_FRAME) === blocks.blockIndex[oldState] || blocks.hasTag(oldState, 'gate_frame')) && blocks.blockIndex[newState] !== blocks.blockIndex[oldState]) {
      this.collapseRiftsNear(x, y, z);
    }
    // Breaking either half of a bed removes the other (without a second drop).
    if (blocks.defOf(oldState).modelType === 'bed' && blocks.defOf(newState).modelType !== 'bed') {
      const o = this.bedPartner(x, y, z, oldState);
      const other = this.world.getState(o.x, o.y, o.z);
      if (blocks.defOf(other).modelType === 'bed' && blocks.getProperty(other, 'part') !== blocks.getProperty(oldState, 'part')) this.setBlock(o.x, o.y, o.z, blocks.airState);
    }
    // Breaking either half of a door removes the other (the broken half gives the drop).
    if (blocks.defOf(oldState).modelType === 'door' && blocks.blockIndex[newState] !== blocks.blockIndex[oldState]) {
      const oy = blocks.getProperty(oldState, 'half') === 'upper' ? y - 1 : y + 1;
      if (blocks.blockIndex[this.world.getState(x, oy, z)] === blocks.blockIndex[oldState]) this.setBlock(x, oy, z, blocks.airState);
    }
    // Fences, walls, panes and rails next to the change re-connect to their neighbours.
    for (const [dx, dy, dz] of CONNECT_NEIGHBOURS) {
      const nx = x + dx, ny = y + dy, nz = z + dz;
      if (!this.world.inYRange(ny)) continue;
      const ns = this.world.getState(nx, ny, nz);
      if (!isConnectingType(blocks.defOf(ns).modelType)) continue;
      const want = connectedState(blocks, this.world, nx, ny, nz, ns);
      if (want !== ns) this.setBlock(nx, ny, nz, want);
    }
    // Blocks that depend on this one are re-checked later in the tick, never recursively.
    this.neighbourQueue.push(x, y + 1, z);
    this.neighbourQueue.push(x, y - 1, z);
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) this.neighbourQueue.push(x + dx, y, z + dz);
  }

  private processNeighbourUpdates(): void {
    const blocks = this.content.blocks;
    let budget = NEIGHBOUR_UPDATE_BUDGET;
    while (this.neighbourQueue.length > 0 && budget-- > 0) {
      const z = this.neighbourQueue.pop()!;
      const y = this.neighbourQueue.pop()!;
      const x = this.neighbourQueue.pop()!;
      const state = this.world.getState(x, y, z);
      if (state === blocks.airState) continue;
      if (!canSurvive(blocks, this.world, x, y, z, state)) {
        // Unsupported blocks pop off and drop as if broken by hand.
        this.setBlock(x, y, z, blocks.airState);
        const def = blocks.defOf(state);
        for (const drop of this.content.loot.blockDrops(state, { random: this.random }, canHarvest(this.content.items, def, null))) this.itemEntities.spawnAtBlock(drop, x, y, z, this.random);
      }
    }
    if (this.neighbourQueue.length > 0) log.warn('Neighbour update budget exhausted; remaining work deferred', { remaining: this.neighbourQueue.length / 3 });
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Tick                                                                                      */
  /* ---------------------------------------------------------------------------------------- */

  tick(): void {
    if (this.shuttingDown) return;
    const start = performance.now();
    this.tickCount++;
    this.meta.worldTime++;
    this.meta.playTimeTicks++;
    if (!this.meta.timeFrozen) this.meta.dayTime++;
    for (const player of this.allPlayers) {
      player.messagesThisTick = 0;
      player.talkTokens = Math.min(TALK_BURST, player.talkTokens + 1 / this.content.physics.ticksPerSecond);
      // Honest clients trip over latency now and then; only a steady stream adds up.
      if (this.tickCount % 40 === 0 && player.violations > 0) player.violations--;
      player.editTokens = Math.min(this.config.editsPerSecond * 2, player.editTokens + this.config.editsPerSecond / this.content.physics.ticksPerSecond);
    }
    // Every dimension that has been visited runs in turn, as the current one.
    for (const rt of [...this.runtimes.values()]) this.inDim(rt, () => this.tickDimension());
    this.inDim(this.runtime(OVERWORLD), () => this.tickSleep());
    this.tickWeather();

    if (this.tickCount % 20 === 0) for (const player of this.allPlayers) if (player.phase === 'playing' || player.phase === 'spawning') this.sendTime(player);
    if (this.tickCount % 20 === 0) for (const player of this.allPlayers) if (player.phase === 'playing') this.announceAdvancements(player);
    if (this.tickCount % this.config.autosaveIntervalTicks === 0) void this.save(false);

    const elapsed = performance.now() - start;
    this.tickMsAvg += (elapsed - this.tickMsAvg) * 0.1;
    if (elapsed > this.tickMsMax) this.tickMsMax = elapsed;
    if (this.tickCount % 20 === 0) {
      this.tps = 20000 / Math.max(1, performance.now() - this.statsAt);
      this.statsAt = performance.now();
      for (const rt of this.runtimes.values()) this.inDim(rt, () => this.sendStats());
      this.tickMsMax = 0;
    }
  }

  /** Tells the player about goals reached since the last check. */
  private announceAdvancements(player: ServerPlayer): void {
    const values = player.stats.serialize();
    const earned = new Set(this.content.advancements.filter((d) => advancementProgress(d, values) >= 1).map((d) => d.id));
    if (player.earned) for (const id of earned) if (!player.earned.has(id)) player.endpoint.send({ t: 'notice', level: 'info', key: 'advancements.notice', params: { name: `@advancement.${id}` } });
    player.earned = earned;
  }

  /** One tick of the current dimension. Without players it only streams (saving and unloading). */
  private tickDimension(): void {
    const here = this.players;
    const targets: StreamTarget[] = [];
    for (const player of here) {
      if (player.phase !== 'spawning' && player.phase !== 'playing') continue;
      const look = lookVector(player.yaw, 0);
      targets.push({ cx: player.cx, cz: player.cz, viewDistance: player.viewDistance, lookX: look.x, lookZ: look.z });
    }
    const time = this.timings;
    time.measure('streaming', () => {
      this.streamer.setTargets(targets);
      this.streamer.tick(this.tickCount);
    });
    if (here.length === 0) return;

    time.measure('sending chunks', () => {
      for (const player of here) {
        if (player.phase === 'spawning') this.trySpawn(player);
        if (player.phase === 'spawning' || player.phase === 'playing') this.sendChunks(player);
      }
    });

    time.measure('block updates', () => this.processNeighbourUpdates());
    time.measure('fluids', () => this.fluids.tick());
    time.measure('fire', () => this.fire.tick());
    time.measure('circuits', () => {
      this.tickPlates();
      this.signals.tick();
    });
    const playing = here.filter((p) => p.phase === 'playing');
    time.measure('growth', () => this.growth.tick(playing));
    time.measure('machines', () => {
      this.blockEntities.tick();
      this.hoppers.tick();
    });
    time.measure('items', () => this.itemEntities.tick(
      playing.map((p) => ({ id: p.id, x: p.x, y: p.y, z: p.z, alive: p.mode !== 'spectate' && !p.dead })),
      (playerId, stack) => {
        const p = playing.find((q) => q.id === playerId);
        if (!p) return 0;
        const left = addToPlayer(this.content.items, p.items.inventory, stack);
        return stack.count - left;
      },
    ));
    this.creatures.pvp = this.config.pvp;
    this.creatures.spawningEnabled = this.meta.rules.creatureSpawning;
    this.creatures.hostileSpawning = this.meta.difficulty !== 'peaceful';
    this.creatures.damageScale = DIFFICULTY_DAMAGE[this.meta.difficulty];
    {
      const len = this.dimension.dayLength;
      const t = ((this.meta.dayTime % len) + len) % len;
      this.creatures.dayFraction = t / len;
      this.creatures.day = Math.floor(this.meta.dayTime / len);
    }
    time.measure('creatures', () => this.creatures.tick(playing, this.isDaylight()));
    this.tickRiders();
    time.measure('sending movement', () => {
      this.creatures.replicate(playing);
      this.replicatePlayers(playing);
    });
    time.measure('bosses', () => {
      this.bosses.tick(playing);
      this.ensureRealmArena();
    });
    // A Drift Charm in the off hand keeps its holder falling softly.
    if (this.tickCount % 20 === 0) for (const p of playing) if (p.items.inventory.slots[PLAYER_OFFHAND]?.item === 'lw:drift_charm') p.effects.apply('slow_falling', 1, 60);
    time.measure('survival', () => this.survival.tick(playing));
    this.tickBorder(playing);
    this.tickPortals(playing);
    time.measure('inventories', () => {
      this.itemSystem.flush(playing);
      this.itemSystem.replicate(playing);
    });
    time.measure('sending blocks', () => {
      this.flushBlockUpdates();
      this.flushLight();
    });
  }

  /** Diagnostics for the players in the current dimension. */
  private sendStats(): void {
    const here = this.players;
    if (here.length === 0) return;
    let ready = 0;
    for (const c of this.world.allChunks()) if (c.status === ChunkStatus.Ready) ready++;
    const msg: ServerMessage = {
      t: 'stats',
      tps: this.tps,
      tickMs: this.tickMsAvg,
      maxTickMs: this.tickMsMax,
      loadedChunks: this.world.chunkCount,
      readyChunks: ready,
      pendingLoads: this.streamer.pendingLoads,
      pendingSaves: this.streamer.pendingSaves,
      lightMs: this.streamer.lastLightMs,
      systems: this.timings.entries(),
    };
    for (const p of here) if (p.phase === 'playing' || p.phase === 'spawning') p.endpoint.send(msg);
  }

  private sendTime(player: ServerPlayer): void {
    player.endpoint.send({ t: 'time', worldTime: this.meta.worldTime, dayTime: this.meta.dayTime, frozen: this.meta.timeFrozen });
  }

  /** Tells everyone else something about a player. */
  private announce(about: ServerPlayer, key: string): void {
    for (const p of this.allPlayers) if (p !== about && p.phase === 'playing') p.endpoint.send({ t: 'notice', level: 'info', key, params: { name: about.name } });
  }

  /** Everyone past the handshake. */
  online(): ServerPlayer[] {
    return this.allPlayers.filter((p) => p.id !== '' && p.phase !== 'handshake');
  }

  chat(from: string, text: string): void {
    log.info('Chat', { from, text });
    this.broadcast({ t: 'chat', from, text });
  }

  /** To everyone, in every dimension. */
  private broadcast(msg: ServerMessage): void {
    for (const player of this.allPlayers) if (player.phase === 'playing' || player.phase === 'spawning') player.endpoint.send(msg);
  }

  private sendChunks(player: ServerPlayer): void {
    const stamp = `${player.cx},${player.cz},${player.viewDistance}`;
    if (stamp !== player.neededFor) {
      player.neededFor = stamp;
      const r = player.viewDistance + 1;
      const needed: { key: number; cx: number; cz: number; d: number }[] = [];
      for (let dz = -r; dz <= r; dz++) {
        for (let dx = -r; dx <= r; dx++) {
          const d = Math.hypot(dx, dz);
          if (d > r + 0.5) continue;
          needed.push({ key: chunkKey(player.cx + dx, player.cz + dz), cx: player.cx + dx, cz: player.cz + dz, d });
        }
      }
      needed.sort((a, b) => a.d - b.d);
      player.needed = needed;
      // Drop chunks that fell out of range (with one ring of hysteresis).
      const keep = r + 1.5;
      for (const key of [...player.sent]) {
        const cx = chunkKeyX(key);
        const cz = chunkKeyZ(key);
        if (Math.hypot(cx - player.cx, cz - player.cz) <= keep) continue;
        player.sent.delete(key);
        player.endpoint.send({ t: 'unload', cx, cz });
      }
    }
    // A slow connection gets no more terrain until what is on its way has gone out.
    if (player.sent.size >= player.needed.length || (player.endpoint.queuedBytes ?? 0) > CHUNK_BACKLOG_BYTES) return;
    let budget = CHUNK_SENDS_PER_TICK;
    for (const n of player.needed) {
      if (player.sent.has(n.key)) continue;
      const chunk = this.world.getChunk(n.cx, n.cz);
      if (!chunk || chunk.status !== ChunkStatus.Ready) continue;
      const data = encodeChunk(chunk, this.content.blocks, this.content.biomes, 'net');
      player.endpoint.send({ t: 'chunk', cx: n.cx, cz: n.cz, data }, [data.buffer as ArrayBuffer]);
      player.sent.add(n.key);
      // Chests already open in this chunk show open to the newcomer too.
      for (const be of this.blockEntities.all()) {
        if ((be.type === 'sign' || be.type === 'banner') && blockToChunk(be.x) === n.cx && blockToChunk(be.z) === n.cz) player.endpoint.send(this.decorMessage(be));
      }
      for (const be of this.itemSystem.openChests()) {
        if (blockToChunk(be.x) === n.cx && blockToChunk(be.z) === n.cz) player.endpoint.send({ t: 'chestLid', x: be.x, y: be.y, z: be.z, open: true });
      }
      if (--budget <= 0) break;
    }
  }

  private handleChunkUnload(chunk: Chunk): void {
    const key = chunkKey(chunk.cx, chunk.cz);
    for (const player of this.players) {
      if (player.sent.delete(key)) player.endpoint.send({ t: 'unload', cx: chunk.cx, cz: chunk.cz });
    }
  }

  private flushBlockUpdates(): void {
    const all = this.blockUpdates;
    if (all.length === 0) return;
    for (const player of this.players) {
      if (player.phase !== 'playing') continue;
      const mine: number[] = [];
      for (let i = 0; i < all.length; i += 4) {
        if (player.sent.has(chunkKey(blockToChunk(all[i]!), blockToChunk(all[i + 2]!)))) mine.push(all[i]!, all[i + 1]!, all[i + 2]!, all[i + 3]!);
      }
      if (mine.length > 0) player.endpoint.send({ t: 'blocks', updates: Int32Array.from(mine) });
    }
    all.length = 0;
  }

  private flushLight(): void {
    for (const chunk of this.world.allChunks()) {
      if (chunk.dirtySections === 0 || chunk.status !== ChunkStatus.Ready) continue;
      const key = chunkKey(chunk.cx, chunk.cz);
      const mask = chunk.dirtySections;
      chunk.dirtySections = 0;
      let sections: LightSection[] | null = null;
      for (const player of this.players) {
        if (!player.sent.has(key)) continue;
        if (!sections) {
          sections = [];
          for (let sy = 0; sy < chunk.sectionCount; sy++) {
            if ((mask & (1 << sy)) === 0) continue;
            const s = chunk.sections[sy]!;
            s.compactLight();
            sections.push({ sy, data: s.light ? s.light.slice() : null, uniform: s.uniformLight });
          }
        }
        player.endpoint.send({ t: 'light', cx: chunk.cx, cz: chunk.cz, sections });
      }
    }
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Commands                                                                                  */
  /* ---------------------------------------------------------------------------------------- */

  permissionOf(player: ServerPlayer): number {
    if (this.config.access) return this.config.access.permission(player.id);
    return this.config.allOperators ? PermissionLevel.Developer : PermissionLevel.Player;
  }

  /** Chat and commands share a budget: a few at once, then one a second. Operators and local worlds have none. */
  private mayTalk(player: ServerPlayer): boolean {
    if (this.permissionOf(player) >= PermissionLevel.Operator) return true;
    if (player.talkTokens < 1) {
      this.audit(player, 'chat_rate', '');
      player.endpoint.send({ t: 'notice', level: 'warn', key: 'chat.too_fast' });
      return false;
    }
    player.talkTokens--;
    return true;
  }

  private handleCommand(player: ServerPlayer, text: string): void {
    if (!this.mayTalk(player)) return;
    const ctx: CommandContext<ServerPlayer> = {
      caller: player,
      origin: { x: player.x, y: player.y, z: player.z },
      reply: (r) => player.endpoint.send({ t: 'notice', ...r } as NoticeMsg),
    };
    const ok = this.commands.execute(text, this.permissionOf(player), ctx);
    // Private messages stay private: only that one was sent is kept.
    if (ok) this.record(player.id, 'command', /^\s*\/?msg\s/i.test(text) ? '/msg' : text.slice(0, 80));
  }

  /** An online player by name, or a reply that there is none. */
  private namedPlayer(ctx: CommandContext<ServerPlayer>, name: unknown): ServerPlayer | null {
    const p = this.allPlayers.find((q) => q.id === playerIdOf(String(name)) && q.phase === 'playing');
    if (!p) ctx.reply({ level: 'error', key: 'command.admin.offline', params: { name: String(name) } });
    return p ?? null;
  }

  private setMode(p: ServerPlayer, mode: GameMode): void {
    p.mode = mode;
    this.survival.resetFall(p);
    p.dirty = true;
    p.dig = null;
    p.endpoint.send({ t: 'mode', mode });
    // On foot nobody flies; spectators always do. The position message carries the flag.
    const flying = mode === 'spectate' ? true : isMortal(mode) ? false : p.flying;
    if (flying !== p.flying) {
      p.flying = flying;
      this.correct(p, 'teleport');
    }
  }

  /** What commands about people act on; the dedicated server's console uses it too. */
  adminHost(): AdminHost {
    return {
      access: this.config.access,
      maxPlayers: this.config.maxPlayers,
      online: () => this.online(),
      permission: (id) => this.config.access?.permission(id) ?? PermissionLevel.Player,
      end: (p, code, detail) => this.endSession(p as ServerPlayer, code, detail),
      chat: (from, text) => this.chat(from, text),
    };
  }

  private registerCommands(): void {
    registerAdminCommands(this.commands, this.adminHost());
    this.commands.register({
      name: 'help',
      permission: PermissionLevel.Player,
      help: 'command.help.help',
      forms: [{ args: [], run: (ctx) => ctx.reply({ level: 'info', key: 'command.help.list', params: { names: this.commands.suggest('', this.permissionOf(ctx.caller)).map((n) => `/${n}`).join(' ') } }) }],
    });
    const dayLength = this.dimension.dayLength;
    const named: Record<string, number> = { dawn: 0, day: 1000, noon: 6000, dusk: 12000, night: 14000, midnight: 18000 };
    const setDayTime = (value: number): void => {
      // Keep the day count; only move within the current day so moon phase and day counter stay monotonic.
      const day = Math.floor(this.meta.dayTime / dayLength);
      let next = day * dayLength + (((value % dayLength) + dayLength) % dayLength);
      if (next < this.meta.dayTime) next += dayLength;
      this.meta.dayTime = next;
      this.broadcast({ t: 'time', worldTime: this.meta.worldTime, dayTime: this.meta.dayTime, frozen: this.meta.timeFrozen });
    };
    this.commands.register({
      name: 'time',
      permission: PermissionLevel.Operator,
      help: 'command.time.help',
      forms: [
        {
          args: [{ name: 'op', type: 'enum', values: ['set'] }, { name: 'name', type: 'enum', values: Object.keys(named) }],
          run: (ctx, a) => {
            setDayTime(named[a.name as string]!);
            ctx.reply({ level: 'info', key: 'command.time.set', params: { time: this.meta.dayTime % dayLength } });
          },
        },
        {
          args: [{ name: 'op', type: 'enum', values: ['set'] }, { name: 'value', type: 'int', min: 0, max: 10_000_000 }],
          run: (ctx, a) => {
            setDayTime(a.value as number);
            ctx.reply({ level: 'info', key: 'command.time.set', params: { time: this.meta.dayTime % dayLength } });
          },
        },
        {
          args: [{ name: 'op', type: 'enum', values: ['add'] }, { name: 'value', type: 'int', min: 0, max: 10_000_000 }],
          run: (ctx, a) => {
            this.meta.dayTime += a.value as number;
            this.broadcast({ t: 'time', worldTime: this.meta.worldTime, dayTime: this.meta.dayTime, frozen: this.meta.timeFrozen });
            ctx.reply({ level: 'info', key: 'command.time.set', params: { time: this.meta.dayTime % dayLength } });
          },
        },
        {
          args: [{ name: 'op', type: 'enum', values: ['freeze', 'unfreeze'] }],
          run: (ctx, a) => {
            this.meta.timeFrozen = a.op === 'freeze';
            this.broadcast({ t: 'time', worldTime: this.meta.worldTime, dayTime: this.meta.dayTime, frozen: this.meta.timeFrozen });
            ctx.reply({ level: 'info', key: this.meta.timeFrozen ? 'command.time.frozen' : 'command.time.unfrozen' });
          },
        },
        {
          args: [{ name: 'op', type: 'enum', values: ['query'] }],
          run: (ctx) => {
            ctx.reply({
              level: 'info',
              key: 'command.time.query',
              params: { time: this.meta.dayTime % dayLength, day: Math.floor(this.meta.dayTime / dayLength), total: this.meta.worldTime },
            });
          },
        },
      ],
    });
    this.commands.register({
      name: 'tp',
      permission: PermissionLevel.Operator,
      help: 'command.tp.help',
      forms: [
        {
          args: [{ name: 'x', type: 'coord', axis: 'x' }, { name: 'y', type: 'coord', axis: 'y' }, { name: 'z', type: 'coord', axis: 'z' }],
          run: (ctx, a) => {
            const p = ctx.caller;
            // Never past the world border.
            const c = this.clampToBorder(a.x as number, a.z as number, this.content.physics.player.width / 2 + 0.05);
            p.x = c.x;
            p.y = Math.max(this.dimension.minY, Math.min(this.world.maxY + 64, a.y as number));
            p.z = c.z;
            p.lastMoveTick = this.tickCount;
            p.dirty = true;
            this.survival.resetFall(p);
            // The destination may not be loaded yet; fly so the player does not fall through missing terrain.
            if (!this.world.isLoaded(Math.floor(p.x), Math.floor(p.z))) p.flying = true;
            this.correct(p, 'teleport');
            ctx.reply({ level: 'info', key: 'command.tp.done', params: { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) } });
          },
        },
        {
          args: [{ name: 'player', type: 'word' }],
          run: (ctx, a) => {
            const to = this.namedPlayer(ctx, a.player);
            if (to && to !== ctx.caller) this.moveToDimension(ctx.caller, to.dim, to.x, to.y, to.z);
          },
        },
      ],
    });
    this.commands.register({
      name: 'dimension',
      permission: PermissionLevel.Operator,
      help: 'command.dimension.help',
      forms: [
        {
          args: [],
          run: (ctx) => {
            const all = [...this.content.dimensions.values()].filter(dimensionEnabled).map((d) => d.id);
            ctx.reply({ level: 'info', key: 'command.dimension.list', params: { current: this.dimension.id, all: all.join(', ') } });
          },
        },
        {
          args: [{ name: 'id', type: 'word' }, { name: 'x', type: 'coord', axis: 'x' }, { name: 'y', type: 'coord', axis: 'y' }, { name: 'z', type: 'coord', axis: 'z' }],
          run: (ctx, a) => this.dimensionCommand(ctx, String(a.id), a.x as number, a.y as number, a.z as number),
        },
        { args: [{ name: 'id', type: 'word' }], run: (ctx, a) => this.dimensionCommand(ctx, String(a.id)) },
      ],
    });
    this.commands.register({
      name: 'boss',
      permission: PermissionLevel.Operator,
      help: 'command.boss.help',
      forms: [
        {
          args: [{ name: 'action', type: 'enum', values: ['arena'] }],
          run: (ctx) => {
            const p = ctx.caller;
            const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
            const blocks = this.content.blocks;
            this.bosses.buildArena(`${this.dimension.id}#test`, 'lw:shardwarden', x, y, z, { floor: blocks.stateOf('lw:void_bricks'), pillar: blocks.stateOf('lw:void_bricks'), test: true });
            ctx.reply({ level: 'info', key: 'command.boss.arena', params: { x, y, z } });
          },
        },
        {
          args: [{ name: 'action', type: 'enum', values: ['spawn'] }, { name: 'boss', type: 'word' }, { name: 'phase', type: 'int', min: 1, max: 9, optional: true }],
          run: (ctx, a) => {
            const id = String(a.boss).includes(':') ? String(a.boss) : `lw:${String(a.boss)}`;
            const def = this.content.creatures.get(id);
            if (!def?.boss) return ctx.reply({ level: 'error', key: 'command.boss.unknown', params: { id: String(a.boss) } });
            const phase = (a.phase as number | undefined) ?? 1;
            if (phase > def.boss.phases.length) return ctx.reply({ level: 'error', key: 'command.boss.bad_phase', params: { max: def.boss.phases.length } });
            // In the test arena when there is one here, otherwise round the caller.
            const p = ctx.caller;
            let arena = this.bosses.arenaById(`${this.dimension.id}#test`);
            if (!arena || Math.hypot(arena.x - p.x, arena.z - p.z) > 64) {
              const blocks = this.content.blocks;
              arena = this.bosses.buildArena(`${this.dimension.id}#test`, id, Math.floor(p.x), Math.floor(p.y), Math.floor(p.z), { floor: blocks.stateOf('lw:void_bricks'), pillar: blocks.stateOf('lw:void_bricks'), test: true });
            }
            arena.boss = id;
            this.bosses.spawnBoss(arena, phase - 1);
            ctx.reply({ level: 'info', key: 'command.boss.spawned', params: { boss: `@creature.${id.replace(':', '.')}`, phase } });
          },
        },
        {
          args: [{ name: 'action', type: 'enum', values: ['clear'] }],
          run: (ctx) => ctx.reply({ level: 'info', key: 'command.boss.cleared', params: { count: this.bosses.clear() } }),
        },
        {
          args: [{ name: 'action', type: 'enum', values: ['state'] }],
          run: (ctx) => {
            const list = this.bosses.mine.map((a) => `${a.id} ${a.status} (${a.pillars.filter((p) => p.alive).length} crystals)`).join('; ') || 'no arenas';
            ctx.reply({ level: 'info', key: 'command.boss.state', params: { dimension: this.dimension.id, status: list } });
          },
        },
      ],
    });
    this.commands.register({
      name: 'worldborder',
      permission: PermissionLevel.Operator,
      help: 'command.worldborder.help',
      forms: [
        {
          args: [],
          run: (ctx) => {
            const b = this.border();
            ctx.reply({ level: 'info', key: 'command.worldborder.show', params: { x: b.x, z: b.z, radius: b.radius, dimension: this.dimension.id } });
          },
        },
        {
          args: [{ name: 'action', type: 'enum', values: ['set'] }, { name: 'radius', type: 'int', min: 16, max: WORLD_LIMIT }],
          run: (ctx, a) => {
            const b = this.border();
            this.setBorder(this.dimension.id, { x: b.x, z: b.z, radius: a.radius as number });
            ctx.reply({ level: 'info', key: 'command.worldborder.set', params: { radius: this.border().radius } });
          },
        },
        {
          args: [{ name: 'action', type: 'enum', values: ['center'] }, { name: 'x', type: 'coord', axis: 'x' }, { name: 'z', type: 'coord', axis: 'z' }],
          run: (ctx, a) => {
            const b = this.border();
            const x = Math.round(a.x as number), z = Math.round(a.z as number);
            // The whole square must stay inside the coordinate limit.
            if (Math.abs(x) + b.radius > WORLD_LIMIT || Math.abs(z) + b.radius > WORLD_LIMIT) return ctx.reply({ level: 'error', key: 'command.worldborder.too_far', params: { limit: WORLD_LIMIT } });
            this.setBorder(this.dimension.id, { x, z, radius: b.radius });
            ctx.reply({ level: 'info', key: 'command.worldborder.center', params: { x, z } });
          },
        },
        {
          args: [{ name: 'action', type: 'enum', values: ['reset'] }],
          run: (ctx) => {
            this.setBorder(this.dimension.id, null);
            ctx.reply({ level: 'info', key: 'command.worldborder.reset', params: { radius: this.border().radius } });
          },
        },
      ],
    });
    this.commands.register({
      name: 'kill',
      permission: PermissionLevel.Player,
      help: 'command.kill.help',
      forms: [
        { args: [], run: (ctx) => void this.survival.damage(ctx.caller, Number.MAX_SAFE_INTEGER, 'kill') },
        {
          args: [{ name: 'what', type: 'enum', values: ['creatures'] }],
          run: (ctx) => {
            if (this.permissionOf(ctx.caller) < PermissionLevel.Operator) return ctx.reply({ level: 'error', key: 'command.no_permission', params: { name: 'kill' } });
            const n = this.creatures.count;
            for (const c of [...this.creatures.all.values()]) this.creatures.remove(c.id);
            ctx.reply({ level: 'info', key: 'command.kill.creatures', params: { count: n } });
          },
        },
      ],
    });
    this.commands.register({
      name: 'heal',
      permission: PermissionLevel.Operator,
      help: 'command.heal.help',
      forms: [
        {
          args: [],
          run: (ctx) => {
            const v = ctx.caller.vitals;
            Object.assign(v, { ...newVitals(), saturation: v.saturation > 5 ? v.saturation : 5 });
            ctx.reply({ level: 'info', key: 'command.heal.done' });
          },
        },
      ],
    });
    this.commands.register({
      name: 'difficulty',
      permission: PermissionLevel.Operator,
      help: 'command.difficulty.help',
      forms: [
        { args: [], run: (ctx) => ctx.reply({ level: 'info', key: 'command.difficulty.query', params: { difficulty: this.meta.difficulty } }) },
        {
          args: [{ name: 'difficulty', type: 'enum', values: DIFFICULTIES }],
          run: (ctx, a) => {
            this.meta.difficulty = a.difficulty as Difficulty;
            this.survival.difficulty = this.meta.difficulty;
            this.broadcast({ t: 'notice', level: 'info', key: 'command.difficulty.set', params: { difficulty: this.meta.difficulty } });
          },
        },
      ],
    });
    this.commands.register({
      name: 'xp',
      permission: PermissionLevel.Operator,
      help: 'command.xp.help',
      forms: [
        {
          args: [{ name: 'amount', type: 'int', min: -1_000_000, max: 1_000_000 }],
          run: (ctx, a) => {
            const items = ctx.caller.items;
            items.xp = Math.max(0, items.xp + (a.amount as number));
            ctx.caller.dirty = true;
            ctx.reply({ level: 'info', key: 'command.xp.done', params: { xp: items.xp } });
          },
        },
      ],
    });
    this.commands.register({
      name: 'effect',
      permission: PermissionLevel.Operator,
      help: 'command.effect.help',
      forms: [
        {
          args: [{ name: 'action', type: 'enum', values: ['clear'] }],
          run: (ctx) => {
            ctx.caller.effects.clear();
            ctx.reply({ level: 'info', key: 'command.effect.cleared' });
          },
        },
        {
          args: [
            { name: 'action', type: 'enum', values: ['give'] },
            { name: 'effect', type: 'enum', values: EFFECT_IDS },
            { name: 'seconds', type: 'int', min: 1, max: 3600, optional: true },
            { name: 'level', type: 'int', min: 1, max: 5, optional: true },
          ],
          run: (ctx, a) => {
            const id = a.effect as EffectId;
            const applied = ctx.caller.effects.apply(id, (a.level as number | undefined) ?? 1, ((a.seconds as number | undefined) ?? 30) * 20);
            ctx.reply({ level: applied ? 'info' : 'warn', key: applied ? 'command.effect.given' : 'command.effect.weaker', params: { effect: id } });
          },
        },
      ],
    });
    this.commands.register({
      name: 'weather',
      permission: PermissionLevel.Operator,
      help: 'command.weather.help',
      forms: [
        {
          args: [{ name: 'kind', type: 'enum', values: ['clear', 'rain', 'thunder'] }, { name: 'seconds', type: 'int', min: 1, max: 1_000_000, optional: true }],
          run: (ctx, a) => {
            const kind = a.kind as WeatherKind;
            this.setWeather(kind, a.seconds !== undefined ? (a.seconds as number) * 20 : this.randomWeatherTicks(kind));
            ctx.reply({ level: 'info', key: 'command.weather.set', params: { weather: kind } });
          },
        },
      ],
    });
    this.commands.register({
      name: 'summon',
      permission: PermissionLevel.Operator,
      help: 'command.summon.help',
      forms: [
        {
          args: [{ name: 'creature', type: 'word' }, { name: 'x', type: 'coord', axis: 'x', optional: true }, { name: 'y', type: 'coord', axis: 'y', optional: true }, { name: 'z', type: 'coord', axis: 'z', optional: true }],
          run: (ctx, a) => {
            const raw = String(a.creature);
            const id = raw.includes(':') ? raw : `lw:${raw}`;
            const p = ctx.caller;
            // Default: two blocks in front of the caller.
            const look = lookVector(p.yaw, 0);
            const x = a.x !== undefined ? (a.x as number) : p.x + look.x * 2;
            const z = a.z !== undefined ? (a.z as number) : p.z + look.z * 2;
            const y = a.y !== undefined ? (a.y as number) : p.y;
            if (id === PLAYER_KIND || !this.content.creatures.get(id)) return ctx.reply({ level: 'error', key: 'command.summon.unknown', params: { creature: raw.slice(0, 40) } });
            const c = this.creatures.spawn(id, x, y, z, { yaw: p.yaw + Math.PI });
            ctx.reply(c ? { level: 'info', key: 'command.summon.done', params: { creature: id } } : { level: 'error', key: 'command.summon.full' });
          },
        },
      ],
    });
    this.commands.register({
      name: 'structure',
      permission: PermissionLevel.Operator,
      help: 'command.structure.help',
      forms: [
        {
          args: [{ name: 'action', type: 'enum', values: ['list'] }],
          run: (ctx) => this.structureCommand(ctx, 'list', ''),
        },
        {
          args: [{ name: 'action', type: 'enum', values: ['save', 'delete'] }, { name: 'name', type: 'word' }],
          run: (ctx, a) => this.structureCommand(ctx, String(a.action), String(a.name).toLowerCase()),
        },
        {
          args: [{ name: 'action', type: 'enum', values: ['locate', 'place', 'preview'] }, { name: 'name', type: 'word' }, { name: 'x', type: 'coord', axis: 'x', optional: true }, { name: 'y', type: 'coord', axis: 'y', optional: true }, { name: 'z', type: 'coord', axis: 'z', optional: true }],
          run: (ctx, a) => this.structureCommand(ctx, String(a.action), String(a.name), a.x as number | undefined, a.y as number | undefined, a.z as number | undefined),
        },
      ],
    });
    this.commands.register({
      name: 'inspect',
      permission: PermissionLevel.Operator,
      help: 'command.inspect.help',
      forms: [{ args: [], run: (ctx) => ctx.reply({ level: 'info', key: 'command.inspect.show', params: { text: this.inspect(ctx.caller) } }) }],
    });
    this.commands.register({
      name: 'edit',
      permission: PermissionLevel.Operator,
      help: 'command.edit.help',
      forms: [
        {
          args: [{ name: 'action', type: 'enum', values: ['pos1', 'pos2', 'copy', 'paste', 'rotate', 'undo', 'redo', 'clear'] }],
          run: (ctx, a) => this.editCommand(ctx, String(a.action), {}),
        },
        {
          args: [{ name: 'action', type: 'enum', values: ['pos1', 'pos2'] }, { name: 'x', type: 'coord', axis: 'x' }, { name: 'y', type: 'coord', axis: 'y' }, { name: 'z', type: 'coord', axis: 'z' }],
          run: (ctx, a) => this.editCommand(ctx, String(a.action), a),
        },
        {
          args: [{ name: 'action', type: 'enum', values: ['set', 'walls'] }, { name: 'block', type: 'blockstate' }],
          run: (ctx, a) => this.editCommand(ctx, String(a.action), a),
        },
        {
          args: [{ name: 'action', type: 'enum', values: ['replace'] }, { name: 'from', type: 'blockstate' }, { name: 'block', type: 'blockstate' }],
          run: (ctx, a) => this.editCommand(ctx, 'replace', a),
        },
      ],
    });
    this.commands.register({
      name: 'fill',
      permission: PermissionLevel.Operator,
      help: 'command.fill.help',
      forms: [
        {
          args: [
            { name: 'x1', type: 'coord', axis: 'x' }, { name: 'y1', type: 'coord', axis: 'y' }, { name: 'z1', type: 'coord', axis: 'z' },
            { name: 'x2', type: 'coord', axis: 'x' }, { name: 'y2', type: 'coord', axis: 'y' }, { name: 'z2', type: 'coord', axis: 'z' },
            { name: 'block', type: 'blockstate' },
          ],
          run: (ctx, a) => {
            const fillState = this.typedState(ctx, String(a.block));
            if (fillState === null) return;
            const f = (v: unknown): number => Math.floor(v as number);
            const [x1, x2] = [f(a.x1), f(a.x2)].sort((p, q) => p - q) as [number, number];
            const [y1, y2] = [f(a.y1), f(a.y2)].sort((p, q) => p - q) as [number, number];
            const [z1, z2] = [f(a.z1), f(a.z2)].sort((p, q) => p - q) as [number, number];
            const volume = (x2 - x1 + 1) * (y2 - y1 + 1) * (z2 - z1 + 1);
            if (volume > FILL_LIMIT) return ctx.reply({ level: 'error', key: 'command.fill.too_big', params: { volume, limit: FILL_LIMIT } });
            let changed = 0;
            this.undoable(ctx.caller, () => {
              for (let y = y1; y <= y2; y++) for (let z = z1; z <= z2; z++) for (let x = x1; x <= x2; x++) {
                if (!this.world.isLoaded(x, z) || !this.world.inYRange(y)) continue;
                if (this.setBlock(x, y, z, fillState, ctx.caller)) changed++;
              }
            });
            ctx.reply({ level: 'info', key: 'command.fill.done', params: { count: changed } });
          },
        },
      ],
    });
    this.commands.register({
      name: 'gamerule',
      permission: PermissionLevel.Operator,
      help: 'command.gamerule.help',
      forms: [
        {
          args: [{ name: 'rule', type: 'enum', values: ['creaturespawning', 'weathercycle'] }, { name: 'value', type: 'enum', values: ['true', 'false'], optional: true }],
          run: (ctx, a) => {
            const key = a.rule === 'creaturespawning' ? 'creatureSpawning' : 'weatherCycle';
            if (a.value !== undefined) this.meta.rules[key] = a.value === 'true';
            ctx.reply({ level: 'info', key: 'command.gamerule.value', params: { rule: key, value: String(this.meta.rules[key]) } });
          },
        },
      ],
    });
    this.commands.register({
      name: 'gamemode',
      permission: PermissionLevel.Operator,
      help: 'command.gamemode.help',
      forms: [
        {
          args: [{ name: 'mode', type: 'enum', values: Object.keys(GAMEMODE_ARGS) }, { name: 'player', type: 'word', optional: true }],
          run: (ctx, a) => {
            const p = a.player === undefined ? ctx.caller : this.namedPlayer(ctx, a.player);
            if (!p) return;
            this.setMode(p, GAMEMODE_ARGS[a.mode as string]!);
            if (p === ctx.caller) ctx.reply({ level: 'info', key: 'command.gamemode.set', params: { mode: String(a.mode) } });
            else ctx.reply({ level: 'info', key: 'command.gamemode.set_other', params: { mode: String(a.mode), name: p.name } });
          },
        },
      ],
    });
    this.commands.register({
      name: 'save',
      permission: PermissionLevel.Operator,
      help: 'command.save.help',
      forms: [
        {
          args: [],
          run: (ctx) => {
            void this.save(true).then((r) => ctx.reply(r.failed === 0 ? { level: 'info', key: 'command.save.done', params: { chunks: r.saved } } : { level: 'error', key: 'notice.save_failed', params: { count: r.failed } }));
          },
        },
      ],
    });
    this.commands.register({
      name: 'give',
      permission: PermissionLevel.Operator,
      help: 'command.give.help',
      forms: [
        {
          args: [{ name: 'item', type: 'word' }, { name: 'count', type: 'int', min: 1, max: 6400, optional: true }],
          run: (ctx, a) => {
            const id = String(a.item).includes(':') ? String(a.item) : `lw:${String(a.item)}`;
            const def = this.content.items.get(id);
            if (!def) return ctx.reply({ level: 'error', key: 'command.give.unknown', params: { item: id } });
            let left = (a.count as number | undefined) ?? 1;
            const total = left;
            while (left > 0) {
              const n = Math.min(left, def.maxStack);
              this.itemSystem.give(ctx.caller, { item: def.id, count: n });
              left -= n;
            }
            ctx.reply({ level: 'info', key: 'command.give.done', params: { count: total, item: def.id } });
          },
        },
      ],
    });
    this.commands.register({
      name: 'clear',
      permission: PermissionLevel.Operator,
      help: 'command.clear.help',
      forms: [
        {
          args: [],
          run: (ctx) => {
            const inv = ctx.caller.items.inventory;
            let removed = 0;
            for (let i = 0; i < inv.size; i++) {
              removed += inv.slots[i]?.count ?? 0;
              inv.slots[i] = null;
            }
            inv.markChanged();
            ctx.reply({ level: 'info', key: 'command.clear.done', params: { count: removed } });
          },
        },
      ],
    });
    this.commands.register({
      name: 'seed',
      permission: PermissionLevel.Operator,
      help: 'command.seed.help',
      forms: [{ args: [], run: (ctx) => ctx.reply({ level: 'info', key: 'command.seed.show', params: { seed: this.meta.seed } }) }],
    });
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Portals, gates and the realm's boss                                                       */
  /* ---------------------------------------------------------------------------------------- */

  /** Lit portals of a dimension (shared metadata). */
  private portalsOf(dim: string): { x: number; y: number; z: number; axis: 'x' | 'z' }[] {
    this.meta.portals ??= {};
    return (this.meta.portals[dim] ??= []);
  }

  /** Lighting the space inside a complete frame fills it with rift. Returns whether it did. */
  private tryLightPortal(x: number, y: number, z: number): boolean {
    if (!this.dimension.portalTo) return false;
    const f = findFrame(this.world, this.content.blocks, x, y, z, PORTAL_FRAME);
    if (!f) return false;
    this.fillPortal(f);
    this.playSound('portal', x + 0.5, y + 0.5, z + 0.5);
    for (const p of this.players) if (Math.hypot(p.x - x, p.z - z) < 8) p.endpoint.send({ t: 'notice', level: 'info', key: 'portal.lit' });
    return true;
  }

  private fillPortal(f: PortalFrame): void {
    const rift = this.content.blocks.withProperty(this.content.blocks.stateOf('lw:rift'), 'axis', f.axis);
    for (const [cx, cy, cz] of frameCells(f)) this.setBlock(cx, cy, cz, rift);
    const list = this.portalsOf(this.dimension.id);
    if (!list.some((q) => q.x === f.x && q.y === f.y && q.z === f.z)) list.push({ x: f.x, y: f.y, z: f.z, axis: f.axis });
  }

  /** A Void Key on a complete gate ring opens a flat rift to the Stillvoid. */
  private tryOpenGate(player: ServerPlayer, x: number, y: number, z: number): void {
    const g = findGate(this.world, this.content.blocks, x, y, z);
    if (!g) return player.endpoint.send({ t: 'notice', level: 'warn', key: 'gate.incomplete' });
    this.fillGate(g.x, g.y, g.z);
    const held = player.items.held();
    if (isMortal(player.mode) && held) this.itemSystem.setHeld(player, held.count > 1 ? { ...held, count: held.count - 1 } : null);
    this.playSound('portal', g.x + 0.5, g.y + 0.5, g.z + 0.5);
    player.endpoint.send({ t: 'notice', level: 'info', key: 'gate.opened' });
  }

  private fillGate(cx: number, y: number, cz: number): void {
    const rift = this.content.blocks.withProperty(this.content.blocks.stateOf('lw:rift'), 'axis', 'y');
    for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) this.setBlock(cx + dx, y, cz + dz, rift);
  }

  /** A frame or rift block went: every rift joined to the spot goes too (and leaves the list). */
  private collapseRiftsNear(x: number, y: number, z: number): void {
    const blocks = this.content.blocks;
    const gone = new Set<string>();
    for (const [dx, dy, dz] of [[0, 0, 0], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const) {
      if (!blocks.hasTag(this.world.getState(x + dx, y + dy, z + dz), 'portal')) continue;
      for (const [cx, cy, cz] of connectedRift(this.world, blocks, x + dx, y + dy, z + dz)) {
        gone.add(`${cx},${cy},${cz}`);
        this.setBlock(cx, cy, cz, blocks.airState);
      }
    }
    if (gone.size === 0) return;
    const list = this.portalsOf(this.dimension.id);
    for (let i = list.length - 1; i >= 0; i--) if (gone.has(`${list[i]!.x},${list[i]!.y},${list[i]!.z}`)) list.splice(i, 1);
  }

  /**
   * Players standing in a rift: after a moment (at once for builders) it carries them through.
   * Arriving in a rift does not carry you back: you must step out first, and a cooldown applies.
   */
  private tickPortals(playing: readonly ServerPlayer[]): void {
    const w = this.content.physics.player.width / 2;
    for (const p of playing) {
      if (p.dead || p.mode === 'spectate' || p.riding) continue;
      const cell = riftAt(this.world, this.content.blocks, p.x - w, p.y, p.z - w, p.x + w, p.y + 1.7, p.z + w);
      if (!cell) {
        p.portalTicks = 0;
        p.portalLocked = false;
        continue;
      }
      if (p.portalLocked || this.tickCount < p.portalCooldownUntil) continue;
      if (++p.portalTicks === 1) this.playSound('portal', p.x, p.y + 1, p.z);
      if (p.portalTicks < (p.mode === 'build' ? 1 : PORTAL_WAIT_TICKS)) continue;
      p.portalTicks = 0;
      this.travelThrough(p, cell);
    }
  }

  /** Where a rift at `cell` leads, and off they go. */
  private travelThrough(p: ServerPlayer, cell: [number, number, number]): void {
    const state = this.world.getState(cell[0], cell[1], cell[2]);
    const axis = this.content.blocks.getProperty(state, 'axis');
    if (axis === 'y') {
      // A gate: to the Stillvoid, or from it home.
      if (this.dimension.id === STILLVOID) {
        const home = this.homeOf(p);
        this.moveToDimension(p, home.dim, home.x, home.y, home.z);
      } else {
        const def = this.dimensionDef(STILLVOID);
        this.moveToDimension(p, STILLVOID, def.arrival?.x ?? 0, def.buildMaxY - 8, def.arrival?.z ?? 0);
      }
      return;
    }
    const to = this.dimension.portalTo;
    if (!to) return;
    const dest = this.dimensionDef(to);
    // Coordinates map by the two dimensions' scales; height is kept inside the destination's limits.
    const ratio = dest.coordinateScale / this.dimension.coordinateScale;
    let tx = Math.floor(p.x * ratio), tz = Math.floor(p.z * ratio);
    let ty = Math.max(dest.buildMinY + 2, Math.min(dest.buildMaxY - 6, Math.floor(p.y)));
    // A portal already lit near there is used instead of making another.
    const range = Math.max(16, PORTAL_LINK_RANGE * dest.coordinateScale);
    let best: { x: number; y: number; z: number; axis: 'x' | 'z' } | null = null;
    let bestD = Infinity;
    for (const q of this.portalsOf(to)) {
      const d = Math.max(Math.abs(q.x - tx), Math.abs(q.z - tz));
      if (d <= range && d + Math.abs(q.y - ty) * 0.01 < bestD) {
        bestD = d + Math.abs(q.y - ty) * 0.01;
        best = q;
      }
    }
    if (best) [tx, ty, tz] = [best.x, best.y, best.z];
    this.moveToDimension(p, to, tx + 0.5, ty, tz + 0.5);
    p.arrival = { kind: 'portal', axis: (axis === 'z' ? 'z' : 'x') as 'x' | 'z', linked: best !== null };
  }

  /** Where a player's home is: the bed they last slept in, else the world spawn (in the overworld). */
  private homeOf(p: ServerPlayer): { dim: string; x: number; y: number; z: number } {
    const bed = p.spawnPoint;
    const bedDef = bed ? this.content.dimensions.get(bed.dim ?? OVERWORLD) : undefined;
    if (bed && bedDef && dimensionEnabled(bedDef)) return { dim: bedDef.id, x: bed.x + 0.5, y: bed.y + 1, z: bed.z + 0.5 };
    const s = this.meta.spawn ?? { x: 8.5, y: 41, z: 8.5 };
    return { dim: OVERWORLD, x: s.x, y: s.y, z: s.z };
  }

  /**
   * Arriving through a portal, once the chunk there is ready: into the linked portal if it is
   * still lit; otherwise a new portal is made at the nearest safe site (searched outward in a
   * fixed order, checking footing, headroom, fluids, heat and the border), or on a platform when
   * there is none.
   */
  private arriveByPortal(player: ServerPlayer, axis: 'x' | 'z', linked: boolean): { x: number; y: number; z: number } {
    const blocks = this.content.blocks;
    const bx = Math.floor(player.x), by = Math.floor(player.y), bz = Math.floor(player.z);
    if (linked) {
      for (let dy = -1; dy <= 1; dy++) {
        if (blocks.hasTag(this.world.getState(bx, by + dy, bz), 'portal')) return { x: bx + 0.5, y: by + dy, z: bz + 0.5 };
      }
      // It was there, and is not any more.
      const list = this.portalsOf(this.dimension.id);
      const i = list.findIndex((q) => q.x === bx && q.y === by && q.z === bz);
      if (i >= 0) list.splice(i, 1);
    }
    let site = this.findPortalSite(bx, by, bz, axis);
    if (!site) {
      const def = this.dimension;
      // Above any sea, inside the limits; the platform makes the footing.
      const y = Math.max(def.buildMinY + 2, Math.min(def.buildMaxY - 6, Math.max(by, def.seaLevel + 6)));
      const at = this.buildPlatform(bx, y, bz);
      site = { x: Math.floor(at.x), y: at.y, z: Math.floor(at.z) };
    }
    this.buildPortal(site.x, site.y, site.z, axis);
    player.endpoint.send({ t: 'notice', level: 'info', key: 'portal.built' });
    return { x: site.x + 0.5, y: site.y, z: site.z + 0.5 };
  }

  /**
   * A place for a portal near (x, y, z): two cells along `axis` with three cells of headroom,
   * solid ground under them, nothing hot or flowing around, and well inside the border. The
   * search runs in rings outward, and within a column from the asked height outward, so the
   * same world always gives the same answer.
   */
  findPortalSite(x: number, y: number, z: number, axis: 'x' | 'z'): { x: number; y: number; z: number } | null {
    const blocks = this.content.blocks;
    const def = this.dimension;
    const ax = axis === 'x' ? 1 : 0, az = axis === 'z' ? 1 : 0;
    const bad = (s: number): boolean => blocks.fluid[s] === 1 || blocks.hasTag(s, 'hot') || blocks.hasTag(s, 'fire') || blocks.hasTag(s, 'portal');
    const fits = (sx: number, sy: number, sz: number): boolean => {
      if (sy - 1 < def.buildMinY || sy + 4 > def.buildMaxY) return false;
      if (!this.insideBorder(sx + 0.5, sz + 0.5, 4)) return false;
      for (let i = 0; i < 2; i++) {
        const cx = sx + ax * i, cz = sz + az * i;
        if (!this.world.isLoaded(cx, cz)) return false;
        const below = this.world.getState(cx, sy - 1, cz);
        if (blocks.solid[below] !== 1 || bad(below) || blocks.hasTag(below, 'unbreakable')) return false;
        for (let h = 0; h < 3; h++) {
          const st = this.world.getState(cx, sy + h, cz);
          if (st !== blocks.airState && !blocks.replaceable[st]) return false;
          if (bad(st)) return false;
        }
      }
      // Nothing dangerous right beside the opening.
      for (let dx = -1; dx <= 1 + ax; dx++) for (let dz = -1; dz <= 1 + az; dz++) for (let h = -1; h <= 3; h++) if (bad(this.world.getState(sx + dx, sy + h, sz + dz))) return false;
      return true;
    };
    for (let ring = 0; ring <= 16; ring++) {
      for (let dz = -ring; dz <= ring; dz++) {
        for (let dx = -ring; dx <= ring; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== ring) continue;
          for (let k = 0; k <= 48; k++) {
            for (const sy of k === 0 ? [y] : [y + k, y - k]) if (fits(x + dx, sy, z + dz)) return { x: x + dx, y: sy, z: z + dz };
          }
        }
      }
    }
    return null;
  }

  /** A lit portal with its opening's lower corner at (x, y, z): a 4 by 5 frame, 2 by 3 of rift. */
  private buildPortal(x: number, y: number, z: number, axis: 'x' | 'z'): void {
    const blocks = this.content.blocks;
    const frame = blocks.stateOf(PORTAL_FRAME);
    const ax = axis === 'x' ? 1 : 0, az = axis === 'z' ? 1 : 0;
    const floor = blocks.stateOf(this.dimension.platformBlock ?? 'lw:stone');
    for (let i = -1; i <= 2; i++) {
      for (let h = -1; h <= 3; h++) {
        const cx = x + ax * i, cz = z + az * i;
        const rim = i === -1 || i === 2 || h === -1 || h === 3;
        this.setBlock(cx, y + h, cz, rim ? frame : blocks.airState);
      }
      // Room to step out on either side, with something to stand on.
      for (const side of [-1, 1]) {
        const sx = x + ax * i + az * side, sz = z + az * i + ax * side;
        if (i < 0 || i > 1) continue;
        if (blocks.solid[this.world.getState(sx, y - 1, sz)] !== 1) this.setBlock(sx, y - 1, sz, floor);
        for (let h = 0; h < 3; h++) if (this.world.getState(sx, y + h, sz) !== blocks.airState) this.setBlock(sx, y + h, sz, blocks.airState);
      }
    }
    this.fillPortal({ axis, x, y, z, width: 2, height: 3 });
  }

  /**
   * A realm with a boss builds its arena the first time someone is there and the arena's chunk
   * is ready: pillars round the centre and the boss above it. Afterwards the arena is in the
   * world's records, and the boss in its chunk, until it is defeated.
   */
  private ensureRealmArena(): void {
    const spec = this.dimension.bossArena;
    if (!spec || this.tickCount % 20 !== 0) return;
    const id = `${this.dimension.id}#main`;
    if (this.bosses.arenaById(id)) return;
    const chunk = this.world.getChunk(blockToChunk(spec.x), blockToChunk(spec.z));
    if (!chunk || chunk.status !== ChunkStatus.Ready) return;
    const y = this.world.getHeight(spec.x, spec.z) + 1;
    const arena = this.bosses.buildArena(id, spec.boss, spec.x, y, spec.z, { pillar: this.content.blocks.stateOf('lw:void_bricks') });
    this.bosses.spawnBoss(arena, 0);
    log.info('Boss arena raised', { dimension: this.dimension.id, boss: spec.boss, x: spec.x, y, z: spec.z });
  }

  /** The realm's boss fell: everyone hears, and a gate home opens at the heart of its arena. */
  private bossDefeated(arena: BossArena): void {
    const def = this.content.creatures.get(arena.boss);
    for (const p of this.allPlayers) {
      if (p.phase === 'playing') p.endpoint.send({ t: 'notice', level: 'info', key: 'boss.defeated', params: { name: `@${def?.boss?.name ?? 'boss.shardwarden'}` } });
    }
    const frame = this.content.blocks.stateOf('lw:gate_frame');
    for (const [ox, oz] of GATE_RING) this.setBlock(arena.x + ox, arena.y, arena.z + oz, frame);
    for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) if (this.world.getState(arena.x + dx, arena.y, arena.z + dz) !== this.content.blocks.airState) this.setBlock(arena.x + dx, arena.y, arena.z + dz, this.content.blocks.airState);
    this.fillGate(arena.x, arena.y, arena.z);
    for (const p of this.players) p.endpoint.send({ t: 'notice', level: 'info', key: 'gate.return' });
    log.info('Boss defeated', { dimension: arena.dim, boss: arena.boss });
    void this.save(false);
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Dimensions and the world border                                                           */
  /* ---------------------------------------------------------------------------------------- */

  /**
   * /dimension <id> [x y z]: travel there. Without coordinates the position is mapped by the two
   * dimensions' coordinate scales (as portals will), keeping the height.
   */
  private dimensionCommand(ctx: CommandContext<ServerPlayer>, id: string, x?: number, y?: number, z?: number): void {
    const fullId = id.includes(':') ? id : `lw:${id}`;
    const def = this.content.dimensions.get(fullId);
    if (!def || !dimensionEnabled(def)) return ctx.reply({ level: 'error', key: 'command.dimension.unknown', params: { id } });
    const p = ctx.caller;
    const ratio = def.coordinateScale / this.dimension.coordinateScale;
    const tx = x ?? p.x * ratio;
    const tz = z ?? p.z * ratio;
    const ty = y ?? p.y;
    this.moveToDimension(p, def.id, tx, ty, tz);
    ctx.reply({ level: 'info', key: 'command.dimension.done', params: { dimension: `@${def.name}` } });
  }

  /** A dimension's border: the one set by command, or its default around the origin. */
  border(id: string = this.dimension.id): { x: number; z: number; radius: number } {
    const set = this.meta.borders?.[id];
    if (set) return set;
    const def = this.content.dimensions.get(id);
    return { x: 0, z: 0, radius: def ? def.borderRadius : WORLD_LIMIT };
  }

  /** Whether (x, z) is inside the current dimension's border, at least `margin` blocks in. */
  insideBorder(x: number, z: number, margin = 0): boolean {
    const b = this.border();
    const r = b.radius - margin;
    return Number.isFinite(x) && Number.isFinite(z) && Math.abs(x - b.x) <= r && Math.abs(z - b.z) <= r;
  }

  /** The nearest point to (x, z) at least `margin` blocks inside the current border. */
  clampToBorder(x: number, z: number, margin = 0.5): { x: number; z: number } {
    const b = this.border();
    const r = Math.max(0, b.radius - margin);
    const fx = Number.isFinite(x) ? x : b.x;
    const fz = Number.isFinite(z) ? z : b.z;
    return { x: Math.max(b.x - r, Math.min(b.x + r, fx)), z: Math.max(b.z - r, Math.min(b.z + r, fz)) };
  }

  /** Changes (or with null, resets) a dimension's border and tells its players. */
  setBorder(id: string, border: { x: number; z: number; radius: number } | null): void {
    this.meta.borders ??= {};
    if (border) this.meta.borders[id] = { x: Math.round(border.x), z: Math.round(border.z), radius: Math.max(16, Math.min(WORLD_LIMIT, Math.round(border.radius))) };
    else delete this.meta.borders[id];
    const rt = this.runtimes.get(id);
    if (rt) {
      rt.streamer.invalidateTargets();
      for (const p of this.allPlayers) if (p.dim === id && p.phase !== 'handshake') this.sendBorder(p);
    }
  }

  private sendBorder(player: ServerPlayer): void {
    const b = this.border(player.dim);
    player.endpoint.send({ t: 'border', x: b.x, z: b.z, radius: b.radius });
  }

  /** Chunks the streamer may load or generate: inside the border, plus two chunks for its edge's neighbours. */
  private chunkAllowed(cx: number, cz: number): boolean {
    const b = this.border();
    const x0 = cx * 16, z0 = cz * 16;
    const m = b.radius + 32;
    return x0 + 16 >= b.x - m && x0 <= b.x + m && z0 + 16 >= b.z - m && z0 <= b.z + m;
  }

  /**
   * Keeps everything inside the border: players outside it (it shrank, or they were moved) are
   * put back at the nearest point inside, and creatures and dropped items cannot cross it.
   */
  private tickBorder(playing: readonly ServerPlayer[]): void {
    const half = this.content.physics.player.width / 2;
    for (const p of playing) {
      if (this.insideBorder(p.x, p.z, half - 0.01)) continue;
      const c = this.clampToBorder(p.x, p.z, half + 0.05);
      const top = this.world.isLoaded(Math.floor(c.x), Math.floor(c.z)) ? this.findSafePosition(c.x, p.y, c.z) : null;
      p.x = top?.x ?? c.x;
      p.y = top?.y ?? p.y;
      p.z = top?.z ?? c.z;
      p.lastMoveTick = this.tickCount;
      p.dirty = true;
      this.survival.resetFall(p);
      this.correct(p, 'teleport');
      p.endpoint.send({ t: 'notice', level: 'warn', key: 'border.pushed' });
    }
    if (this.tickCount % 10 !== 0) return;
    for (const c of this.creatures.all.values()) {
      if (this.insideBorder(c.x, c.z, 0.5)) continue;
      const k = this.clampToBorder(c.x, c.z, 0.6);
      c.x = k.x;
      c.z = k.z;
      c.vx = c.vz = 0;
    }
    for (const e of this.itemEntities.all.values()) {
      if (this.insideBorder(e.x, e.z, 0.2)) continue;
      const k = this.clampToBorder(e.x, e.z, 0.3);
      e.x = k.x;
      e.z = k.z;
      e.vx = e.vz = 0;
    }
  }

  /**
   * Builds a small platform to arrive on when a realm has nothing to stand on near the arrival
   * point: the dimension's platform block underfoot, with air cleared for the body.
   */
  private buildPlatform(x: number, y: number, z: number): { x: number; y: number; z: number } {
    const def = this.dimension;
    const bx = Math.floor(x), bz = Math.floor(z);
    const by = Math.max(def.buildMinY + 1, Math.min(def.buildMaxY - 3, Math.floor(y)));
    const floor = this.content.blocks.stateOf(def.platformBlock ?? 'lw:stone');
    const air = this.content.blocks.airState;
    for (let dz = -2; dz <= 2; dz++) {
      for (let dx = -2; dx <= 2; dx++) {
        if (!this.world.isLoaded(bx + dx, bz + dz)) continue;
        this.setBlock(bx + dx, by - 1, bz + dz, floor);
        for (let dy = 0; dy < 3; dy++) this.setBlock(bx + dx, by + dy, bz + dz, air);
      }
    }
    log.info('Built an arrival platform', { dimension: def.id, x: bx, y: by - 1, z: bz });
    return { x: bx + 0.5, y: by, z: bz + 0.5 };
  }

  /**
   * Moves a player to another dimension (or anywhere in their own, by a different route). They
   * leave everything of the old dimension behind: windows close, mounts and beds are let go, and
   * their client drops all it has of it. They arrive like a joining player once the chunk at the
   * destination is ready: where asked if that is a free spot, else at the nearest safe one (or a
   * platform), inside the border.
   */
  moveToDimension(player: ServerPlayer, id: string, x: number, y: number, z: number): void {
    const def = this.dimensionDef(id);
    const from = this.runtimeOf(player);
    this.inDim(from, () => {
      if (player.sleeping) this.wake(player, false);
      if (player.riding) this.dismount(player);
      this.itemSystem.closeAll(player);
      this.creatures.forgetPlayer(player.id);
    });
    player.sent.clear();
    player.watching.clear();
    player.needed = [];
    player.neededFor = '';
    player.dig = null;
    player.dim = def.id;
    const to = this.runtime(def.id);
    const c = this.inDim(to, () => this.clampToBorder(x, z, 1));
    player.x = c.x;
    player.y = Math.max(def.buildMinY + 1, Math.min(def.buildMaxY, Number.isFinite(y) ? y : def.buildMinY + 64));
    player.z = c.z;
    player.arriving = true;
    player.arrival = null;
    player.portalTicks = 0;
    player.respawning = true;
    player.phase = 'spawning';
    player.lastMoveTick = this.tickCount;
    player.portalCooldownUntil = this.tickCount + PORTAL_COOLDOWN_TICKS;
    player.dirty = true;
    this.inDim(to, () => this.survival.resetFall(player));
    player.endpoint.send({ t: 'dimension', id: def.id, dayLength: def.dayLength });
    player.endpoint.send({ t: 'weather', kind: def.hasWeather ? this.meta.weather.kind : 'clear' });
    this.sendBorder(player);
    this.sendTime(player);
    if (from.def.id !== def.id) player.stats.addFor('entered', def.id);
    if (from.def.id !== def.id) log.info('Player changed dimension', { player: player.id, from: from.def.id, to: def.id });
  }

  /* ---------------------------------------------------------------------------------------- */
  /* Saving and shutdown                                                                       */
  /* ---------------------------------------------------------------------------------------- */

  private playerRecord(player: ServerPlayer): PlayerRecord {
    return {
      formatVersion: SAVE_FORMAT_VERSION,
      id: player.id,
      name: player.name,
      dimension: player.dim,
      x: player.x,
      y: player.y,
      z: player.z,
      yaw: player.yaw,
      pitch: player.pitch,
      mode: player.mode,
      flying: player.flying,
      ...this.runtimeOf(player).itemSystem.serialize(player.items),
      vitals: serializeVitals(player.vitals),
      dead: player.dead,
      effects: player.effects.serialize(),
      stats: player.stats.serialize(),
      spawnPoint: player.spawnPoint,
    };
  }

  private async savePlayer(player: ServerPlayer): Promise<void> {
    player.dirty = false;
    try {
      await this.storage.savePlayer(this.playerRecord(player));
    } catch (e) {
      player.dirty = true;
      throw e;
    }
  }

  /**
   * Saves dirty state. `all` flushes every dirty chunk (manual save, shutdown) and always runs,
   * queued behind any save already in progress so its result reflects the state at the time of
   * the request. Without `all` it writes one bounded batch and is skipped if a save is running.
   */
  save(all: boolean): Promise<{ saved: number; failed: number }> {
    if (this.saving && !all) return Promise.resolve({ saved: 0, failed: 0 });
    const run = this.saveChain.then(() => this.saveNow(all));
    this.saveChain = run.catch(() => {});
    return run;
  }

  private async saveNow(all: boolean): Promise<{ saved: number; failed: number }> {
    this.saving = true;
    let result = { saved: 0, failed: 0 };
    try {
      for (const rt of [...this.runtimes.values()]) {
        const r = await rt.streamer.saveDirty(all);
        result.saved += r.saved;
        result.failed += r.failed;
      }
      for (const player of [...this.allPlayers]) {
        if ((player.phase === 'playing' && player.dirty) || (all && player.phase === 'playing')) {
          await this.savePlayer(player).catch((e) => {
            result.failed++;
            log.error('Saving player failed', { player: player.id, error: describeError(e) });
          });
        }
      }
      await this.storage.saveMeta(this.meta).catch((e) => {
        result.failed++;
        log.error('Saving world metadata failed', { error: describeError(e) });
      });
    } finally {
      this.saving = false;
    }
    return result;
  }

  /**
   * Graceful shutdown: stop generating, flush every authoritative change, mark the session closed
   * and release the world lock. The returned result says whether everything reached storage.
   */
  async shutdown(): Promise<{ ok: boolean; saved: number; failed: number }> {
    if (this.shuttingDown) return { ok: true, saved: 0, failed: 0 };
    this.shuttingDown = true;
    for (const rt of this.runtimes.values()) rt.streamer.stop();
    // Queues behind any save already running.
    const result = await this.save(true);
    await this.storage.idle();
    if (result.failed === 0) {
      this.meta.sessionOpen = false;
      this.meta.lastPlayedAt = Date.now();
      try {
        await this.storage.saveMeta(this.meta);
      } catch (e) {
        result.failed++;
        log.error('Could not mark the world as cleanly closed', { error: describeError(e) });
      }
    }
    for (const player of [...this.allPlayers]) this.endSession(player, 'closing', '');
    await this.storage.idle();
    await this.storage.releaseLock();
    log.info('World closed', { world: this.meta.id, saved: result.saved, failed: result.failed });
    return { ok: result.failed === 0, ...result };
  }
}
