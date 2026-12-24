/**
 * Inventory window UI: player inventory, workbench, chest and furnace.
 *
 * The screen never changes item state itself. Every click becomes a window op sent to the
 * server; the server answers with the window's true contents, which this view re-renders.
 *
 * Mouse: left click take/place all, right click take half/place one, shift-click quick move,
 * double click gather, click outside the panel drops the held stack.
 * Keyboard: arrow keys move between slots, Enter = left click, Space = right click,
 * Shift+Enter = quick move, 1-9 swap with hotbar, Q drop one (Ctrl+Q whole stack).
 */
import { isFurnace } from '../../items/windows.ts';
import { BREWS, EFFECT_INGREDIENTS, LONGER, STRONGER } from '../../machines/brewing.ts';
import type { RecipeBook } from '../../crafting/recipes.ts';
import type { ItemRegistry } from '../../items/items.ts';
import { PLAYER_OFFHAND, spreadPlan } from '../../items/inventory.ts';
import type { WindowMsg, WireStack } from '../../net/protocol.ts';
import { t } from '../i18n.ts';
import { el } from './dom.ts';
import { itemNameKey, renderStack, type BlockIcons } from './hud.ts';
import { RecipeBookView } from './recipeBook.ts';

export interface InventoryActions {
  op(op: 'click' | 'shift' | 'swap' | 'drop' | 'collect' | 'dropCursor' | 'spread', slot: number, button?: number, hotbar?: number, all?: boolean, slots?: number[]): void;
  close(): void;
  /** Recipe book: fill the grid with a recipe (`all` = as many as possible). */
  fill(recipe: string, all: boolean): void;
  /** Draws the player on a canvas, turned by `yaw`. */
  drawPlayer(canvas: HTMLCanvasElement, yaw: number): void;
  /** Trade window: choose a villager's offer. */
  selectTrade(index: number): void;
}

const FURNACE: [string, number, string][] = [['input', 1, 'inventory.furnace_input'], ['fuel', 1, 'inventory.furnace_fuel'], ['output', 1, 'inventory.result'], ['storage', 9, 'inventory.storage'], ['hotbar', 9, 'inventory.hotbar']];
/** Visual sections per window kind: [range name, columns, heading key]. */
const SECTIONS: Record<WindowMsg['kind'], [string, number, string][]> = {
  player: [['armor', 1, 'inventory.armor'], ['grid', 2, 'inventory.crafting'], ['output', 1, 'inventory.result'], ['offhand', 1, 'inventory.offhand'], ['storage', 9, 'inventory.storage'], ['hotbar', 9, 'inventory.hotbar']],
  workbench: [['grid', 3, 'inventory.crafting'], ['output', 1, 'inventory.result'], ['storage', 9, 'inventory.storage'], ['hotbar', 9, 'inventory.hotbar']],
  chest: [['container', 9, 'inventory.chest'], ['storage', 9, 'inventory.storage'], ['hotbar', 9, 'inventory.hotbar']],
  dispenser: [['container', 3, 'inventory.contents'], ['storage', 9, 'inventory.storage'], ['hotbar', 9, 'inventory.hotbar']],
  dropper: [['container', 3, 'inventory.contents'], ['storage', 9, 'inventory.storage'], ['hotbar', 9, 'inventory.hotbar']],
  hopper: [['container', 5, 'inventory.contents'], ['storage', 9, 'inventory.storage'], ['hotbar', 9, 'inventory.hotbar']],
  trade: [['payment', 2, 'trade.payment'], ['output', 1, 'inventory.result'], ['storage', 9, 'inventory.storage'], ['hotbar', 9, 'inventory.hotbar']],
  runes: [['input', 1, 'runes.item'], ['storage', 9, 'inventory.storage'], ['hotbar', 9, 'inventory.hotbar']],
  kettle: [['input', 1, 'kettle.flasks'], ['ingredient', 1, 'kettle.ingredient'], ['fuel', 1, 'inventory.furnace_fuel'], ['output', 1, 'inventory.result'], ['storage', 9, 'inventory.storage'], ['hotbar', 9, 'inventory.hotbar']],
  furnace: FURNACE,
  smoker: FURNACE,
  blast_furnace: FURNACE,
};

export class InventoryView {
  readonly root: HTMLElement;
  /** The player as they look now, turning toward the pointer. */
  private readonly figure = el('canvas', { class: 'inv-figure', width: 88, height: 160, role: 'img', 'aria-label': t('inventory.figure') });
  private figureYaw = 0.35;
  private readonly items: ItemRegistry;
  private readonly icons: BlockIcons;
  private readonly actions: InventoryActions;
  private readonly slotEls = new Map<number, HTMLButtonElement>();
  private readonly cursorEl: HTMLElement;
  private readonly tooltip: HTMLElement;
  private readonly gauges: HTMLElement;
  private kind: WindowMsg['kind'] | null = null;
  private msg: WindowMsg | null = null;
  private hovered = -1;
  private lastClick = { slot: -1, at: 0 };
  /** A held stack being dragged over slots: left button splits it evenly, right drops one in each. */
  private drag: { button: 0 | 1; slots: number[]; pointer: number } | null = null;
  private readonly book: RecipeBookView;
  /** Ingredients of a recipe the player is missing, shown faded in the grid; null when none. */
  private ghost: (string | null)[] | null = null;

  constructor(items: ItemRegistry, recipes: RecipeBook, icons: BlockIcons, actions: InventoryActions) {
    this.items = items;
    this.icons = icons;
    this.actions = actions;
    this.book = new RecipeBookView(items, recipes, icons, {
      fill: (recipe, all) => this.actions.fill(recipe, all),
      ghost: (plan) => {
        this.ghost = plan;
        this.renderGhost();
      },
    });
    // The book has its own ingredient line; an item tooltip left over from a focused slot would
    // only cover it.
    this.book.root.addEventListener('mouseenter', () => this.hover(-1));
    this.cursorEl = el('div', { class: 'cursor-stack', 'aria-hidden': 'true' });
    this.tooltip = el('div', { class: 'item-tooltip', role: 'tooltip', hidden: true });
    this.gauges = el('div', { class: 'gauges', hidden: true });
    this.root = el('div', { class: 'inventory', 'aria-label': t('inventory.title') });
    // Browsers repeat the last position when the layout changes; only real movement counts.
    this.root.addEventListener('mousemove', (e) => (e.movementX !== 0 || e.movementY !== 0) && this.moveCursor(e.clientX, e.clientY));
    this.root.addEventListener('pointermove', (e) => {
      if (this.kind !== 'player') return;
      const r = this.figure.getBoundingClientRect();
      this.figureYaw = Math.max(-1, Math.min(1, (r.left + r.width / 2 - e.clientX) / 350));
      this.actions.drawPlayer(this.figure, this.figureYaw);
    });
    this.root.addEventListener('mousedown', (e) => {
      // Clicking outside every panel throws the held stack.
      if (e.target === this.root && this.msg?.cursor) this.actions.op('dropCursor', -1, 0, 0, e.button === 0);
    });
    this.root.addEventListener('contextmenu', (e) => e.preventDefault());
    // A drag follows its pointer (mouse or finger) over the slots, and ends wherever it is
    // released, even outside the window. A finger stays "captured" by the slot it started on, so
    // the slot under it is looked up by position.
    window.addEventListener('pointermove', (e) => {
      if (!this.drag || e.pointerId !== this.drag.pointer) return;
      const slotEl = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('.inv-slot');
      if (slotEl?.dataset.slot !== undefined) this.dragOver(Number(slotEl.dataset.slot));
    });
    const release = (e: PointerEvent): void => {
      if (this.drag && e.pointerId === this.drag.pointer) this.endDrag();
    };
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
    this.root.addEventListener('keydown', (e) => this.onKey(e));
  }

  /** The villager's offers (trade windows). */
  private readonly offers = el('aside', { class: 'panel trade-offers', 'aria-label': t('trade.offers') });

  private renderOffers(view: NonNullable<WindowMsg['trade']>): void {
    const stack = (s: { item: string; count: number } | undefined): HTMLElement => {
      const box = el('span', { class: 'trade-stack' });
      if (s) renderStack(box, { item: s.item, count: s.count }, this.icons, this.items);
      return box;
    };
    const name = (s: { item: string; count: number }): string => `${s.count} ${t(itemNameKey(this.items, s.item))}`;
    const list = view.offers.map((o, i) => {
      const soldOut = o.uses >= o.maxUses;
      const label = `${name(o.buy)}${o.buy2 ? ` + ${name(o.buy2)}` : ''} → ${name(o.sell)}${soldOut ? ` (${t('trade.sold_out')})` : ''}`;
      const b = el('button', { type: 'button', class: `trade-offer${i === view.selected ? ' selected' : ''}${soldOut ? ' sold-out' : ''}`, 'aria-label': label, 'aria-pressed': String(i === view.selected), title: label }, stack(o.buy), o.buy2 ? stack(o.buy2) : el('span', { class: 'trade-stack empty' }), el('span', { class: 'trade-arrow', 'aria-hidden': 'true', text: soldOut ? '✕' : '→' }), stack(o.sell));
      b.addEventListener('click', () => this.actions.selectTrade(i));
      return b;
    });
    const levelName = t(`trade.level.${Math.min(5, Math.max(1, view.level))}`);
    const span = view.nextXp !== null ? Math.max(1, view.nextXp - view.levelXp) : 1;
    const progress = view.nextXp !== null ? Math.max(0, Math.min(1, (view.xp - view.levelXp) / span)) : 1;
    this.offers.replaceChildren(
      el('h2', { text: `${t(`profession.${view.profession}`)} · ${levelName}` }),
      el('div', { class: 'trade-level', role: 'meter', 'aria-label': t('trade.experience'), 'aria-valuenow': String(Math.round(progress * 100)) }, el('span', { style: `--v:${progress}` })),
      el('div', { class: 'trade-list' }, ...list),
    );
  }

  /** What a rune table can set into the item on it. */
  private renderRunes(msg: WindowMsg): void {
    const list = (msg.runes ?? []).map((o, i) => {
      const name = t('runes.level', { name: t(`rune.${o.id}`), level: o.level });
      const b = el('button', { type: 'button', class: 'rune-offer', disabled: !o.affordable }, el('strong', { text: name }), el('span', { text: t(`rune.${o.id}.effect`) }), el('em', { text: t('runes.cost', { levels: o.levels, gold: o.gold }) }));
      b.addEventListener('click', () => this.actions.selectTrade(i));
      return b;
    });
    this.offers.replaceChildren(el('h2', { text: t('runes.choices') }), list.length > 0 ? el('div', { class: 'trade-list' }, ...list) : el('p', { class: 'hint', text: t(msg.slots[0] ? 'runes.none' : 'runes.empty') }));
  }

  /** What each ingredient does in a kettle. */
  private renderBrews(): void {
    const row = (ingredient: string, text: string): HTMLElement => {
      const icon = el('span', { class: 'trade-stack' });
      renderStack(icon, { item: ingredient, count: 1 }, this.icons, this.items);
      return el('li', { class: 'brew-row' }, icon, el('span', {}, el('strong', { text: t(itemNameKey(this.items, ingredient)) }), el('span', { text })));
    };
    this.offers.replaceChildren(
      el('h2', { text: t('kettle.brews') }),
      el('ul', { class: 'trade-list' },
        row(BREWS[0]!.ingredient, t('kettle.step.base')),
        ...Object.entries(EFFECT_INGREDIENTS).map(([effect, ingredient]) => row(ingredient, t(`effect.${effect}`))),
        row(STRONGER, t('kettle.step.stronger')),
        row(LONGER, t('kettle.step.longer')),
      ),
    );
  }

  private build(msg: WindowMsg): void {
    this.kind = msg.kind;
    this.slotEls.clear();
    this.ghost = null;
    // A visible close button (touch screens have no Escape or E key).
    const close = el('button', { type: 'button', class: 'inv-close', text: '✕', 'aria-label': t('ui.close') });
    close.addEventListener('click', () => this.actions.close());
    const panel = el('div', { class: `panel inventory-panel kind-${isFurnace(msg.kind) ? 'furnace' : msg.kind}` }, el('div', { class: 'inv-head' }, el('h1', { text: t(`inventory.title.${msg.kind}`) }), this.book.toggle, close));
    const top = el('div', { class: 'inv-top' });
    const bottom = el('div', { class: 'inv-bottom' });
    for (const [range, cols, heading] of SECTIONS[msg.kind]) {
      const r = msg.ranges[range];
      if (!r) continue;
      const grid = el('div', { class: `slot-grid range-${range}`, role: 'grid', 'aria-label': t(heading) });
      grid.style.setProperty('--cols', String(cols));
      for (let i = r[0]; i < r[1]; i++) grid.append(this.makeSlot(i, range));
      const section = el('section', { class: `inv-section section-${range}` }, el('h2', { text: t(heading) }), grid);
      (range === 'storage' || range === 'hotbar' ? bottom : top).append(section);
      if (range === 'grid' || ((isFurnace(msg.kind) || msg.kind === 'kettle') && range === 'fuel') || (msg.kind === 'trade' && range === 'payment')) top.append(el('div', { class: 'arrow', 'aria-hidden': 'true', text: '→' }));
    }
    if (isFurnace(msg.kind) || msg.kind === 'kettle') top.append(this.gauges);
    if (msg.kind === 'player') top.querySelector('.section-armor')!.after(this.figure);
    panel.append(top, bottom, el('p', { class: 'hint', text: t(msg.kind === 'trade' ? 'trade.hint' : msg.kind === 'runes' ? 'runes.hint' : msg.kind === 'kettle' ? 'kettle.hint' : 'inventory.hint') }));
    // Trade windows and rune tables show their choices where the recipe book would be.
    const choices = msg.kind === 'trade' || msg.kind === 'runes' || msg.kind === 'kettle';
    if (msg.kind === 'kettle') this.renderBrews();
    const side = choices ? this.offers : this.book.root;
    this.offers.setAttribute('aria-label', t(msg.kind === 'runes' ? 'runes.choices' : msg.kind === 'kettle' ? 'kettle.brews' : 'trade.offers'));
    this.book.toggle.hidden = choices;
    this.root.replaceChildren(el('div', { class: 'inv-layout' }, side, panel), this.cursorEl, this.tooltip);
  }

  private makeSlot(index: number, range: string): HTMLButtonElement {
    const b = el('button', { type: 'button', class: `inv-slot role-${range}`, 'data-slot': String(index) });
    // Pointer events cover the mouse and touch alike (and stop the browser's imitation mouse
    // events after a tap, so a tap is one click).
    b.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.button !== 2) return;
      e.preventDefault();
      e.stopPropagation();
      b.focus({ preventScroll: true });
      const button = e.button === 2 ? 1 : 0;
      if (this.drag) return;
      // Holding a stack: the click waits for the release, in case this becomes a drag.
      if (!e.shiftKey && this.msg?.cursor && this.canTake(index)) {
        this.drag = { button, slots: [index], pointer: e.pointerId };
        return;
      }
      this.click(index, button, e.shiftKey);
    });
    b.addEventListener('mouseenter', () => this.hover(index));
    b.addEventListener('focus', () => this.hover(index));
    b.addEventListener('mouseleave', () => this.hover(-1));
    this.slotEls.set(index, b);
    return b;
  }

  /** The drag passes over a slot: it joins the drag if the held stack could go there. */
  private dragOver(index: number): void {
    const d = this.drag;
    if (!d || d.slots.includes(index) || !this.canTake(index) || d.slots.length >= (this.msg?.cursor?.count ?? 0)) return;
    d.slots.push(index);
    this.hover(index);
    this.renderDrag();
  }

  /** Whether the held stack could go into a slot (the server has the final say). */
  private canTake(slot: number): boolean {
    const msg = this.msg;
    const held = msg?.cursor;
    if (!msg || !held) return false;
    const out = msg.ranges.output;
    if (out && slot >= out[0] && slot < out[1]) return false;
    const s = msg.slots[slot] ?? null;
    return !s || (s.item === held.item && JSON.stringify(s.data ?? null) === JSON.stringify(held.data ?? null) && s.count < this.items.maxStack(s.item));
  }

  /** What the drag would leave in each slot and in the hand, shown until it is released. */
  private dragPreview(): { slots: Map<number, WireStack>; cursor: WireStack | null } | null {
    const d = this.drag;
    const held = this.msg?.cursor;
    if (!d || !held || d.slots.length < 2) return null;
    const max = this.items.maxStack(held.item);
    const rooms = d.slots.map((i) => max - (this.msg!.slots[i]?.count ?? 0));
    const plan = spreadPlan(held.count, rooms, d.button);
    const slots = new Map<number, WireStack>();
    let given = 0;
    d.slots.forEach((i, k) => {
      given += plan[k]!;
      slots.set(i, { ...held, count: (this.msg!.slots[i]?.count ?? 0) + plan[k]! });
    });
    return { slots, cursor: held.count - given > 0 ? { ...held, count: held.count - given } : null };
  }

  private renderDrag(): void {
    const preview = this.dragPreview();
    if (!preview || !this.msg) return;
    for (const [i, stack] of preview.slots) {
      const b = this.slotEls.get(i);
      if (!b) continue;
      renderStack(b, stack, this.icons, this.items);
      b.classList.add('drag-target');
    }
    renderStack(this.cursorEl, preview.cursor, this.icons, this.items);
  }

  private endDrag(): void {
    const d = this.drag;
    this.drag = null;
    if (!d) return;
    for (const b of this.slotEls.values()) b.classList.remove('drag-target');
    if (d.slots.length >= 2) {
      this.actions.op('spread', d.slots[0]!, d.button, 0, false, d.slots);
      this.lastClick = { slot: -1, at: 0 };
    } else this.click(d.slots[0]!, d.button, false);
    // Back to what the server last said until its answer arrives.
    if (this.msg) this.update(this.msg);
  }

  private click(slot: number, button: 0 | 1, shift: boolean): void {
    const now = performance.now();
    if (shift) this.actions.op('shift', slot);
    else if (button === 0 && this.lastClick.slot === slot && now - this.lastClick.at < 300 && this.msg?.cursor) this.actions.op('collect', slot);
    else this.actions.op('click', slot, button);
    this.lastClick = { slot, at: now };
  }

  private onKey(e: KeyboardEvent): void {
    // Typing in the recipe search box must not trigger slot shortcuts (or close the window on E).
    if (e.target instanceof HTMLInputElement) return;
    const slot = this.hovered;
    if (/^Digit[1-9]$/.test(e.code) && slot >= 0) {
      this.actions.op('swap', slot, 0, Number(e.code.slice(5)) - 1);
      e.preventDefault();
    } else if (e.code === 'KeyQ' && slot >= 0) {
      this.actions.op('drop', slot, 0, 0, e.ctrlKey || e.metaKey);
      e.preventDefault();
    } else if ((e.code === 'Enter' || e.code === 'Space') && slot >= 0) {
      this.click(slot, e.code === 'Space' ? 1 : 0, e.shiftKey);
      e.preventDefault();
    } else if (e.code.startsWith('Arrow')) {
      this.moveFocus(e.code);
      e.preventDefault();
    } else if (e.code === 'KeyF' && slot >= 0) {
      this.actions.op('swap', slot, 0, PLAYER_OFFHAND);
      e.preventDefault();
    } else if (e.code === 'KeyE') {
      this.actions.close();
      e.preventDefault();
    }
  }

  /** Arrow-key navigation over the visual layout (nearest slot in the pressed direction). */
  private moveFocus(code: string): void {
    const current = this.slotEls.get(this.hovered) ?? [...this.slotEls.values()][0];
    if (!current) return;
    const from = current.getBoundingClientRect();
    const dx = code === 'ArrowRight' ? 1 : code === 'ArrowLeft' ? -1 : 0;
    const dy = code === 'ArrowDown' ? 1 : code === 'ArrowUp' ? -1 : 0;
    let best: HTMLButtonElement | null = null;
    let bestScore = Infinity;
    for (const b of this.slotEls.values()) {
      if (b === current) continue;
      const r = b.getBoundingClientRect();
      const ox = r.left + r.width / 2 - (from.left + from.width / 2);
      const oy = r.top + r.height / 2 - (from.top + from.height / 2);
      const along = ox * dx + oy * dy;
      if (along <= 1) continue;
      const across = Math.abs(ox * dy) + Math.abs(oy * dx);
      const score = along + across * 3;
      if (score < bestScore) {
        bestScore = score;
        best = b;
      }
    }
    best?.focus();
  }

  private hover(slot: number): void {
    this.hovered = slot;
    // Without a pointer the held stack follows the focus.
    const focused = this.slotEls.get(slot);
    if (focused && document.activeElement === focused && !focused.matches(':hover')) {
      const r = focused.getBoundingClientRect();
      this.moveCursor(r.right - 6, r.bottom - 6);
    }
    this.renderTooltip();
  }

  private moveCursor(x: number, y: number): void {
    this.cursorEl.style.transform = `translate(${x - 18}px, ${y - 18}px)`;
    this.tooltip.style.transform = `translate(${x + 16}px, ${y + 12}px)`;
  }

  private renderTooltip(): void {
    const stack = this.hovered >= 0 ? (this.msg?.slots[this.hovered] ?? null) : null;
    if (!stack || this.msg?.cursor) {
      this.tooltip.hidden = true;
      return;
    }
    const def = this.items.get(stack.item);
    const lines = [el('strong', { text: stack.data?.name ?? t(itemNameKey(this.items, stack.item)) })];
    // Banners list their layers; signed books their title and author.
    const banner = stack.data?.banner;
    if (banner) {
      lines.push(el('span', { class: 'tooltip-extra', text: t('banner.base', { color: t(`color.${banner.base}`) }) }));
      for (const l of banner.layers) lines.push(el('span', { class: 'tooltip-extra', text: t('banner.layer', { color: t(`color.${l.color}`), pattern: t(`pattern.${l.pattern}`) }) }));
    }
    const book = stack.data?.book;
    if (book?.title) lines.push(el('span', { class: 'tooltip-extra', text: `${book.title} — ${t('book.by', { author: book.author ?? '?' })}` }));
    for (const [id, level] of Object.entries(stack.data?.runes ?? {})) lines.push(el('span', { class: 'tooltip-extra', text: t('runes.level', { name: t(`rune.${id}`), level }) }));
    if (def?.tool) {
      lines.push(el('span', { text: t('tooltip.mining_tier', { tier: t(`tier.${def.tool.tier}`) }) }));
      lines.push(el('span', { text: t('tooltip.damage', { damage: def.tool.damage }) }));
    }
    if (def?.armor) {
      lines.push(el('span', { text: t(`tooltip.armor_slot.${def.armor.slot}`) }));
      lines.push(el('span', { text: t('tooltip.armor', { defense: def.armor.defense }) }));
      if (def.armor.toughness > 0) lines.push(el('span', { text: t('tooltip.toughness', { toughness: def.armor.toughness }) }));
    }
    if (def?.food) {
      if (def.food.nutrition > 0) lines.push(el('span', { text: t('tooltip.food', { nutrition: def.food.nutrition }) }));
      for (const e of def.food.effects ?? []) lines.push(el('span', { text: t('tooltip.effect', { effect: t('effect.level', { name: t(`effect.${e.id}`), level: e.level }), seconds: e.seconds }) }));
    }
    if (def && def.durability > 0) lines.push(el('span', { text: t('tooltip.durability', { left: def.durability - (stack.data?.damage ?? 0), max: def.durability }) }));
    if (def && def.fuel > 0) lines.push(el('span', { text: t('tooltip.fuel', { seconds: Math.round(def.fuel / 20) }) }));
    this.tooltip.replaceChildren(...lines);
    this.tooltip.hidden = false;
    // The focused slot's tooltip is also its accessible description.
    this.slotEls.get(this.hovered)?.setAttribute('aria-description', lines.map((l) => l.textContent).join('. '));
  }

  /** Draws the player again, after what they wear or hold changed. */
  refreshFigure(): void {
    if (this.kind === 'player') this.actions.drawPlayer(this.figure, this.figureYaw);
  }

  update(msg: WindowMsg): void {
    if (this.kind !== msg.kind || !this.msg || this.msg.window !== msg.window) this.build(msg);
    this.msg = msg;
    for (const [index, b] of this.slotEls) {
      const stack: WireStack | null = msg.slots[index] ?? null;
      renderStack(b, stack, this.icons, this.items);
      b.setAttribute('aria-label', stack ? `${t(itemNameKey(this.items, stack.item))}${stack.count > 1 ? ` ×${stack.count}` : ''}` : t('hud.empty_slot'));
    }
    renderStack(this.cursorEl, msg.cursor, this.icons, this.items);
    this.cursorEl.hidden = !msg.cursor;
    // While a stack is held, a finger on the slots drags it rather than scrolling the window.
    this.root.classList.toggle('holding', msg.cursor !== null);
    this.book.update(msg);
    this.refreshFigure();
    this.renderGhost();
    this.renderDrag();
    if (msg.kind === 'trade' && msg.trade) this.renderOffers(msg.trade);
    if (msg.kind === 'runes') this.renderRunes(msg);
    if (isFurnace(msg.kind) || msg.kind === 'kettle') {
      this.gauges.hidden = false;
      const pct = (v: number | undefined): string => `${Math.round((v ?? 0) * 100)}%`;
      // Each gauge pairs a bar with a number, so progress is readable without colour.
      this.gauges.replaceChildren(
        el('div', { class: 'gauge burn', role: 'meter', 'aria-label': t('inventory.fuel_left'), 'aria-valuenow': pct(msg.burn) }, el('span', { style: `--v:${msg.burn ?? 0}` }), el('em', { text: pct(msg.burn) })),
        el('div', { class: 'gauge progress', role: 'meter', 'aria-label': t('inventory.progress'), 'aria-valuenow': pct(msg.progress) }, el('span', { style: `--v:${msg.progress ?? 0}` }), el('em', { text: pct(msg.progress) })),
      );
    }
    this.renderTooltip();
  }

  /** Faded icons of the missing recipe in the empty grid slots; cleared once the grid is filled. */
  private renderGhost(): void {
    const msg = this.msg;
    const r = msg ? msg.ranges[isFurnace(msg.kind) ? 'input' : 'grid'] : undefined;
    if (!msg || !r) return;
    const plan = this.ghost;
    for (let i = r[0]; i < r[1]; i++) {
      const b = this.slotEls.get(i);
      if (!b) continue;
      b.querySelector('.ghost')?.remove();
      const ing = plan?.[i - r[0]];
      if (!ing || msg.slots[i]) continue;
      const item = ing.startsWith('#') ? this.items.withTag(ing.slice(1))[0] : ing;
      const url = item ? this.icons.url(item) : '';
      if (url) b.append(el('img', { class: 'ghost', src: url, alt: '', draggable: false }));
    }
  }

  focus(): void {
    const first = this.slotEls.get(this.msg?.ranges.hotbar?.[0] ?? 0) ?? [...this.slotEls.values()][0];
    first?.focus({ preventScroll: true });
  }
}
