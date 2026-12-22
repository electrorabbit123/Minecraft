/**
 * Machines driven by signals: pistons (and sticky pistons) that push and pull blocks, and
 * dispensers and droppers that put out one item per pulse.
 *
 * Pistons push up to 12 blocks in a line. They cannot move unbreakable blocks, blocks with
 * storage (chests, furnaces, other machines), extended pistons or piston heads; plants, torches,
 * fluids and other things without a solid body are broken (and drop) instead of moved. Bodies in
 * the way are carried along a block. A sticky piston pulls the block in front of its head back
 * when it retracts.
 *
 * Dispensers use what they hold the way a player would where that makes sense (shoot arrows,
 * pour and fill buckets, prime kegs, fertilize, light fires, set carts on rails) and otherwise
 * throw it out; droppers always throw, or hand the item to a container in front of them.
 */
import type { BlockRegistry } from '../blocks/registry.ts';
import type { Random } from '../core/rng.ts';
import type { GameContent } from '../content/content.ts';
import { insertInto } from '../items/inventory.ts';
import type { ItemStack } from '../items/items.ts';
import type { World } from '../world/world.ts';
import { isMachine, type BlockEntities, type BlockEntity } from './blockEntities.ts';

export const PUSH_LIMIT = 12;

type V = readonly [number, number, number];
const VEC: Record<string, V> = { down: [0, -1, 0], up: [0, 1, 0], north: [0, 0, -1], south: [0, 0, 1], west: [-1, 0, 0], east: [1, 0, 0] };

export interface MachineHooks {
  setBlock(x: number, y: number, z: number, state: number): void;
  sound(name: string, x: number, y: number, z: number): void;
  /** Drops what a block gives when broken (a piston crushing a plant). */
  breakBlock(x: number, y: number, z: number, state: number): void;
  /** Moves every body (player, creature, dropped item) overlapping these cells one step along d. */
  shoveBodies(cells: readonly V[], d: V): void;
  /** Throws a stack out of a dispenser's front. */
  throwItem(stack: ItemStack, x: number, y: number, z: number, vx: number, vy: number, vz: number): void;
  shootArrow(x: number, y: number, z: number, dx: number, dy: number, dz: number): void;
  primeKeg(x: number, y: number, z: number): void;
  fertilize(x: number, y: number, z: number): boolean;
  ignite(x: number, y: number, z: number): boolean;
  placeCart(creature: string, x: number, y: number, z: number): boolean;
  /**
   * Blocks a piston just moved, for clients to slide into place: each ends at x,y,z having moved
   * by d; `hide` pieces stand in for the real block at their end cell while they slide.
   */
  animate?(pieces: { x: number; y: number; z: number; state: number; d: V; hide: boolean }[]): void;
}

export class Machines {
  private readonly world: World;
  private readonly content: GameContent;
  private readonly blocks: BlockRegistry;
  private readonly entities: BlockEntities;
  private readonly random: Random;
  private readonly hooks: MachineHooks;
  private readonly headState: number;

  constructor(world: World, content: GameContent, entities: BlockEntities, random: Random, hooks: MachineHooks) {
    this.world = world;
    this.content = content;
    this.blocks = content.blocks;
    this.entities = entities;
    this.random = random;
    this.hooks = hooks;
    this.headState = this.blocks.defs.has('lw:piston_head') ? this.blocks.stateOf('lw:piston_head') : -1;
  }

  /** Signal level reaching a machine changed (or was re-checked). */
  onPower(x: number, y: number, z: number, state: number, power: number): void {
    const b = this.blocks;
    const t = b.defOf(state).modelType;
    if (t === 'piston') {
      const extended = b.getProperty(state, 'extended') === 'true';
      if (power > 0 && !extended) this.extend(x, y, z, state);
      else if (power === 0 && extended) this.retract(x, y, z, state);
    } else if (t === 'facing6') {
      const triggered = b.getProperty(state, 'triggered') === 'true';
      if (power > 0 && !triggered) {
        this.hooks.setBlock(x, y, z, b.withProperty(state, 'triggered', 'true'));
        this.dispense(x, y, z, state);
      } else if (power === 0 && triggered) this.hooks.setBlock(x, y, z, b.withProperty(state, 'triggered', 'false'));
    }
  }

  /* ------------------------------------------- pistons ------------------------------------------- */

  /** Can a piston move this block? (Air and breakable things are handled separately.) */
  private movable(s: number): boolean {
    const b = this.blocks;
    const def = b.defOf(s);
    if (def.hardness < 0 || def.blockEntity || b.hasTag(s, 'immovable')) return false;
    if (def.modelType === 'piston_head') return false;
    if (def.modelType === 'piston' && b.getProperty(s, 'extended') === 'true') return false;
    // Two-cell blocks would tear in half.
    if (def.modelType === 'door' || def.modelType === 'bed') return false;
    return true;
  }

  /** Things a piston breaks rather than pushes: no solid body, or replaceable (fluids, tall grass). */
  private crushable(s: number): boolean {
    const b = this.blocks;
    return s !== b.airState && (b.replaceable[s] === 1 || b.collisionBoxes(s).length === 0) && b.defOf(s).modelType !== 'wire';
  }

  /** The line of blocks a push would move (nearest first), or null if it cannot push. */
  pushLine(x: number, y: number, z: number, d: V): V[] | null {
    const b = this.blocks;
    const line: V[] = [];
    let cx = x + d[0], cy = y + d[1], cz = z + d[2];
    for (;;) {
      if (!this.world.inYRange(cy) || !this.world.isLoaded(cx, cz)) return null;
      const s = this.world.getState(cx, cy, cz);
      if (s === b.airState || this.crushable(s)) return line;
      if (b.defOf(s).modelType === 'wire') return line.length === 0 ? line : null;
      if (!this.movable(s)) return null;
      line.push([cx, cy, cz]);
      if (line.length > PUSH_LIMIT) return null;
      cx += d[0];
      cy += d[1];
      cz += d[2];
    }
  }

  private extend(x: number, y: number, z: number, state: number): void {
    const b = this.blocks;
    const facing = b.getProperty(state, 'facing') ?? 'north';
    const d = VEC[facing]!;
    const line = this.pushLine(x, y, z, d);
    if (!line || this.headState < 0) return;
    // Whatever sits where the line ends is crushed (wire in front of the head is too).
    const endX = x + d[0] * (line.length + 1), endY = y + d[1] * (line.length + 1), endZ = z + d[2] * (line.length + 1);
    const end = this.world.getState(endX, endY, endZ);
    if (end !== b.airState) {
      this.hooks.setBlock(endX, endY, endZ, b.airState);
      if (b.fluid[end] !== 1) this.hooks.breakBlock(endX, endY, endZ, end);
    }
    // Move from the far end back, so nothing is overwritten.
    const moved: V[] = [];
    const pieces: { x: number; y: number; z: number; state: number; d: V; hide: boolean }[] = [];
    for (let i = line.length - 1; i >= 0; i--) {
      const [cx, cy, cz] = line[i]!;
      const s = this.world.getState(cx, cy, cz);
      this.hooks.setBlock(cx + d[0], cy + d[1], cz + d[2], s);
      moved.push([cx + d[0], cy + d[1], cz + d[2]]);
      pieces.push({ x: cx + d[0], y: cy + d[1], z: cz + d[2], state: s, d, hide: true });
    }
    const hx = x + d[0], hy = y + d[1], hz = z + d[2];
    const sticky = b.hasTag(state, 'sticky');
    const head = b.withProps(this.headState, { facing, sticky: String(sticky) });
    this.hooks.setBlock(hx, hy, hz, head);
    pieces.push({ x: hx, y: hy, z: hz, state: head, d, hide: true });
    this.hooks.animate?.(pieces);
    this.hooks.setBlock(x, y, z, b.withProperty(state, 'extended', 'true'));
    this.hooks.shoveBodies([[hx, hy, hz], ...moved], d);
    this.hooks.sound('piston', x + 0.5, y + 0.5, z + 0.5);
  }

  private retract(x: number, y: number, z: number, state: number): void {
    const b = this.blocks;
    const facing = b.getProperty(state, 'facing') ?? 'north';
    const d = VEC[facing]!;
    const hx = x + d[0], hy = y + d[1], hz = z + d[2];
    const head = this.world.getState(hx, hy, hz);
    // Retracted first, so removing the head below does not look like the head was broken.
    this.hooks.setBlock(x, y, z, b.withProperty(state, 'extended', 'false'));
    const back: V = [-d[0], -d[1], -d[2]];
    const pieces: { x: number; y: number; z: number; state: number; d: V; hide: boolean }[] = [];
    if (b.defOf(head).modelType === 'piston_head') {
      this.hooks.setBlock(hx, hy, hz, b.airState);
      // The head slides back into the base.
      pieces.push({ x, y, z, state: head, d: back, hide: false });
    }
    if (b.hasTag(state, 'sticky')) {
      const px = hx + d[0], py = hy + d[1], pz = hz + d[2];
      const pulled = this.world.getState(px, py, pz);
      if (this.world.inYRange(py) && pulled !== b.airState && !this.crushable(pulled) && this.movable(pulled) && b.defOf(pulled).modelType !== 'wire') {
        this.hooks.setBlock(px, py, pz, b.airState);
        this.hooks.setBlock(hx, hy, hz, pulled);
        this.hooks.shoveBodies([[hx, hy, hz]], back);
        pieces.push({ x: hx, y: hy, z: hz, state: pulled, d: back, hide: true });
      }
    }
    if (pieces.length > 0) this.hooks.animate?.(pieces);
    this.hooks.sound('piston', x + 0.5, y + 0.5, z + 0.5);
  }

  /**
   * Keeps pistons and heads whole: breaking a head retracts its piston; breaking an extended
   * piston removes its head.
   */
  onBlockChange(x: number, y: number, z: number, oldState: number, newState: number): void {
    const b = this.blocks;
    const oldType = b.defOf(oldState).modelType;
    if (oldType === 'piston_head' && b.defOf(newState).modelType !== 'piston_head') {
      const d = VEC[b.getProperty(oldState, 'facing') ?? 'north']!;
      const bx = x - d[0], by = y - d[1], bz = z - d[2];
      const base = this.world.getState(bx, by, bz);
      if (b.defOf(base).modelType === 'piston' && b.getProperty(base, 'extended') === 'true' && b.getProperty(base, 'facing') === b.getProperty(oldState, 'facing')) {
        this.hooks.setBlock(bx, by, bz, b.withProperty(base, 'extended', 'false'));
      }
    }
    if (oldType === 'piston' && b.getProperty(oldState, 'extended') === 'true' && b.blockIndex[newState] !== b.blockIndex[oldState]) {
      const d = VEC[b.getProperty(oldState, 'facing') ?? 'north']!;
      const head = this.world.getState(x + d[0], y + d[1], z + d[2]);
      if (b.defOf(head).modelType === 'piston_head') this.hooks.setBlock(x + d[0], y + d[1], z + d[2], b.airState);
    }
  }

  /* ----------------------------------------- dispensers ----------------------------------------- */

  private dispense(x: number, y: number, z: number, state: number): void {
    const b = this.blocks;
    const be = this.entities.ensureFor(x, y, z);
    if (!be) return;
    const full = be.container.slots.map((s, i) => (s ? i : -1)).filter((i) => i >= 0);
    if (full.length === 0) {
      this.hooks.sound('click', x + 0.5, y + 0.5, z + 0.5);
      return;
    }
    const slot = full[Math.floor(this.random.float() * full.length)]!;
    const stack = be.container.slots[slot]!;
    const facing = b.getProperty(state, 'facing') ?? 'north';
    const d = VEC[facing]!;
    const fx = x + d[0], fy = y + d[1], fz = z + d[2];
    const take = (replacement: ItemStack | null = null): void => {
      be.container.slots[slot] = stack.count > 1 ? { ...stack, count: stack.count - 1 } : replacement;
      if (stack.count > 1 && replacement) this.giveBack(be, replacement, fx, fy, fz, d);
      be.container.markChanged();
    };
    const one: ItemStack = { ...stack, count: 1 };
    const throwOne = (): void => {
      take();
      this.hooks.throwItem(one, fx + 0.5 - d[0] * 0.3, fy + 0.3, fz + 0.5 - d[2] * 0.3, d[0] * 0.25 + this.random.spread() * 0.03, d[1] * 0.25 + 0.08, d[2] * 0.25 + this.random.spread() * 0.03);
      this.hooks.sound('click', x + 0.5, y + 0.5, z + 0.5);
    };
    // Droppers: into a container in front, or out onto the ground.
    if (be.type === 'dropper') {
      const target = this.entities.get(fx, fy, fz);
      if (target && !isMachine(target)) {
        const draft = target.container.slots.slice();
        if (insertInto(this.content.items, draft, draft.map((_, i) => i), one) === 0) {
          take();
          target.container.slots.splice(0, draft.length, ...draft);
          target.container.markChanged();
        }
        return;
      }
      throwOne();
      return;
    }
    const def = this.content.items.get(stack.item);
    const front = this.world.getState(fx, fy, fz);
    if (def?.tags.has('arrow')) {
      take();
      this.hooks.shootArrow(fx + 0.5 - d[0] * 0.4, fy + 0.5, fz + 0.5 - d[2] * 0.4, d[0], d[1] + (d[1] === 0 ? 0.1 : 0), d[2]);
      return;
    }
    if (def?.places) {
      if (front !== b.airState && b.replaceable[front] !== 1) return throwOne();
      this.hooks.setBlock(fx, fy, fz, b.stateOf(def.places));
      take({ item: 'lw:bucket', count: 1 });
      return;
    }
    if (def?.tags.has('bucket') && b.fluid[front] === 1 && b.getProperty(front, 'level') === '0') {
      const filled = this.content.items.defs.values().find((i) => i.places === b.defOf(front).id);
      if (filled) {
        this.hooks.setBlock(fx, fy, fz, b.airState);
        take({ item: filled.id, count: 1 });
        return;
      }
    }
    if (def?.block && b.hasTag(b.stateOf(def.block), 'explosive')) {
      take();
      this.hooks.primeKeg(fx, fy, fz);
      return;
    }
    if (def?.tags.has('fertilizer') && (this.hooks.fertilize(fx, fy, fz) || this.hooks.fertilize(fx, fy - 1, fz))) {
      take();
      return;
    }
    if (def?.tags.has('igniter')) {
      if (this.hooks.ignite(fx, fy, fz)) this.hooks.sound('click', x + 0.5, y + 0.5, z + 0.5);
      return;
    }
    if (def?.tags.has('rail_vehicle') && def.spawns && this.hooks.placeCart(def.spawns, fx, fy, fz)) {
      take();
      return;
    }
    throwOne();
  }

  /** An empty bucket left over while more full ones remain: into a free slot, or out the front. */
  private giveBack(be: BlockEntity, stack: ItemStack, fx: number, fy: number, fz: number, d: V): void {
    const slots = be.container.slots;
    if (insertInto(this.content.items, slots, slots.map((_, i) => i), stack) > 0) this.hooks.throwItem(stack, fx + 0.5, fy + 0.3, fz + 0.5, d[0] * 0.2, 0.1, d[2] * 0.2);
  }
}
