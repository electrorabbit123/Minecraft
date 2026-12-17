/**
 * Boss encounters (one instance per dimension, like every world system).
 *
 * An encounter is an arena: a centre, pillars that carry the boss's focus crystals, and a status
 * (alive or defeated). Arenas live in the world metadata, so an encounter is known even while its
 * chunks are not loaded. The boss itself, its crystals and its minions are ordinary persistent
 * creatures; each carries `extra` state naming its arena (and, for the boss, its phase, attack
 * timer and the attack it is winding up), saved with its chunk. After a restart everything is
 * read back and checked: the phase is never lower than its health says, an attack in progress
 * resumes its warning, and crystals that were destroyed stay destroyed.
 *
 * Phases come from data (creatures.json, `boss`): each starts at a fraction of full health and
 * lists its attacks. Every attack is telegraphed: a sound and outlines on the ground where it
 * will land, a set time before it does.
 *   - volley: shard bolts at each player's position (marked by columns of light)
 *   - slam: the boss drops onto a player; everyone on the ground inside the ring is hurt and thrown
 *   - summon: minions join the fight (up to a cap)
 * A shielded phase raises crystals on the arena's pillars; while any stands, the boss takes no
 * damage. The health bar is sent to everyone near the arena.
 */
import type { BlockRegistry } from '../blocks/registry.ts';
import type { BossDef } from '../entities/creatures.ts';
import type { ServerMessage } from '../net/protocol.ts';
import type { World } from '../world/world.ts';
import type { Creature, CreaturePlayer, CreatureSystem } from './creatureSystem.ts';

export interface BossArena {
  id: string;
  dim: string;
  boss: string;
  status: 'alive' | 'defeated';
  x: number;
  y: number;
  z: number;
  /** Where each crystal stands (on top of its pillar) and whether it is still there. */
  pillars: { x: number; y: number; z: number; alive: boolean }[];
  /** Test arenas (from /boss) do not open the way home or count as the realm's boss. */
  test?: boolean;
}

/** The boss's own saved state (Creature.extra). */
interface BossState {
  arena: string;
  phase: number;
  timer: number;
  attacks: number;
  attack: { kind: 'volley' | 'slam' | 'summon'; left: number; targets: { x: number; y: number; z: number }[] } | null;
}

export interface BossPlayer extends CreaturePlayer {
  readonly onGround: boolean;
}

export interface BossHooks {
  setBlock(x: number, y: number, z: number, state: number): void;
  hitPlayer(id: string, damage: number, by: string, fromX: number, fromZ: number, throwUp: number): void;
  sound(name: string, x: number, y: number, z: number): void;
  notice(players: readonly BossPlayer[], key: string, params?: Record<string, string | number>): void;
  /** The realm's own boss fell (not a test arena). */
  defeated(arena: BossArena): void;
}

const PILLAR_HEIGHT = 9;
const PILLAR_OFFSET = 14;

export class BossSystem {
  private readonly creatures: CreatureSystem;
  private readonly world: World;
  private readonly blocks: BlockRegistry;
  private readonly hooks: BossHooks;
  /** All arenas of the world (shared metadata); this instance runs those of its dimension. */
  private readonly arenas: BossArena[];
  private readonly dim: string;
  /** Players currently shown each boss's bar (to hide it when they leave). */
  private readonly barShown = new Map<number, Set<string>>();
  private readonly shieldNoticeAt = new Map<string, number>();
  private tickCount = 0;

  constructor(creatures: CreatureSystem, world: World, blocks: BlockRegistry, dim: string, arenas: BossArena[], hooks: BossHooks) {
    this.creatures = creatures;
    this.world = world;
    this.blocks = blocks;
    this.dim = dim;
    this.arenas = arenas;
    this.hooks = hooks;
    creatures.damageFilter = (c, amount) => (c.def.boss && this.shielded(c) ? 0 : amount);
    creatures.onDied = (c, killer) => this.died(c, killer);
  }

  arenaById(id: string): BossArena | undefined {
    return this.arenas.find((a) => a.id === id && a.dim === this.dim);
  }

  /** This dimension's arenas. */
  get mine(): BossArena[] {
    return this.arenas.filter((a) => a.dim === this.dim);
  }

  private stateOf(c: Creature): BossState {
    const e = (c.extra ?? {}) as Partial<BossState>;
    const def = c.def.boss!;
    // Anything missing or out of range is repaired rather than trusted.
    const fromHealth = this.phaseForHealth(def, c.health / c.def.health);
    const phase = Math.max(fromHealth, Number.isInteger(e.phase) ? Math.min(def.phases.length - 1, Math.max(0, e.phase!)) : 0);
    const a = e.attack;
    const attack =
      a && ['volley', 'slam', 'summon'].includes(a.kind) && typeof a.left === 'number' && Array.isArray(a.targets)
        ? { kind: a.kind, left: Math.max(1, Math.min(200, Math.floor(a.left))), targets: a.targets.filter((t) => [t?.x, t?.y, t?.z].every(Number.isFinite)).slice(0, 8) }
        : null;
    const state: BossState = {
      arena: typeof e.arena === 'string' ? e.arena : '',
      phase,
      timer: typeof e.timer === 'number' && e.timer >= 0 ? Math.min(400, Math.floor(e.timer)) : def.phases[phase]!.interval,
      attacks: typeof e.attacks === 'number' && e.attacks >= 0 ? Math.floor(e.attacks) : 0,
      attack,
    };
    c.extra = state as unknown as Record<string, unknown>;
    return state;
  }

  phaseForHealth(def: BossDef, fraction: number): number {
    let p = 0;
    for (let i = 0; i < def.phases.length; i++) if (fraction <= def.phases[i]!.from + 1e-9) p = i;
    return p;
  }

  /** Whether a boss's shield is up: its phase is shielded and a crystal of its arena still stands. */
  shielded(c: Creature): boolean {
    const st = this.stateOf(c);
    const def = c.def.boss!;
    if (!def.phases[st.phase]?.shield) return false;
    const arena = this.arenaById(st.arena);
    if (arena) return arena.pillars.some((p) => p.alive);
    for (const o of this.creatures.all.values()) if (o.extra?.arena === st.arena && o.extra?.crystal !== undefined) return true;
    return false;
  }

  /* ----------------------------------------- the fight ----------------------------------------- */

  /** The boss's turn (called by the creature system instead of its ordinary goals). */
  think(c: Creature, players: readonly BossPlayer[]): void {
    const def = c.def.boss!;
    const st = this.stateOf(c);
    const arena = this.arenaById(st.arena);
    const cx = arena?.x ?? c.x, cy = arena?.y ?? c.y - 10, cz = arena?.z ?? c.z;
    const near = players.filter((p) => !p.dead && p.mode !== 'spectate' && Math.hypot(p.x - cx, p.z - cz) < def.arenaRadius);

    // Phase changes follow health, never back.
    const want = this.phaseForHealth(def, c.health / c.def.health);
    if (want > st.phase) this.enterPhase(c, st, want, arena, near);

    // Hover over the arena, drifting toward the nearest fighter (or over a slam's target).
    const target = st.attack?.kind === 'slam' ? st.attack.targets[0] : near[0];
    const gx = target ? target.x : cx;
    const gz = target ? target.z : cz;
    const hoverY = st.attack?.kind === 'slam' ? (st.attack.left <= 6 ? (target?.y ?? cy) + 0.5 : (target?.y ?? cy) + 7) : cy + 11 + Math.sin(c.age / 40) * 1.5;
    const dx = gx - c.x, dz = gz - c.z;
    const d = Math.hypot(dx, dz);
    const speed = st.attack?.kind === 'slam' ? 0.35 : c.def.speed;
    if (d > 1) {
      c.vx += ((dx / d) * Math.min(speed, d * 0.1) - c.vx) * 0.2;
      c.vz += ((dz / d) * Math.min(speed, d * 0.1) - c.vz) * 0.2;
    } else {
      c.vx *= 0.7;
      c.vz *= 0.7;
    }
    // Set the climb or dive wanted, plus what gravity will take off it this tick.
    c.vy = Math.max(-0.6, Math.min(0.3, (hoverY - c.y) * (st.attack?.kind === 'slam' && st.attack.left <= 6 ? 0.5 : 0.08))) + 0.08 * this.creatures.gravityScale;
    // Never wander off: back toward the centre beyond the arena.
    if (Math.hypot(c.x - cx, c.z - cz) > def.arenaRadius * 0.8) {
      c.vx += (cx - c.x) * 0.01;
      c.vz += (cz - c.z) * 0.01;
    }
    if (target) c.yaw = Math.atan2(target.x - c.x, -(target.z - c.z));

    if (st.attack) {
      st.attack.left--;
      if (st.attack.left <= 0) {
        this.strike(c, st, def, near, arena);
        st.attack = null;
        st.timer = def.phases[st.phase]!.interval;
      }
      return;
    }
    if (near.length === 0) return;
    if (--st.timer > 0) return;
    const attacks = def.phases[st.phase]!.attacks;
    const kind = attacks[st.attacks % attacks.length] as 'volley' | 'slam' | 'summon';
    st.attacks++;
    this.windUp(c, st, def, kind, near);
  }

  private enterPhase(c: Creature, st: BossState, phase: number, arena: BossArena | undefined, near: readonly BossPlayer[]): void {
    const def = c.def.boss!;
    st.phase = phase;
    st.attack = null;
    st.timer = 40;
    const p = def.phases[phase]!;
    this.hooks.sound('boss_roar', c.x, c.y, c.z);
    this.hooks.notice(near, `boss.phase.${p.id}`);
    if (p.shield && arena) this.raiseCrystals(c, arena);
  }

  /** Crystals on every pillar that still has one, unless they are already there. */
  private raiseCrystals(c: Creature, arena: BossArena): void {
    const def = c.def.boss!;
    arena.pillars.forEach((pl, i) => {
      if (!pl.alive) return;
      for (const o of this.creatures.all.values()) if (o.extra?.arena === arena.id && o.extra?.crystal === i) return;
      const cr = this.creatures.spawn(def.crystal, pl.x + 0.5, pl.y, pl.z + 0.5, { persistent: true });
      if (cr) cr.extra = { arena: arena.id, crystal: i };
    });
  }

  /** Starts an attack: who it is aimed at, a sound, and outlines where it will land. */
  private windUp(c: Creature, st: BossState, def: BossDef, kind: 'volley' | 'slam' | 'summon', near: readonly BossPlayer[]): void {
    const ground = (p: BossPlayer): { x: number; y: number; z: number } => ({ x: p.x, y: p.y, z: p.z });
    if (kind === 'volley') {
      const targets = near.slice(0, 4).map(ground);
      st.attack = { kind, left: def.volley.warn, targets };
      for (const t of targets) this.outline(near, [t.x - 0.5, t.y, t.z - 0.5, t.x + 0.5, t.y + 3, t.z + 0.5], def.volley.warn / 20);
    } else if (kind === 'slam') {
      const t = ground(near[0]!);
      st.attack = { kind, left: def.slam.warn, targets: [t] };
      const r = def.slam.radius;
      this.outline(near, [t.x - r, t.y, t.z - r, t.x + r, t.y + 0.1, t.z + r], def.slam.warn / 20);
    } else {
      st.attack = { kind, left: 20, targets: [] };
    }
    this.hooks.sound(kind === 'summon' ? 'boss_roar' : 'boss_charge', c.x, c.y, c.z);
  }

  private outline(players: readonly BossPlayer[], box: number[], seconds: number): void {
    for (const p of players) p.send({ t: 'outline', box, seconds } as ServerMessage);
  }

  private strike(c: Creature, st: BossState, def: BossDef, near: readonly BossPlayer[], arena: BossArena | undefined): void {
    const a = st.attack!;
    if (a.kind === 'volley') {
      for (const t of a.targets) for (let i = 0; i < def.volley.bolts; i++) this.creatures.fireBolt(c, c.x, c.y + c.def.height * 0.6, c.z, t.x, t.y + 1, t.z, def.volley.damage, 0.06);
    } else if (a.kind === 'slam') {
      const t = a.targets[0]!;
      this.hooks.sound('slam', t.x, t.y, t.z);
      for (const p of near) {
        if (Math.max(Math.abs(p.x - t.x), Math.abs(p.z - t.z)) > def.slam.radius || Math.abs(p.y - t.y) > 2.5 || !p.onGround) continue;
        this.hooks.hitPlayer(p.id, def.slam.damage, c.def.id, t.x, t.z, 0.6);
      }
    } else {
      const arenaId = st.arena;
      let current = 0;
      for (const o of this.creatures.all.values()) if (o.extra?.arena === arenaId && o.extra?.minion === true) current++;
      for (let i = 0; i < def.summon.count && current < def.summon.max; i++, current++) {
        const ang = (st.attacks * 1.7 + i * 2.1) % (Math.PI * 2);
        const m = this.creatures.spawn(def.summon.creature, c.x + Math.cos(ang) * 3, (arena ? arena.y + 2 : c.y), c.z + Math.sin(ang) * 3, { persistent: true });
        if (m) m.extra = { arena: arenaId, minion: true };
      }
    }
  }

  /** Something died: a crystal leaves its pillar for good; a boss's fall ends its encounter. */
  private died(c: Creature, killer: string | undefined): void {
    const arenaId = typeof c.extra?.arena === 'string' ? c.extra.arena : null;
    if (!arenaId) return;
    const arena = this.arenaById(arenaId);
    if (c.extra?.crystal !== undefined && arena) {
      const pl = arena.pillars[Number(c.extra.crystal)];
      if (pl) pl.alive = false;
      this.hooks.sound('shatter', c.x, c.y, c.z);
      return;
    }
    if (!c.def.boss) return;
    void killer;
    // The fight is over: minions and crystals go with it.
    for (const o of [...this.creatures.all.values()]) if (o !== c && o.extra?.arena === arenaId) this.creatures.remove(o.id);
    if (arena) {
      arena.status = 'defeated';
      for (const pl of arena.pillars) pl.alive = false;
      if (!arena.test) this.hooks.defeated(arena);
    }
  }

  /** Health bars for everyone near each boss (and hidden for those who left). Run every tick. */
  tick(players: readonly BossPlayer[]): void {
    this.tickCount++;
    if (this.tickCount % 5 !== 0) return;
    const bosses = [...this.creatures.all.values()].filter((c) => c.def.boss);
    for (const c of bosses) {
      const def = c.def.boss!;
      const st = this.stateOf(c);
      const shown = this.barShown.get(c.id) ?? new Set<string>();
      this.barShown.set(c.id, shown);
      const msg: ServerMessage = { t: 'bossBar', id: c.id, name: def.name, health: Math.max(0, c.health / c.def.health), phase: st.phase + 1, phases: def.phases.length, shielded: this.shielded(c), visible: true };
      for (const p of players) {
        const inRange = Math.hypot(p.x - c.x, p.z - c.z) < def.arenaRadius * 2;
        if (inRange) {
          p.send(msg);
          shown.add(p.id);
        } else if (shown.delete(p.id)) p.send({ ...msg, visible: false });
      }
    }
    // Bars of bosses that are gone (killed or unloaded).
    for (const [id, shown] of this.barShown) {
      if (bosses.some((b) => b.id === id)) continue;
      for (const p of players) if (shown.has(p.id)) p.send({ t: 'bossBar', id, name: '', health: 0, phase: 0, phases: 0, shielded: false, visible: false });
      this.barShown.delete(id);
    }
  }

  /** A boss tried to take damage while shielded: tell the attacker why (not too often). */
  explainShield(c: Creature, player: BossPlayer): void {
    if (!c.def.boss || !this.shielded(c)) return;
    const at = this.shieldNoticeAt.get(player.id) ?? -1e9;
    if (this.tickCount - at < 100) return;
    this.shieldNoticeAt.set(player.id, this.tickCount);
    this.hooks.notice([player], 'boss.shielded');
  }

  /* ------------------------------------------- arenas ------------------------------------------- */

  /**
   * Builds an arena around (x, y, z) (y is the floor) and records it. With `floor`, lays a platform
   * of that block first (the test arena); otherwise the ground is whatever is there. Four pillars
   * stand around the centre; crystals rise on them when the boss raises its shield.
   */
  buildArena(id: string, boss: string, x: number, y: number, z: number, opts: { floor?: number; pillar: number; test?: boolean }): BossArena {
    const air = this.blocks.airState;
    if (opts.floor !== undefined) {
      for (let dz = -20; dz <= 20; dz++) {
        for (let dx = -20; dx <= 20; dx++) {
          this.hooks.setBlock(x + dx, y - 1, z + dz, opts.floor);
          for (let dy = 0; dy < 24; dy++) if (this.world.getState(x + dx, y + dy, z + dz) !== air) this.hooks.setBlock(x + dx, y + dy, z + dz, air);
        }
      }
    }
    const pillars: BossArena['pillars'] = [];
    for (const [sx, sz] of [[1, 1], [-1, 1], [1, -1], [-1, -1]] as const) {
      const px = x + sx * PILLAR_OFFSET, pz = z + sz * PILLAR_OFFSET;
      // Down to solid ground (islands are not flat), then up.
      let base = y;
      for (let k = 0; k < 16 && this.blocks.solid[this.world.getState(px, base - 1, pz)] !== 1; k++) base--;
      for (let dy = 0; dy < PILLAR_HEIGHT + (y - base); dy++) for (let ox = 0; ox < 2; ox++) for (let oz = 0; oz < 2; oz++) this.hooks.setBlock(px + ox, base + dy, pz + oz, opts.pillar);
      pillars.push({ x: px, y: y + PILLAR_HEIGHT, z: pz, alive: true });
    }
    const old = this.arenas.findIndex((a) => a.id === id);
    const arena: BossArena = { id, dim: this.dim, boss, status: 'alive', x, y, z, pillars, ...(opts.test ? { test: true } : {}) };
    if (old >= 0) this.arenas.splice(old, 1, arena);
    else this.arenas.push(arena);
    return arena;
  }

  /**
   * Calls the arena's boss, at a phase (0-based): its health is set to where that phase begins
   * and the phase's crystals are raised. Removes any boss, crystals and minions already there.
   */
  spawnBoss(arena: BossArena, phase = 0): Creature | null {
    for (const o of [...this.creatures.all.values()]) if (o.extra?.arena === arena.id) this.creatures.remove(o.id);
    const c = this.creatures.spawn(arena.boss, arena.x + 0.5, arena.y + 10, arena.z + 0.5, { persistent: true });
    if (!c?.def.boss) return c;
    const def = c.def.boss;
    const p = Math.max(0, Math.min(def.phases.length - 1, phase));
    c.health = Math.max(1, Math.round(c.def.health * def.phases[p]!.from));
    arena.status = 'alive';
    for (const pl of arena.pillars) pl.alive = true;
    c.extra = { arena: arena.id, phase: p, timer: 60, attacks: 0, attack: null };
    if (def.phases[p]!.shield) this.raiseCrystals(c, arena);
    return c;
  }

  /** Removes every boss, crystal and minion in this dimension; returns how many. */
  clear(): number {
    let n = 0;
    for (const o of [...this.creatures.all.values()]) {
      if (o.def.boss || o.extra?.arena !== undefined) {
        this.creatures.remove(o.id);
        n++;
      }
    }
    return n;
  }
}
