/**
 * Items and item stacks.
 *
 * An item *definition* is immutable data (data/items.json, plus one block item generated for every
 * placeable block). An item *stack* is runtime data: which item, how many, and per-stack data such
 * as remaining durability. Stacks are plain objects so they serialise and cross threads unchanged.
 */
import { ValidationReport } from '../core/errors.ts';
import { Registry, isValidId } from '../core/registry.ts';
import type { BlockRegistry } from '../blocks/registry.ts';

export const TOOL_TYPES = ['pickaxe', 'axe', 'shovel', 'hoe', 'sword', 'shears'] as const;
export type ToolType = (typeof TOOL_TYPES)[number];

export interface ToolInfo {
  readonly type: ToolType;
  /** 0 wood, 1 stone, 2 iron, 3 azurite, 4 glimmer. */
  readonly tier: number;
  /** Mining speed multiplier on blocks this tool is effective against. */
  readonly speed: number;
  readonly durability: number;
  readonly damage: number;
  readonly attackSpeed: number;
}

export interface RawItemDef {
  id: string;
  texture?: string;
  maxStack?: number;
  tags?: string[];
  tool?: ToolInfo;
  /** Burn time in ticks when used as furnace fuel. */
  fuel?: number;
}

export interface ItemDef {
  readonly id: string;
  readonly index: number;
  readonly maxStack: number;
  readonly tags: ReadonlySet<string>;
  readonly tool: ToolInfo | null;
  readonly fuel: number;
  /** Texture for the icon; empty for block items (their icon is drawn from the block). */
  readonly texture: string;
  /** Block placed by this item, or empty. */
  readonly block: string;
}

/** Per-stack data that is not implied by the item id. Kept small and explicit. */
export interface StackData {
  /** Damage taken so far (0 = new). Only for items with durability. */
  damage?: number;
  /** Player-given name, already sanitised. */
  name?: string;
}

export interface ItemStack {
  item: string;
  count: number;
  data?: StackData;
}

export const MAX_STACK_LIMIT = 64;

export class ItemRegistry {
  readonly defs = new Registry<ItemDef>('item');
  private readonly tagIndex = new Map<string, string[]>();

  static fromData(raw: readonly RawItemDef[], blocks: BlockRegistry, textureNames: ReadonlySet<string> | null = null): ItemRegistry {
    const reg = new ItemRegistry();
    const report = new ValidationReport();
    const add = (def: Omit<ItemDef, 'index'>): void => {
      try {
        reg.defs.register({ ...def, index: reg.defs.size });
      } catch (e) {
        report.error((e as Error).message);
      }
    };
    // One block item per placeable block, carrying the block's tags plus "block".
    for (const b of blocks.defs.values()) {
      if (b.modelType === 'none' || b.modelType === 'fluid' || b.tags.has('dev')) continue;
      add({ id: b.id, maxStack: 64, tags: new Set(['block', ...b.tags]), tool: null, fuel: b.tags.has('flammable') && b.tags.has('mineable') ? 300 : b.tags.has('sapling') ? 100 : 0, texture: '', block: b.id });
    }
    for (const r of raw) {
      const where = `item "${r?.id}"`;
      if (!r || !isValidId(r.id)) {
        report.error(`${where}: invalid identifier`);
        continue;
      }
      if (reg.defs.has(r.id)) {
        report.error(`${where}: duplicate identifier (already defined${blocks.defs.has(r.id) ? ' as a block item' : ''})`);
        continue;
      }
      const maxStack = r.maxStack ?? 64;
      if (!Number.isInteger(maxStack) || maxStack < 1 || maxStack > MAX_STACK_LIMIT) report.error(`${where}: maxStack must be 1..${MAX_STACK_LIMIT}`);
      if (!r.texture) report.error(`${where}: needs a texture`);
      else if (textureNames && !textureNames.has(r.texture)) report.error(`${where}: texture "${r.texture}" does not exist`);
      if (r.tool) {
        const tl = r.tool;
        if (!TOOL_TYPES.includes(tl.type)) report.error(`${where}: unknown tool type "${tl.type}"`);
        if (!(tl.durability > 0) || !(tl.speed > 0) || !(tl.tier >= 0 && tl.tier <= 4)) report.error(`${where}: tool needs positive durability and speed and a tier of 0..4`);
        if (maxStack !== 1) report.error(`${where}: tools must have maxStack 1`);
      }
      if (r.fuel !== undefined && !(r.fuel > 0)) report.error(`${where}: fuel must be a positive number of ticks`);
      add({ id: r.id, maxStack, tags: new Set(r.tags ?? []), tool: r.tool ?? null, fuel: r.fuel ?? 0, texture: r.texture ?? '', block: '' });
    }
    report.throwIfFailed('Item definitions', 'registry');
    reg.defs.freeze();
    for (const d of reg.defs.values()) for (const tag of d.tags) reg.tagIndex.set(tag, [...(reg.tagIndex.get(tag) ?? []), d.id]);
    return reg;
  }

  get(id: string): ItemDef | undefined {
    return this.defs.get(id);
  }

  require(id: string): ItemDef {
    return this.defs.require(id);
  }

  /** Item ids carrying a tag (used by recipes like "#planks"). */
  withTag(tag: string): readonly string[] {
    return this.tagIndex.get(tag) ?? [];
  }

  /** Whether an item matches an ingredient: an exact id, or "#tag". */
  matches(itemId: string, ingredient: string): boolean {
    if (ingredient.startsWith('#')) return this.defs.get(itemId)?.tags.has(ingredient.slice(1)) ?? false;
    return itemId === ingredient;
  }

  maxStack(itemId: string): number {
    return this.defs.get(itemId)?.maxStack ?? 1;
  }

  /**
   * Validates a stack from outside (save file, network). Returns a clean copy or null.
   * Unknown items, impossible counts and malformed data are rejected rather than repaired upward.
   */
  sanitize(raw: unknown): ItemStack | null {
    if (typeof raw !== 'object' || raw === null) return null;
    const r = raw as Record<string, unknown>;
    if (typeof r.item !== 'string' || !this.defs.has(r.item)) return null;
    const def = this.defs.get(r.item)!;
    if (typeof r.count !== 'number' || !Number.isInteger(r.count) || r.count < 1) return null;
    const stack: ItemStack = { item: r.item, count: Math.min(r.count, def.maxStack) };
    const d = r.data as Record<string, unknown> | undefined;
    if (d && typeof d === 'object') {
      const data: StackData = {};
      if (def.tool && typeof d.damage === 'number' && Number.isInteger(d.damage) && d.damage > 0 && d.damage < def.tool.durability) data.damage = d.damage;
      if (typeof d.name === 'string') {
        const name = sanitizeName(d.name);
        if (name) data.name = name;
      }
      if (Object.keys(data).length > 0) stack.data = data;
    }
    return stack;
  }
}

/** Player-authored names: printable text only, bounded length. Never interpreted as markup. */
export const sanitizeName = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, 40);

export const cloneStack = (s: ItemStack): ItemStack => (s.data ? { item: s.item, count: s.count, data: { ...s.data } } : { item: s.item, count: s.count });

/** Two stacks can merge when they are the same item with identical per-stack data. */
export const canMerge = (a: ItemStack, b: ItemStack): boolean => {
  if (a.item !== b.item) return false;
  const da = a.data ?? {};
  const db = b.data ?? {};
  return da.damage === db.damage && da.name === db.name;
};

export const durabilityLeft = (reg: ItemRegistry, s: ItemStack): number | null => {
  const tool = reg.get(s.item)?.tool;
  return tool ? tool.durability - (s.data?.damage ?? 0) : null;
};
