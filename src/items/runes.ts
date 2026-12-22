/**
 * Runes: enchantments set into tools, weapons and armor at a Rune Table for experience levels and
 * gold. They live in the stack's data as { id: level }. The table lists every rune that fits.
 */
import type { ItemDef, ItemRegistry, ItemStack } from './items.ts';

export interface RuneDef {
  readonly max: number;
  readonly fits: (def: ItemDef) => boolean;
  /** Rune that cannot share an item with this one. */
  readonly excludes?: RuneId;
}

const tool = (...types: string[]) => (d: ItemDef): boolean => d.tool !== null && types.includes(d.tool.type);

export const RUNE_IDS = ['swift', 'enduring', 'keen', 'searing', 'bounty', 'gentle', 'warding', 'featherstep', 'force'] as const;
export type RuneId = (typeof RUNE_IDS)[number];

export const RUNES: Readonly<Record<RuneId, RuneDef>> = {
  swift: { max: 4, fits: tool('pickaxe', 'axe', 'shovel', 'hoe', 'shears') },
  enduring: { max: 3, fits: (d) => d.durability > 0 },
  keen: { max: 4, fits: tool('sword', 'axe') },
  searing: { max: 2, fits: tool('sword') },
  bounty: { max: 3, fits: tool('pickaxe'), excludes: 'gentle' },
  gentle: { max: 1, fits: tool('pickaxe', 'axe', 'shovel'), excludes: 'bounty' },
  warding: { max: 4, fits: (d) => d.armor !== null },
  featherstep: { max: 3, fits: (d) => d.armor?.slot === 'feet' },
  force: { max: 4, fits: (d) => d.tags.has('bow') },
};

/** Different runes one item can hold. */
export const MAX_RUNES = 3;
export const RUNE_MATERIAL = 'lw:gold_ingot';

export const runeLevel = (stack: ItemStack | null | undefined, id: RuneId): number => stack?.data?.runes?.[id] ?? 0;

export interface RuneOffer {
  readonly id: RuneId;
  /** The level it would get. */
  readonly level: number;
  /** Experience levels and gold it costs. */
  readonly levels: number;
  readonly gold: number;
}

/** Every rune that can be added to (or raised on) this item now. */
export const runeOffers = (items: ItemRegistry, stack: ItemStack | null | undefined): RuneOffer[] => {
  const def = stack ? items.get(stack.item) : undefined;
  if (!def || !stack) return [];
  const held = Object.keys(stack.data?.runes ?? {}).length;
  return RUNE_IDS.flatMap((id) => {
    const rune = RUNES[id];
    const level = runeLevel(stack, id) + 1;
    if (!rune.fits(def) || level > rune.max || (level === 1 && held >= MAX_RUNES) || (rune.excludes && runeLevel(stack, rune.excludes) > 0)) return [];
    return [{ id, level, levels: level * 3, gold: level }];
  });
};

/** Runes from outside (save file, network): known, fitting, in range and within the limits. */
export const sanitizeRunes = (def: ItemDef, raw: unknown): Partial<Record<RuneId, number>> | null => {
  if (typeof raw !== 'object' || raw === null) return null;
  const out: Partial<Record<RuneId, number>> = {};
  for (const id of RUNE_IDS) {
    const level = (raw as Record<string, unknown>)[id];
    const { max, fits, excludes } = RUNES[id];
    if (typeof level !== 'number' || !Number.isInteger(level) || level < 1 || !fits(def) || (excludes && out[excludes]) || Object.keys(out).length >= MAX_RUNES) continue;
    out[id] = Math.min(level, max);
  }
  return Object.keys(out).length > 0 ? out : null;
};

/** Share of damage let through by warding on worn armor (and featherstep, for falls). */
export const runeProtection = (worn: readonly (ItemStack | null | undefined)[], fall: boolean): number => {
  const sum = (id: RuneId): number => worn.reduce((n, s) => n + runeLevel(s, id), 0);
  return (1 - 0.03 * sum('warding')) * (fall ? 1 - 0.2 * sum('featherstep') : 1);
};
