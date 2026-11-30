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
import { blockToChunk, chunkKey } from '../core/coords.ts';
import { AABB } from '../core/math.ts';
import type { Random } from '../core/rng.ts';
import type { GameContent } from '../content/content.ts';
import type { CreatureDef, CreatureRegistry } from '../entities/creatures.ts';
import { Pathfinder, type PathNode } from '../entities/pathfinding.ts';
import type { ItemStack } from '../items/items.ts';
import type { ServerMessage } from '../net/protocol.ts';
import { moveWithCollisions } from '../physics/collision.ts';
import type { EntityRecord } from '../world/chunk.ts';
import type { World } from '../world/world.ts';
import type { ItemEntities } from './itemEntities.ts';

export const CREATURE_RECORD_VERSION = 1;
/** Hard limit on simultaneous creatures in a world. */
export const MAX_CREATURES = 400;
const GRAVITY = 0.08;
const JUMP = 0.42;
const HURT_TICKS = 10;
const DESPAWN_DISTANCE = 128;

export type GoalName = 'panic' | 'attack' | 'tempt' | 'wander' | 'look' | 'idle';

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
  fallFrom: number | null;
  /** Saved creatures never despawn by distance (passives, named, tamed). */
  persistent: boolean;
  sentX: number;
  sentY: number;
  sentZ: number;
  sentYaw: number;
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
  private readonly events: { id: number; event: 'hurt' }[] = [];
  /** Players who may see each creature (known to their client). */
  private readonly known = new Map<string, Set<number>>();
  /** Experience earned by killing creatures, handed to the server to credit. */
  onKill: ((playerId: string, creature: Creature, xp: number) => void) | null = null;
  spawningEnabled = true;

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

  spawn(type: string, x: number, y: number, z: number, opts: { persistent?: boolean; yaw?: number } = {}): Creature | null {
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
      fallFrom: null,
      persistent: opts.persistent ?? def.category === 'passive',
      sentX: x,
      sentY: y,
      sentZ: z,
      sentYaw: 0,
    };
    this.all.set(c.id, c);
    return c;
  }

  remove(id: number, died = false): void {
    if (this.all.delete(id)) this.removed.push({ id, died });
  }

  /** The creature's collision box. */
  box(c: Creature): AABB {
    return AABB.fromFeet(c.x, c.y, c.z, c.def.width, c.def.height);
  }

  /* ------------------------------------------- damage ------------------------------------------- */

  /** Hurts a creature; returns the damage dealt (0 while it is immune). */
  damage(c: Creature, amount: number, by: DamageBy = {}): number {
    if (c.hurt > 0 || amount <= 0 || !this.all.has(c.id)) return 0;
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
    if (c.def.category === 'passive') c.panic = 100;
    else if (by.playerId) c.targetPlayer = by.playerId;
    if (c.health <= 0) this.die(c, by.playerId);
    return amount;
  }

  private die(c: Creature, killer?: string): void {
    for (const s of this.content.loot.roll(c.def.loot, { random: this.random })) {
      this.items.spawn(s, c.x, c.y + c.def.height * 0.5, c.z, this.random.spread() * 0.1, 0.2, this.random.spread() * 0.1);
    }
    if (killer) {
      const [lo, hi] = c.def.xp;
      this.onKill?.(killer, c, lo + Math.floor(this.random.float() * (hi - lo + 1)));
    }
    this.remove(c.id, true);
  }

  /* ------------------------------------------- physics ------------------------------------------- */

  private physics(c: Creature): void {
    const blocks = this.content.blocks;
    const feet = this.world.getState(Math.floor(c.x), Math.floor(c.y + 0.1), Math.floor(c.z));
    const mid = this.world.getState(Math.floor(c.x), Math.floor(c.y + c.def.height * 0.5), Math.floor(c.z));
    c.inWater = blocks.fluid[feet] === 1 || blocks.fluid[mid] === 1;
    if (c.inWater) {
      // Bob at the surface: pushed up while the middle of the body is under.
      c.vy += blocks.fluid[mid] === 1 ? 0.03 : -0.01;
      c.vy *= 0.8;
      c.vx *= 0.8;
      c.vz *= 0.8;
    } else {
      c.vy -= GRAVITY;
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
    c.path = this.pathfinder.find({ x: c.x, y: c.y + 0.01, z: c.z }, goal, { height: c.def.height, maxNodes: 500, maxDistance: 24 });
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

  private readonly priorities: GoalName[] = ['panic', 'tempt', 'wander', 'look'];

  private think(c: Creature, players: readonly CreaturePlayer[]): void {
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
    for (const c of [...this.all.values()]) {
      if (!this.world.isLoaded(Math.floor(c.x), Math.floor(c.z))) continue;
      c.age++;
      if (c.hurt > 0) c.hurt--;
      c.lastX = c.x;
      c.lastZ = c.z;
      this.think(c, players);
      this.steer(c);
      this.physics(c);
      // Hostiles far from every player are removed; passives stay.
      if (!c.persistent && this.tickCount % 20 === 0) {
        const near = players.some((p) => Math.hypot(p.x - c.x, p.z - c.z) < DESPAWN_DISTANCE);
        if (!near) this.remove(c.id);
      }
    }
    if (this.spawningEnabled && this.tickCount % 20 === 0) this.spawnNear(players, daylight);
  }

  /* ------------------------------------------ spawning ------------------------------------------ */

  /** Passive creatures appear in daylight on suitable ground near players, up to a cap per player. */
  private spawnNear(players: readonly CreaturePlayer[], daylight: boolean): void {
    const passives = [...this.registry.defs.values()].filter((d) => d.category === 'passive' && d.spawn);
    if (passives.length === 0 || !daylight) return;
    for (const p of players) {
      if (p.dead || p.mode === 'spectate') continue;
      let near = 0;
      for (const c of this.all.values()) if (c.def.category === 'passive' && Math.hypot(c.x - p.x, c.z - p.z) < 96) near++;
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

  /* ----------------------------------------- persistence ----------------------------------------- */

  private inChunk(c: Creature, cx: number, cz: number): boolean {
    return blockToChunk(Math.floor(c.x)) === cx && blockToChunk(Math.floor(c.z)) === cz;
  }

  snapshotChunk(cx: number, cz: number): EntityRecord[] {
    const out: EntityRecord[] = [];
    for (const c of this.all.values()) {
      if (!this.inChunk(c, cx, cz) || !c.persistent) continue;
      out.push({ type: 'lw:creature', version: CREATURE_RECORD_VERSION, x: c.x, y: c.y, z: c.z, data: { kind: c.def.id, health: c.health, yaw: c.yaw, age: c.age } });
    }
    return out;
  }

  /** Removes the creatures in an unloading chunk; persistent ones are returned for saving. */
  captureChunk(cx: number, cz: number): EntityRecord[] {
    const out = this.snapshotChunk(cx, cz);
    for (const c of [...this.all.values()]) if (this.inChunk(c, cx, cz)) this.all.delete(c.id);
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
          p.send({ t: 'creatureSpawn', id: c.id, kind: c.def.id, x: c.x, y: c.y, z: c.z, yaw: c.yaw, health: c.health });
        } else if (Math.abs(c.x - c.sentX) > 0.003 || Math.abs(c.y - c.sentY) > 0.003 || Math.abs(c.z - c.sentZ) > 0.003 || Math.abs(c.yaw - c.sentYaw) > 0.01) {
          moves.push(c.id, c.x, c.y, c.z, c.yaw);
        }
      }
      for (const e of this.events) if (known.has(e.id)) p.send({ t: 'creatureEvent', id: e.id, event: e.event });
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
