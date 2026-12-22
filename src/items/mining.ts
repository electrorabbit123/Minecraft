/**
 * The single calculation path for breaking blocks. Every block uses the same rules:
 *
 *   effective   the held tool's type matches the block's tool (or shears on leaves/plants)
 *   canHarvest  block does not require a tool, or the tool is effective and its tier is enough
 *   speed       tool speed if effective, else 1; x0.2 when submerged, x0.2 when airborne
 *   per tick    speed / hardness / (canHarvest ? 30 : 100)
 *   ticks       ceil(1 / per tick); hardness 0 breaks instantly; negative hardness never breaks
 *
 * Shared by the server (to validate how long a dig took) and the client (to animate progress).
 */
import type { BlockDef, BlockRegistry } from '../blocks/registry.ts';
import type { ItemRegistry, ItemStack } from './items.ts';
import { runeLevel } from './runes.ts';

export interface MiningConditions {
  submerged: boolean;
  onGround: boolean;
  /** Extra multiplier from effects or enchantments (1 = none). */
  speedMultiplier?: number;
}

export const UNBREAKABLE = Number.POSITIVE_INFINITY;

const toolOf = (items: ItemRegistry, held: ItemStack | null) => (held ? (items.get(held.item)?.tool ?? null) : null);

export const isEffective = (items: ItemRegistry, def: BlockDef, held: ItemStack | null): boolean => {
  const tool = toolOf(items, held);
  if (!tool) return false;
  if (tool.type === def.tool) return true;
  // Shears cut soft blocks quickly even though no block lists them as its tool.
  return tool.type === 'shears' && (def.tags.has('leaves') || def.tags.has('plant'));
};

export const canHarvest = (items: ItemRegistry, def: BlockDef, held: ItemStack | null): boolean => {
  if (!def.requiresTool) return true;
  const tool = toolOf(items, held);
  return !!tool && tool.type === def.tool && tool.tier >= def.tier;
};

/** Ticks needed to break `state` with `held`. Infinity for unbreakable blocks. */
export const breakTicks = (blocks: BlockRegistry, items: ItemRegistry, state: number, held: ItemStack | null, cond: MiningConditions): number => {
  const def = blocks.defOf(state);
  if (def.hardness < 0) return UNBREAKABLE;
  if (def.hardness === 0) return 0;
  const tool = toolOf(items, held);
  const swift = runeLevel(held, 'swift');
  let speed = isEffective(items, def, held) && tool ? tool.speed + (swift > 0 ? swift * swift + 1 : 0) : 1;
  speed *= cond.speedMultiplier ?? 1;
  if (cond.submerged) speed *= 0.2;
  if (!cond.onGround) speed *= 0.2;
  const perTick = speed / def.hardness / (canHarvest(items, def, held) ? 30 : 100);
  // A block that would break within one tick breaks immediately.
  return perTick >= 1 ? 0 : Math.ceil(1 / perTick);
};

/**
 * Durability spent by an action. Mining a block that breaks instantly costs nothing; weapons
 * used as tools and tools used as weapons wear twice as fast, as is conventional.
 */
export const wearFor = (items: ItemRegistry, held: ItemStack | null, action: 'mine' | 'mine_instant' | 'attack'): number => {
  const tool = toolOf(items, held);
  if (!tool) return 0;
  if (action === 'mine_instant') return 0;
  if (action === 'attack') return tool.type === 'sword' ? 1 : 2;
  return tool.type === 'sword' ? 2 : 1;
};

/**
 * Applies wear to a stack. Returns the updated stack, or null when it breaks (the caller removes
 * it atomically in the same inventory change).
 */
export const applyWear = (items: ItemRegistry, stack: ItemStack, amount: number, random: () => number = Math.random): ItemStack | null => {
  const max = items.get(stack.item)?.durability ?? 0;
  if (max <= 0 || amount <= 0) return stack;
  // Enduring: at level n only one use in n + 1 wears the item.
  const enduring = runeLevel(stack, 'enduring');
  if (enduring > 0 && random() * (enduring + 1) >= 1) return stack;
  const damage = (stack.data?.damage ?? 0) + amount;
  if (damage >= max) return null;
  return { ...stack, data: { ...stack.data, damage } };
};
