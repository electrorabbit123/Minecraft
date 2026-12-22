/**
 * Brews: what a kettle turns a flask into. One ingredient treats up to three flasks at once.
 * Water becomes a kindled base, the base takes an effect, and an effect can then be made stronger
 * or longer (not both).
 */
import type { ItemStack } from '../items/items.ts';

export interface Brew {
  readonly base: string;
  readonly ingredient: string;
  readonly result: string;
}

/** Ingredient that gives the kindled base each effect. */
export const EFFECT_INGREDIENTS = {
  speed: 'lw:feather',
  haste: 'lw:blast_powder',
  jump_boost: 'lw:sweetroot',
  resistance: 'lw:hide',
  regeneration: 'lw:gilded_apple',
  water_breathing: 'lw:glintfin',
  fire_resistance: 'lw:scorchstone',
  slow_falling: 'lw:silk',
} as const;
/** Effects whose second level means something. */
export const STRONG_EFFECTS: readonly string[] = ['speed', 'haste', 'jump_boost', 'resistance', 'regeneration'];
export const STRONGER = 'lw:glimmer_shard';
export const LONGER = 'lw:azurite';

export const FLASKS_PER_BREW = 3;
export const BREW_TICKS = 400;

export const BREWS: readonly Brew[] = [
  { base: 'lw:water_flask', ingredient: 'lw:ember_shard', result: 'lw:kindled_brew' },
  ...Object.entries(EFFECT_INGREDIENTS).flatMap(([effect, ingredient]) => {
    const result = `lw:brew_${effect}`;
    return [
      { base: 'lw:kindled_brew', ingredient, result },
      { base: result, ingredient: LONGER, result: `${result}_long` },
      ...(STRONG_EFFECTS.includes(effect) ? [{ base: result, ingredient: STRONGER, result: `${result}_strong` }] : []),
    ];
  }),
];

export const isBrewBase = (item: string): boolean => BREWS.some((b) => b.base === item);
export const isBrewIngredient = (item: string): boolean => BREWS.some((b) => b.ingredient === item);
export const findBrew = (base: ItemStack | null | undefined, ingredient: ItemStack | null | undefined): Brew | undefined =>
  BREWS.find((b) => b.base === base?.item && b.ingredient === ingredient?.item);
