/**
 * Recipe book filling: turning a recipe into "which ingredient goes in which slot" for a window,
 * and choosing real stacks from an inventory to satisfy it.
 *
 * Shared by the server (which performs the fill as one inventory transaction) and the client
 * (which only uses it to show which recipes can be made right now).
 */
import { canMerge, cloneStack, type ItemRegistry, type ItemStack } from '../items/items.ts';
import { isFurnace, type FurnaceKind } from '../items/windows.ts';
import { MACHINES } from '../machines/processing.ts';
import type { Recipe } from './recipes.ts';

/** Window kinds the recipe book works in. */
export type FillKind = 'player' | 'workbench' | FurnaceKind;

/**
 * The ingredient (item id or "#tag") for each target slot of the window, or null when the recipe
 * cannot be made there. Player inventory grid is 2x2, workbench 3x3 (shaped recipes go in the
 * top-left corner); the furnace has one input slot.
 */
export const recipePlan = (recipe: Recipe, kind: FillKind): (string | null)[] | null => {
  if (isFurnace(kind)) return recipe.type === 'processing' && recipe.machine === MACHINES[kind]!.recipes ? [recipe.input] : null;
  const size = kind === 'player' ? 2 : 3;
  const plan = new Array<string | null>(size * size).fill(null);
  switch (recipe.type) {
    case 'shaped':
      if (recipe.width > size || recipe.height > size) return null;
      for (let y = 0; y < recipe.height; y++) {
        for (let x = 0; x < recipe.width; x++) {
          const ch = recipe.pattern[y]![x] ?? ' ';
          if (ch !== ' ') plan[y * size + x] = recipe.key[ch]!;
        }
      }
      return plan;
    case 'shapeless':
      if (recipe.ingredients.length > size * size) return null;
      recipe.ingredients.forEach((ing, i) => (plan[i] = ing));
      return plan;
    case 'upgrade':
      if (size < 3) return null;
      plan[0] = recipe.base;
      plan[1] = recipe.addition;
      return plan;
    default:
      return null;
  }
};

interface Pool {
  proto: ItemStack;
  count: number;
}

const poolOf = (stacks: readonly (ItemStack | null | undefined)[]): Pool[] => {
  const pools: Pool[] = [];
  for (const s of stacks) {
    if (!s) continue;
    const p = pools.find((q) => canMerge(q.proto, s));
    if (p) p.count += s.count;
    else pools.push({ proto: { ...cloneStack(s), count: 1 }, count: s.count });
  }
  return pools;
};

/**
 * Picks a stack of `times` items for every ingredient slot of `plan` from `stacks`, never using
 * an item twice. Each slot is filled with identical items (same id and data) so it is one stack.
 * Returns the chosen stack per plan slot (null where the plan is empty), or null if it cannot.
 */
export const assignIngredients = (items: ItemRegistry, plan: readonly (string | null)[], stacks: readonly (ItemStack | null | undefined)[], times: number): (ItemStack | null)[] | null => {
  if (times < 1) return null;
  const pools = poolOf(stacks);
  const out: (ItemStack | null)[] = [];
  for (const ing of plan) {
    if (ing === null) {
      out.push(null);
      continue;
    }
    // Prefer the most plentiful matching item so mixed tag ingredients use one kind where possible.
    let best: Pool | null = null;
    for (const p of pools) {
      if (p.count < times || items.maxStack(p.proto.item) < times || !items.matches(p.proto.item, ing)) continue;
      if (!best || p.count > best.count) best = p;
    }
    if (!best) return null;
    best.count -= times;
    out.push({ ...cloneStack(best.proto), count: times });
  }
  return out;
};

/** The largest number of times (up to `cap`) the plan can be filled from `stacks`; 0 if never. */
export const maxFillTimes = (items: ItemRegistry, plan: readonly (string | null)[], stacks: readonly (ItemStack | null | undefined)[], cap = 64): number => {
  for (let t = cap; t >= 1; t--) if (assignIngredients(items, plan, stacks, t)) return t;
  return 0;
};
