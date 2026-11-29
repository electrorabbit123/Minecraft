/**
 * Server side of survival: runs every player's vitals each tick, watches movement for fall damage
 * and tiredness, handles eating, routes all damage through the pipeline, and handles death.
 *
 * What the client claims is never trusted for any of this: whether a player stands on ground, is
 * under water or has their head in a wall is worked out from the server's own world.
 */
import { isSpaceFree } from '../physics/collision.ts';
import { AABB } from '../core/math.ts';
import type { Random } from '../core/rng.ts';
import type { GameContent } from '../content/content.ts';
import { PLAYER_ARMOR_START, PLAYER_INVENTORY_SIZE } from '../items/inventory.ts';
import { cloneStack } from '../items/items.ts';
import { applyWear } from '../items/mining.ts';
import type { GameMode } from '../physics/player.ts';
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
  /** Last vitals sent, to send only changes. */
  vitalsStamp: string;
}

export interface SurvivalHooks {
  /** A player died (for the death notice to others). */
  onDeath(p: SurvivalPlayer, cause: string): void;
}

export class SurvivalSystem {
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
    return p.mode === 'survive' && !p.dead;
  }

  /* ------------------------------------------- movement ------------------------------------------- */

  /** Called after a validated move. Tracks falls (landing hurts) and the cost of moving. */
  onMove(p: SurvivalPlayer, from: { x: number; y: number; z: number }, sprinting: boolean): void {
    if (p.dead) return;
    const v = p.vitals;
    if (p.mode !== 'survive' || p.flying) {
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
    if (wasGrounded && !grounded && p.y > from.y + 0.05 && !inFluid) addExhaustion(v, sprinting ? SURVIVAL.sprintJumpExhaustion : SURVIVAL.jumpExhaustion, this.difficulty);

    if (inFluid) {
      // Water breaks any fall.
      v.fallFrom = null;
    } else if (!grounded) {
      v.fallFrom = Math.max(v.fallFrom ?? p.y, p.y, from.y);
    } else if (v.fallFrom !== null) {
      const amount = fallDamage(v.fallFrom, p.y);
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
    if (p.mode === 'survive') addExhaustion(p.vitals, SURVIVAL.digExhaustion, this.difficulty);
  }

  /** Whether the player may sprint (also enforced by the client, which knows its food level). */
  canSprint(p: SurvivalPlayer): boolean {
    return p.mode !== 'survive' || p.vitals.food > SURVIVAL.sprintMinFood;
  }

  /* -------------------------------------------- damage -------------------------------------------- */

  /** The one entry point for hurting a player. Returns the health actually removed. */
  damage(p: SurvivalPlayer, amount: number, source: DamageSource): number {
    if (p.dead) return 0;
    const armor = this.items.armorOf(p);
    const r = applyDamage(p.vitals, amount, source, { vulnerable: this.vulnerable(p), difficulty: this.difficulty, armor });
    if (r.armorWear > 0) this.wearArmor(p, r.armorWear);
    if (r.dealt > 0 || r.died) p.send({ t: 'hurt', source, amount: r.dealt });
    if (r.died) this.die(p, source);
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
  private die(p: SurvivalPlayer, source: DamageSource): void {
    p.dead = true;
    p.eating = null;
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
    p.send({ t: 'death', cause, level });
    this.hooks.onDeath(p, cause);
  }

  /** Back to life with fresh vitals. The caller moves the player to their spawn point. */
  respawn(p: SurvivalPlayer): boolean {
    if (!p.dead) return false;
    p.dead = false;
    p.vitals = newVitals();
    p.vitalsStamp = '';
    return true;
  }

  /* -------------------------------------------- eating -------------------------------------------- */

  startEating(p: SurvivalPlayer): boolean {
    if (p.dead || p.mode === 'spectate') return false;
    const held = p.items.held();
    const food = held ? this.content.items.get(held.item)?.food : null;
    if (!held || !food) return false;
    // In creative there is no hunger, so nothing to eat for.
    if (p.mode !== 'survive' || !canEat(p.vitals, food)) return false;
    const total = food.eatTicks ?? 32;
    p.eating = { slot: p.items.selected, item: held.item, done: this.tickCount + total, total };
    return true;
  }

  stopEating(p: SurvivalPlayer): void {
    p.eating = null;
  }

  private finishEating(p: SurvivalPlayer): void {
    const meal = p.eating!;
    p.eating = null;
    const held = p.items.held();
    // Switching items, or the stack vanishing, cancels the meal.
    if (p.items.selected !== meal.slot || !held || held.item !== meal.item) return;
    const food = this.content.items.get(held.item)?.food;
    if (!food) return;
    eat(p.vitals, food);
    this.items.setHeld(p, held.count > 1 ? { ...held, count: held.count - 1 } : null);
  }

  /* --------------------------------------------- tick --------------------------------------------- */

  tick(players: readonly SurvivalPlayer[]): void {
    this.tickCount++;
    for (const p of players) {
      if (!p.dead) {
        if (p.eating && (p.items.selected !== p.eating.slot || p.items.held()?.item !== p.eating.item)) p.eating = null;
        if (p.eating && this.tickCount >= p.eating.done) this.finishEating(p);
        if (p.mode === 'survive') {
          const eye = this.eyeY(p);
          const blocks = this.content.blocks;
          const eyeState = this.world.getState(Math.floor(p.x), Math.floor(eye), Math.floor(p.z));
          const hazard = tickVitals(p.vitals, {
            eyesInFluid: blocks.fluid[eyeState] === 1,
            eyesInSolid: blocks.fullCube[eyeState] === 1 && blocks.opaque[eyeState] === 1,
            inVoid: p.y < this.world.dim.minY - 16,
            difficulty: this.difficulty,
          });
          if (hazard) this.damage(p, hazard.amount, hazard.source);
        } else {
          // Creative and spectator players are always whole.
          const v = p.vitals;
          v.health = SURVIVAL.maxHealth;
          v.air = SURVIVAL.maxAir;
          v.fallFrom = null;
        }
      }
      this.sendVitals(p);
    }
  }

  /** Sends the vitals if anything the HUD shows changed. */
  sendVitals(p: SurvivalPlayer): void {
    const v = p.vitals;
    const eatingLeft = p.eating ? Math.max(0, p.eating.done - this.tickCount) : 0;
    const stamp = `${Math.ceil(v.health * 2)}|${v.food}|${Math.round(v.saturation)}|${Math.ceil(v.air / 15)}|${p.items.xp}|${eatingLeft > 0 ? Math.ceil(eatingLeft / 4) : 0}`;
    if (stamp === p.vitalsStamp) return;
    p.vitalsStamp = stamp;
    p.send({ t: 'vitals', health: v.health, food: v.food, saturation: v.saturation, air: v.air, maxAir: SURVIVAL.maxAir, xp: p.items.xp, eating: eatingLeft, eatTotal: p.eating?.total ?? 0 });
  }
}
