/**
 * Data-driven recipe engine.
 *
 * Families:
 *   shaped      pattern on a 2x2 or 3x3 grid; matches anywhere in the grid and mirrored
 *   shapeless   a bag of ingredients
 *   processing  one input -> one output over time in a machine ("smelting", "smoking", "blasting")
 *   cutting     one input -> output, instantly, at a cutting station
 *   upgrade     base item + addition -> result that keeps the base's per-stack data
 *
 * Ingredients are an item id or "#tag". All recipes are validated together at startup.
 */
import { craftBanner } from '../items/decor.ts';
import { GameError, ValidationReport } from '../core/errors.ts';
import { isValidId } from '../core/registry.ts';
import { cloneStack, type ItemRegistry, type ItemStack } from '../items/items.ts';

export interface ResultSpec {
  item: string;
  count?: number;
}

export type RawRecipe =
  | { id: string; type: 'shaped'; pattern: string[]; key: Record<string, string>; result: ResultSpec; category?: string }
  | { id: string; type: 'shapeless'; ingredients: string[]; result: ResultSpec; category?: string }
  | { id: string; type: 'processing'; machine: string; input: string; result: ResultSpec; time: number; xp?: number; category?: string }
  | { id: string; type: 'cutting'; input: string; result: ResultSpec; category?: string }
  | { id: string; type: 'upgrade'; base: string; addition: string; result: ResultSpec; category?: string };

export type Recipe = RawRecipe & { readonly resultCount: number; readonly width: number; readonly height: number };

export const PROCESSING_MACHINES = ['smelting', 'smoking', 'blasting'] as const;

export interface GridMatch {
  recipe: Recipe;
  result: ItemStack;
  /** Grid slots consumed (one item each). */
  slots: number[];
}

/** The built-in recipe banner crafting reports (it is computed, not listed in data). */
const BANNER_RECIPE: Recipe = { id: 'lw:banner_design', type: 'shapeless', ingredients: ['lw:banner'], result: { item: 'lw:banner', count: 1 }, category: 'misc', resultCount: 1 } as unknown as Recipe;

export class RecipeBook {
  readonly items: ItemRegistry;
  readonly all: readonly Recipe[];
  private readonly byId = new Map<string, Recipe>();
  private readonly byOutput = new Map<string, Recipe[]>();
  private readonly byIngredientItem = new Map<string, Recipe[]>();
  private readonly crafting: Recipe[] = [];

  private constructor(items: ItemRegistry, recipes: Recipe[]) {
    this.items = items;
    this.all = recipes;
    for (const r of recipes) {
      this.byId.set(r.id, r);
      this.byOutput.set(r.result.item, [...(this.byOutput.get(r.result.item) ?? []), r]);
      for (const ing of ingredientsOf(r)) {
        for (const id of this.expand(ing)) {
          const list = this.byIngredientItem.get(id) ?? [];
          if (!list.includes(r)) list.push(r);
          this.byIngredientItem.set(id, list);
        }
      }
      if (r.type === 'shaped' || r.type === 'shapeless') this.crafting.push(r);
    }
  }

  /** Item ids an ingredient stands for. */
  expand(ingredient: string): readonly string[] {
    return ingredient.startsWith('#') ? this.items.withTag(ingredient.slice(1)) : this.items.get(ingredient) ? [ingredient] : [];
  }

  static fromData(raw: readonly RawRecipe[], items: ItemRegistry): RecipeBook {
    const report = new ValidationReport();
    const recipes: Recipe[] = [];
    const seen = new Set<string>();
    const checkIngredient = (ing: unknown, where: string): void => {
      if (typeof ing !== 'string') return report.error(`${where}: ingredient must be an item id or #tag`);
      if (ing.startsWith('#')) {
        if (items.withTag(ing.slice(1)).length === 0) report.error(`${where}: tag "${ing}" has no items, so the recipe can never be made`);
      } else if (!items.get(ing)) report.error(`${where}: unknown item "${ing}"`);
    };
    for (const r of raw) {
      const where = `recipe "${r?.id}"`;
      if (!r || !isValidId(r.id)) {
        report.error(`${where}: invalid identifier`);
        continue;
      }
      if (seen.has(r.id)) {
        report.error(`${where}: duplicate identifier`);
        continue;
      }
      seen.add(r.id);
      const resultDef = items.get(r.result?.item);
      const count = r.result?.count ?? 1;
      if (!resultDef) report.error(`${where}: unknown result item "${r.result?.item}"`);
      else if (!Number.isInteger(count) || count < 1 || count > resultDef.maxStack) report.error(`${where}: result count ${count} is outside 1..${resultDef.maxStack}`);
      let width = 0;
      let height = 0;
      switch (r.type) {
        case 'shaped': {
          height = r.pattern?.length ?? 0;
          width = Math.max(0, ...(r.pattern ?? []).map((row) => row.length));
          if (height < 1 || height > 3 || width < 1 || width > 3) report.error(`${where}: pattern must be 1..3 rows of 1..3 columns`);
          if ((r.pattern ?? []).some((row) => row.length !== width)) report.error(`${where}: pattern rows must all be the same length`);
          const used = new Set((r.pattern ?? []).join('').replace(/ /g, ''));
          if (used.size === 0) report.error(`${where}: pattern is empty`);
          for (const ch of used) if (!(ch in (r.key ?? {}))) report.error(`${where}: pattern uses "${ch}" which is not in the key`);
          for (const [ch, ing] of Object.entries(r.key ?? {})) {
            if (!used.has(ch)) report.error(`${where}: key "${ch}" is never used in the pattern`);
            checkIngredient(ing, where);
          }
          break;
        }
        case 'shapeless':
          if (!Array.isArray(r.ingredients) || r.ingredients.length < 1 || r.ingredients.length > 9) report.error(`${where}: needs 1..9 ingredients`);
          for (const ing of r.ingredients ?? []) checkIngredient(ing, where);
          break;
        case 'processing':
          if (!(PROCESSING_MACHINES as readonly string[]).includes(r.machine)) report.error(`${where}: unknown machine "${r.machine}"`);
          if (!(r.time > 0)) report.error(`${where}: time must be positive`);
          checkIngredient(r.input, where);
          break;
        case 'cutting':
          checkIngredient(r.input, where);
          break;
        case 'upgrade':
          checkIngredient(r.base, where);
          checkIngredient(r.addition, where);
          break;
        default:
          report.error(`${where}: unknown recipe type "${(r as { type: string }).type}"`);
          continue;
      }
      recipes.push({ ...r, resultCount: count, width, height } as Recipe);
    }
    report.throwIfFailed('Recipes', 'content');
    const book = new RecipeBook(items, recipes);
    const cycles = book.findDuplicationCycles();
    if (cycles.length > 0) {
      throw new GameError(`Recipes create items from nothing:\n  - ${cycles.join('\n  - ')}`, {
        subsystem: 'content',
        code: 'recipes.duplication_cycle',
        severity: 'fatal',
        recovery: 'Fix the recipe amounts so converting back and forth never gains items.',
      });
    }
    return book;
  }

  /**
   * Finds pairs of single-ingredient conversions A -> k*B and B -> m*A with k*m > 1, which would
   * let a player multiply items by crafting back and forth.
   */
  findDuplicationCycles(): string[] {
    const conversions: { from: string; to: string; ratio: number; id: string }[] = [];
    for (const r of this.all) {
      const ings = ingredientsOf(r);
      if (r.type === 'upgrade') continue;
      // Ratio = output count per one input item, only for recipes made of a single kind of item.
      const distinct = new Set(ings);
      if (distinct.size !== 1) continue;
      for (const from of this.expand(ings[0]!)) conversions.push({ from, to: r.result.item, ratio: r.resultCount / ings.length, id: r.id });
    }
    const out: string[] = [];
    for (const a of conversions) {
      for (const b of conversions) {
        if (a.from === b.to && a.to === b.from && a.ratio * b.ratio > 1 + 1e-9 && a.id < b.id) out.push(`${a.id} and ${b.id} (x${(a.ratio * b.ratio).toFixed(2)} per round trip)`);
      }
    }
    return out;
  }

  get(id: string): Recipe | undefined {
    return this.byId.get(id);
  }

  /** Recipes producing an item (recipe book "how do I make this"). */
  producing(itemId: string): readonly Recipe[] {
    return this.byOutput.get(itemId) ?? [];
  }

  /** Recipes using an item (recipe book "what can I make with this"). */
  using(itemId: string): readonly Recipe[] {
    return this.byIngredientItem.get(itemId) ?? [];
  }

  /**
   * Matches a crafting grid of `size` x `size` slots read through `get` (row-major).
   * Shaped recipes may sit anywhere in the grid and may be mirrored left-right.
   */
  matchGrid(get: (slot: number) => ItemStack | null, size: number): GridMatch | null {
    const cells: (string | null)[] = [];
    for (let i = 0; i < size * size; i++) cells.push(get(i)?.item ?? null);
    const filled = cells.map((c, i) => (c ? i : -1)).filter((i) => i >= 0);
    if (filled.length === 0) return null;
    // Bounding box of the filled cells.
    let minX = size, minY = size, maxX = -1, maxY = -1;
    for (const i of filled) {
      const x = i % size, y = Math.floor(i / size);
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
    const w = maxX - minX + 1;
    const h = maxY - minY + 1;
    for (const r of this.crafting) {
      if (r.type === 'shaped') {
        if (r.width !== w || r.height !== h || r.width > size || r.height > size) continue;
        for (const mirror of [false, true]) {
          let ok = true;
          for (let y = 0; y < h && ok; y++) {
            for (let x = 0; x < w && ok; x++) {
              const ch = r.pattern[y]![mirror ? w - 1 - x : x]!;
              const cell = cells[(minY + y) * size + minX + x];
              if (ch === ' ') ok = cell === null;
              else ok = cell !== null && this.items.matches(cell!, r.key[ch]!);
            }
          }
          if (ok) return { recipe: r, result: { item: r.result.item, count: r.resultCount }, slots: filled };
        }
      } else if (r.type === 'shapeless') {
        if (r.ingredients.length !== filled.length) continue;
        // Assign each filled cell to a distinct ingredient (small bipartite match; at most 9).
        const used = new Array<boolean>(r.ingredients.length).fill(false);
        const assign = (k: number): boolean => {
          if (k === filled.length) return true;
          const item = cells[filled[k]!]!;
          for (let j = 0; j < r.ingredients.length; j++) {
            if (used[j] || !this.items.matches(item, r.ingredients[j]!)) continue;
            used[j] = true;
            if (assign(k + 1)) return true;
            used[j] = false;
          }
          return false;
        };
        if (assign(0)) return { recipe: r, result: { item: r.result.item, count: r.resultCount }, slots: filled };
      }
    }
    // Banners: dyes add a base colour or a pattern layer (see items/decor.ts).
    if (cells.includes('lw:banner') && this.items.get('lw:banner')) {
      const banner = get(cells.indexOf('lw:banner'))?.data?.banner ?? null;
      const design = craftBanner(cells, banner, (item) => (this.items.get(item)?.tags.has('dye') ? /^lw:(\w+)_dye$/.exec(item)?.[1] ?? null : null));
      if (design) return { recipe: BANNER_RECIPE, result: { item: 'lw:banner', count: 1, data: { banner: design } }, slots: filled };
    }
    // Upgrades: the base item and the addition anywhere in a workbench grid, in either order.
    // The result keeps the base's per-stack data (wear, name).
    if (filled.length === 2 && size >= 3) {
      for (const [b, a] of [[filled[0]!, filled[1]!], [filled[1]!, filled[0]!]] as const) {
        const base = get(b);
        for (const r of base ? this.using(base.item) : []) {
          if (r.type !== 'upgrade' || !this.items.matches(cells[a]!, r.addition)) continue;
          const result = this.upgrade(base, get(a));
          if (result) return { recipe: r, result, slots: filled };
        }
      }
    }
    return null;
  }

  /** The processing recipe for an input in a machine, if any. */
  processing(machine: string, input: ItemStack | null): (Recipe & { type: 'processing' }) | null {
    if (!input) return null;
    for (const r of this.using(input.item)) {
      if (r.type === 'processing' && r.machine === machine && this.items.matches(input.item, r.input)) return r;
    }
    return null;
  }

  /** Upgrade result: the base keeps its per-stack data (damage, name). */
  upgrade(base: ItemStack | null, addition: ItemStack | null): ItemStack | null {
    if (!base || !addition) return null;
    for (const r of this.using(base.item)) {
      if (r.type !== 'upgrade' || !this.items.matches(base.item, r.base) || !this.items.matches(addition.item, r.addition)) continue;
      const out = cloneStack(base);
      out.item = r.result.item;
      out.count = 1;
      // Keep the same fraction of durability on the new item.
      const oldMax = this.items.get(base.item)?.durability ?? 0;
      const newMax = this.items.get(r.result.item)?.durability ?? 0;
      if (out.data?.damage && oldMax > 0 && newMax > 0) out.data.damage = Math.min(newMax - 1, Math.round((out.data.damage / oldMax) * newMax));
      return out;
    }
    return null;
  }

  /** Text search over recipe outputs (name provided by the caller, e.g. localized). */
  search(query: string, nameOf: (itemId: string) => string): Recipe[] {
    const q = query.trim().toLowerCase();
    if (!q) return [...this.all];
    return this.all.filter((r) => r.result.item.includes(q) || nameOf(r.result.item).toLowerCase().includes(q));
  }
}

export const ingredientsOf = (r: RawRecipe): string[] => {
  switch (r.type) {
    case 'shaped':
      return r.pattern.join('').split('').filter((c) => c !== ' ').map((c) => r.key[c]!);
    case 'shapeless':
      return r.ingredients;
    case 'processing':
    case 'cutting':
      return [r.input];
    case 'upgrade':
      return [r.base, r.addition];
  }
};
