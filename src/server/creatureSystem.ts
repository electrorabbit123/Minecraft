/**
 * Creatures on the server: physics, behaviour, spawning, damage, death, saving and replication.
 *
 * Behaviour is a set of goals with priorities. Each tick the running goal continues unless a goal
 * with a higher priority (lower number) can start, which then takes over; when the running goal
 * ends, the best goal that can start is picked. Goals steer through a shared navigator that follows
 * paths from the pathfinder.
 *
 * Creatures are simulated only in loaded chunks. A creature whose chunk unloads is written into
 * that chunk's saved data and comes back when it loads again (exactly as dropped items do).
 */
import { isMortal } from '../physics/player.ts';
import { blockToChunk, chunkKey } from '../core/coords.ts';
import { AABB } from '../core/math.ts';
import type { Random } from '../core/rng.ts';
import type { GameContent } from '../content/content.ts';
import type { CreatureDef, CreatureRegistry } from '../entities/creatures.ts';
import { Pathfinder, type PathNode } from '../entities/pathfinding.ts';
import type { ItemStack } from '../items/items.ts';
import { Container } from '../items/inventory.ts';
import type { ServerMessage } from '../net/protocol.ts';
import { moveWithCollisions, raycastBlocks } from '../physics/collision.ts';
import { currentStrength, flowForBox } from '../physics/fluidFlow.ts';
import type { EntityRecord } from '../world/chunk.ts';
import type { World } from '../world/world.ts';
import type { ItemEntities } from './itemEntities.ts';

export const CREATURE_RECORD_VERSION = 1;
/** Hard limit on simultaneous creatures in a world. */
export const MAX_CREATURES = 400;
const GRAVITY = 0.08;
/** The two ends of each rail shape as [dx, dz] steps; for slopes the second end is uphill. */
const RAIL_EXITS: Record<string, [[number, number], [number, number]]> = {
  north_south: [[0, -1], [0, 1]],
  east_west: [[-1, 0], [1, 0]],
  ascending_north: [[0, 1], [0, -1]],
  ascending_south: [[0, -1], [0, 1]],
  ascending_west: [[1, 0], [-1, 0]],
  ascending_east: [[-1, 0], [1, 0]],
  south_east: [[0, 1], [1, 0]],
  south_west: [[0, 1], [-1, 0]],
  north_west: [[0, -1], [-1, 0]],
  north_east: [[0, -1], [1, 0]],
};
/** Enough to clear a one-block step (gravity is applied before the move, so 0.42 peaks at 0.83). */
const JUMP = 0.5;
const HURT_TICKS = 10;
const DESPAWN_DISTANCE = 128;

export type GoalName = 'panic' | 'attack' | 'defend' | 'follow_owner' | 'breed' | 'follow_parent' | 'tempt' | 'wander' | 'look' | 'idle';

/** Profession of a villager, by the workstation block it works at. */
export const WORKSTATIONS: Record<string, string> = {
  farmer: 'lw:potting_bench',
  smith: 'lw:smithing_anvil',
  scribe: 'lw:writing_desk',
  fletcher: 'lw:fletching_bench',
};

type Pos = [number, number, number];

/** A villager's life: where it lives, works and gathers, and what it is doing now. */
export interface VillagerState {
  profession: string;
  home: Pos;
  workstation: Pos | null;
  bed: Pos | null;
  bell: Pos | null;
  /** Next tick to look around for its bed, workstation and the bell. */
  lookAt: number;
  sleeping: boolean;
  /** What it is doing (for debugging and tests): work, gather, home, sleep, wander. */
  activity: string;
  nextChoreAt: number;
  /** Trading (see trading.ts): level 1-5, experience, offers and their uses. */
  level: number;
  xp: number;
  offers: { offer: number; uses: number }[];
  /** Day number of the last restock. */
  restockedDay: number;
  /** Which side of the workstation it is trying to reach, and how long it has been trying. */
  side: number;
  sideTicks: number;
}

/** Villager state from a saved record (or a structure's spawn marker: home and profession only). */
export const restoreVillager = (v: VillagerState, data: Record<string, unknown>): void => {
  const pos = (p: unknown): Pos | null => (Array.isArray(p) && p.length === 3 && p.every((n) => typeof n === 'number' && Number.isFinite(n)) ? [Math.floor(p[0]), Math.floor(p[1]), Math.floor(p[2])] : null);
  const saved = (typeof data.villager === 'object' && data.villager !== null ? data.villager : {}) as Record<string, unknown>;
  const profession = typeof saved.profession === 'string' ? saved.profession : typeof data.profession === 'string' ? data.profession : 'none';
  v.profession = profession in WORKSTATIONS ? profession : 'none';
  v.home = pos(saved.home) ?? pos(data.home) ?? v.home;
  v.level = typeof saved.level === 'number' ? Math.max(1, Math.min(5, Math.floor(saved.level))) : 1;
  v.xp = typeof saved.xp === 'number' && saved.xp >= 0 ? Math.floor(saved.xp) : 0;
  v.restockedDay = typeof saved.restockedDay === 'number' ? saved.restockedDay : -1;
  v.offers = Array.isArray(saved.offers)
    ? saved.offers.filter((o): o is { offer: number; uses: number } => typeof o === 'object' && o !== null && typeof (o as { offer: unknown }).offer === 'number' && typeof (o as { uses: unknown }).uses === 'number').map((o) => ({ offer: Math.floor(o.offer), uses: Math.max(0, Math.floor(o.uses)) }))
    : [];
};

export const newVillager = (x: number, y: number, z: number): VillagerState => ({
  profession: 'none',
  home: [Math.floor(x), Math.floor(y), Math.floor(z)],
  workstation: null,
  bed: null,
  bell: null,
  lookAt: 0,
  sleeping: false,
  activity: 'wander',
  nextChoreAt: 0,
  level: 1,
  xp: 0,
  offers: [],
  restockedDay: -1,
  side: 0,
  sideTicks: 0,
});

export interface Creature {
  id: number;
  def: CreatureDef;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  yaw: number;
  onGround: boolean;
  inWater: boolean;
  health: number;
  age: number;
  /** Ticks of damage immunity left. */
  hurt: number;
  /** Running away until this reaches 0. */
  panic: number;
  panicFrom: { x: number; z: number } | null;
  goal: GoalName;
  goalTicks: number;
  /** Player being followed, attacked or looked at. */
  targetPlayer: string;
  path: PathNode[] | null;
  pathIndex: number;
  pathGoal: PathNode | null;
  repathAt: number;
  speed: number;
  stuckTicks: number;
  lastX: number;
  lastZ: number;
  attackCooldown: number;
  /** Ticks since the creature last checked it can see its target. */
  sightCheck: number;
  canSee: boolean;
  fallFrom: number | null;
  /** Saved creatures never despawn by distance (passives, named, tamed). */
  persistent: boolean;
  /** Ticks until a baby grows up (0 = adult). */
  growth: number;
  /** Ticks left looking for a mate, cooldown before it can breed again, and who fed it. */
  love: number;
  breedCooldown: number;
  lovedBy: string;
  /** Owner's player id once tamed ('' when wild). */
  owner: string;
  /** Player riding it ('' when nobody), with their latest steering. */
  rider: string;
  /** Carried storage (chest carts), or null. */
  container: Container | null;
  /**
   * Saved state owned by another system (boss fights: the boss's phase and timers, which arena a
   * crystal or minion belongs to). Plain JSON, kept with the creature when its chunk is saved.
   */
  extra: Record<string, unknown> | null;
  /** Villagers only: see VillagerState. */
  villager: VillagerState | null;
  steer: { forward: number; strafe: number; jump: boolean; yaw: number };
  /** Ticks left on fire. */
  burning: number;
  /** Creature this one is fighting (companions defending their owner). */
  targetCreature: number;
  sentX: number;
  sentY: number;
  sentZ: number;
  sentYaw: number;
}

export interface Projectile {
  id: number;
  kind: 'thorn' | 'arrow' | 'bobber' | 'keg';
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  damage: number;
  age: number;
  /** Who fired it: a creature (by type, for the death message) or a player id. */
  fromCreature: string;
  fromPlayer: string;
  /** Stuck in a block (stops moving, then fades). */
  stuck: boolean;
  /** Primed kegs: ticks until they go off. */
  fuse: number;
  /** Bobbers: tick a fish will bite, and ticks left of the current bite. */
  biteAt: number;
  biting: number;
}

/** What creatures need to know about a player. */
export interface CreaturePlayer {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly mode: string;
  readonly dead: boolean;
  readonly sent: ReadonlySet<number>;
  /** Item held in the main hand (for tempting). */
  heldItem(): string | null;
  /** Eye height above the feet. */
  readonly eye?: number;
  send(msg: ServerMessage): void;
}

interface DamageBy {
  /** Player who did it, for experience and panic direction. */
  playerId?: string;
  fromX?: number;
  fromZ?: number;
  knockback?: number;
}

export class CreatureSystem {
  private readonly content: GameContent;
  private readonly registry: CreatureRegistry;
  private readonly world: World;
  private readonly items: ItemEntities;
  private readonly random: Random;
  readonly pathfinder: Pathfinder;
  readonly all = new Map<number, Creature>();
  private nextId = 1;
  private tickCount = 0;
  /** Removed since the last replication: ids and whether they died (for the death animation). */
  private readonly removed: { id: number; died: boolean }[] = [];
  private readonly events: { id: number; event: 'hurt' | 'attack' | 'love' | 'grown' | 'sleep' | 'wake' }[] = [];
  /** Players who may see each creature (known to their client). */
  private readonly known = new Map<string, Set<number>>();
  /** The rider of a creature that died or vanished must be put down (server moves them). */
  onDismount: ((playerId: string) => void) | null = null;
  /** A message for one player (taming results and the like). */
  onNotify: ((playerId: string, key: string, params: Record<string, string>) => void) | null = null;
  /** A creature was bred by a player (experience). */
  onBred: ((playerId: string) => void) | null = null;
  /** A creature hit a player in melee, or a projectile hit a player. The server applies it. */
  /** Whether players' arrows can hit other players. */
  pvp = true;
  onHitPlayer: ((playerId: string, damage: number, by: string, kind: 'creature' | 'projectile' | 'player_shot', fromX: number, fromZ: number) => void) | null = null;
  readonly projectiles = new Map<number, Projectile>();
  private nextProjectileId = 1;
  private readonly projectilesRemoved: number[] = [];
  private readonly projectilesSpawned: number[] = [];
  /** Scales creature damage to players (difficulty). */
  damageScale = 1;
  hostileSpawning = true;
  /** Experience earned by killing creatures, handed to the server to credit. */
  onKill: ((playerId: string, creature: Creature, xp: number) => void) | null = null;
  /** Thinks for bosses (the boss system); they skip the ordinary goals. */
  bossBrain: ((c: Creature, players: readonly CreaturePlayer[]) => void) | null = null;
  /** May reduce or block damage before it lands (a boss's shield). Returns what gets through. */
  damageFilter: ((c: Creature, amount: number, by: DamageBy) => number) | null = null;
  /** A creature died (after its loot dropped). */
  onDied: ((c: Creature, killer: string | undefined) => void) | null = null;
  spawningEnabled = true;
  /** The dimension's gravity relative to the overworld. */
  gravityScale = 1;
  /** A fixed sky bright enough for daytime animals (realms without a sun). */
  brightSky = false;
  /** Creature categories that appear naturally in this dimension. */
  spawnCategories: ReadonlySet<string> = new Set(['passive', 'hostile']);

  constructor(content: GameContent, world: World, items: ItemEntities, random: Random) {
    this.content = content;
    this.registry = content.creatures;
    this.world = world;
    this.items = items;
    this.random = random;
    this.pathfinder = new Pathfinder(world, content.blocks);
  }

  get count(): number {
    return this.all.size;
  }

  /** Call on every block change: cached paths near changed terrain become stale. */
  onBlockChange(): void {
    this.pathfinder.version++;
  }

  spawn(type: string, x: number, y: number, z: number, opts: { persistent?: boolean; yaw?: number; baby?: boolean } = {}): Creature | null {
    const def = this.registry.get(type);
    if (!def || this.all.size >= MAX_CREATURES) return null;
    const c: Creature = {
      id: this.nextId++,
      def,
      x,
      y,
      z,
      vx: 0,
      vy: 0,
      vz: 0,
      yaw: opts.yaw ?? this.random.float() * Math.PI * 2,
      onGround: false,
      inWater: false,
      health: def.health,
      age: 0,
      hurt: 0,
      panic: 0,
      panicFrom: null,
      goal: 'idle',
      goalTicks: 0,
      targetPlayer: '',
      path: null,
      pathIndex: 0,
      pathGoal: null,
      repathAt: 0,
      speed: def.speed,
      stuckTicks: 0,
      lastX: x,
      lastZ: z,
      attackCooldown: 0,
      sightCheck: 0,
      canSee: false,
      fallFrom: null,
      persistent: opts.persistent ?? def.category !== 'hostile',
      growth: opts.baby ? BABY_TICKS : 0,
      love: 0,
      breedCooldown: 0,
      lovedBy: '',
      owner: '',
      rider: '',
      container: def.storage ? new Container(def.storage) : null,
      villager: def.villager ? newVillager(x, y, z) : null,
      extra: null,
      steer: { forward: 0, strafe: 0, jump: false, yaw: 0 },
      targetCreature: 0,
      burning: 0,
      sentX: x,
      sentY: y,
      sentZ: z,
      sentYaw: 0,
    };
    this.all.set(c.id, c);
    return c;
  }

  remove(id: number, died = false): void {
    const c = this.all.get(id);
    if (this.all.delete(id)) {
      this.removed.push({ id, died });
      if (c) this.onRemoved?.(c);
    }
  }

  /** Called when a creature leaves the world (killed, despawned or unloaded). */
  onRemoved: ((c: Creature) => void) | null = null;

  /** The creature's collision box. */
  box(c: Creature): AABB {
    const k = c.growth > 0 ? BABY_SCALE : 1;
    return AABB.fromFeet(c.x, c.y, c.z, c.def.width * k, c.def.height * k);
  }

  /** Size of the creature now (babies are smaller). */
  size(c: Creature): { width: number; height: number } {
    const k = c.growth > 0 ? BABY_SCALE : 1;
    return { width: c.def.width * k, height: c.def.height * k };
  }

  /* ------------------------------------------- damage ------------------------------------------- */

  /** Hurts a creature; returns the damage dealt (0 while it is immune). */
  damage(c: Creature, amount: number, by: DamageBy = {}): number {
    if (c.hurt > 0 || amount <= 0 || !this.all.has(c.id)) return 0;
    if (this.damageFilter) amount = this.damageFilter(c, amount, by);
    if (amount <= 0) return 0;
    c.hurt = HURT_TICKS;
    c.health -= amount;
    this.events.push({ id: c.id, event: 'hurt' });
    if (by.fromX !== undefined && by.fromZ !== undefined) {
      const dx = c.x - by.fromX;
      const dz = c.z - by.fromZ;
      const len = Math.hypot(dx, dz) || 1;
      const k = by.knockback ?? 0.4;
      c.vx += (dx / len) * k;
      c.vz += (dz / len) * k;
      if (c.onGround) c.vy = 0.36;
      c.panicFrom = { x: by.fromX, z: by.fromZ };
    }
    if (c.def.category === 'passive' && !c.owner) c.panic = 100;
    else if (c.def.category === 'hostile' && by.playerId) c.targetPlayer = by.playerId;
    // A companion's owner hitting something: companions join in.
    if (by.playerId && c.def.category === 'hostile') for (const f of this.all.values()) if (f.owner === by.playerId && f.def.tame?.companion) f.targetCreature = c.id;
    if (c.health <= 0) this.die(c, by.playerId);
    return amount;
  }

  /** A creature hurt a player: that player's companions turn on it. */
  ownerHurtBy(playerId: string, creatureType: string, x: number, z: number): void {
    let best: Creature | null = null;
    let bd = 9;
    for (const c of this.all.values()) {
      if (c.def.id !== creatureType) continue;
      const d = Math.hypot(c.x - x, c.z - z);
      if (d < bd) {
        bd = d;
        best = c;
      }
    }
    if (best) for (const f of this.all.values()) if (f.owner === playerId && f.def.tame?.companion) f.targetCreature = best.id;
  }

  private die(c: Creature, killer?: string): void {
    if (c.rider) this.onDismount?.(c.rider);
    if (c.container) {
      for (const s of c.container.slots) if (s) this.items.spawn(s, c.x, c.y + 0.5, c.z, this.random.spread() * 0.15, 0.2, this.random.spread() * 0.15);
      c.container.slots.fill(null);
    }
    for (const s of this.content.loot.roll(c.def.loot, { random: this.random })) {
      this.items.spawn(s, c.x, c.y + c.def.height * 0.5, c.z, this.random.spread() * 0.1, 0.2, this.random.spread() * 0.1);
    }
    if (killer) {
      const [lo, hi] = c.def.xp;
      this.onKill?.(killer, c, lo + Math.floor(this.random.float() * (hi - lo + 1)));
    }
    this.onDied?.(c, killer);
    this.remove(c.id, true);
  }

  /* ------------------------------------------- physics ------------------------------------------- */

  private physics(c: Creature): void {
    const blocks = this.content.blocks;
    const feet = this.world.getState(Math.floor(c.x), Math.floor(c.y + 0.1), Math.floor(c.z));
    const mid = this.world.getState(Math.floor(c.x), Math.floor(c.y + c.def.height * 0.5), Math.floor(c.z));
    c.inWater = blocks.fluid[feet] === 1 || blocks.fluid[mid] === 1;
    if (c.inWater) {
      // Carried by the current.
      const flow = flowForBox(this.world, blocks, this.box(c));
      const k = currentStrength(blocks, feet);
      c.vx += flow.x * k;
      c.vy += flow.y * k;
      c.vz += flow.z * k;
      // Bob at the surface: pushed up while the middle of the body is under (rafts sit on top).
      c.vy += blocks.fluid[mid] === 1 || c.def.category === 'vehicle' ? (c.def.category === 'vehicle' && blocks.fluid[mid] !== 1 ? 0.0 : 0.03) : -0.01;
      c.vy *= 0.8;
      c.vx *= 0.8;
      c.vz *= 0.8;
    } else {
      c.vy -= GRAVITY * this.gravityScale;
      if (c.def.flutter && c.vy < -0.1) c.vy = -0.1;
      c.vy *= 0.98;
    }
    const box = this.box(c);
    const r = moveWithCollisions(this.world, blocks, box, c.vx, c.vy, c.vz, 0.6, c.onGround);
    c.x += r.dx;
    c.y += r.dy;
    c.z += r.dz;
    if (r.collidedY) c.vy = 0;
    const blocked = r.collidedX || r.collidedZ;
    if (r.collidedX) c.vx = 0;
    if (r.collidedZ) c.vz = 0;
    c.onGround = r.onGround;
    // Walking into a one-block step: jump it.
    if (blocked && c.onGround && c.path) c.vy = JUMP;
    if (c.inWater && blocked) c.vy = 0.3;
    // Falls hurt (but not birds, or into water).
    if (c.inWater || c.def.flutter) c.fallFrom = null;
    else if (!c.onGround) c.fallFrom = Math.max(c.fallFrom ?? c.y, c.y);
    else if (c.fallFrom !== null) {
      const fall = Math.floor(c.fallFrom - c.y - 3 + 0.01);
      c.fallFrom = null;
      if (fall > 0) this.damage(c, fall);
    }
    if (c.y < this.world.dim.minY - 32) this.remove(c.id);
  }

  /* ------------------------------------------ navigation ------------------------------------------ */

  /** Starts walking to a point (re-plans only when the goal cell changes or the plan is old). */
  private navigateTo(c: Creature, x: number, y: number, z: number, speed: number): void {
    c.speed = speed;
    const goal = { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
    const same = c.pathGoal && c.pathGoal.x === goal.x && c.pathGoal.y === goal.y && c.pathGoal.z === goal.z;
    if (same && c.path && this.tickCount < c.repathAt) return;
    c.pathGoal = goal;
    c.repathAt = this.tickCount + 40;
    c.path = this.pathfinder.find({ x: c.x, y: c.y + 0.01, z: c.z }, goal, c.villager
      ? // Villagers find their way round houses and over hills to their beds and benches.
        { height: c.def.height, maxNodes: 2500, maxDistance: 48, doors: true }
      : { height: c.def.height, maxNodes: 500, maxDistance: 24 });
    c.pathIndex = 0;
    c.stuckTicks = 0;
  }

  private stop(c: Creature): void {
    c.path = null;
    c.pathGoal = null;
  }

  private turnToward(c: Creature, dx: number, dz: number, rate = 0.35): void {
    const want = Math.atan2(dx, -dz);
    let d = want - c.yaw;
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    c.yaw += Math.max(-rate, Math.min(rate, d));
  }

  /** Follows the current path one tick; drops it when done or stuck. */
  private steer(c: Creature): void {
    const path = c.path;
    if (!path || c.pathIndex >= path.length) {
      c.path = null;
      // Keep a knockback going for a moment; otherwise come to rest.
      const damp = c.hurt > HURT_TICKS - 4 ? 0.9 : c.onGround ? 0.5 : 0.95;
      c.vx *= damp;
      c.vz *= damp;
      return;
    }
    // Just hit: the knockback carries the creature before it starts steering again.
    if (c.hurt > HURT_TICKS - 4) return;
    const n = path[c.pathIndex]!;
    if (c.villager) this.openDoorsOnWay(c, n.x, n.y, n.z);
    const tx = n.x + 0.5;
    const tz = n.z + 0.5;
    const dx = tx - c.x;
    const dz = tz - c.z;
    const dist = Math.hypot(dx, dz);
    if (dist < 0.3 && Math.abs(n.y - c.y) < 1.2) {
      c.pathIndex++;
      return;
    }
    const k = c.onGround || c.inWater ? 0.5 : 0.1;
    c.vx += ((dx / dist) * c.speed - c.vx) * k;
    c.vz += ((dz / dist) * c.speed - c.vz) * k;
    if (n.y > c.y + 0.5 && c.onGround) c.vy = JUMP;
    if (c.inWater && n.y >= Math.floor(c.y)) c.vy = Math.max(c.vy, 0.06);
    this.turnToward(c, dx, dz);
    // No progress for two seconds: give up on this plan.
    if (Math.hypot(c.x - c.lastX, c.z - c.lastZ) < 0.01) c.stuckTicks++;
    else c.stuckTicks = 0;
    if (c.stuckTicks > 40) this.stop(c);
  }

  /* ------------------------------------------ behaviour ------------------------------------------ */

  /** A random standable spot within `r` blocks, or null. */
  private randomSpot(c: Creature, r: number, away?: { x: number; z: number }): PathNode | null {
    const h = Math.ceil(c.def.height);
    for (let tries = 0; tries < 8; tries++) {
      let dx = this.random.spread() * r;
      let dz = this.random.spread() * r;
      if (away) {
        // Fleeing: pick a point on the far side from the threat.
        const ax = c.x - away.x;
        const az = c.z - away.z;
        const len = Math.hypot(ax, az) || 1;
        dx = (ax / len) * r + this.random.spread() * 3;
        dz = (az / len) * r + this.random.spread() * 3;
      }
      const x = Math.floor(c.x + dx);
      const z = Math.floor(c.z + dz);
      if (!this.world.isLoaded(x, z)) continue;
      for (let y = Math.floor(c.y) + 3; y >= Math.floor(c.y) - 4; y--) {
        if (this.pathfinder.standable(x, y, z, h)) return { x, y, z };
      }
    }
    return null;
  }

  private nearestPlayer(c: Creature, players: readonly CreaturePlayer[], range: number, filter: (p: CreaturePlayer) => boolean): CreaturePlayer | null {
    let best: CreaturePlayer | null = null;
    let bestD = range * range;
    for (const p of players) {
      if (p.dead || p.mode === 'spectate' || !filter(p)) continue;
      const d = (p.x - c.x) ** 2 + (p.y - c.y) ** 2 + (p.z - c.z) ** 2;
      if (d < bestD) {
        bestD = d;
        best = p;
      }
    }
    return best;
  }

  /** Can the goal take over now? */
  private canStart(c: Creature, goal: GoalName, players: readonly CreaturePlayer[]): boolean {
    switch (goal) {
      case 'panic':
        return c.panic > 0;
      case 'attack':
        return this.findTarget(c, players) !== null;
      case 'defend':
        return c.targetCreature !== 0 && this.all.has(c.targetCreature) && !!c.def.attack;
      case 'follow_owner': {
        if (!c.owner || !c.def.tame?.companion) return false;
        const o = players.find((p) => p.id === c.owner);
        return !!o && !o.dead && Math.hypot(o.x - c.x, o.z - c.z) > 6;
      }
      case 'breed':
        return c.love > 0 && this.mateFor(c) !== null;
      case 'follow_parent':
        return c.growth > 0 && this.random.float() < 1 / 20 && this.parentFor(c) !== null;
      case 'tempt':
        return c.def.tempt.length > 0 && this.nearestPlayer(c, players, 8, (p) => c.def.tempt.includes(p.heldItem() ?? '')) !== null;
      case 'wander':
        return this.random.float() < 1 / 80;
      case 'look':
        return this.random.float() < 1 / 40 && this.nearestPlayer(c, players, 6, () => true) !== null;
      default:
        return false;
    }
  }

  private readonly priorities: GoalName[] = ['panic', 'attack', 'defend', 'follow_owner', 'breed', 'follow_parent', 'tempt', 'wander', 'look'];

  /** Line of sight from the creature's eyes to a player's eyes (blocks only). */
  private sees(c: Creature, p: CreaturePlayer): boolean {
    const ex = c.x, ey = c.y + c.def.height * 0.85, ez = c.z;
    const tx = p.x, ty = p.y + (p.eye ?? 1.6), tz = p.z;
    const d = Math.hypot(tx - ex, ty - ey, tz - ez);
    if (d < 0.01) return true;
    const hit = raycastBlocks(this.world, this.content.blocks, ex, ey, ez, (tx - ex) / d, (ty - ey) / d, (tz - ez) / d, d);
    return !hit || hit.distance >= d - 0.3;
  }

  /** A survival player this hostile creature wants to attack, if any. */
  private findTarget(c: Creature, players: readonly CreaturePlayer[]): CreaturePlayer | null {
    if (c.def.category !== 'hostile' || (!c.def.attack && !c.def.ranged)) return null;
    // Remember the current target while it stays in range; otherwise look for the nearest one seen.
    const keep = c.targetPlayer ? players.find((p) => p.id === c.targetPlayer && !p.dead && isMortal(p.mode) && Math.hypot(p.x - c.x, p.y - c.y, p.z - c.z) < 24) : undefined;
    if (keep) return keep;
    c.targetPlayer = '';
    const p = this.nearestPlayer(c, players, 16, (q) => isMortal(q.mode));
    if (!p || !this.sees(c, p)) return null;
    c.targetPlayer = p.id;
    return p;
  }

  /** Time of day, 0..1 (0 = sunrise, 0.5 = sunset), set by the server each tick. */
  dayFraction = 0.2;
  /** Day number (for villager restocks). */
  day = 0;
  /** Called when a villager's trades should restock or level up (trading.ts). */
  onVillagerWork: ((c: Creature) => void) | null = null;

  private think(c: Creature, players: readonly CreaturePlayer[]): void {
    if (c.villager && c.panic <= 0) {
      this.villagerThink(c, players);
      return;
    }
    if (c.villager?.sleeping) this.wake(c);
    if (c.panic > 0) c.panic--;
    // A higher-priority goal can interrupt the running one.
    const current = this.priorities.indexOf(c.goal);
    for (let i = 0; i < this.priorities.length; i++) {
      if (current >= 0 && i >= current) break;
      const g = this.priorities[i]!;
      if (this.canStart(c, g, players)) {
        this.startGoal(c, g, players);
        break;
      }
    }
    if (c.goal === 'idle') {
      for (const g of this.priorities) if (this.canStart(c, g, players)) {
        this.startGoal(c, g, players);
        break;
      }
    }
    c.goalTicks++;
    switch (c.goal) {
      case 'panic': {
        if (c.panic <= 0) return this.endGoal(c);
        if (!c.path || c.goalTicks % 30 === 0) {
          const spot = this.randomSpot(c, 8, c.panicFrom ?? undefined);
          if (spot) this.navigateTo(c, spot.x, spot.y, spot.z, c.def.panicSpeed);
        }
        break;
      }
      case 'attack': {
        const p = this.findTarget(c, players);
        if (!p) return this.endGoal(c);
        if (--c.sightCheck <= 0) {
          c.canSee = this.sees(c, p);
          c.sightCheck = 10;
        }
        const dx = p.x - c.x;
        const dz = p.z - c.z;
        const dist = Math.hypot(dx, dz);
        if (c.def.ranged) {
          const r = c.def.ranged;
          // Keep at a comfortable range with a clear shot; back off when crowded.
          if (dist > r.range * 0.8 || !c.canSee) {
            if (c.goalTicks % 10 === 0 || !c.path) this.navigateTo(c, p.x, p.y, p.z, c.def.speed);
          } else if (dist < r.range * 0.35) {
            if (c.goalTicks % 20 === 0 || !c.path) {
              const spot = this.randomSpot(c, 6, { x: p.x, z: p.z });
              if (spot) this.navigateTo(c, spot.x, spot.y, spot.z, c.def.speed * 1.2);
            }
          } else this.stop(c);
          this.turnToward(c, dx, dz, 0.5);
          if (c.canSee && c.attackCooldown <= 0 && dist <= r.range) {
            this.shoot(c, p, r.damage);
            c.attackCooldown = r.cooldown;
          }
        } else if (c.def.attack) {
          const a = c.def.attack;
          const reach = (a.reach ?? 1.5) + c.def.width / 2;
          if (dist > reach * 0.8 && (c.goalTicks % 10 === 0 || !c.path)) this.navigateTo(c, p.x, p.y, p.z, c.def.speed * 1.15);
          if (dist <= reach * 0.8) {
            this.stop(c);
            this.turnToward(c, dx, dz, 0.6);
          }
          if (dist <= reach && Math.abs(p.y - c.y) < 2 && c.attackCooldown <= 0 && c.canSee) {
            c.attackCooldown = a.cooldown;
            this.events.push({ id: c.id, event: 'attack' });
            this.onHitPlayer?.(p.id, a.damage * this.damageScale, c.def.id, 'creature', c.x, c.z);
          }
        }
        break;
      }
      case 'defend': {
        const t = this.all.get(c.targetCreature);
        if (!t || !c.def.attack) {
          c.targetCreature = 0;
          return this.endGoal(c);
        }
        const d = Math.hypot(t.x - c.x, t.z - c.z);
        const reach = (c.def.attack.reach ?? 1.5) + (c.def.width + t.def.width) / 2;
        if (d > 20) {
          c.targetCreature = 0;
          return this.endGoal(c);
        }
        if (d > reach * 0.8 && (c.goalTicks % 10 === 0 || !c.path)) this.navigateTo(c, t.x, t.y, t.z, c.def.panicSpeed);
        this.turnToward(c, t.x - c.x, t.z - c.z, 0.6);
        if (d <= reach && c.attackCooldown <= 0) {
          c.attackCooldown = c.def.attack.cooldown;
          this.events.push({ id: c.id, event: 'attack' });
          this.damage(t, c.def.attack.damage, { playerId: c.owner, fromX: c.x, fromZ: c.z, knockback: 0.3 });
          if (!this.all.has(t.id)) c.targetCreature = 0;
        }
        break;
      }
      case 'follow_owner': {
        const o = players.find((p) => p.id === c.owner);
        if (!o || o.dead) return this.endGoal(c);
        const d = Math.hypot(o.x - c.x, o.z - c.z);
        if (d < 3) return this.endGoal(c);
        if (d > 24) {
          // Too far behind: catch up by appearing at the owner's feet.
          c.x = o.x;
          c.y = o.y;
          c.z = o.z;
          this.stop(c);
        } else if (c.goalTicks % 10 === 0 || !c.path) this.navigateTo(c, o.x, o.y, o.z, c.def.panicSpeed);
        break;
      }
      case 'breed': {
        const mate = this.mateFor(c);
        if (!mate || c.love <= 0) return this.endGoal(c);
        const d = Math.hypot(mate.x - c.x, mate.z - c.z);
        if (d > 1.5) {
          if (c.goalTicks % 10 === 0 || !c.path) this.navigateTo(c, mate.x, mate.y, mate.z, c.def.speed);
        } else if (c.id < mate.id) {
          // One of the pair (the lower id) makes the baby, so it happens exactly once.
          const baby = this.spawn(c.def.id, (c.x + mate.x) / 2, Math.max(c.y, mate.y), (c.z + mate.z) / 2, { baby: true, persistent: true });
          for (const parent of [c, mate]) {
            parent.love = 0;
            parent.breedCooldown = BREED_COOLDOWN;
          }
          if (baby) {
            this.events.push({ id: c.id, event: 'love' });
            if (c.lovedBy) this.onBred?.(c.lovedBy);
          }
          this.endGoal(c);
        }
        break;
      }
      case 'follow_parent': {
        const parent = this.parentFor(c);
        if (!parent || c.goalTicks > 200) return this.endGoal(c);
        if (Math.hypot(parent.x - c.x, parent.z - c.z) < 3) return this.endGoal(c);
        if (c.goalTicks % 15 === 1) this.navigateTo(c, parent.x, parent.y, parent.z, c.def.speed * 1.1);
        break;
      }
      case 'tempt': {
        const p = this.nearestPlayer(c, players, 10, (q) => c.def.tempt.includes(q.heldItem() ?? ''));
        if (!p) return this.endGoal(c);
        const d = Math.hypot(p.x - c.x, p.z - c.z);
        if (d < 2) {
          this.stop(c);
          this.turnToward(c, p.x - c.x, p.z - c.z);
        } else if (c.goalTicks % 10 === 0 || !c.path) this.navigateTo(c, p.x, p.y, p.z, c.def.speed * 1.2);
        break;
      }
      case 'wander': {
        if (c.goalTicks === 1) {
          const spot = this.randomSpot(c, 8);
          if (spot) this.navigateTo(c, spot.x, spot.y, spot.z, c.def.speed);
        }
        if (!c.path || c.goalTicks > 200) this.endGoal(c);
        break;
      }
      case 'look': {
        const p = this.nearestPlayer(c, players, 8, () => true);
        if (!p || c.goalTicks > 60) return this.endGoal(c);
        this.turnToward(c, p.x - c.x, p.z - c.z, 0.15);
        break;
      }
      default:
        break;
    }
  }

  private mateFor(c: Creature): Creature | null {
    let best: Creature | null = null;
    let bd = 8;
    for (const o of this.all.values()) {
      if (o === c || o.def !== c.def || o.love <= 0 || o.growth > 0) continue;
      const d = Math.hypot(o.x - c.x, o.z - c.z);
      if (d < bd) {
        bd = d;
        best = o;
      }
    }
    return best;
  }

  private parentFor(c: Creature): Creature | null {
    let best: Creature | null = null;
    let bd = 12;
    for (const o of this.all.values()) {
      if (o === c || o.def !== c.def || o.growth > 0) continue;
      const d = Math.hypot(o.x - c.x, o.z - c.z);
      if (d < bd) {
        bd = d;
        best = o;
      }
    }
    return best;
  }

  /* ----------------------------------------- interaction ----------------------------------------- */

  /**
   * A player uses (right clicks) a creature with an item in hand. Returns whether one of the held
   * items was used up and whether the player should now ride it.
   */
  interact(c: Creature, playerId: string, held: string | null, creative: boolean): { consume: boolean; mount: boolean; open?: boolean; trade?: boolean } {
    const none = { consume: false, mount: false };
    if (!this.all.has(c.id)) return none;
    const def = c.def;
    if (c.villager) {
      // Woken by a customer, a villager trades; one without a profession just shakes its head.
      if (c.villager.sleeping) this.wake(c);
      return { consume: false, mount: false, trade: true };
    }
    if (c.container) return { consume: false, mount: false, open: true };
    if (def.category === 'vehicle') return c.rider ? none : { consume: false, mount: true };
    const name = `@creature.${def.id.replace(':', '.')}`;
    // Taming.
    if (held && def.tame && !c.owner && def.tame.items.includes(held)) {
      if (creative || this.random.float() < def.tame.chance) {
        c.owner = playerId;
        c.persistent = true;
        c.panic = 0;
        c.goal = 'idle';
        this.events.push({ id: c.id, event: 'love' });
        this.onNotify?.(playerId, 'creature.tamed', { creature: name });
      } else this.onNotify?.(playerId, 'creature.tame_fail', { creature: name });
      return { consume: !creative, mount: false };
    }
    // Feeding: babies grow faster; adults look for a mate.
    if (held && def.breed && def.tempt.includes(held)) {
      if (c.growth > 0) {
        c.growth = Math.max(0, c.growth - BABY_TICKS / 10);
        if (c.growth === 0) this.events.push({ id: c.id, event: 'grown' });
        return { consume: !creative, mount: false };
      }
      if (c.love === 0 && c.breedCooldown === 0) {
        c.love = LOVE_TICKS;
        c.lovedBy = playerId;
        this.events.push({ id: c.id, event: 'love' });
        return { consume: !creative, mount: false };
      }
      return none;
    }
    // Owners can ride rideable companions.
    if (def.ride && c.owner === playerId && !c.rider && c.growth === 0) return { consume: false, mount: true };
    return none;
  }

  mount(c: Creature, playerId: string): void {
    c.rider = playerId;
    this.stop(c);
    c.goal = 'idle';
  }

  dismount(c: Creature): void {
    c.rider = '';
    c.steer = { forward: 0, strafe: 0, jump: false, yaw: c.yaw };
  }

  /** Players walking into an empty vehicle shove it away from them. */
  private pushedByPlayers(c: Creature, players: readonly CreaturePlayer[]): void {
    const reach = c.def.width / 2 + 0.3;
    for (const p of players) {
      if (p.dead || p.mode === 'spectate' || p.y > c.y + c.def.height || p.y + 1.8 < c.y) continue;
      const dx = c.x - p.x, dz = c.z - p.z;
      const d = Math.hypot(dx, dz);
      if (d >= reach || d < 1e-4) continue;
      const k = 0.03 * (1 - d / reach) + 0.01;
      c.vx += (dx / d) * k;
      c.vz += (dz / d) * k;
    }
  }

  /** The rail under a cart: the cell at its wheels, or the one below while it runs down a slope. */
  railUnder(c: Creature): { x: number; y: number; z: number; shape: string; state: number } | null {
    const b = this.content.blocks;
    const bx = Math.floor(c.x), bz = Math.floor(c.z);
    const feet = Math.floor(c.y + 0.1);
    for (const by of [feet, feet - 1]) {
      const s = this.world.getState(bx, by, bz);
      const t = b.defOf(s).modelType;
      if (t === 'rail' || t === 'rail_powered') return { x: bx, y: by, z: bz, shape: b.getProperty(s, 'shape') ?? 'north_south', state: s };
    }
    return null;
  }

  /**
   * A cart on a rail runs along the line joining the rail's two ends: its speed is kept as it turns
   * through curves, it rolls back down slopes, it slowly coasts to a stop, and a rider pushes it
   * the way they look. It stops dead against a solid block.
   */
  private railMove(c: Creature, rail: { x: number; y: number; z: number; shape: string; state: number }): void {
    const [e0, e1] = RAIL_EXITS[rail.shape] ?? RAIL_EXITS.north_south!;
    const ax = rail.x + 0.5 + e0[0] * 0.5, az = rail.z + 0.5 + e0[1] * 0.5;
    const bx = rail.x + 0.5 + e1[0] * 0.5, bz = rail.z + 0.5 + e1[1] * 0.5;
    const len = Math.hypot(bx - ax, bz - az);
    const ux = (bx - ax) / len, uz = (bz - az) / len;
    const along = c.vx * ux + c.vz * uz;
    let sp = along === 0 ? 0 : Math.sign(along) * Math.hypot(c.vx, c.vz);
    if (c.rider && c.steer.forward !== 0) {
      const lx = Math.sin(c.steer.yaw) * c.steer.forward, lz = -Math.cos(c.steer.yaw) * c.steer.forward;
      sp += (lx * ux + lz * uz) * 0.012;
    }
    const sloped = rail.shape.startsWith('ascending_');
    if (sloped) sp -= 0.0078; // u points uphill
    const b = this.content.blocks;
    const powered = b.getProperty(rail.state, 'powered') === 'true';
    if (b.hasTag(rail.state, 'boost')) {
      if (powered) {
        if (Math.abs(sp) > 0.01) sp += Math.sign(sp) * 0.06;
        else {
          // Standing still: kick off away from a solid block at one end, if there is one.
          const solidAt = (dx: number, dz: number): boolean => b.solid[this.world.getState(rail.x + dx, rail.y, rail.z + dz)] === 1;
          if (solidAt(-Math.round(ux), -Math.round(uz))) sp = 0.1;
          else if (solidAt(Math.round(ux), Math.round(uz))) sp = -0.1;
        }
      } else sp *= 0.5; // unpowered boost rails brake
    }
    if (powered && b.hasTag(rail.state, 'trip') && c.rider) {
      this.onDismount?.(c.rider);
      this.dismount(c);
    }
    sp *= c.rider ? 0.997 : 0.99;
    const max = c.def.ride?.speed ?? 0.4;
    sp = Math.max(-max, Math.min(max, sp));
    if (Math.abs(sp) < 0.0005) sp = 0;
    // Onto the rail's centre line.
    const t = (c.x - ax) * ux + (c.z - az) * uz;
    c.x = ax + ux * t;
    c.z = az + uz * t;
    c.y = rail.y + (sloped ? Math.max(0, Math.min(1, t / len)) : 0);
    const nx = c.x + ux * sp, nz = c.z + uz * sp;
    const ahead = this.world.getState(Math.floor(nx), Math.floor(c.y + 0.5), Math.floor(nz));
    if (this.content.blocks.solid[ahead] === 1 && this.content.blocks.defOf(ahead).modelType !== 'rail') sp = 0;
    else {
      c.x = nx;
      c.z = nz;
    }
    c.vx = ux * sp;
    c.vz = uz * sp;
    c.vy = 0;
    c.onGround = true;
    c.fallFrom = null;
    if (sp !== 0) c.yaw = Math.atan2(ux * Math.sign(sp), -uz * Math.sign(sp));
  }

  /* ------------------------------------------ villagers ------------------------------------------ */

  /** Looks around home for the villager's bed, workstation (taking up a free one if it has no trade) and the bell. */
  private findPois(c: Creature): void {
    const v = c.villager!;
    const b = this.content.blocks;
    const [hx, hy, hz] = v.home;
    const R = 16;
    let bestBed: Pos | null = null, bestBedD = Infinity;
    let bestWork: Pos | null = null, bestWorkD = Infinity;
    let bell: Pos | null = null, bellD = Infinity;
    const want = WORKSTATIONS[v.profession];
    // Beds and workstations belong to one villager each.
    const takenWork = new Set<string>();
    const takenBeds = new Set<string>();
    for (const o of this.all.values()) {
      if (o === c || !o.villager) continue;
      if (o.villager.workstation) takenWork.add(o.villager.workstation.join(','));
      if (o.villager.bed) takenBeds.add(o.villager.bed.join(','));
    }
    let freeWork: { pos: Pos; profession: string; d: number } | null = null;
    for (let y = hy - 4; y <= hy + 4; y++) {
      if (!this.world.inYRange(y)) continue;
      for (let z = hz - R; z <= hz + R; z++) for (let x = hx - R; x <= hx + R; x++) {
        if (!this.world.isLoaded(x, z)) continue;
        const s = this.world.getState(x, y, z);
        const def = b.defOf(s);
        const d = Math.hypot(x - hx, y - hy, z - hz);
        const k = `${x},${y},${z}`;
        if (def.modelType === 'bed' && b.getProperty(s, 'part') === 'head' && d < bestBedD && !takenBeds.has(k)) [bestBed, bestBedD] = [[x, y, z], d];
        else if (def.tags.has('bell') && d < bellD) [bell, bellD] = [[x, y, z], d];
        else if (def.tags.has('workstation')) {
          if (want && def.id === want && d < bestWorkD && !takenWork.has(k)) [bestWork, bestWorkD] = [[x, y, z], d];
          else if (!want && !takenWork.has(k) && (!freeWork || d < freeWork.d)) {
            const prof = Object.entries(WORKSTATIONS).find(([, id]) => id === def.id)?.[0];
            if (prof) freeWork = { pos: [x, y, z], profession: prof, d };
          }
        }
      }
    }
    if (!want && freeWork) {
      v.profession = freeWork.profession;
      bestWork = freeWork.pos;
      this.events.push({ id: c.id, event: 'love' });
    }
    v.bed = bestBed;
    v.workstation = bestWork;
    // The bell may be further off (the plaza): look wider if none is near.
    v.bell = bell;
  }

  private wake(c: Creature): void {
    const v = c.villager!;
    if (!v.sleeping) return;
    v.sleeping = false;
    this.events.push({ id: c.id, event: 'wake' });
  }

  /** A spot to stand near a point (a free cell beside it, or the point itself). */
  /** A cell to stand in next to a block: the `side`-th one that is free (wrapping round). */
  private beside(p: Pos, side = 0): { x: number; y: number; z: number } {
    // Level with it first, then a step down, then a step up; never on top of a bed.
    const spots: { x: number; y: number; z: number }[] = [];
    for (const dy of [0, -1, 1]) {
      for (const [dx, dz] of [[0, -1], [1, 0], [0, 1], [-1, 0], [1, 1], [-1, -1], [1, -1], [-1, 1]] as const) {
        const x = p[0] + dx, y = p[1] + dy, z = p[2] + dz;
        if (!this.pathfinder.standable(x, y, z, 2) || this.content.blocks.defOf(this.world.getState(x, y - 1, z)).modelType === 'bed') continue;
        spots.push({ x: x + 0.5, y, z: z + 0.5 });
      }
    }
    return spots[side % Math.max(1, spots.length)] ?? { x: p[0] + 0.5, y: p[1] + 1, z: p[2] + 0.5 };
  }

  /**
   * The villager's day: work at its workstation in the morning, gather by the bell in the
   * afternoon, go home at dusk and sleep in its bed through the night.
   */
  private villagerThink(c: Creature, players: readonly CreaturePlayer[]): void {
    const v = c.villager!;
    if (this.tickCount >= v.lookAt) {
      v.lookAt = this.tickCount + 200 + Math.floor(this.random.float() * 100);
      this.findPois(c);
    }
    const f = this.dayFraction;
    const activity = f < 0.3 ? 'work' : f < 0.42 ? 'gather' : f < 0.48 ? 'home' : f < 0.97 ? 'sleep' : 'home';
    if (activity !== 'sleep' && v.sleeping) this.wake(c);
    v.activity = activity;
    c.goalTicks++;
    const near = (p: { x: number; y: number; z: number }, r: number): boolean => Math.hypot(p.x - c.x, p.z - c.z) < r && Math.abs(p.y - c.y) < 2;
    const go = (p: { x: number; y: number; z: number }, speed = c.def.speed): void => {
      if (!c.path || c.goalTicks % 40 === 0) this.navigateTo(c, p.x, p.y, p.z, speed);
    };
    const wanderNear = (p: Pos, r: number): void => {
      if (c.path || this.random.float() > 1 / 60) return;
      const spot = this.randomSpot(c, r, undefined);
      if (spot && Math.hypot(spot.x - p[0], spot.z - p[2]) < r * 1.5) this.navigateTo(c, spot.x, spot.y, spot.z, c.def.speed * 0.7);
      else this.navigateTo(c, p[0] + 0.5, p[1], p[2] + 0.5, c.def.speed * 0.7);
    };
    switch (activity) {
      case 'work': {
        if (!v.workstation) {
          v.activity = 'wander';
          return wanderNear(v.home, 8);
        }
        const spot = this.beside(v.workstation, v.side);
        const ws = { x: v.workstation[0] + 0.5, y: v.workstation[1], z: v.workstation[2] + 0.5 };
        // Close enough to reach over (it may stand on a step below or beside the bench).
        if (!near(spot, 1.6) && !(Math.hypot(ws.x - c.x, ws.z - c.z) < 2.6 && Math.abs(ws.y - c.y) < 1.6)) {
          // No way to this side after a while: try another side of the bench.
          if (++v.sideTicks > 300) {
            v.sideTicks = 0;
            v.side++;
            this.stop(c);
          }
          return go(this.beside(v.workstation, v.side));
        }
        v.sideTicks = 0;
        this.stop(c);
        this.turnToward(c, v.workstation[0] + 0.5 - c.x, v.workstation[2] + 0.5 - c.z);
        // Working: restock trades once a day; farmers tend the crops nearby.
        if (v.restockedDay !== this.day) {
          v.restockedDay = this.day;
          this.onVillagerWork?.(c);
        }
        if (v.profession === 'farmer' && this.tickCount >= v.nextChoreAt) {
          v.nextChoreAt = this.tickCount + 100;
          this.tendCrops(c, v.workstation);
        }
        return;
      }
      case 'gather': {
        const at = v.bell ?? v.home;
        return wanderNear(at, 5);
      }
      case 'home':
      case 'sleep': {
        if (!v.bed) return wanderNear(v.home, 3);
        const bed = { x: v.bed[0] + 0.5, y: v.bed[1], z: v.bed[2] + 0.5 };
        if (v.sleeping) {
          // Lying in bed until morning.
          c.x = bed.x;
          c.z = bed.z;
          c.vx = c.vz = 0;
          this.stop(c);
          return;
        }
        if (!near(bed, 1.4)) {
          if (++v.sideTicks > 300) {
            v.sideTicks = 0;
            v.side++;
            this.stop(c);
          }
          return go(this.beside(v.bed, v.side));
        }
        v.sideTicks = 0;
        if (activity === 'sleep') {
          v.sleeping = true;
          c.x = bed.x;
          c.y = bed.y + 0.6;
          c.z = bed.z;
          this.stop(c);
          this.events.push({ id: c.id, event: 'sleep' });
        }
        return;
      }
      default:
        void players;
    }
  }

  /** Farmers harvest ripe crops near their bench and plant them again. */
  private tendCrops(c: Creature, at: Pos): void {
    const b = this.content.blocks;
    for (let n = 0; n < 6; n++) {
      const x = at[0] + Math.floor(this.random.float() * 21) - 10;
      const z = at[2] + Math.floor(this.random.float() * 21) - 10;
      for (let y = at[1] - 2; y <= at[1] + 2; y++) {
        const s = this.world.getState(x, y, z);
        if (!b.hasTag(s, 'crop') || b.getProperty(s, 'age') !== '7') continue;
        this.onSetBlock?.(x, y, z, b.withProperty(s, 'age', '0'));
        this.events.push({ id: c.id, event: 'attack' });
        return;
      }
    }
  }

  /** Changes a block in the world (villagers replanting crops). */
  onSetBlock: ((x: number, y: number, z: number, state: number) => void) | null = null;
  /** Opens or closes a door (both halves, with its sound). */
  onDoor: ((x: number, y: number, z: number, open: boolean) => void) | null = null;
  /** Doors villagers opened on their way, closed again once they are through. */
  private readonly openedDoors = new Map<string, { x: number; y: number; z: number; by: Creature; at: number }>();

  /** A villager about to step into a cell with a closed door opens it. */
  private openDoorsOnWay(c: Creature, x: number, y: number, z: number): void {
    if (Math.hypot(x + 0.5 - c.x, z + 0.5 - c.z) > 1.6) return;
    for (const dy of [0, 1]) {
      const s = this.world.getState(x, y + dy, z);
      if (!this.content.blocks.hasTag(s, 'door')) continue;
      const key = `${x},${y + dy - (this.content.blocks.getProperty(s, 'half') === 'upper' ? 1 : 0)},${z}`;
      if (this.content.blocks.getProperty(s, 'open') !== 'true') this.onDoor?.(x, y + dy, z, true);
      const [kx, ky, kz] = key.split(',').map(Number) as [number, number, number];
      if (!this.openedDoors.has(key)) this.openedDoors.set(key, { x: kx, y: ky, z: kz, by: c, at: this.tickCount });
      return;
    }
  }

  /** Closes doors villagers left open once they have walked on (or are gone). */
  private closeDoorsBehind(): void {
    for (const [key, d] of this.openedDoors) {
      if (this.tickCount - d.at < 20) continue;
      const c = d.by;
      const away = !this.all.has(c.id) || Math.hypot(d.x + 0.5 - c.x, d.z + 0.5 - c.z) > 1.8 || Math.abs(d.y - c.y) > 2;
      if (!away) continue;
      // Someone else standing in the doorway: leave it open for now.
      let blocked = false;
      for (const o of this.all.values()) if (o !== c && Math.abs(o.x - (d.x + 0.5)) < 0.9 && Math.abs(o.z - (d.z + 0.5)) < 0.9 && Math.abs(o.y - d.y) < 1.5) blocked = true;
      if (blocked) continue;
      this.openedDoors.delete(key);
      const s = this.world.getState(d.x, d.y, d.z);
      if (this.content.blocks.hasTag(s, 'door') && this.content.blocks.getProperty(s, 'open') === 'true') this.onDoor?.(d.x, d.y, d.z, false);
    }
  }

  /** A rider's steering: the creature moves where the rider looks. */
  private rideTick(c: Creature): void {
    const r = c.def.ride;
    const st = c.steer;
    c.yaw = st.yaw;
    const sin = Math.sin(st.yaw);
    const cos = Math.cos(st.yaw);
    // Forward is along the look direction (sin yaw, -cos yaw); strafe right is (cos yaw, sin yaw).
    let dx = sin * st.forward + cos * st.strafe;
    let dz = -cos * st.forward + sin * st.strafe;
    const len = Math.hypot(dx, dz);
    if (len > 1) {
      dx /= len;
      dz /= len;
    }
    const onWaterOnly = r?.water === true;
    const speed = !r ? 0 : onWaterOnly ? (c.inWater ? r.speed : r.speed * 0.15) : r.speed;
    const k = c.onGround || c.inWater ? 0.4 : 0.05;
    c.vx += (dx * speed - c.vx) * k;
    c.vz += (dz * speed - c.vz) * k;
    if (st.jump && c.onGround && !onWaterOnly) c.vy = JUMP * 1.1;
  }

  private startGoal(c: Creature, goal: GoalName, _players: readonly CreaturePlayer[]): void {
    c.goal = goal;
    c.goalTicks = 0;
    this.stop(c);
  }

  private endGoal(c: Creature): void {
    c.goal = 'idle';
    c.goalTicks = 0;
    this.stop(c);
  }

  /* -------------------------------------------- tick -------------------------------------------- */

  tick(players: readonly CreaturePlayer[], daylight: boolean): void {
    this.tickCount++;
    if (this.openedDoors.size > 0 && this.tickCount % 5 === 0) this.closeDoorsBehind();
    for (const c of [...this.all.values()]) {
      if (!this.world.isLoaded(Math.floor(c.x), Math.floor(c.z))) continue;
      c.age++;
      if (c.hurt > 0) c.hurt--;
      if (c.attackCooldown > 0) c.attackCooldown--;
      // Creatures of the dark catch fire in direct sunlight; fire and magma set anything alight;
      // water puts it out.
      if (c.def.burnsInDaylight && daylight && !c.inWater) {
        const head = this.world.getLight(Math.floor(c.x), Math.floor(c.y + c.def.height * 0.9), Math.floor(c.z)) >> 4;
        if (head >= 15) c.burning = Math.max(c.burning, 60);
      }
      {
        const b = this.content.blocks;
        const feet = this.world.getState(Math.floor(c.x), Math.floor(c.y + 0.1), Math.floor(c.z));
        if ((b.hasTag(feet, 'fire') || b.hasTag(feet, 'hot')) && !c.def.fireproof) c.burning = Math.max(c.burning, 160);
        if ((c.inWater && !b.hasTag(feet, 'hot')) || c.def.fireproof) c.burning = 0;
      }
      if (c.burning > 0) {
        c.burning--;
        if (c.age % 20 === 0) {
          c.hurt = 0;
          this.damage(c, c.def.burnsInDaylight ? 2 : 1);
          if (!this.all.has(c.id)) continue;
        }
      }
      c.lastX = c.x;
      c.lastZ = c.z;
      if (c.growth > 0 && --c.growth === 0) this.events.push({ id: c.id, event: 'grown' });
      if (c.love > 0) c.love--;
      if (c.breedCooldown > 0) c.breedCooldown--;
      if (c.rider && !players.some((p) => p.id === c.rider && !p.dead)) this.dismount(c);
      if (c.def.category === 'vehicle' && !c.rider) this.pushedByPlayers(c, players);
      const rail = c.def.ride?.rails ? this.railUnder(c) : null;
      if (rail) this.railMove(c, rail);
      else if (c.rider) {
        this.rideTick(c);
      } else if (c.def.category === 'vehicle') {
        c.vx *= c.inWater ? 0.9 : 0.5;
        c.vz *= c.inWater ? 0.9 : 0.5;
      } else if (c.def.boss && this.bossBrain) {
        this.bossBrain(c, players);
      } else if (c.def.stationary) {
        c.vx = c.vz = 0;
      } else {
        this.think(c, players);
        this.steer(c);
      }
      if (!rail) this.physics(c);
      // Hostiles far from every player are removed; passives stay.
      if (!c.persistent) {
        let nearest = Infinity;
        for (const p of players) nearest = Math.min(nearest, Math.hypot(p.x - c.x, p.z - c.z));
        // Far away: gone. Out of sight but not far: now and then.
        if (nearest > DESPAWN_DISTANCE || (nearest > 32 && this.random.float() < 1 / 600)) this.remove(c.id);
      }
    }
    // Peaceful clears hostiles, but not a boss fight in progress (bosses, their crystals and minions).
    if (!this.hostileSpawning) for (const c of [...this.all.values()]) if (c.def.category === 'hostile' && !c.def.boss && !c.extra) this.remove(c.id);
    if (this.spawningEnabled && this.tickCount % 20 === 0) {
      this.spawnNear(players, daylight);
      if (this.hostileSpawning) this.spawnHostiles(players, daylight);
    }
    this.tickProjectiles(players);
  }

  /* ------------------------------------------ spawning ------------------------------------------ */

  /** Passive creatures appear in daylight on suitable ground near players, up to a cap per player. */
  private spawnNear(players: readonly CreaturePlayer[], daylight: boolean): void {
    if (!this.spawnCategories.has('passive')) return;
    const passives = [...this.registry.defs.values()].filter((d) => d.category === 'passive' && d.spawn);
    if (passives.length === 0 || (!daylight && !this.brightSky)) return;
    for (const p of players) {
      if (p.dead || p.mode === 'spectate') continue;
      let near = 0;
      for (const c of this.all.values()) if (c.def.category === 'passive' && !c.owner && !c.villager && Math.hypot(c.x - p.x, c.z - p.z) < 96) near++;
      if (near >= PASSIVE_CAP) continue;
      const a = this.random.float() * Math.PI * 2;
      const d = 24 + this.random.float() * 32;
      const x = Math.floor(p.x + Math.cos(a) * d);
      const z = Math.floor(p.z + Math.sin(a) * d);
      this.trySpawnGroup(passives, x, z);
    }
  }

  /** Tries to place one group of a fitting creature type in the column at x,z. */
  trySpawnGroup(candidates: readonly CreatureDef[], x: number, z: number): number {
    const chunk = this.world.getChunk(blockToChunk(x), blockToChunk(z));
    if (!chunk || chunk.status < 4) return 0;
    const y = this.world.getHeight(x, z);
    const ground = this.content.blocks.defOf(this.world.getState(x, y, z)).id;
    const biome = this.content.biomes.get(chunk.biomes[((z & 15) << 4) | (x & 15)]!);
    const fits = candidates.filter((d) => d.spawn!.on.includes(ground) && (d.spawn!.biomes.includes(biome.category) || d.spawn!.biomes.includes(biome.id)));
    if (fits.length === 0) return 0;
    let roll = this.random.float() * fits.reduce((n, d) => n + d.spawn!.weight, 0);
    let def = fits[0]!;
    for (const d of fits) {
      roll -= d.spawn!.weight;
      if (roll <= 0) {
        def = d;
        break;
      }
    }
    const [lo, hi] = def.spawn!.group;
    const n = lo + Math.floor(this.random.float() * (hi - lo + 1));
    let placed = 0;
    for (let i = 0; i < n * 3 && placed < n; i++) {
      const sx = x + Math.floor(this.random.spread() * 3);
      const sz = z + Math.floor(this.random.spread() * 3);
      if (!this.world.isLoaded(sx, sz)) continue;
      const sy = this.world.getHeight(sx, sz) + 1;
      if (!def.spawn!.on.includes(this.content.blocks.defOf(this.world.getState(sx, sy - 1, sz)).id)) continue;
      if (!this.pathfinder.standable(sx, sy, sz, Math.ceil(def.height))) continue;
      if (this.spawn(def.id, sx + 0.5, sy, sz + 0.5)) placed++;
    }
    return placed;
  }

  /** Hostile creatures appear in darkness (night outdoors, or caves) near players, up to a cap. */
  private spawnHostiles(players: readonly CreaturePlayer[], daylight: boolean): void {
    if (!this.spawnCategories.has('hostile')) return;
    const hostiles = [...this.registry.defs.values()].filter((d) => d.category === 'hostile' && d.spawn);
    if (hostiles.length === 0) return;
    for (const p of players) {
      if (p.dead || p.mode === 'spectate') continue;
      let near = 0;
      for (const c of this.all.values()) if (c.def.category === 'hostile' && Math.hypot(c.x - p.x, c.z - p.z) < 128) near++;
      if (near >= HOSTILE_CAP) continue;
      const a = this.random.float() * Math.PI * 2;
      const d = 24 + this.random.float() * 24;
      const x = Math.floor(p.x + Math.cos(a) * d);
      const z = Math.floor(p.z + Math.sin(a) * d);
      if (!this.world.isLoaded(x, z)) continue;
      const top = this.world.getHeight(x, z);
      // Half the attempts look underground, near the player's own depth.
      let y = top + 1;
      if (this.random.float() < 0.5) {
        const start = Math.min(top - 4, Math.floor(p.y) + Math.floor(this.random.spread() * 16));
        y = -1e9;
        for (let yy = start; yy > start - 16 && yy > this.world.dim.minY + 1; yy--) {
          if (this.pathfinder.standable(x, yy, z, 2) && this.content.blocks.solid[this.world.getState(x, yy - 1, z)] === 1) {
            y = yy;
            break;
          }
        }
        if (y === -1e9) continue;
      }
      if (Math.hypot(x - p.x, y - p.y, z - p.z) < 20) continue;
      this.trySpawnHostile(hostiles, x, y, z, daylight);
    }
  }

  /** Places one hostile group at x,y,z if it is dark enough and the ground suits one of them. */
  trySpawnHostile(candidates: readonly CreatureDef[], x: number, y: number, z: number, daylight: boolean): number {
    const chunk = this.world.getChunk(blockToChunk(x), blockToChunk(z));
    if (!chunk || chunk.status < 4) return 0;
    const light = this.world.getLight(x, y, z);
    const effective = Math.max(light & 15, daylight ? light >> 4 : 0);
    const ground = this.content.blocks.defOf(this.world.getState(x, y - 1, z)).id;
    const biome = this.content.biomes.get(chunk.biomes[((z & 15) << 4) | (x & 15)]!);
    const fits = candidates.filter((d) => d.spawn && effective <= (d.spawn!.maxLight ?? 7) && d.spawn!.on.includes(ground) && (d.spawn!.biomes.includes(biome.category) || d.spawn!.biomes.includes(biome.id)));
    if (fits.length === 0) return 0;
    let roll = this.random.float() * fits.reduce((n, d) => n + d.spawn!.weight, 0);
    let def = fits[0]!;
    for (const d of fits) {
      roll -= d.spawn!.weight;
      if (roll <= 0) {
        def = d;
        break;
      }
    }
    if (!this.pathfinder.standable(x, y, z, Math.ceil(def.height))) return 0;
    const [lo, hi] = def.spawn!.group;
    const n = lo + Math.floor(this.random.float() * (hi - lo + 1));
    let placed = 0;
    for (let i = 0; i < n * 3 && placed < n; i++) {
      const sx = x + (i === 0 ? 0 : Math.floor(this.random.spread() * 3));
      const sz = z + (i === 0 ? 0 : Math.floor(this.random.spread() * 3));
      if (!this.world.isLoaded(sx, sz) || !this.pathfinder.standable(sx, y, sz, Math.ceil(def.height))) continue;
      if (this.content.blocks.solid[this.world.getState(sx, y - 1, sz)] !== 1) continue;
      if (this.spawn(def.id, sx + 0.5, y, sz + 0.5, { persistent: false })) placed++;
    }
    return placed;
  }

  /* ----------------------------------------- projectiles ----------------------------------------- */

  /** A creature fires at a player's chest, aiming a little high to allow for the drop. */
  private shoot(c: Creature, p: CreaturePlayer, damage: number): void {
    const sx = c.x, sy = c.y + c.def.height * 0.8, sz = c.z;
    const tx = p.x, ty = p.y + 1.1, tz = p.z;
    const dist = Math.hypot(tx - sx, tz - sz);
    const speed = 1.4;
    const t = Math.max(1, dist / speed);
    // Inaccuracy grows a little with distance.
    const spread = 0.04 * dist;
    const vx = (tx - sx) / t + this.random.spread() * spread * 0.1;
    const vz = (tz - sz) / t + this.random.spread() * spread * 0.1;
    const vy = (ty - sy) / t + 0.5 * PROJECTILE_GRAVITY * t;
    this.events.push({ id: c.id, event: 'attack' });
    this.addProjectile('thorn', sx, sy, sz, vx, vy, vz, damage * this.damageScale, c.def.id, '');
  }

  /** A bolt fired by a creature from (x, y, z) at a point (boss volleys). */
  fireBolt(c: Creature, x: number, y: number, z: number, tx: number, ty: number, tz: number, damage: number, spread = 0): Projectile {
    const dist = Math.hypot(tx - x, tz - z);
    const speed = 1.2;
    const t = Math.max(1, dist / speed);
    const vx = (tx - x) / t + this.random.spread() * spread;
    const vz = (tz - z) / t + this.random.spread() * spread;
    const vy = (ty - y) / t + 0.5 * PROJECTILE_GRAVITY * this.gravityScale * t;
    this.events.push({ id: c.id, event: 'attack' });
    return this.addProjectile('thorn', x, y, z, vx, vy, vz, damage * this.damageScale, c.def.id, '');
  }

  /** A player's arrow, from the eye along the look direction. */
  fireArrow(playerId: string, x: number, y: number, z: number, dirX: number, dirY: number, dirZ: number, power: number, damageScale = 1): Projectile {
    const speed = 0.6 + power * 2.2;
    return this.addProjectile('arrow', x + dirX * 0.4, y + dirY * 0.4, z + dirZ * 0.4, dirX * speed, dirY * speed, dirZ * speed, (1 + Math.round(power * power * 7)) * damageScale, '', playerId);
  }

  private addProjectile(kind: Projectile['kind'], x: number, y: number, z: number, vx: number, vy: number, vz: number, damage: number, fromCreature: string, fromPlayer: string): Projectile {
    const pr: Projectile = { id: this.nextProjectileId++, kind, x, y, z, vx, vy, vz, damage, age: 0, fromCreature, fromPlayer, stuck: false, biteAt: 0, biting: 0, fuse: 0 };
    this.projectiles.set(pr.id, pr);
    this.projectilesSpawned.push(pr.id);
    return pr;
  }

  private tickProjectiles(players: readonly CreaturePlayer[]): void {
    for (const pr of [...this.projectiles.values()]) {
      pr.age++;
      if (pr.kind === 'bobber') {
        this.tickBobber(pr, players);
        continue;
      }
      if (pr.kind === 'keg') {
        this.tickKeg(pr);
        continue;
      }
      if (pr.stuck) {
        if (pr.age > 200) this.removeProjectile(pr.id);
        continue;
      }
      if (pr.age > 400 || pr.y < this.world.dim.minY - 16 || !this.world.isLoaded(Math.floor(pr.x), Math.floor(pr.z))) {
        this.removeProjectile(pr.id);
        continue;
      }
      const len = Math.hypot(pr.vx, pr.vy, pr.vz);
      // Blocks: the first solid face along this tick's travel.
      const hit = len > 1e-6 ? raycastBlocks(this.world, this.content.blocks, pr.x, pr.y, pr.z, pr.vx / len, pr.vy / len, pr.vz / len, len) : null;
      const travel = hit ? hit.distance : len;
      // Bodies: players (from creatures) and creatures (from players), whichever is nearest first.
      let bestT = travel;
      let victim: { player?: CreaturePlayer; creature?: Creature } | null = null;
      for (const p of players) {
        if (p.dead || p.mode === 'spectate' || p.id === pr.fromPlayer || (pr.fromPlayer && !this.pvp)) continue;
        const t = segmentBox(pr, len, p.x, p.y, p.z, 0.6, 1.8);
        if (t < bestT) {
          bestT = t;
          victim = { player: p };
        }
      }
      if (pr.fromPlayer) {
        for (const c of this.all.values()) {
          const t = segmentBox(pr, len, c.x, c.y, c.z, c.def.width, c.def.height);
          if (t < bestT) {
            bestT = t;
            victim = { creature: c };
          }
        }
      }
      if (victim?.player) {
        this.onHitPlayer?.(victim.player.id, pr.damage, pr.fromPlayer || pr.fromCreature, pr.fromPlayer ? 'player_shot' : 'projectile', pr.x - pr.vx, pr.z - pr.vz);
        this.removeProjectile(pr.id);
        continue;
      }
      if (victim?.creature) {
        this.damage(victim.creature, pr.damage, { playerId: pr.fromPlayer, fromX: pr.x - pr.vx * 3, fromZ: pr.z - pr.vz * 3, knockback: 0.3 });
        this.removeProjectile(pr.id);
        continue;
      }
      if (hit) {
        // Stick in the block where it struck.
        const k = Math.max(0, hit.distance - 0.05) / (len || 1);
        pr.x += pr.vx * k;
        pr.y += pr.vy * k;
        pr.z += pr.vz * k;
        pr.vx = pr.vy = pr.vz = 0;
        pr.stuck = true;
        pr.age = 0;
        continue;
      }
      pr.x += pr.vx;
      pr.y += pr.vy;
      pr.z += pr.vz;
      pr.vy -= PROJECTILE_GRAVITY * this.gravityScale;
      pr.vx *= 0.99;
      pr.vy *= 0.99;
      pr.vz *= 0.99;
    }
  }

  /* ----------------------------------------- primed kegs ----------------------------------------- */

  /** A lit blast keg: a falling block-sized body with a fuse. */
  primeKeg(x: number, y: number, z: number, fuse: number): Projectile {
    const pr = this.addProjectile('keg', x + 0.5, y, z + 0.5, this.random.spread() * 0.02, 0.2, this.random.spread() * 0.02, 0, '', '');
    pr.fuse = fuse;
    return pr;
  }

  /** A keg's fuse ran out (the server makes the blast). */
  onExplode: ((x: number, y: number, z: number, power: number) => void) | null = null;

  private tickKeg(pr: Projectile): void {
    pr.vy -= 0.04;
    pr.vx *= 0.98;
    pr.vz *= 0.98;
    const box = AABB.fromFeet(pr.x, pr.y, pr.z, 0.98, 0.98);
    const r = moveWithCollisions(this.world, this.content.blocks, box, pr.vx, pr.vy, pr.vz, 0, false);
    pr.x += r.dx;
    pr.y += r.dy;
    pr.z += r.dz;
    if (r.collidedY) {
      pr.vy = 0;
      pr.vx *= 0.7;
      pr.vz *= 0.7;
    }
    if (--pr.fuse <= 0) {
      this.removeProjectile(pr.id);
      this.onExplode?.(pr.x, pr.y + 0.49, pr.z, KEG_POWER);
    }
  }

  /* ------------------------------------------- fishing ------------------------------------------- */

  /** The bobber a player has out, if any. */
  bobberOf(playerId: string): Projectile | null {
    for (const pr of this.projectiles.values()) if (pr.kind === 'bobber' && pr.fromPlayer === playerId) return pr;
    return null;
  }

  cast(playerId: string, x: number, y: number, z: number, dirX: number, dirY: number, dirZ: number): Projectile {
    return this.addProjectile('bobber', x + dirX * 0.5, y + dirY * 0.5, z + dirZ * 0.5, dirX * 0.7, dirY * 0.7 + 0.15, dirZ * 0.7, 0, '', playerId);
  }

  /**
   * Reels the line in. A bite in progress lands a catch from the fishing table, which flies to the
   * player. Returns the wear to apply to the pole (0 when nothing was out).
   */
  reel(playerId: string, toX: number, toY: number, toZ: number): { wear: number; caught: boolean } {
    const pr = this.bobberOf(playerId);
    if (!pr) return { wear: 0, caught: false };
    this.removeProjectile(pr.id);
    if (pr.biting > 0) {
      for (const stack of this.content.loot.roll('gameplay/fishing', { random: this.random })) {
        const dx = toX - pr.x, dy = toY - pr.y, dz = toZ - pr.z;
        this.items.spawn(stack, pr.x, pr.y + 0.3, pr.z, dx * 0.1, dy * 0.1 + Math.sqrt(Math.hypot(dx, dy, dz)) * 0.08, dz * 0.1, 0);
      }
      return { wear: 1, caught: true };
    }
    return { wear: pr.stuck ? 2 : 1, caught: false };
  }

  /** Bobber physics: flies, floats on water waiting for a bite, or snags on the ground. */
  private tickBobber(pr: Projectile, players: readonly CreaturePlayer[]): void {
    const owner = players.find((p) => p.id === pr.fromPlayer);
    if (!owner || owner.dead || Math.hypot(owner.x - pr.x, owner.y - pr.y, owner.z - pr.z) > 32 || !this.content.items.get(owner.heldItem() ?? '')?.tags.has('fishing_pole') || pr.age > 6000) {
      this.removeProjectile(pr.id);
      return;
    }
    const blocks = this.content.blocks;
    const cell = this.world.getState(Math.floor(pr.x), Math.floor(pr.y), Math.floor(pr.z));
    const inWater = blocks.fluid[cell] === 1 && !blocks.hasTag(cell, 'hot');
    if (inWater) {
      // Float at the surface of this water column.
      let top = Math.floor(pr.y);
      while (blocks.fluid[this.world.getState(Math.floor(pr.x), top + 1, Math.floor(pr.z))] === 1 && top < Math.floor(pr.y) + 8) top++;
      const surface = top + 0.85;
      pr.vy = (surface - pr.y) * 0.2;
      pr.vx *= 0.8;
      pr.vz *= 0.8;
      if (pr.biteAt === 0) pr.biteAt = this.tickCount + 120 + Math.floor(this.random.float() * 380);
      if (pr.biting > 0) {
        pr.biting--;
        if (pr.biting === 0) pr.biteAt = this.tickCount + 120 + Math.floor(this.random.float() * 380);
      } else if (this.tickCount >= pr.biteAt) pr.biting = BITE_TICKS;
    } else if (!pr.stuck) {
      const len = Math.hypot(pr.vx, pr.vy, pr.vz);
      const hit = len > 1e-6 ? raycastBlocks(this.world, blocks, pr.x, pr.y, pr.z, pr.vx / len, pr.vy / len, pr.vz / len, len) : null;
      if (hit) {
        const k = Math.max(0, hit.distance - 0.05) / (len || 1);
        pr.x += pr.vx * k;
        pr.y += pr.vy * k;
        pr.z += pr.vz * k;
        pr.vx = pr.vy = pr.vz = 0;
        pr.stuck = true;
        return;
      }
      pr.vy -= PROJECTILE_GRAVITY * 0.8 * this.gravityScale;
    }
    if (pr.stuck) return;
    pr.x += pr.vx;
    pr.y += pr.vy;
    pr.z += pr.vz;
    pr.vx *= 0.98;
    pr.vz *= 0.98;
  }

  removeProjectile(id: number): void {
    if (this.projectiles.delete(id)) this.projectilesRemoved.push(id);
  }

  /* ----------------------------------------- persistence ----------------------------------------- */

  private inChunk(c: Creature, cx: number, cz: number): boolean {
    return blockToChunk(Math.floor(c.x)) === cx && blockToChunk(Math.floor(c.z)) === cz;
  }

  snapshotChunk(cx: number, cz: number): EntityRecord[] {
    const out: EntityRecord[] = [];
    for (const c of this.all.values()) {
      if (!this.inChunk(c, cx, cz) || !c.persistent) continue;
      out.push({ type: 'lw:creature', version: CREATURE_RECORD_VERSION, x: c.x, y: c.y, z: c.z, data: { kind: c.def.id, health: c.health, yaw: c.yaw, age: c.age, growth: c.growth, owner: c.owner, breedCooldown: c.breedCooldown, ...(c.container ? { slots: c.container.slots.map((x) => x ?? null) } : {}), ...(c.villager ? { villager: { ...c.villager, sleeping: false } } : {}), ...(c.extra ? { extra: c.extra } : {}) } });
    }
    return out;
  }

  /** Removes the creatures in an unloading chunk; persistent ones are returned for saving. */
  captureChunk(cx: number, cz: number): EntityRecord[] {
    const out = this.snapshotChunk(cx, cz);
    for (const c of [...this.all.values()]) {
      if (!this.inChunk(c, cx, cz)) continue;
      this.all.delete(c.id);
      this.onRemoved?.(c);
    }
    return out;
  }

  restore(records: readonly EntityRecord[]): { restored: number; skipped: number } {
    let restored = 0;
    let skipped = 0;
    for (const r of records) {
      if (r.type !== 'lw:creature') continue;
      const kind = typeof r.data.kind === 'string' ? r.data.kind : '';
      if (r.version > CREATURE_RECORD_VERSION || !this.registry.get(kind) || ![r.x, r.y, r.z].every(Number.isFinite)) {
        skipped++;
        continue;
      }
      const c = this.spawn(kind, r.x, r.y, r.z, { persistent: true, yaw: typeof r.data.yaw === 'number' ? r.data.yaw : 0 });
      if (!c) {
        skipped++;
        continue;
      }
      if (typeof r.data.health === 'number' && r.data.health > 0) c.health = Math.min(c.def.health, r.data.health);
      if (typeof r.data.age === 'number' && r.data.age >= 0) c.age = r.data.age;
      if (typeof r.data.growth === 'number' && r.data.growth > 0) c.growth = Math.min(BABY_TICKS, Math.floor(r.data.growth));
      if (typeof r.data.owner === 'string' && /^[a-z0-9_-]{1,24}$/.test(r.data.owner)) c.owner = r.data.owner;
      if (typeof r.data.breedCooldown === 'number' && r.data.breedCooldown > 0) c.breedCooldown = Math.min(BREED_COOLDOWN, Math.floor(r.data.breedCooldown));
      if (c.villager) restoreVillager(c.villager, r.data);
      // Another system's state: a plain object, checked by its owner when it next looks.
      if (typeof r.data.extra === 'object' && r.data.extra !== null && !Array.isArray(r.data.extra)) c.extra = r.data.extra as Record<string, unknown>;
      if (c.container && Array.isArray(r.data.slots)) {
        const slots = r.data.slots as unknown[];
        for (let i = 0; i < c.container.size; i++) c.container.slots[i] = slots[i] == null ? null : this.content.items.sanitize(slots[i]);
      }
      restored++;
    }
    return { restored, skipped };
  }

  /* ----------------------------------------- replication ----------------------------------------- */

  replicate(players: readonly CreaturePlayer[]): void {
    for (const p of players) {
      let known = this.known.get(p.id);
      if (!known) this.known.set(p.id, (known = new Set()));
      const gone: number[] = [];
      const died: number[] = [];
      for (const r of this.removed) {
        if (known.delete(r.id)) (r.died ? died : gone).push(r.id);
      }
      const moves: number[] = [];
      for (const c of this.all.values()) {
        const visible = p.sent.has(chunkKey(blockToChunk(Math.floor(c.x)), blockToChunk(Math.floor(c.z))));
        if (!visible) {
          if (known.delete(c.id)) gone.push(c.id);
          continue;
        }
        if (!known.has(c.id)) {
          known.add(c.id);
          p.send({ t: 'creatureSpawn', id: c.id, kind: c.def.id, x: c.x, y: c.y, z: c.z, yaw: c.yaw, health: c.health, baby: c.growth > 0, tamed: c.owner !== '', ...(c.villager?.sleeping ? { sleeping: true } : {}) });
        } else if (Math.abs(c.x - c.sentX) > 0.003 || Math.abs(c.y - c.sentY) > 0.003 || Math.abs(c.z - c.sentZ) > 0.003 || Math.abs(c.yaw - c.sentYaw) > 0.01) {
          moves.push(c.id, c.x, c.y, c.z, c.yaw);
        }
      }
      for (const e of this.events) if (known.has(e.id)) p.send({ t: 'creatureEvent', id: e.id, event: e.event });
      // Projectiles are few and fast: every one in view, every tick.
      const shots: number[] = [];
      const kinds: string[] = [];
      for (const pr of this.projectiles.values()) {
        if (!p.sent.has(chunkKey(blockToChunk(Math.floor(pr.x)), blockToChunk(Math.floor(pr.z))))) continue;
        if (pr.stuck && pr.kind !== 'bobber' && pr.kind !== 'keg' && !this.projectilesSpawned.includes(pr.id) && pr.age > 1) continue;
        shots.push(pr.id, pr.x, pr.y, pr.z, pr.vx, pr.vy, pr.vz);
        kinds.push(pr.kind === 'bobber' && pr.biting > 0 ? 'bobber_bite' : pr.kind === 'keg' && pr.fuse % 16 < 8 ? 'keg_flash' : pr.kind);
      }
      if (shots.length > 0) p.send({ t: 'projectiles', data: Float64Array.from(shots), kinds });
      if (this.projectilesRemoved.length > 0) p.send({ t: 'projectileRemove', ids: [...this.projectilesRemoved] });
      if (moves.length > 0) p.send({ t: 'creatureMove', data: Float64Array.from(moves) });
      if (gone.length > 0) p.send({ t: 'creatureRemove', ids: gone, died: false });
      if (died.length > 0) p.send({ t: 'creatureRemove', ids: died, died: true });
    }
    for (const c of this.all.values()) {
      c.sentX = c.x;
      c.sentY = c.y;
      c.sentZ = c.z;
      c.sentYaw = c.yaw;
    }
    this.removed.length = 0;
    this.events.length = 0;
    this.projectilesRemoved.length = 0;
    this.projectilesSpawned.length = 0;
  }

  forgetPlayer(id: string): void {
    this.known.delete(id);
  }

  /** Drops spilled by a creature (kept for callers that want to drop extra items). */
  drop(c: Creature, stack: ItemStack): void {
    this.items.spawn(stack, c.x, c.y + c.def.height * 0.5, c.z, 0, 0.2, 0);
  }
}

/** Passive creatures allowed within 96 blocks of each player before more stop appearing. */
export const PASSIVE_CAP = 12;
/** Hostile creatures allowed within 128 blocks of each player. */
export const HOSTILE_CAP = 16;
/** Ticks for a baby to grow up (ten minutes), and how much smaller it is. */
export const BABY_TICKS = 12000;
/** How long a fish keeps the bait (the window to reel in). */
export const BITE_TICKS = 30;
/** Power of a blast keg's explosion. */
export const KEG_POWER = 4;
export const BABY_SCALE = 0.55;
/** Ticks a fed animal looks for a mate, and before it can breed again. */
export const LOVE_TICKS = 600;
export const BREED_COOLDOWN = 6000;
export const PROJECTILE_GRAVITY = 0.05;

/** Distance along a projectile's travel this tick to a body's box, or Infinity. */
const segmentBox = (pr: Projectile, len: number, x: number, y: number, z: number, w: number, h: number): number => {
  if (len < 1e-6) return Infinity;
  const o = [pr.x, pr.y, pr.z];
  const d = [pr.vx / len, pr.vy / len, pr.vz / len];
  const lo = [x - w / 2 - 0.1, y - 0.1, z - w / 2 - 0.1];
  const hi = [x + w / 2 + 0.1, y + h + 0.1, z + w / 2 + 0.1];
  let tmin = 0;
  let tmax = len;
  for (let a = 0; a < 3; a++) {
    if (Math.abs(d[a]!) < 1e-9) {
      if (o[a]! < lo[a]! || o[a]! > hi[a]!) return Infinity;
      continue;
    }
    let t1 = (lo[a]! - o[a]!) / d[a]!;
    let t2 = (hi[a]! - o[a]!) / d[a]!;
    if (t1 > t2) [t1, t2] = [t2, t1];
    tmin = Math.max(tmin, t1);
    tmax = Math.min(tmax, t2);
    if (tmin > tmax) return Infinity;
  }
  return tmin;
};
