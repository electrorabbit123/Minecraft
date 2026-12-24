/**
 * Server-side item handling for players: inventories, open windows, throwing, pickup, and
 * replication of dropped-item entities to the clients that can see them.
 *
 * Every inventory change goes through Window.apply (transactional, conservation-checked) or
 * through addToPlayer (merge-then-fill). Clients never write inventory state; they send ops and
 * receive the resulting contents.
 */
import { RUNE_MATERIAL, runeOffers, type RuneOffer } from '../items/runes.ts';
import { levelOf, spendLevels } from '../survival/vitals.ts';
import { tradeWindow, type Trading } from './trading.ts';
import type { VillagerState } from './creatureSystem.ts';
import { blockToChunk, chunkKey, lookVector } from '../core/coords.ts';
import type { GameContent } from '../content/content.ts';
import { Container, PLAYER_ARMOR_START, PLAYER_HOTBAR, PLAYER_OFFHAND, addToPlayer, createPlayerInventory, type InventoryOp } from '../items/inventory.ts';
import { ARMOR_SLOTS, armorTotals, cloneStack, type ItemStack } from '../items/items.ts';
import { chestWindow, furnaceWindow, isFurnace, kettleWindow, playerWindow, runeWindow, workbenchWindow, type WindowLayout } from '../items/windows.ts';
import type { Window } from '../items/inventory.ts';
import { recipePlan } from '../crafting/recipeFill.ts';
import type { EntitySpawnMsg, ServerMessage, WindowOpMsg, WireStack } from '../net/protocol.ts';
import { isMachine, type BlockEntities, type BlockEntity } from './blockEntities.ts';
import type { ItemEntities } from './itemEntities.ts';

export const WINDOW_REACH = 8;

interface OpenWindow {
  window: Window;
  layout: WindowLayout;
  be: BlockEntity | null;
  /** Workbench position, for the distance check (live for things that move, like carts). */
  pos: { x: number; y: number; z: number } | null;
  dirty: boolean;
  /** Storage not owned by a block entity (a chest cart's), so it can be closed when that goes. */
  source?: Container;
  /** Trade windows: the villager, the chosen offer and the payment slots. */
  trade?: { villager: VillagerState; selected: number; payment: Container };
}

/** Item state owned by one connected player. */
export class PlayerItemState {
  readonly inventory: Container = createPlayerInventory();
  /** Personal crafting grids; emptied back into the inventory when their window closes. */
  readonly grid2 = new Container(4);
  readonly grid3 = new Container(9);
  selected = 0;
  /** While a message about the off hand is handled, that is the hand whose item is used. */
  usingOff = false;
  readonly windows = new Map<number, OpenWindow>();
  nextWindowId = 1;
  inventoryDirty = true;
  /** Dropped-item entity ids this client currently knows about. */
  readonly knownEntities = new Set<number>();
  /** Experience points collected (levels and spending arrive with progression). */
  xp = 0;

  constructor() {
    this.inventory.onChange = () => {
      this.inventoryDirty = true;
      for (const w of this.windows.values()) w.dirty = true;
    };
  }

  /** The slot of the hand in use. */
  get hand(): number {
    return this.usingOff ? PLAYER_OFFHAND : this.selected;
  }

  held(): ItemStack | null {
    return this.inventory.slots[this.hand] ?? null;
  }
}

/** What the item system needs to know about a player. */
export interface ItemPlayer {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number;
  readonly pitch: number;
  readonly items: PlayerItemState;
  readonly sent: ReadonlySet<number>;
  send(msg: ServerMessage): void;
}

const wire = (s: ItemStack | null): WireStack | null => (s ? cloneStack(s) : null);

export class ItemSystem {
  private readonly content: GameContent;
  private readonly entities: ItemEntities;
  private readonly blockEntities: BlockEntities;

  constructor(content: GameContent, entities: ItemEntities, blockEntities: BlockEntities) {
    this.content = content;
    this.entities = entities;
    this.blockEntities = blockEntities;
  }

  /** Gives items to a player; anything that does not fit is dropped at their feet. */
  give(p: ItemPlayer, stack: ItemStack): void {
    const left = addToPlayer(this.content.items, p.items.inventory, stack);
    if (left > 0) this.entities.spawn({ ...stack, count: left }, p.x, p.y + 0.5, p.z, 0, 0.1, 0, 0);
  }

  /** Throws a stack in the direction the player is looking. The thrower cannot catch it for 2 seconds. */
  throwStack(p: ItemPlayer, stack: ItemStack): void {
    const look = lookVector(p.yaw, p.pitch);
    this.entities.spawn(stack, p.x, p.y + 1.3, p.z, look.x * 0.3, look.y * 0.3 + 0.1, look.z * 0.3, 40, p.id);
  }

  dropHeld(p: ItemPlayer, all: boolean): void {
    const held = p.items.held();
    if (!held) return;
    const n = all ? held.count : 1;
    p.items.inventory.slots[p.items.hand] = held.count > n ? { ...held, count: held.count - n } : null;
    p.items.inventory.markChanged();
    this.throwStack(p, { ...cloneStack(held), count: n });
  }

  /** Swaps what the two hands hold. */
  swapHands(p: ItemPlayer): void {
    const { slots } = p.items.inventory;
    const main = slots[p.items.selected] ?? null;
    slots[p.items.selected] = slots[PLAYER_OFFHAND] ?? null;
    slots[PLAYER_OFFHAND] = main;
    p.items.inventory.markChanged();
  }

  /** Replaces the held stack (after use, wear or consumption). */
  setHeld(p: ItemPlayer, stack: ItemStack | null): void {
    p.items.inventory.slots[p.items.hand] = stack && stack.count > 0 ? stack : null;
    p.items.inventory.markChanged();
  }

  /**
   * Uses the held item on its own. Armor is put on: it swaps with the piece worn in its slot.
   * Returns whether anything happened.
   */
  useHeld(p: ItemPlayer): boolean {
    const held = p.items.held();
    const armor = held ? this.content.items.get(held.item)?.armor : null;
    if (!held || !armor) return false;
    const slot = PLAYER_ARMOR_START + ARMOR_SLOTS.indexOf(armor.slot);
    const inv = p.items.inventory;
    const worn = inv.slots[slot] ?? null;
    // Armor never stacks (maxStack 1, enforced by sanitize), so this is a plain swap.
    inv.slots[slot] = held;
    inv.slots[p.items.hand] = worn;
    inv.markChanged();
    return true;
  }

  /** Armor points and toughness of what the player is wearing. */
  armorOf(p: ItemPlayer): { defense: number; toughness: number } {
    return armorTotals(this.content.items, p.items.inventory.slots.slice(PLAYER_ARMOR_START, PLAYER_ARMOR_START + 4));
  }

  /* ------------------------------------------ windows ------------------------------------------ */

  private open(p: ItemPlayer, build: (id: number) => { window: Window; layout: WindowLayout }, be: BlockEntity | null, pos: { x: number; y: number; z: number } | null): void {
    // One window at a time: opening another closes the current one first.
    for (const id of [...p.items.windows.keys()]) this.close(p, id);
    const id = p.items.nextWindowId++;
    const built = build(id);
    p.items.windows.set(id, { window: built.window, layout: built.layout, be, pos, dirty: true });
    if (be?.type === 'chest') this.addViewer(be, p.id);
  }

  /* ------------------------------------- chest lid state ------------------------------------- */

  /** Players looking into each chest; a chest is drawn open while anyone is. */
  private readonly chestViewers = new Map<BlockEntity, Set<string>>();
  /** Called with the results a player took from a crafting output (for statistics). */
  onCrafted: ((p: ItemPlayer, stacks: readonly ItemStack[]) => void) | null = null;
  /** Called after a player moved items in or out of a block's storage (comparators read it). */
  onContainerEdited: ((be: BlockEntity) => void) | null = null;
  /** Called when a chest gets its first viewer (open) or loses its last (closed). */
  onChestOpenChanged: ((be: BlockEntity, open: boolean) => void) | null = null;

  private addViewer(be: BlockEntity, id: string): void {
    let set = this.chestViewers.get(be);
    if (!set) this.chestViewers.set(be, (set = new Set()));
    const was = set.size;
    set.add(id);
    if (was === 0) this.onChestOpenChanged?.(be, true);
  }

  private removeViewer(be: BlockEntity, id: string): void {
    const set = this.chestViewers.get(be);
    if (!set?.delete(id)) return;
    if (set.size === 0) {
      this.chestViewers.delete(be);
      this.onChestOpenChanged?.(be, false);
    }
  }

  /** Chests that are open right now (for players who start seeing their chunk). */
  openChests(): BlockEntity[] {
    return [...this.chestViewers.keys()];
  }

  openInventory(p: ItemPlayer): void {
    const { items, recipes } = this.content;
    this.open(p, (id) => playerWindow(id, items, recipes, p.items.inventory, p.items.grid2), null, null);
  }

  /** Opens the window for a block the player used. Returns false if the block has none. */
  openBlock(p: ItemPlayer, x: number, y: number, z: number, state: number): boolean {
    const def = this.content.blocks.defOf(state);
    const { items, recipes } = this.content;
    if (def.interaction === 'crafting') {
      this.open(p, (id) => workbenchWindow(id, items, recipes, p.items.inventory, p.items.grid3), null, { x, y, z });
      return true;
    }
    if (def.interaction === 'runes') {
      this.open(p, (id) => runeWindow(id, items, p.items.inventory), null, { x, y, z });
      return true;
    }
    if (!def.blockEntity) return false;
    const be = this.blockEntities.ensureFor(x, y, z);
    if (!be || be.type === 'sign' || be.type === 'banner') return false;
    if (be.type === 'chest') this.open(p, (id) => chestWindow(id, items, p.items.inventory, be.container), be, { x, y, z });
    else if (be.type === 'kettle') this.open(p, (id) => kettleWindow(id, items, p.items.inventory, be.container), be, { x, y, z });
    else if (isMachine(be)) {
      const kind = be.type;
      this.open(p, (id) => furnaceWindow(id, items, recipes, p.items.inventory, be.container, kind), be, { x, y, z });
    }
    else {
      const kind = be.type === 'filter' || be.type === 'chute' ? 'hopper' : be.type;
      this.open(p, (id) => chestWindow(id, items, p.items.inventory, be.container, kind), be, { x, y, z });
    }
    return true;
  }

  /**
   * Opens a chest window onto storage that is not a block (a chest cart). `where` is read on every
   * distance check, so it can follow something that moves.
   */
  openContainer(p: ItemPlayer, container: Container, where: { x: number; y: number; z: number }): void {
    const { items } = this.content;
    this.open(p, (id) => chestWindow(id, items, p.items.inventory, container), null, where);
    const w = [...p.items.windows.values()].at(-1);
    if (w) w.source = container;
  }

  /** Closes every window showing this storage (its cart was destroyed or unloaded). */
  closeContainer(players: readonly ItemPlayer[], container: Container): void {
    for (const p of players) for (const [id, w] of [...p.items.windows]) if (w.source === container) this.close(p, id);
  }

  /** Marks windows onto this storage as changed (something else moved items in or out). */
  containerChanged(players: readonly ItemPlayer[], container: Container): void {
    for (const p of players) for (const w of p.items.windows.values()) if (w.source === container) w.dirty = true;
  }

  /** Rune table offers for the item in the window, with whether the player can pay. */
  private runeOffersFor(p: ItemPlayer, window: Window): (RuneOffer & { affordable: boolean })[] {
    const level = levelOf(p.items.xp).level;
    const gold = p.items.inventory.slots.reduce((n, s) => n + (s?.item === RUNE_MATERIAL ? s.count : 0), 0);
    const slot = window.slots[0]!;
    return runeOffers(this.content.items, slot.container.slots[slot.index]).map((o) => ({ ...o, affordable: level >= o.levels && gold >= o.gold }));
  }

  /** Sets the chosen rune into the item on the table and takes its price. */
  setRune(p: ItemPlayer, windowId: number, index: number): boolean {
    const open = p.items.windows.get(windowId);
    if (open?.layout.kind !== 'runes') return false;
    const offer = this.runeOffersFor(p, open.window)[index];
    if (!offer?.affordable) return false;
    const inv = p.items.inventory;
    let due = offer.gold;
    for (let i = 0; i < inv.size && due > 0; i++) {
      const s = inv.slots[i];
      if (s?.item !== RUNE_MATERIAL) continue;
      const n = Math.min(s.count, due);
      inv.slots[i] = s.count > n ? { ...s, count: s.count - n } : null;
      due -= n;
    }
    p.items.xp = spendLevels(p.items.xp, offer.levels);
    const { container, index: at } = open.window.slots[0]!;
    const stack = container.slots[at]!;
    container.slots[at] = { ...stack, data: { ...stack.data, runes: { ...stack.data?.runes, [offer.id]: offer.level } } };
    container.markChanged();
    inv.markChanged();
    open.dirty = true;
    return true;
  }

  /** Trading (installed by the server). */
  trading: Trading | null = null;
  /** A trade was completed `times` times (to credit the villager and the player). */
  onTraded: ((p: ItemPlayer, villager: VillagerState, offerIndex: number, times: number) => void) | null = null;

  /** Opens a trade window with a villager (which must have offers). */
  openTrade(p: ItemPlayer, villager: VillagerState, where: { x: number; y: number; z: number }): void {
    const trading = this.trading;
    if (!trading) return;
    const session = { villager, selected: -1, payment: new Container(0) };
    const current = () => {
      const o = villager.offers[session.selected];
      const offer = o ? trading.offer(villager.profession, o.offer) : undefined;
      return offer ? { offer, soldOut: o!.uses >= offer.maxUses } : null;
    };
    const { items } = this.content;
    this.open(p, (id) => {
      const built = tradeWindow(id, items, p.items.inventory, current);
      session.payment = built.payment;
      return built;
    }, null, where);
    const w = [...p.items.windows.values()].at(-1);
    if (w) w.trade = session;
  }

  /**
   * Chooses an offer: whatever is in the payment slots goes back to the player, then as much of
   * the price as they carry (up to a stack) is moved in.
   */
  selectTrade(p: ItemPlayer, windowId: number, index: number): boolean {
    const open = p.items.windows.get(windowId);
    const t = open?.trade;
    if (!open || !t || !this.trading || index < 0 || index >= t.villager.offers.length) return false;
    t.selected = index;
    for (const s of open.window.takeLoose('crafting')) this.give(p, s);
    const offer = this.trading.offer(t.villager.profession, t.villager.offers[index]!.offer);
    if (offer) {
      const inv = p.items.inventory;
      const fill = (slot: number, item: string): void => {
        const max = this.content.items.maxStack(item);
        let have = 0;
        for (let i = 0; i < inv.size && have < max; i++) {
          const s = inv.slots[i];
          if (!s || s.item !== item || s.data) continue;
          const n = Math.min(s.count, max - have);
          inv.slots[i] = s.count > n ? { ...s, count: s.count - n } : null;
          have += n;
        }
        if (have > 0) t.payment.slots[slot] = { item, count: have };
      };
      fill(0, offer.buy.item);
      if (offer.buy2) fill(1, offer.buy2.item);
      inv.markChanged();
      t.payment.markChanged();
    }
    open.dirty = true;
    return true;
  }

  /** Applies one window op from the client. Unknown windows and failed ops change nothing. */
  applyOp(p: ItemPlayer, msg: WindowOpMsg): boolean {
    const open = p.items.windows.get(msg.window);
    if (!open) return false;
    const op: InventoryOp =
      msg.op === 'click'
        ? { op: 'click', slot: msg.slot, button: msg.button as 0 | 1 }
        : msg.op === 'swap'
          ? { op: 'swap', slot: msg.slot, hotbar: msg.hotbar }
          : msg.op === 'drop'
            ? { op: 'drop', slot: msg.slot, all: msg.all }
            : msg.op === 'dropCursor'
              ? { op: 'dropCursor', all: msg.all }
              : msg.op === 'spread'
                ? { op: 'spread', slots: msg.slots ?? [], button: msg.button as 0 | 1 }
                : { op: msg.op, slot: msg.slot };
    const outputBefore = isMachine(open.be) ? (open.be.container.slots[2]?.count ?? 0) : 0;
    const result = open.window.apply(op);
    open.dirty = true;
    if (!result.ok) return false;
    for (const s of result.dropped) this.throwStack(p, s);
    if (open.be) this.onContainerEdited?.(open.be);
    if (open.trade && result.crafted.length > 0) {
      this.onTraded?.(p, open.trade.villager, open.trade.selected, result.crafted.length);
      open.dirty = true;
    }
    if (result.crafted.length > 0) this.onCrafted?.(p, result.crafted);
    // Taking furnace output pays out the experience it banked.
    if (isMachine(open.be) && (open.be.container.slots[2]?.count ?? 0) < outputBefore) p.items.xp += this.blockEntities.takeXp(open.be);
    return true;
  }

  /**
   * Recipe book: fills the window's grid (or furnace input) with a recipe's ingredients from the
   * player's inventory, returning what was there first. One set, or as many as fit with `all`.
   * Recipes that cannot be made in this window are refused.
   */
  fillRecipe(p: ItemPlayer, windowId: number, recipeId: string, all: boolean): boolean {
    const open = p.items.windows.get(windowId);
    const recipe = this.content.recipes.get(recipeId);
    if (!open || !recipe) return false;
    const kind = open.layout.kind;
    if (kind !== 'player' && kind !== 'workbench' && !isFurnace(kind)) return false;
    const plan = recipePlan(recipe, kind);
    if (!plan) return false;
    const range = (name: string): number[] => {
      const r = open.layout.ranges[name];
      return r ? Array.from({ length: r[1] - r[0] }, (_, i) => r[0] + i) : [];
    };
    const targets = isFurnace(kind) ? range('input') : range('grid');
    const result = open.window.apply({ op: 'fill', targets, sources: [...range('storage'), ...range('hotbar')], plan, all });
    open.dirty = true;
    return result.ok;
  }

  /** Closes a window: crafting grid contents and the held cursor stack go back to the player. */
  close(p: ItemPlayer, windowId: number): void {
    const open = p.items.windows.get(windowId);
    if (!open) return;
    p.items.windows.delete(windowId);
    if (open.be?.type === 'chest') this.removeViewer(open.be, p.id);
    for (const s of open.window.takeLoose(open.layout.kind === 'runes' ? 'container' : 'crafting')) this.give(p, s);
    p.send({ t: 'windowClosed', window: windowId });
  }

  closeAll(p: ItemPlayer): void {
    for (const id of [...p.items.windows.keys()]) this.close(p, id);
  }

  /** Closes windows showing a block entity that no longer exists. */
  onBlockEntityRemoved(players: readonly ItemPlayer[], be: BlockEntity): void {
    for (const p of players) for (const [id, w] of [...p.items.windows]) if (w.be === be) this.close(p, id);
  }

  onBlockEntityChanged(players: readonly ItemPlayer[], be: BlockEntity): void {
    for (const p of players) for (const w of p.items.windows.values()) if (w.be === be) w.dirty = true;
  }

  /** Closes windows the player walked away from; sends changed inventories and windows. */
  flush(players: readonly ItemPlayer[]): void {
    for (const p of players) {
      for (const [id, w] of [...p.items.windows]) {
        if (w.pos && Math.hypot(w.pos.x + 0.5 - p.x, w.pos.y + 0.5 - p.y, w.pos.z + 0.5 - p.z) > WINDOW_REACH) {
          this.close(p, id);
          continue;
        }
        if (!w.dirty) continue;
        w.dirty = false;
        const snap = w.window.snapshot();
        const st = isMachine(w.be) ? w.be.state : null;
        p.send({
          t: 'window',
          window: id,
          kind: w.layout.kind,
          slots: snap.slots.map(wire),
          cursor: wire(snap.cursor),
          ranges: w.layout.ranges,
          ...(st ? { progress: st.progressTotal > 0 ? st.progress / st.progressTotal : 0, burn: st.burnTotal > 0 ? st.burnLeft / st.burnTotal : 0 } : {}),
          ...(w.layout.kind === 'runes' ? { runes: this.runeOffersFor(p, w.window) } : {}),
          ...(w.trade && this.trading ? { trade: this.trading.describe(w.trade.villager, w.trade.selected) } : {}),
        });
      }
      if (p.items.inventoryDirty) {
        p.items.inventoryDirty = false;
        p.send({ t: 'inventory', slots: p.items.inventory.slots.map(wire), selected: p.items.selected });
      }
    }
  }

  /* --------------------------------------- replication --------------------------------------- */

  /** Tells each client about item entities in the chunks it holds: spawns, moves and removals. */
  replicate(players: readonly ItemPlayer[]): void {
    const spawnedNow = new Set(this.entities.spawned.map((e) => e.id));
    const removed = this.entities.removed;
    for (const p of players) {
      const known = p.items.knownEntities;
      const gone: number[] = [];
      let collector: string | undefined;
      for (const r of removed) {
        if (known.delete(r.id)) {
          gone.push(r.id);
          if (r.collectedBy) collector = r.collectedBy;
        }
      }
      const moves: number[] = [];
      for (const e of this.entities.all.values()) {
        const inView = p.sent.has(chunkKey(blockToChunk(Math.floor(e.x)), blockToChunk(Math.floor(e.z))));
        if (!inView) {
          if (known.delete(e.id)) gone.push(e.id);
          continue;
        }
        if (!known.has(e.id)) {
          known.add(e.id);
          const msg: EntitySpawnMsg = { t: 'entitySpawn', id: e.id, kind: 'item', x: e.x, y: e.y, z: e.z, item: e.stack.item, count: e.stack.count };
          p.send(msg);
        } else if (!spawnedNow.has(e.id) && (Math.abs(e.x - e.sentX) > 0.005 || Math.abs(e.y - e.sentY) > 0.005 || Math.abs(e.z - e.sentZ) > 0.005)) {
          moves.push(e.id, e.x, e.y, e.z);
        }
      }
      if (moves.length > 0) p.send({ t: 'entityMove', data: Float64Array.from(moves) });
      if (gone.length > 0) p.send({ t: 'entityRemove', ids: gone, ...(collector ? { collectedBy: collector } : {}) });
    }
    for (const e of this.entities.all.values()) {
      e.sentX = e.x;
      e.sentY = e.y;
      e.sentZ = e.z;
    }
    this.entities.spawned.length = 0;
    this.entities.removed.length = 0;
  }

  /** Serializable player inventory for saving. */
  serialize(p: PlayerItemState): { inventory: (ItemStack | null)[]; selected: number; xp: number } {
    return { inventory: p.inventory.slots.map((s) => (s ? cloneStack(s) : null)), selected: p.selected, xp: p.xp };
  }

  /** Restores a saved inventory, validating every stack. Returns how many entries were rejected. */
  restore(p: PlayerItemState, saved: { inventory?: unknown; selected?: unknown; xp?: unknown }): number {
    let rejected = 0;
    const slots = Array.isArray(saved.inventory) ? saved.inventory : [];
    for (let i = 0; i < p.inventory.size; i++) {
      const raw = slots[i];
      if (raw == null) {
        p.inventory.slots[i] = null;
        continue;
      }
      const s = this.content.items.sanitize(raw);
      if (!s) rejected++;
      p.inventory.slots[i] = s;
    }
    p.selected = typeof saved.selected === 'number' && Number.isInteger(saved.selected) && saved.selected >= 0 && saved.selected < PLAYER_HOTBAR ? saved.selected : 0;
    p.xp = typeof saved.xp === 'number' && Number.isFinite(saved.xp) && saved.xp >= 0 ? Math.floor(saved.xp) : 0;
    p.inventoryDirty = true;
    return rejected;
  }
}
