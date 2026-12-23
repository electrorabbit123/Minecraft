/**
 * Recipe book panel, shown beside the inventory, workbench and furnace windows.
 *
 * Lists every recipe that can be made in the open window, with a search box, category tabs and
 * a "can make now" filter. Which recipes are makeable is worked out from the window contents the
 * server last sent (the same rule the server uses). Clicking a makeable recipe asks the server to
 * fill the grid (shift-click: as many as possible); clicking one that is missing ingredients shows
 * them as faded "ghost" items in the grid instead.
 */
import { isFurnace } from '../../items/windows.ts';
import { assignIngredients, recipePlan, type FillKind } from '../../crafting/recipeFill.ts';
import type { Recipe, RecipeBook } from '../../crafting/recipes.ts';
import type { ItemRegistry, ItemStack } from '../../items/items.ts';
import type { WindowMsg } from '../../net/protocol.ts';
import { t } from '../i18n.ts';
import { el } from './dom.ts';
import { itemNameKey, type BlockIcons } from './hud.ts';

export const BOOK_CATEGORIES = ['all', 'tools', 'armor', 'building', 'station', 'misc', 'smelting'] as const;
type Category = (typeof BOOK_CATEGORIES)[number];

/** A recipe's ingredients as text, for tooltips and screen readers. */
const ingredientText = (items: ItemRegistry, plan: readonly (string | null)[]): string => {
  const counts = new Map<string, number>();
  for (const ing of plan) if (ing) counts.set(ing, (counts.get(ing) ?? 0) + 1);
  return [...counts]
    .map(([ing, n]) => {
      const name = ing.startsWith('#') ? t('recipebook.any', { tag: t(`tag.${ing.slice(1)}`) }) : t(itemNameKey(items, ing));
      return n > 1 ? `${n} × ${name}` : name;
    })
    .join(', ');
};

export interface RecipeBookActions {
  fill(recipe: string, all: boolean): void;
  /** Shows (or with null clears) the missing recipe's ingredients in the grid. */
  ghost(plan: (string | null)[] | null): void;
}

/** Remembered while the game runs, so the book stays as the player left it between windows. */
const memory = { open: false, category: 'all' as Category, query: '', craftableOnly: false };

export class RecipeBookView {
  readonly root: HTMLElement;
  readonly toggle: HTMLButtonElement;
  private readonly items: ItemRegistry;
  private readonly recipes: RecipeBook;
  private readonly icons: BlockIcons;
  private readonly actions: RecipeBookActions;
  private readonly list: HTMLElement;
  private readonly search: HTMLInputElement;
  private readonly tabs: HTMLElement;
  private readonly onlyBox: HTMLInputElement;
  private readonly summary: HTMLElement;
  private readonly tip: HTMLElement;
  private kind: FillKind | null = null;
  private available: (ItemStack | null)[] = [];
  private lastStamp = '';

  constructor(items: ItemRegistry, recipes: RecipeBook, icons: BlockIcons, actions: RecipeBookActions) {
    this.items = items;
    this.recipes = recipes;
    this.icons = icons;
    this.actions = actions;
    this.toggle = el('button', { type: 'button', class: 'book-toggle', 'aria-expanded': String(memory.open), text: t('recipebook.toggle') });
    this.toggle.addEventListener('click', () => this.setOpen(!memory.open));
    this.search = el('input', { type: 'search', class: 'book-search', placeholder: t('recipebook.search'), 'aria-label': t('recipebook.search'), value: memory.query });
    this.search.addEventListener('input', () => {
      memory.query = this.search.value;
      this.render(true);
    });
    this.onlyBox = el('input', { type: 'checkbox' });
    this.onlyBox.checked = memory.craftableOnly;
    this.onlyBox.addEventListener('change', () => {
      memory.craftableOnly = this.onlyBox.checked;
      this.render(true);
    });
    this.tabs = el('div', { class: 'book-tabs', role: 'tablist', 'aria-label': t('recipebook.categories') });
    this.list = el('div', { class: 'book-list', role: 'list' });
    this.summary = el('p', { class: 'book-summary', 'aria-live': 'polite' });
    this.tip = el('p', { class: 'book-tip', text: t('recipebook.hint') });
    this.root = el(
      'aside',
      { class: 'panel recipe-book', 'aria-label': t('recipebook.title'), hidden: !memory.open },
      el('h2', { text: t('recipebook.title') }),
      this.search,
      el('label', { class: 'book-only' }, this.onlyBox, el('span', { text: t('recipebook.craftable_only') })),
      this.tabs,
      this.list,
      this.summary,
      this.tip,
    );
  }

  private setOpen(open: boolean): void {
    memory.open = open;
    this.root.hidden = !open;
    this.toggle.setAttribute('aria-expanded', String(open));
    if (!open) this.actions.ghost(null);
    this.render(true);
  }

  /** Called with every window update. */
  update(msg: WindowMsg): void {
    const kind = msg.kind === 'player' || msg.kind === 'workbench' || isFurnace(msg.kind) ? msg.kind : null;
    this.kind = kind;
    this.toggle.hidden = kind === null;
    this.root.hidden = kind === null || !memory.open;
    if (!kind) return;
    // Everything a fill may draw from: the player's storage and hotbar plus what is already in
    // the grid (the server returns that first).
    const take = (name: string): (ItemStack | null)[] => {
      const r = msg.ranges[name];
      return r ? msg.slots.slice(r[0], r[1]) : [];
    };
    this.available = [...take('storage'), ...take('hotbar'), ...take(isFurnace(kind) ? 'input' : 'grid')];
    this.render(false);
  }

  private canMake(plan: readonly (string | null)[]): boolean {
    return assignIngredients(this.items, plan, this.available, 1) !== null;
  }

  private render(force: boolean): void {
    if (!this.kind || this.root.hidden) return;
    const kind = this.kind;
    const stamp = `${kind}|${memory.category}|${memory.query}|${memory.craftableOnly}|${JSON.stringify(this.available)}`;
    if (!force && stamp === this.lastStamp) return;
    this.lastStamp = stamp;

    const shownCategories = BOOK_CATEGORIES.filter((c) => (isFurnace(kind) ? c === 'all' || c === 'smelting' : c !== 'smelting'));
    if (!shownCategories.includes(memory.category)) memory.category = 'all';
    this.tabs.replaceChildren(
      ...shownCategories.map((c) => {
        const b = el('button', { type: 'button', role: 'tab', class: `book-tab${c === memory.category ? ' active' : ''}`, 'aria-selected': String(c === memory.category), text: t(`recipebook.category.${c}`) });
        b.addEventListener('click', () => {
          memory.category = c;
          this.render(true);
        });
        return b;
      }),
    );

    const query = memory.query.trim().toLowerCase();
    const entries: { recipe: Recipe; plan: (string | null)[]; ok: boolean; name: string }[] = [];
    for (const recipe of this.recipes.all) {
      const plan = recipePlan(recipe, kind);
      if (!plan) continue;
      if (memory.category !== 'all' && (recipe.category ?? 'misc') !== memory.category) continue;
      const name = t(itemNameKey(this.items, recipe.result.item));
      if (query && !name.toLowerCase().includes(query) && !recipe.result.item.includes(query)) continue;
      const ok = this.canMake(plan);
      if (memory.craftableOnly && !ok) continue;
      entries.push({ recipe, plan, ok, name });
    }
    // Makeable first, then alphabetical, so the useful ones are at hand.
    entries.sort((a, b) => Number(b.ok) - Number(a.ok) || a.name.localeCompare(b.name));
    const makeable = entries.filter((e) => e.ok).length;
    this.summary.textContent = t('recipebook.summary', { shown: entries.length, makeable });

    this.list.replaceChildren(
      ...entries.map(({ recipe, plan, ok, name }) => {
        const count = recipe.resultCount;
        const needs = ingredientText(this.items, plan);
        const label = `${name}${count > 1 ? ` ×${count}` : ''}. ${ok ? t('recipebook.can_make') : t('recipebook.missing')}. ${t('recipebook.needs', { list: needs })}`;
        const b = el('button', { type: 'button', role: 'listitem', class: `book-entry${ok ? ' ok' : ' missing'}`, 'aria-label': label, 'data-recipe': recipe.id });
        const url = this.icons.url(recipe.result.item);
        if (url) b.append(el('img', { src: url, alt: '', draggable: false }));
        if (count > 1) b.append(el('span', { class: 'count', text: String(count) }));
        const showTip = (): void => {
          this.tip.textContent = `${name}: ${needs}`;
        };
        b.addEventListener('mouseenter', showTip);
        b.addEventListener('focus', showTip);
        b.addEventListener('click', (e) => {
          if (ok) {
            this.actions.ghost(null);
            this.actions.fill(recipe.id, e.shiftKey);
          } else {
            this.actions.ghost(plan);
          }
        });
        return b;
      }),
    );
    if (entries.length === 0) this.list.append(el('p', { class: 'book-empty', text: t('recipebook.empty') }));
  }
}
