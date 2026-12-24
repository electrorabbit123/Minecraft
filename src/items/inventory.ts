/**
 * Containers, windows and inventory transactions.
 *
 * A Container is a fixed array of slots (player inventory, chest, furnace...). A Window is what a
 * player has open: an ordered list of slot references into one or more containers, plus the
 * stack held on the cursor. Every change is an InventoryOp applied by `Window.apply`:
 *
 *   1. the op runs against a draft copy of every affected slot;
 *   2. invariants are checked: slot filters, stack limits, and conservation of every item
 *      (nothing appears or disappears except through an explicit craft or drop);
 *   3. only then is the draft committed. A failed op changes nothing.
 *
 * The server is the only place ops are applied for real; clients send ops and receive the result.
 */
import { canMerge, cloneStack, type ItemRegistry, type ItemStack } from './items.ts';
import { assignIngredients, maxFillTimes } from '../crafting/recipeFill.ts';

export type SlotRole = 'normal' | 'output' | 'armor' | 'fuel' | 'input' | 'offhand';
/** Armor slots in order: head, chest, legs, feet. */
export const ARMOR_TAGS = ['armor_head', 'armor_chest', 'armor_legs', 'armor_feet'] as const;

export class Container {
  readonly slots: (ItemStack | null)[];
  /** Incremented on every committed change; used for dirty tracking and resync. */
  version = 0;
  onChange: (() => void) | null = null;

  constructor(size: number) {
    this.slots = new Array<ItemStack | null>(size).fill(null);
  }

  get size(): number {
    return this.slots.length;
  }

  markChanged(): void {
    this.version++;
    this.onChange?.();
  }

  isEmpty(): boolean {
    return this.slots.every((s) => s === null);
  }

  /** Every non-empty stack (copies). */
  contents(): ItemStack[] {
    return this.slots.filter((s): s is ItemStack => s !== null).map(cloneStack);
  }
}

/* ------------------------------------------ player ------------------------------------------ */

export const PLAYER_HOTBAR = 9;
export const PLAYER_MAIN = 36;
export const PLAYER_ARMOR_START = 36;
export const PLAYER_OFFHAND = 40;
export const PLAYER_INVENTORY_SIZE = 41;

export const createPlayerInventory = (): Container => new Container(PLAYER_INVENTORY_SIZE);

/**
 * Adds a stack to a range of slots, merging into matching stacks first, then empty slots.
 * Mutates `slots`; returns how many items did not fit.
 */
export const insertInto = (items: ItemRegistry, slots: (ItemStack | null)[], indices: readonly number[], stack: ItemStack): number => {
  let left = stack.count;
  const max = items.maxStack(stack.item);
  for (const i of indices) {
    const s = slots[i];
    if (left === 0) break;
    if (s && canMerge(s, stack) && s.count < max) {
      const n = Math.min(left, max - s.count);
      slots[i] = { ...s, count: s.count + n };
      left -= n;
    }
  }
  for (const i of indices) {
    if (left === 0) break;
    if (slots[i] === null) {
      const n = Math.min(left, max);
      slots[i] = { ...cloneStack(stack), count: n };
      left -= n;
    }
  }
  return left;
};

/** Player pickup order: hotbar first, then main storage. Returns the count that did not fit. */
export const addToPlayer = (items: ItemRegistry, inv: Container, stack: ItemStack): number => {
  const order = Array.from({ length: PLAYER_MAIN }, (_, i) => i);
  const draft = inv.slots.slice();
  const left = insertInto(items, draft, order, stack);
  if (left !== stack.count) {
    for (let i = 0; i < draft.length; i++) inv.slots[i] = draft[i] ?? null;
    inv.markChanged();
  }
  return left;
};

/* ------------------------------------------ windows ------------------------------------------ */

export interface SlotRef {
  readonly container: Container;
  readonly index: number;
  readonly role: SlotRole;
  /** Shift-click moves items between groups (e.g. "player" <-> "container"). */
  readonly group: string;
  /** For armor slots: 0 head .. 3 feet. */
  readonly armor?: number;
}

/** Computes and consumes the result of an output slot (crafting, trading...). */
export interface OutputProvider {
  /** The result offered for the given slot contents, or null. Must be a pure function of `get`. */
  peek(get: (slot: number) => ItemStack | null): ItemStack | null;
  /**
   * Consumes inputs for one result inside the draft (`get`/`set` read and write window slots).
   * Returns the items consumed and any leftover items produced (e.g. an emptied container),
   * so the conservation check can account for them; or null if it cannot craft.
   */
  consume(get: (slot: number) => ItemStack | null, set: (slot: number, s: ItemStack | null) => void): { consumed: ItemStack[]; produced: ItemStack[] } | null;
}

export type InventoryOp =
  | { op: 'click'; slot: number; button: 0 | 1 }
  | { op: 'shift'; slot: number }
  | { op: 'swap'; slot: number; hotbar: number }
  | { op: 'drop'; slot: number; all: boolean }
  | { op: 'collect'; slot: number }
  | { op: 'dropCursor'; all: boolean }
  /** Drag the held stack over slots: split it evenly (left button) or one in each (right). */
  | { op: 'spread'; slots: readonly number[]; button: 0 | 1 }
  /**
   * Recipe book fill (server-built, never sent raw by clients): empties `targets` into `sources`,
   * then moves the chosen ingredients from `sources` into `targets`: one set, or as many as
   * possible with `all`.
   */
  | { op: 'fill'; targets: readonly number[]; sources: readonly number[]; plan: readonly (string | null)[]; all: boolean };

export interface OpResult {
  ok: boolean;
  /** Stacks thrown out of the window (the caller turns them into dropped-item entities). */
  dropped: ItemStack[];
  /** Results taken from an output slot, for statistics and advancements. */
  crafted: ItemStack[];
  reason?: string;
}

const tally = (into: Map<string, number>, s: ItemStack | null, sign: number): void => {
  if (!s) return;
  into.set(s.item, (into.get(s.item) ?? 0) + s.count * sign);
};

/**
 * How a held stack of `count` spreads over slots with `rooms` space left each (in drag order):
 * evenly with the left button (the remainder stays held), one apiece with the right. A drag over
 * more slots than there are items only uses the first `count` of them, as you cannot split
 * fewer items than that. Returns how many go into each slot.
 */
export const spreadPlan = (count: number, rooms: readonly number[], button: 0 | 1): number[] => {
  const out = rooms.map(() => 0);
  const used = rooms.map((r, i) => (r > 0 ? i : -1)).filter((i) => i >= 0).slice(0, count);
  if (used.length === 0) return out;
  const each = button === 0 ? Math.floor(count / used.length) : 1;
  for (const i of used) out[i] = Math.min(each, rooms[i]!);
  return out;
};

export class Window {
  readonly id: number;
  readonly slots: readonly SlotRef[];
  readonly items: ItemRegistry;
  cursor: ItemStack | null = null;
  /** Output slot index -> provider. */
  readonly outputs = new Map<number, OutputProvider>();
  /** Window-local slot filters beyond roles (e.g. furnace fuel/input rules). */
  accepts: ((slot: number, stack: ItemStack) => boolean) | null = null;

  constructor(id: number, items: ItemRegistry, slots: readonly SlotRef[]) {
    this.id = id;
    this.items = items;
    this.slots = slots;
  }

  get(slot: number): ItemStack | null {
    const ref = this.slots[slot];
    if (!ref) return null;
    if (ref.role === 'output') return this.outputs.get(slot)?.peek((i) => this.stored(i)) ?? null;
    return ref.container.slots[ref.index] ?? null;
  }

  /** Committed contents of a non-output slot. */
  private stored(slot: number): ItemStack | null {
    const ref = this.slots[slot];
    return ref && ref.role !== 'output' ? (ref.container.slots[ref.index] ?? null) : null;
  }

  /** Whether a stack may be placed into a slot by a player. */
  allows(slot: number, stack: ItemStack): boolean {
    const ref = this.slots[slot];
    if (!ref || ref.role === 'output') return false;
    const def = this.items.get(stack.item);
    if (!def) return false;
    if (ref.role === 'armor') return def.tags.has(ARMOR_TAGS[ref.armor ?? 0]!);
    if (ref.role === 'fuel') return def.fuel > 0;
    return this.accepts ? this.accepts(slot, stack) : true;
  }

  private slotLimit(slot: number, stack: ItemStack): number {
    const ref = this.slots[slot]!;
    return ref.role === 'armor' ? 1 : this.items.maxStack(stack.item);
  }

  /**
   * Applies one operation transactionally. Malformed ops (bad slot numbers, wrong button) are
   * rejected without effect; so is anything that would break an invariant.
   */
  apply(op: InventoryOp): OpResult {
    const fail = (reason: string): OpResult => ({ ok: false, dropped: [], crafted: [], reason });
    const n = this.slots.length;
    const validSlot = (s: unknown): s is number => typeof s === 'number' && Number.isInteger(s) && s >= 0 && s < n;
    if ('slot' in op && !validSlot(op.slot)) return fail('bad slot');
    if (op.op === 'fill' && (!Array.isArray(op.targets) || !Array.isArray(op.sources) || !Array.isArray(op.plan))) return fail('bad fill');

    // Draft: every slot value plus the cursor. Output slots are virtual.
    const draft: (ItemStack | null)[] = this.slots.map((_, i) => {
      const st = this.stored(i);
      return st ? cloneStack(st) : null;
    });
    let cursor = this.cursor ? cloneStack(this.cursor) : null;
    const dropped: ItemStack[] = [];
    const crafted: ItemStack[] = [];
    const consumedAll: ItemStack[] = [];
    const producedAll: ItemStack[] = [];
    const before = new Map<string, number>();
    for (const s of draft) tally(before, s, 1);
    tally(before, cursor, 1);

    const getD = (i: number): ItemStack | null => draft[i] ?? null;
    const setD = (i: number, s: ItemStack | null): void => {
      draft[i] = s && s.count > 0 ? s : null;
    };
    /** Takes one output result into the draft, if possible. */
    const takeOutput = (slot: number): ItemStack | null => {
      const provider = this.outputs.get(slot);
      if (!provider) return null;
      // Evaluated against the draft, so repeated crafting within one op sees its own consumption.
      const offer = provider.peek(getD);
      const used = offer ? provider.consume(getD, setD) : null;
      if (!offer || !used) return null;
      consumedAll.push(...used.consumed);
      producedAll.push(...used.produced, offer);
      crafted.push(cloneStack(offer));
      return cloneStack(offer);
    };

    switch (op.op) {
      case 'click': {
        if (op.button !== 0 && op.button !== 1) return fail('bad button');
        const ref = this.slots[op.slot]!;
        if (ref.role === 'output') {
          // Take a result onto the cursor (it must fit).
          const offer = this.outputs.get(op.slot)?.peek(getD);
          if (!offer) return fail('nothing to take');
          if (cursor && (!canMerge(cursor, offer) || cursor.count + offer.count > this.items.maxStack(offer.item))) return fail('cursor full');
          const got = takeOutput(op.slot);
          if (!got) return fail('cannot craft');
          cursor = cursor ? { ...cursor, count: cursor.count + got.count } : got;
          break;
        }
        const slotStack = getD(op.slot);
        if (!cursor && !slotStack) return fail('nothing to do');
        if (!cursor && slotStack) {
          // Pick up all (left) or the larger half (right).
          const take = op.button === 0 ? slotStack.count : Math.ceil(slotStack.count / 2);
          cursor = { ...cloneStack(slotStack), count: take };
          setD(op.slot, { ...slotStack, count: slotStack.count - take });
        } else if (cursor && !slotStack) {
          if (!this.allows(op.slot, cursor)) return fail('not allowed here');
          const put = Math.min(op.button === 0 ? cursor.count : 1, this.slotLimit(op.slot, cursor));
          setD(op.slot, { ...cloneStack(cursor), count: put });
          cursor = cursor.count - put > 0 ? { ...cursor, count: cursor.count - put } : null;
        } else if (cursor && slotStack) {
          if (canMerge(cursor, slotStack)) {
            const room = this.slotLimit(op.slot, slotStack) - slotStack.count;
            const put = Math.min(room, op.button === 0 ? cursor.count : 1);
            if (put <= 0) return fail('slot full');
            setD(op.slot, { ...slotStack, count: slotStack.count + put });
            cursor = cursor.count - put > 0 ? { ...cursor, count: cursor.count - put } : null;
          } else {
            if (!this.allows(op.slot, cursor) || cursor.count > this.slotLimit(op.slot, cursor)) return fail('cannot swap');
            setD(op.slot, cursor);
            cursor = slotStack;
          }
        }
        break;
      }
      case 'shift': {
        const ref = this.slots[op.slot]!;
        const targets = this.shiftTargets(op.slot);
        if (ref.role === 'output') {
          // Craft repeatedly while the results fit (bounded so a bad provider cannot loop forever).
          for (let i = 0; i < 64; i++) {
            const offer = this.outputs.get(op.slot)?.peek(getD);
            if (!offer) break;
            const probe = draft.slice();
            if (insertInto(this.items, probe, targets.filter((t) => this.allows(t, offer)), offer) > 0) break;
            const got = takeOutput(op.slot);
            if (!got) break;
            insertInto(this.items, draft, targets.filter((t) => this.allows(t, got)), got);
          }
          if (crafted.length === 0) return fail('nothing crafted');
          break;
        }
        const stack = getD(op.slot);
        if (!stack) return fail('empty slot');
        const allowed = targets.filter((t) => this.allows(t, stack));
        const limited = this.slots[allowed[0] ?? -1]?.role === 'armor' ? { ...stack, count: 1 } : stack;
        setD(op.slot, null);
        const left = insertInto(this.items, draft, allowed, limited) + (stack.count - limited.count);
        if (left === stack.count) return fail('no room');
        setD(op.slot, left > 0 ? { ...stack, count: left } : null);
        break;
      }
      case 'swap': {
        if (!Number.isInteger(op.hotbar) || op.hotbar < 0 || (op.hotbar >= PLAYER_HOTBAR && op.hotbar !== PLAYER_OFFHAND)) return fail('bad hotbar slot');
        const hb = this.slots.findIndex((r) => r.group === 'player' && r.container.size === 41 && r.index === op.hotbar);
        if (hb < 0 || hb === op.slot) return fail('no hotbar');
        const ref = this.slots[op.slot]!;
        if (ref.role === 'output') {
          const offer = this.outputs.get(op.slot)?.peek(getD);
          if (!offer || getD(hb)) return fail('hotbar slot occupied');
          const got = takeOutput(op.slot);
          if (!got) return fail('cannot craft');
          setD(hb, got);
          break;
        }
        const a = getD(op.slot);
        const b = getD(hb);
        if (!a && !b) return fail('nothing to swap');
        if ((b && !this.allows(op.slot, b)) || (a && !this.allows(hb, a))) return fail('not allowed');
        setD(op.slot, b);
        setD(hb, a);
        break;
      }
      case 'drop': {
        if (this.slots[op.slot]!.role === 'output') {
          const got = takeOutput(op.slot);
          if (!got) return fail('cannot craft');
          dropped.push(got);
          break;
        }
        const stack = getD(op.slot);
        if (!stack) return fail('empty slot');
        const n = op.all ? stack.count : 1;
        dropped.push({ ...cloneStack(stack), count: n });
        setD(op.slot, { ...stack, count: stack.count - n });
        break;
      }
      case 'dropCursor': {
        if (!cursor) return fail('nothing held');
        const n = op.all ? cursor.count : 1;
        dropped.push({ ...cloneStack(cursor), count: n });
        cursor = cursor.count - n > 0 ? { ...cursor, count: cursor.count - n } : null;
        break;
      }
      case 'spread': {
        if (!cursor) return fail('nothing held');
        if (op.button !== 0 && op.button !== 1) return fail('bad button');
        if (!Array.isArray(op.slots) || op.slots.length === 0 || op.slots.length > n || !op.slots.every(validSlot)) return fail('bad slots');
        const slots = [...new Set(op.slots)];
        const held = cursor;
        // Slots that cannot take the held item get nothing (as if the drag skipped them).
        const rooms = slots.map((i) => {
          const s = getD(i);
          if (this.slots[i]!.role === 'output' || !this.allows(i, held)) return 0;
          if (!s) return this.slotLimit(i, held);
          return canMerge(s, held) ? Math.max(0, this.slotLimit(i, s) - s.count) : 0;
        });
        const plan = spreadPlan(held.count, rooms, op.button);
        let given = 0;
        slots.forEach((i, k) => {
          const put = plan[k]!;
          if (put <= 0) return;
          const s = getD(i);
          setD(i, s ? { ...s, count: s.count + put } : { ...cloneStack(held), count: put });
          given += put;
        });
        if (given === 0) return fail('nowhere to put it');
        cursor = held.count - given > 0 ? { ...held, count: held.count - given } : null;
        break;
      }
      case 'collect': {
        // Double click: gather matching items from the window onto the cursor.
        if (!cursor) return fail('nothing held');
        const max = this.items.maxStack(cursor.item);
        for (let pass = 0; pass < 2 && cursor.count < max; pass++) {
          for (let i = 0; i < n && cursor.count < max; i++) {
            const s = getD(i);
            if (!s || this.slots[i]!.role === 'output' || !canMerge(s, cursor)) continue;
            // First pass skips full stacks so partial stacks are gathered first.
            if (pass === 0 && s.count === max) continue;
            const take = Math.min(s.count, max - cursor.count);
            cursor = { ...cursor, count: cursor.count + take };
            setD(i, { ...s, count: s.count - take });
          }
        }
        break;
      }
      case 'fill': {
        if (op.targets.length !== op.plan.length || !op.targets.every(validSlot) || !op.sources.every(validSlot)) return fail('bad fill');
        if (op.targets.some((i) => this.slots[i]!.role === 'output' || op.sources.includes(i))) return fail('bad fill');
        // Put back whatever is in the target slots first.
        for (const i of op.targets) {
          const s = getD(i);
          if (!s) continue;
          setD(i, null);
          if (insertInto(this.items, draft, op.sources.filter((k) => this.allows(k, s)), s) > 0) return fail('no room to clear the grid');
        }
        const available = op.sources.map((i) => getD(i));
        const times = op.all ? maxFillTimes(this.items, op.plan, available) : 1;
        const chosen = assignIngredients(this.items, op.plan, available, times);
        if (!chosen) return fail('missing ingredients');
        for (let k = 0; k < op.targets.length; k++) {
          const want = chosen[k];
          if (!want) continue;
          if (!this.allows(op.targets[k]!, want)) return fail('ingredient not allowed there');
          // Take from storage before the hotbar (sources are given in that order).
          let need = want.count;
          for (const i of op.sources) {
            const s = getD(i);
            if (need === 0) break;
            if (!s || !canMerge(s, want)) continue;
            const n = Math.min(need, s.count);
            setD(i, { ...s, count: s.count - n });
            need -= n;
          }
          if (need > 0) return fail('missing ingredients');
          setD(op.targets[k]!, want);
        }
        break;
      }
      default:
        return fail('unknown op');
    }

    // ---- invariants ----
    for (let i = 0; i < n; i++) {
      const s = draft[i] ?? null;
      const ref = this.slots[i]!;
      if (ref.role === 'output') continue;
      if (s && (s.count < 1 || s.count > this.slotLimit(i, s))) return fail(`stack limit broken in slot ${i}`);
    }
    if (cursor && (cursor.count < 1 || cursor.count > this.items.maxStack(cursor.item))) return fail('cursor stack limit broken');
    const after = new Map<string, number>();
    for (const s of draft) tally(after, s, 1);
    tally(after, cursor, 1);
    for (const s of dropped) tally(after, s, 1);
    for (const s of consumedAll) tally(after, s, 1);
    for (const s of producedAll) tally(after, s, -1);
    for (const key of new Set([...before.keys(), ...after.keys()])) {
      if ((before.get(key) ?? 0) !== (after.get(key) ?? 0)) return fail(`item conservation broken for ${key}`);
    }

    // ---- commit ----
    const touched = new Set<Container>();
    for (let i = 0; i < n; i++) {
      const ref = this.slots[i]!;
      if (ref.role === 'output') continue;
      const current = ref.container.slots[ref.index] ?? null;
      const next = draft[i] ?? null;
      if (JSON.stringify(current) !== JSON.stringify(next)) {
        ref.container.slots[ref.index] = next;
        touched.add(ref.container);
      }
    }
    this.cursor = cursor;
    for (const c of touched) c.markChanged();
    return { ok: true, dropped, crafted };
  }

  /** Where shift-click sends a slot's contents. */
  private shiftTargets(slot: number): number[] {
    const from = this.slots[slot]!;
    const indices = this.slots.map((_, i) => i).filter((i) => i !== slot && this.slots[i]!.role !== 'output');
    const isHotbar = (r: SlotRef): boolean => r.group === 'player' && r.container.size === 41 && r.index < PLAYER_HOTBAR;
    const isPlayerMain = (r: SlotRef): boolean => r.group === 'player' && r.container.size === 41 && r.index < PLAYER_MAIN;
    const others = indices.filter((i) => this.slots[i]!.group !== from.group);
    if (from.group !== 'player') {
      // Into the player: hotbar first when coming from a result, otherwise storage then hotbar.
      const player = indices.filter((i) => isPlayerMain(this.slots[i]!));
      const hot = player.filter((i) => isHotbar(this.slots[i]!));
      const main = player.filter((i) => !isHotbar(this.slots[i]!));
      return from.role === 'output' ? [...hot.reverse(), ...main.reverse()] : [...main, ...hot];
    }
    // From the player: an open container first (fuel and input slots by suitability), then armor,
    // then between hotbar and storage.
    const container = others.filter((i) => this.slots[i]!.group !== 'crafting');
    if (container.length > 0) return container;
    const armor = indices.filter((i) => this.slots[i]!.role === 'armor');
    const stack = this.get(slot);
    const wearable = stack && armor.some((i) => this.allows(i, stack)) ? armor.filter((i) => this.allows(i, stack) && !this.get(i)) : [];
    if (wearable.length > 0) return wearable;
    const mains = indices.filter((i) => isPlayerMain(this.slots[i]!));
    return isHotbar(from) ? mains.filter((i) => !isHotbar(this.slots[i]!)) : mains.filter((i) => isHotbar(this.slots[i]!));
  }

  /** Plain snapshot for sending to the client. */
  snapshot(): { slots: (ItemStack | null)[]; cursor: ItemStack | null } {
    return { slots: this.slots.map((_, i) => (this.get(i) ? cloneStack(this.get(i)!) : null)), cursor: this.cursor ? cloneStack(this.cursor) : null };
  }

  /** Every item in the window that belongs to the player's temporary space (grid + cursor). */
  takeLoose(group: string): ItemStack[] {
    const out: ItemStack[] = [];
    for (const ref of this.slots) {
      if (ref.group !== group || ref.role === 'output') continue;
      const s = ref.container.slots[ref.index];
      if (s) {
        out.push(s);
        ref.container.slots[ref.index] = null;
        ref.container.markChanged();
      }
    }
    if (this.cursor) out.push(this.cursor);
    this.cursor = null;
    return out;
  }
}
