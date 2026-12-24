/**
 * Server side of survival: runs every player's vitals each tick, watches movement for fall damage
 * and tiredness, handles eating, routes all damage through the pipeline, and handles death.
 *
 * What the client claims is never trusted for any of this: whether a player stands on ground, is
 * under water or has their head in a wall is worked out from the server's own world.
 */
import { runeProtection } from '../items/runes.ts';
import { isSpaceFree } from '../physics/collision.ts';
import { AABB } from '../core/math.ts';
import type { Random } from '../core/rng.ts';
import type { GameContent } from '../content/content.ts';
import { PLAYER_ARMOR_START, PLAYER_INVENTORY_SIZE, PLAYER_OFFHAND } from '../items/inventory.ts';
import { cloneStack } from '../items/items.ts';
import { applyWear } from '../items/mining.ts';
import { isMortal, type GameMode } from '../physics/player.ts';
import {
  DAMAGE_SOURCES,
  SURVIVAL,
  addExhaustion,
  applyDamage,
  canEat,
  eat,
  fallDamage,
  levelOf,
  newVitals,
  tickVitals,
  type DamageSource,
  type Difficulty,
  type Vitals,
} from '../survival/vitals.ts';
import type { World } from '../world/world.ts';
import { isEffectId, type EffectSet } from '../survival/effects.ts';
import type { Stats } from '../survival/stats.ts';
import type { ItemEntities } from './itemEntities.ts';
import type { ItemPlayer, ItemSystem } from './playerItems.ts';

/** What survival needs to know about (and change on) a player. */
export interface SurvivalPlayer extends ItemPlayer {
  readonly name: string;
  x: number;
  y: number;
  z: number;
  mode: GameMode;
  flying: boolean;
  vitals: Vitals;
  dead: boolean;
  /** Meal in progress: the hotbar slot, the item, and the tick it will be finished. */
  eating: { slot: number; item: string; done: number; total: number } | null;
  /** Use is still held: after a meal, the next bite of the same stack starts straight away. */
  keepEating?: boolean;
  /** Last vitals sent, to send only changes. */
  vitalsStamp: string;
  readonly effects: EffectSet;
  effectsStamp: string;
  readonly stats: Stats;
  /** Bed the player respawns at, or null for the world spawn. */
  spawnPoint: { x: number; y: number; z: number } | null;
  /** In bed (the head cell) since the given tick, or null. */
  sleeping: { x: number; y: number; z: number; since: number } | null;
  readonly crouching: boolean;
}

export interface SurvivalHooks {
  /** A player died (for the death notice to others). */
  onDeath(p: SurvivalPlayer, cause: string, by?: string): void;
  /** Landed after a fall onto the block at x,y,z. */
  onLand?(p: SurvivalPlayer, x: number, y: number, z: number): void;
  /** A sound at the player (munching, the burp after a meal). */
  sound?(name: string, x: number, y: number, z: number): void;
}

export class SurvivalSystem {
  /** The dimension's gravity relative to the overworld (scales fall damage). */
  gravityScale = 1;
  private readonly content: GameContent;
  private readonly world: World;
  private readonly items: ItemSystem;
  private readonly entities: ItemEntities;
  private readonly random: Random;
  private readonly hooks: SurvivalHooks;
  difficulty: Difficulty;
  tickCount = 0;

  constructor(content: GameContent, world: World, items: ItemSystem, entities: ItemEntities, random: Random, difficulty: Difficulty, hooks: SurvivalHooks) {
    this.content = content;
    this.world = world;
    this.items = items;
    this.entities = entities;
    this.random = random;
    this.difficulty = difficulty;
    this.hooks = hooks;
  }

  private box(x: number, y: number, z: number, shrink = 0): AABB {
    const p = this.content.physics.player;
    return AABB.fromFeet(x, y, z, p.width - shrink * 2, p.height - shrink);
  }

  /** Standing on something solid (checked just below the feet). */
  isGrounded(x: number, y: number, z: number): boolean {
    return !isSpaceFree(this.world, this.content.blocks, this.box(x, y - 0.08, z, 0.02)) && isSpaceFree(this.world, this.content.blocks, this.box(x, y + 0.02, z, 0.02));
  }

  private fluidAt(x: number, y: number, z: number): boolean {
    return this.content.blocks.fluid[this.world.getState(Math.floor(x), Math.floor(y), Math.floor(z))] === 1;
  }

  private eyeY(p: SurvivalPlayer): number {
    return p.y + this.content.physics.player.eyeHeight;
  }

  private vulnerable(p: SurvivalPlayer): boolean {
    return isMortal(p.mode) && !p.dead;
  }

  /* ------------------------------------------- movement ------------------------------------------- */

  /** Called after a validated move. Tracks falls (landing hurts) and the cost of moving. */
  onMove(p: SurvivalPlayer, from: { x: number; y: number; z: number }, sprinting: boolean): void {
    if (p.dead) return;
    const v = p.vitals;
    const moved = Math.round(Math.hypot(p.x - from.x, p.z - from.z) * 100);
    if (p.flying) {
      if (moved > 0) p.stats.add('distance_flown', moved);
      v.fallFrom = null;
      return;
    }
    if (!isMortal(p.mode)) {
      if (moved > 0) p.stats.add('distance_walked', moved);
      v.fallFrom = null;
      return;
    }
    const inFluid = this.fluidAt(p.x, p.y + 0.1, p.z) || this.fluidAt(p.x, p.y + 0.9, p.z);
    const grounded = this.isGrounded(p.x, p.y, p.z);
    const wasGrounded = this.isGrounded(from.x, from.y, from.z);
    // Tiredness: sprinting and swimming cost food, jumps a little more.
    const dist = Math.hypot(p.x - from.x, p.z - from.z);
    if (inFluid) addExhaustion(v, dist * SURVIVAL.swimExhaustionPerBlock, this.difficulty);
    else if (sprinting) addExhaustion(v, dist * SURVIVAL.sprintExhaustionPerBlock, this.difficulty);
    if (wasGrounded && !grounded && p.y > from.y + 0.05 && !inFluid) {
      addExhaustion(v, sprinting ? SURVIVAL.sprintJumpExhaustion : SURVIVAL.jumpExhaustion, this.difficulty);
      p.stats.add('jumps');
    }
    if (moved > 0) p.stats.add(inFluid ? 'distance_swum' : sprinting ? 'distance_sprinted' : 'distance_walked', moved);

    if (inFluid) {
      // Water breaks any fall.
      v.fallFrom = null;
    } else if (!grounded) {
      v.fallFrom = Math.max(v.fallFrom ?? p.y, p.y, from.y);
    } else if (v.fallFrom !== null) {
      // A fall hurts by the speed it ends at, so lighter gravity softens it.
      const amount = fallDamage(p.y + (v.fallFrom - p.y) * this.gravityScale * p.effects.attributes.value('gravity'), p.y);
      p.stats.add('distance_fallen', Math.round(Math.max(0, v.fallFrom - p.y) * 100));
      // Landing hard on farmland tramples it.
      if (v.fallFrom - p.y > 0.9) this.hooks.onLand?.(p, Math.floor(p.x), Math.floor(p.y - 0.05), Math.floor(p.z));
      v.fallFrom = null;
      if (amount > 0) this.damage(p, amount, 'fall');
    }
  }

  /** Forget any fall in progress (teleports, respawns, mode changes). */
  resetFall(p: SurvivalPlayer): void {
    p.vitals.fallFrom = null;
  }

  /** Tiredness from breaking a block. */
  onDig(p: SurvivalPlayer): void {
    if (isMortal(p.mode)) addExhaustion(p.vitals, SURVIVAL.digExhaustion, this.difficulty);
  }

  /** Whether the player may sprint (also enforced by the client, which knows its food level). */
  canSprint(p: SurvivalPlayer): boolean {
    return !isMortal(p.mode) || p.vitals.food > SURVIVAL.sprintMinFood;
  }

  /* -------------------------------------------- damage -------------------------------------------- */

  /** The one entry point for hurting a player. Returns the health actually removed. */
  damage(p: SurvivalPlayer, amount: number, source: DamageSource, by?: string): number {
    if (p.dead) return 0;
    const armor = this.items.armorOf(p);
    // Runes guard against whatever armor does, and featherstep against falls.
    if (!DAMAGE_SOURCES[source].bypassArmor || source === 'fall') amount *= runeProtection(p.items.inventory.slots.slice(PLAYER_ARMOR_START, PLAYER_ARMOR_START + 4), source === 'fall');
    const r = applyDamage(p.vitals, amount, source, { vulnerable: this.vulnerable(p), difficulty: this.difficulty, armor, damageTaken: p.effects.attributes.value('damage_taken') });
    if (r.dealt > 0) p.stats.add('damage_taken', Math.round(r.dealt * 10));
    if (r.armorWear > 0) this.wearArmor(p, r.armorWear);
    if (r.dealt > 0 || r.died) p.send({ t: 'hurt', source, amount: r.dealt });
    if (r.died) this.die(p, source, by);
    return r.dealt;
  }

  private wearArmor(p: SurvivalPlayer, amount: number): void {
    const inv = p.items.inventory;
    let changed = false;
    for (let i = PLAYER_ARMOR_START; i < PLAYER_ARMOR_START + 4; i++) {
      const s = inv.slots[i];
      if (!s) continue;
      inv.slots[i] = applyWear(this.content.items, s, amount);
      changed = true;
    }
    if (changed) inv.markChanged();
  }

  /** Death: everything carried spills where the player fell, experience is lost. */
  private die(p: SurvivalPlayer, source: DamageSource, by?: string): void {
    p.dead = true;
    p.eating = null;
    p.sleeping = null;
    p.effects.clear();
    p.stats.add('deaths');
    p.vitals.fallFrom = null;
    this.items.closeAll(p);
    const inv = p.items.inventory;
    for (let i = 0; i < PLAYER_INVENTORY_SIZE; i++) {
      const s = inv.slots[i];
      if (!s) continue;
      inv.slots[i] = null;
      const a = this.random.float() * Math.PI * 2;
      const speed = this.random.float() * 0.2;
      this.entities.spawn(cloneStack(s), p.x, p.y + 0.6, p.z, Math.cos(a) * speed, 0.2, Math.sin(a) * speed, 40);
    }
    inv.markChanged();
    const level = levelOf(p.items.xp).level;
    p.items.xp = 0;
    const cause = DAMAGE_SOURCES[source].death;
    p.stats.addFor('killed_by', cause);
    p.send({ t: 'death', cause, level, ...(by ? { by } : {}) });
    this.hooks.onDeath(p, cause, by);
  }

  /** Back to life with fresh vitals. The caller moves the player to their spawn point. */
  respawn(p: SurvivalPlayer): boolean {
    if (!p.dead) return false;
    p.dead = false;
    p.vitals = newVitals();
    p.vitalsStamp = '';
    p.effects.clear();
    return true;
  }

  /* -------------------------------------------- eating -------------------------------------------- */

  startEating(p: SurvivalPlayer): boolean {
    if (p.dead || p.mode === 'spectate') return false;
    const held = p.items.held();
    const food = held ? this.content.items.get(held.item)?.food : null;
    if (!held || !food) return false;
    // In creative there is no hunger, so nothing to eat for.
    if (!isMortal(p.mode) || !canEat(p.vitals, food)) return false;
    const total = food.eatTicks ?? 32;
    p.eating = { slot: p.items.hand, item: held.item, done: this.tickCount + total, total };
    p.keepEating = true;
    return true;
  }

  stopEating(p: SurvivalPlayer): void {
    p.eating = null;
    p.keepEating = false;
  }

  private finishEating(p: SurvivalPlayer): void {
    const meal = p.eating!;
    p.eating = null;
    const held = p.items.held();
    // The stack may have vanished.
    if (!held || held.item !== meal.item) return;
    const food = this.content.items.get(held.item)?.food;
    if (!food) return;
    eat(p.vitals, food);
    for (const e of food.effects ?? []) if (isEffectId(e.id)) p.effects.apply(e.id, e.level, e.seconds * 20);
    this.hooks.sound?.('burp', p.x, p.y + 1.5, p.z);
    const brew = this.content.items.get(held.item)!.tags.has('brew');
    p.stats.add(brew ? 'brews_drunk' : 'food_eaten');
    p.stats.addFor('eaten', held.item);
    this.items.setHeld(p, held.count > 1 ? { ...held, count: held.count - 1 } : null);
    if (brew) this.items.give(p, { item: 'lw:flask', count: 1 });
    // Still holding use with more in hand: keep eating, as long as there is room for it.
    if (p.keepEating && !this.startEating(p)) p.keepEating = false;
  }

  /* --------------------------------------------- tick --------------------------------------------- */

  tick(players: readonly SurvivalPlayer[]): void {
    this.tickCount++;
    for (const p of players) {
      p.stats.add('play_time');
      if (!p.dead) {
        for (const fired of p.effects.tick()) this.periodicEffect(p, fired.id, fired.level);
        // Switching to another item cancels the meal.
        if (p.eating && ((p.eating.slot !== PLAYER_OFFHAND && p.items.selected !== p.eating.slot) || p.items.inventory.slots[p.eating.slot]?.item !== p.eating.item)) p.eating = null;
        if (p.eating && this.tickCount >= p.eating.done) {
          p.items.usingOff = p.eating.slot === PLAYER_OFFHAND;
          this.finishEating(p);
          p.items.usingOff = false;
        }
        // Munching: after the first few ticks, a bite every 4 ticks.
        else if (p.eating) {
          const elapsed = p.eating.total - (p.eating.done - this.tickCount);
          if (elapsed > 7 && elapsed % 4 === 0) this.hooks.sound?.('eat', p.x, p.y + 1.5, p.z);
        }
        if (isMortal(p.mode)) {
          const eye = this.eyeY(p);
          const blocks = this.content.blocks;
          const eyeState = this.world.getState(Math.floor(p.x), Math.floor(eye), Math.floor(p.z));
          const hazard = tickVitals(p.vitals, {
            eyesInFluid: blocks.fluid[eyeState] === 1 && !blocks.hasTag(eyeState, 'hot'),
            eyesInSolid: blocks.fullCube[eyeState] === 1 && blocks.opaque[eyeState] === 1,
            inVoid: p.y < this.world.dim.minY - 16,
            difficulty: this.difficulty,
            waterBreathing: p.effects.has('water_breathing'),
            inMagma: this.inMagma(p),
            inFire: this.touchingFire(p),
            doused: this.doused(p),
            fireResistant: p.effects.has('fire_resistance'),
          });
          if (hazard) this.damage(p, hazard.amount, hazard.source);
        } else {
          // Creative and spectator players are always whole.
          const v = p.vitals;
          v.health = SURVIVAL.maxHealth;
          v.air = SURVIVAL.maxAir;
          v.burning = 0;
          v.fallFrom = null;
        }
      }
      this.sendVitals(p);
      this.sendEffects(p);
    }
  }

  /** Healing, poison and hunger effects, each time their interval comes round. */
  private periodicEffect(p: SurvivalPlayer, id: string, level: number): void {
    const v = p.vitals;
    if (!isMortal(p.mode)) return;
    if (id === 'regeneration' && v.health < SURVIVAL.maxHealth) v.health = Math.min(SURVIVAL.maxHealth, v.health + 1);
    else if (id === 'poison' && v.health > 1) this.damage(p, Math.min(1, v.health - 1), 'poison');
    else if (id === 'hunger') addExhaustion(v, 0.005 * level, this.difficulty);
  }

  /** Feet or body in a burning fluid, without fire protection. */
  private inMagma(p: SurvivalPlayer): boolean {
    if (p.effects.has('fire_resistance')) return false;
    const b = this.content.blocks;
    for (const dy of [0.1, 1]) if (b.hasTag(this.world.getState(Math.floor(p.x), Math.floor(p.y + dy), Math.floor(p.z)), 'hot')) return true;
    return false;
  }

  /** Rain on a column (set by the server, which knows the weather). */
  rainingAt: ((x: number, y: number, z: number) => boolean) | null = null;

  private touchingFire(p: SurvivalPlayer): boolean {
    const b = this.content.blocks;
    for (const dy of [0.1, 1]) {
      const s = this.world.getState(Math.floor(p.x), Math.floor(p.y + dy), Math.floor(p.z));
      if (b.hasTag(s, 'fire') || b.hasTag(s, 'hot')) return true;
    }
    return false;
  }

  private doused(p: SurvivalPlayer): boolean {
    const b = this.content.blocks;
    for (const dy of [0.1, 1]) {
      const s = this.world.getState(Math.floor(p.x), Math.floor(p.y + dy), Math.floor(p.z));
      if (b.fluid[s] === 1 && !b.hasTag(s, 'hot')) return true;
    }
    return this.rainingAt?.(Math.floor(p.x), Math.floor(p.y + 1.8), Math.floor(p.z)) ?? false;
  }

  /** Sends active effects and the attributes they change, when they change. */
  sendEffects(p: SurvivalPlayer): void {
    const list = p.effects.serialize();
    const stamp = list.map((e) => `${e.id}:${e.level}:${Math.ceil(e.ticks / 20)}`).join(',');
    if (stamp === p.effectsStamp) return;
    p.effectsStamp = stamp;
    p.send({ t: 'effects', effects: list, attributes: p.effects.attributes.snapshot() });
  }

  /** Sends the vitals if anything the HUD shows changed. */
  sendVitals(p: SurvivalPlayer): void {
    const v = p.vitals;
    const eatingLeft = p.eating ? Math.max(0, p.eating.done - this.tickCount) : 0;
    const stamp = `${Math.ceil(v.health * 2)}|${v.food}|${Math.round(v.saturation)}|${Math.ceil(v.air / 15)}|${p.items.xp}|${eatingLeft > 0 ? Math.ceil(eatingLeft / 4) : 0}|${v.burning > 0}`;
    if (stamp === p.vitalsStamp) return;
    p.vitalsStamp = stamp;
    p.send({ t: 'vitals', health: v.health, food: v.food, saturation: v.saturation, air: v.air, maxAir: SURVIVAL.maxAir, xp: p.items.xp, eating: eatingLeft, eatTotal: p.eating?.total ?? 0, burning: v.burning > 0 });
  }
}
