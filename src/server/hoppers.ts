/**
 * Item transport: hoppers, filters and chutes.
 *
 *  - A hopper, every 8 ticks, passes one item out of its spout into the container it points at,
 *    then pulls one item from a container above it, or picks up items lying in its bowl. A signal
 *    locks it.
 *  - A filter is a hopper that only takes the kind of item in its first slot (that one stays as
 *    the pattern). Lines of filters sort a mixed stream.
 *  - A chute is a narrow pipe with one slot that passes items straight down every 2 ticks: fast
 *    vertical transport. It catches items that fall into it but never pulls from containers.
 *
 * Containers are anything with storage: chests, dispensers, droppers, hoppers, filters, chutes,
 * chest carts in the cell, and furnaces (items from above go to the input, from the side to the
 * fuel; a hopper under a furnace takes only from its output).
 */
import { isFurnace } from '../items/windows.ts';
import { MACHINES } from '../machines/processing.ts';
import { isBrewBase, isBrewIngredient } from '../machines/brewing.ts';
import type { GameContent } from '../content/content.ts';
import { insertInto } from '../items/inventory.ts';
import type { ItemStack } from '../items/items.ts';
import type { World } from '../world/world.ts';
import type { BlockEntities, BlockEntity } from './blockEntities.ts';
import type { Container } from '../items/inventory.ts';

export const HOPPER_COOLDOWN = 8;
export const CHUTE_COOLDOWN = 2;

type V = readonly [number, number, number];
const VEC: Record<string, V> = { down: [0, -1, 0], north: [0, 0, -1], south: [0, 0, 1], west: [-1, 0, 0], east: [1, 0, 0] };

export interface HopperHooks {
  /** Storage of a chest cart (or other creature with storage) in this cell, if any. */
  creatureStorage(x: number, y: number, z: number): Container | null;
  /** Dropped items whose position is inside this box: pick up some (returns what was taken). */
  takeItems(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number, take: (stack: ItemStack) => number): void;
  /** A chute at the bottom of a drop lets items fall out. */
  throwItem(stack: ItemStack, x: number, y: number, z: number): void;
}

/** One reachable store: its slots, which may be put into / taken from, and what it accepts. */
interface Store {
  container: Container;
  insertSlots: number[];
  /** Narrows insertSlots for one item (kettles). */
  slotsFor?: (s: ItemStack) => readonly number[];
  extractSlots: number[];
  accepts: (stack: ItemStack) => boolean;
}

export class Hoppers {
  private readonly world: World;
  private readonly content: GameContent;
  private readonly entities: BlockEntities;
  private readonly hooks: HopperHooks;
  /** Transfers last tick (for debug overlays). */
  moved = 0;

  constructor(world: World, content: GameContent, entities: BlockEntities, hooks: HopperHooks) {
    this.world = world;
    this.content = content;
    this.entities = entities;
    this.hooks = hooks;
  }

  /** The store at a cell as seen from `side` ('up' = from above, 'down' = from below, else sideways). */
  private storeAt(x: number, y: number, z: number, side: 'up' | 'down' | 'side'): Store | null {
    const be = this.entities.get(x, y, z) ?? (this.content.blocks.defOf(this.world.getState(x, y, z)).blockEntity ? this.entities.ensureFor(x, y, z) : null);
    if (be) return this.storeOf(be, side);
    const cart = this.hooks.creatureStorage(x, y, z);
    if (cart) {
      const all = cart.slots.map((_, i) => i);
      return { container: cart, insertSlots: all, extractSlots: all, accepts: () => true };
    }
    return null;
  }

  private storeOf(be: BlockEntity, side: 'up' | 'down' | 'side'): Store {
    const c = be.container;
    const all = c.slots.map((_, i) => i);
    if (isFurnace(be.type)) {
      const family = MACHINES[be.type]!.recipes;
      const recipes = this.content.recipes;
      const items = this.content.items;
      // From above: the input; from the side: fuel; from below (a hopper under it): the output only.
      if (side === 'up') return { container: c, insertSlots: [0], extractSlots: [2], accepts: (s) => recipes.processing(family, s) !== null };
      if (side === 'side') return { container: c, insertSlots: [1], extractSlots: [2], accepts: (s) => (items.get(s.item)?.fuel ?? 0) > 0 };
      return { container: c, insertSlots: [], extractSlots: [2], accepts: () => false };
    }
    if (be.type === 'kettle') {
      // Like a furnace, with flasks and ingredients both coming from above.
      if (side === 'up') return { container: c, insertSlots: [0, 3], slotsFor: (s) => (isBrewBase(s.item) ? [0] : [3]), extractSlots: [2], accepts: (s) => isBrewBase(s.item) || isBrewIngredient(s.item) };
      return { container: c, insertSlots: side === 'side' ? [1] : [], extractSlots: [2], accepts: (s) => (this.content.items.get(s.item)?.fuel ?? 0) > 0 };
    }
    if (be.type === 'filter') {
      const pattern = c.slots[0];
      return {
        container: c,
        insertSlots: all,
        // The pattern stack always keeps one item.
        extractSlots: all,
        accepts: (s) => !!pattern && pattern.item === s.item,
      };
    }
    return { container: c, insertSlots: all, extractSlots: all, accepts: () => true };
  }

  /** Moves one item from `from` to `to`; returns true if something moved. */
  private moveOne(from: Store, to: Store, filterPattern = false): boolean {
    const items = this.content.items;
    for (const i of from.extractSlots) {
      const s = from.container.slots[i];
      if (!s) continue;
      // A filter's pattern slot never empties.
      if (filterPattern && i === 0 && s.count <= 1) continue;
      const one: ItemStack = { ...s, count: 1 };
      if (!to.accepts(one)) continue;
      const draft = to.container.slots.slice();
      if (insertInto(items, draft, to.slotsFor?.(one) ?? to.insertSlots, one) !== 0) continue;
      from.container.slots[i] = s.count > 1 ? { ...s, count: s.count - 1 } : null;
      to.container.slots.splice(0, draft.length, ...draft);
      from.container.markChanged();
      to.container.markChanged();
      return true;
    }
    return false;
  }

  tick(): void {
    this.moved = 0;
    const b = this.content.blocks;
    for (const be of [...this.entities.all()]) {
      if (be.type !== 'hopper' && be.type !== 'filter' && be.type !== 'chute') continue;
      if (!this.world.isLoaded(be.x, be.z)) continue;
      if (be.cooldown > 0) {
        be.cooldown--;
        continue;
      }
      const state = this.world.getState(be.x, be.y, be.z);
      if (b.getProperty(state, 'enabled') === 'false') continue;
      const self = this.storeOf(be, 'side');
      const facing = be.type === 'chute' ? 'down' : (b.getProperty(state, 'facing') ?? 'down');
      const d = VEC[facing]!;
      let did = false;
      // Push out of the spout.
      const target = this.storeAt(be.x + d[0], be.y + d[1], be.z + d[2], facing === 'down' ? 'up' : 'side');
      if (target) did = this.moveOne(self, target, be.type === 'filter');
      else if (be.type === 'chute') {
        // An open bottom: items fall out.
        const below = this.world.getState(be.x, be.y - 1, be.z);
        if (b.solid[below] !== 1) {
          const i = be.container.slots.findIndex((s) => s !== null);
          if (i >= 0) {
            const s = be.container.slots[i]!;
            be.container.slots[i] = s.count > 1 ? { ...s, count: s.count - 1 } : null;
            be.container.markChanged();
            this.hooks.throwItem({ ...s, count: 1 }, be.x + 0.5, be.y - 0.3, be.z + 0.5);
            did = true;
          }
        }
      }
      // Pull from above (hoppers and filters), or catch what falls in.
      if (be.type !== 'chute') {
        const above = this.storeAt(be.x, be.y + 1, be.z, 'down');
        const into = this.storeOf(be, 'side');
        if (above) did = this.moveOne(above, into) || did;
      }
      if (b.opaque[this.world.getState(be.x, be.y + 1, be.z)] !== 1) {
        const into = this.storeOf(be, 'side');
        this.hooks.takeItems(be.x, be.y + 0.6, be.z, be.x + 1, be.y + 1.6, be.z + 1, (stack) => {
          if (!into.accepts(stack)) return 0;
          const draft = into.container.slots.slice();
          const left = insertInto(this.content.items, draft, into.insertSlots, stack);
          if (left === stack.count) return 0;
          into.container.slots.splice(0, draft.length, ...draft);
          into.container.markChanged();
          did = true;
          return stack.count - left;
        });
      }
      if (did) {
        this.moved++;
        be.cooldown = be.type === 'chute' ? CHUTE_COOLDOWN : HOPPER_COOLDOWN;
      }
    }
  }

  /** Signal reached a hopper: powered ones lock. */
  onPower(x: number, y: number, z: number, state: number, power: number, setBlock: (x: number, y: number, z: number, s: number) => void): void {
    const b = this.content.blocks;
    const enabled = power === 0;
    if ((b.getProperty(state, 'enabled') === 'true') !== enabled) setBlock(x, y, z, b.withProperty(state, 'enabled', String(enabled)));
  }
}
