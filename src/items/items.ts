/**
 * Items and item stacks.
 *
 * An item *definition* is immutable data (data/items.json, plus one block item generated for every
 * placeable block). An item *stack* is runtime data: which item, how many, and per-stack data such
 * as remaining durability. Stacks are plain objects so they serialise and cross threads unchanged.
 */
import { sanitizeBanner, sanitizeBook, type BannerDesign, type BookData } from './decor.ts';
import { sanitizeRunes, type RuneId } from './runes.ts';
import { ValidationReport } from '../core/errors.ts';
import { Registry, isValidId } from '../core/registry.ts';
import type { BlockRegistry } from '../blocks/registry.ts';
import { isEffectId } from '../survival/effects.ts';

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

export const ARMOR_SLOTS = ['head', 'chest', 'legs', 'feet'] as const;
export type ArmorSlot = (typeof ARMOR_SLOTS)[number];

export interface ArmorInfo {
  /** Which body slot it is worn in (0 head .. 3 feet in the player's armor slots). */
  readonly slot: ArmorSlot;
  /** Armor points while worn (a full set of the best material totals 20). */
  readonly defense: number;
  /** Reduces how much a large hit cuts through armor. */
  readonly toughness: number;
  readonly durability: number;
}

export interface RawItemDef {
  id: string;
  texture?: string;
  maxStack?: number;
  tags?: string[];
  tool?: ToolInfo;
  armor?: ArmorInfo;
  food?: FoodDef;
  /** Fluid block a full bucket pours out. */
  places?: string;
  /** Block this item plants or places (seeds, sweetroot), when it is not itself a block. */
  plants?: string;
  /** Creature put down by using this item (vehicles). */
  spawns?: string;
  /** Uses before it breaks, for items that wear but are neither tools nor armor (bows). */
  durability?: number;
  /** Burn time in ticks when used as furnace fuel. */
  fuel?: number;
}

export interface FoodDef {
  /** Food points restored (0..20). */
  readonly nutrition: number;
  /** Saturation gained per food point (0..2). */
  readonly saturation: number;
  readonly alwaysEdible?: boolean;
  /** Ticks to eat (default 32). */
  readonly eatTicks?: number;
  /** Status effects given when eaten. */
  readonly effects?: readonly { id: string; seconds: number; level: number }[];
}

export interface ItemDef {
  readonly id: string;
  readonly index: number;
  readonly maxStack: number;
  readonly tags: ReadonlySet<string>;
  readonly tool: ToolInfo | null;
  readonly armor: ArmorInfo | null;
  readonly food: FoodDef | null;
  /** Uses before it breaks (tools and armor); 0 when the item does not wear. */
  readonly durability: number;
  readonly fuel: number;
  /** Texture for the icon; empty for block items (their icon is drawn from the block). */
  readonly texture: string;
  /** Block placed by this item, or empty. */
  readonly block: string;
  /** Fluid a full bucket pours out, or empty. */
  readonly places: string;
  /** Creature put down by using this item, or empty. */
  readonly spawns: string;
}

/** Per-stack data that is not implied by the item id. Kept small and explicit. */
export interface StackData {
  /** Damage taken so far (0 = new). Only for items with durability. */
  damage?: number;
  /** Player-given name, already sanitised. */
  name?: string;
  /** A banner's design (banner items). */
  banner?: BannerDesign;
  /** Pages, and once signed the title and author (notebooks and signed books). */
  book?: BookData;
  /** Runes set into the item, by level. */
  runes?: Partial<Record<RuneId, number>>;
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
      if (b.modelType === 'none' || b.modelType === 'fluid' || b.tags.has('dev') || b.tags.has('noitem')) continue;
      add({ id: b.id, maxStack: 64, tags: new Set(['block', ...b.tags]), tool: null, armor: null, food: null, durability: 0, fuel: b.tags.has('flammable') && b.tags.has('mineable') ? 300 : b.tags.has('sapling') ? 100 : 0, texture: '', block: b.id, places: '', spawns: '' });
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
      const tags = new Set(r.tags ?? []);
      if (r.armor) {
        const a = r.armor;
        if (!ARMOR_SLOTS.includes(a.slot)) report.error(`${where}: unknown armor slot "${a.slot}"`);
        if (!(a.defense >= 0 && a.defense <= 20) || !(a.toughness >= 0 && a.toughness <= 20) || !(Number.isInteger(a.durability) && a.durability > 0)) report.error(`${where}: armor needs defense and toughness of 0..20 and a positive whole durability`);
        if (maxStack !== 1) report.error(`${where}: armor must have maxStack 1`);
        if (r.tool) report.error(`${where}: an item cannot be both a tool and armor`);
        tags.add('armor');
        tags.add(`armor_${a.slot}`);
      }
      if (r.food) {
        const f = r.food;
        if (!(Number.isInteger(f.nutrition) && f.nutrition >= 0 && f.nutrition <= 20) || !(f.saturation >= 0 && f.saturation <= 2)) report.error(`${where}: food needs a whole nutrition of 0..20 and a saturation of 0..2`);
        if (f.eatTicks !== undefined && !(Number.isInteger(f.eatTicks) && f.eatTicks >= 1 && f.eatTicks <= 200)) report.error(`${where}: eatTicks must be 1..200`);
        for (const e of f.effects ?? []) {
          if (!isEffectId(e.id) || !(e.seconds > 0 && e.seconds <= 3600) || !(Number.isInteger(e.level) && e.level >= 1 && e.level <= 5)) report.error(`${where}: food effect needs a known id, 1..3600 seconds and level 1..5`);
        }
        tags.add('food');
      }
      if (r.plants !== undefined && !blocks.defs.has(r.plants)) report.error(`${where}: "plants" names an unknown block`);
      if (r.places !== undefined && !(blocks.defs.get(r.places)?.fluid)) report.error(`${where}: "places" must name a fluid block`);
      if (r.durability !== undefined && (!(Number.isInteger(r.durability) && r.durability > 0) || maxStack !== 1)) report.error(`${where}: durability must be a positive whole number on an item with maxStack 1`);
      if (r.fuel !== undefined && !(r.fuel > 0)) report.error(`${where}: fuel must be a positive number of ticks`);
      add({ id: r.id, maxStack, tags, tool: r.tool ?? null, armor: r.armor ?? null, food: r.food ?? null, durability: r.tool?.durability ?? r.armor?.durability ?? r.durability ?? 0, fuel: r.fuel ?? 0, texture: r.texture ?? '', block: r.plants ?? '', places: r.places ?? '', spawns: r.spawns ?? '' });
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
      if (def.durability > 0 && typeof d.damage === 'number' && Number.isInteger(d.damage) && d.damage > 0 && d.damage < def.durability) data.damage = d.damage;
      if (typeof d.name === 'string') {
        const name = sanitizeName(d.name);
        if (name) data.name = name;
      }
      if (def.tags.has('banner') && d.banner) data.banner = sanitizeBanner(d.banner);
      if (def.tags.has('book') && d.book) {
        const book = sanitizeBook(d.book);
        if (book) data.book = book;
      }
      const runes = sanitizeRunes(def, d.runes);
      if (runes) data.runes = runes;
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
  return da.damage === db.damage && da.name === db.name && JSON.stringify(da.banner ?? null) === JSON.stringify(db.banner ?? null) && JSON.stringify(da.book ?? null) === JSON.stringify(db.book ?? null) && JSON.stringify(da.runes ?? null) === JSON.stringify(db.runes ?? null);
};

export const durabilityLeft = (reg: ItemRegistry, s: ItemStack): number | null => {
  const max = reg.get(s.item)?.durability ?? 0;
  return max > 0 ? max - (s.data?.damage ?? 0) : null;
};

/** Total armor points and toughness of worn armor stacks (any order; non-armor is ignored). */
export const armorTotals = (reg: ItemRegistry, worn: readonly (ItemStack | null | undefined)[]): { defense: number; toughness: number } => {
  let defense = 0;
  let toughness = 0;
  for (const s of worn) {
    const a = s ? reg.get(s.item)?.armor : null;
    if (!a) continue;
    defense += a.defense;
    toughness += a.toughness;
  }
  return { defense: Math.min(20, defense), toughness };
};

/**
 * Damage left after armor. The share blocked is defense / (defense + 8 + hardness), where a hit's
 * hardness is twice its damage, softened by toughness; so armor matters most against many small
 * hits, and tough armor holds up better against big ones. At most 80% is ever blocked.
 * Used by the damage pipeline.
 */
export const damageAfterArmor = (damage: number, defense: number, toughness: number): number => {
  if (damage <= 0) return 0;
  if (defense <= 0) return damage;
  const hardness = (damage * 2) / (1 + toughness / 4);
  return damage * (1 - Math.min(0.8, defense / (defense + 8 + hardness)));
};
