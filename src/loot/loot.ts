/**
 * Loot tables: every block drop, mob drop, chest fill and fishing result comes from one of these.
 *
 * A table has pools; each pool rolls N times and picks one entry per roll by weight. Entries are
 * items, nothing ("empty"), or "alternatives" (the first child whose conditions pass). Conditions
 * and functions read a LootContext, which carries everything that can affect the outcome; there
 * are no hidden globals. Rolls use the caller's Random, so outcomes are reproducible in tests.
 */
import { GameError, ValidationReport } from '../core/errors.ts';
import type { Random } from '../core/rng.ts';
import type { BlockRegistry } from '../blocks/registry.ts';
import type { ItemRegistry, ItemStack } from '../items/items.ts';

export interface LootContext {
  random: Random;
  /** Tool used, if any. */
  tool?: ItemStack | null;
  /** Enchantment levels on the tool, by id (e.g. "silk_touch", "ore_bonus"). */
  enchantments?: Readonly<Record<string, number>>;
  /** Block state being broken. */
  blockState?: number;
  /** Explosion radius when the block was destroyed by an explosion. */
  explosionRadius?: number;
  killedByPlayer?: boolean;
  biome?: string;
  difficulty?: number;
}

type Condition =
  | { condition: 'random_chance'; chance: number }
  | { condition: 'tool'; type?: string; tag?: string }
  | { condition: 'not_tool'; type?: string; tag?: string }
  | { condition: 'silk_touch' }
  | { condition: 'block_property'; property: string; value: string }
  | { condition: 'killed_by_player' }
  | { condition: 'survives_explosion' };

type LootFunction =
  | { function: 'set_count'; min: number; max: number }
  | { function: 'set_count_by_property'; property: string; counts: Record<string, number>; default: number }
  | { function: 'ore_bonus' }
  | { function: 'limit_count'; max: number };

export interface LootEntry {
  type: 'item' | 'empty' | 'alternatives' | 'table';
  item?: string;
  /** For type "table": another table id whose results are inlined. */
  table?: string;
  weight?: number;
  conditions?: Condition[];
  functions?: LootFunction[];
  children?: LootEntry[];
}

export interface LootPool {
  rolls: number | { min: number; max: number };
  conditions?: Condition[];
  entries: LootEntry[];
}

export interface LootTable {
  pools: LootPool[];
}

const CONDITIONS = ['random_chance', 'tool', 'not_tool', 'silk_touch', 'block_property', 'killed_by_player', 'survives_explosion'];
const FUNCTIONS = ['set_count', 'set_count_by_property', 'ore_bonus', 'limit_count'];
const MAX_DEPTH = 8;

export class LootTables {
  private readonly tables = new Map<string, LootTable>();
  private readonly items: ItemRegistry;
  private readonly blocks: BlockRegistry;

  private constructor(items: ItemRegistry, blocks: BlockRegistry) {
    this.items = items;
    this.blocks = blocks;
  }

  static fromData(raw: Readonly<Record<string, LootTable>>, items: ItemRegistry, blocks: BlockRegistry): LootTables {
    const lt = new LootTables(items, blocks);
    const report = new ValidationReport();
    for (const [id, table] of Object.entries(raw)) {
      if (!/^[a-z0-9_/]+$/.test(id)) report.error(`loot table "${id}": invalid id`);
      if (!table || !Array.isArray(table.pools)) {
        report.error(`loot table "${id}": needs a pools array`);
        continue;
      }
      table.pools.forEach((pool, pi) => {
        const where = `loot table "${id}" pool ${pi}`;
        const rolls = pool.rolls;
        if (typeof rolls === 'number' ? !(rolls >= 0 && rolls <= 64) : !(rolls && rolls.min >= 0 && rolls.max >= rolls.min && rolls.max <= 64)) report.error(`${where}: rolls must be 0..64`);
        lt.validateConditions(pool.conditions, where, report);
        lt.validateEntries(pool.entries, where, report, raw, 0);
      });
      lt.tables.set(id, table);
    }
    // Every block that can be mined has a table: explicit, or "drops itself" when it has an item.
    for (const def of blocks.defs.values()) {
      const id = def.loot;
      if (lt.tables.has(id)) continue;
      lt.tables.set(id, items.get(def.id) ? { pools: [{ rolls: 1, entries: [{ type: 'item', item: def.id }] }] } : { pools: [] });
    }
    report.throwIfFailed('Loot tables', 'content');
    return lt;
  }

  private validateConditions(conds: Condition[] | undefined, where: string, report: ValidationReport): void {
    for (const c of conds ?? []) {
      if (!CONDITIONS.includes(c?.condition)) report.error(`${where}: unknown condition "${c?.condition}"`);
      if (c.condition === 'random_chance' && !(c.chance >= 0 && c.chance <= 1)) report.error(`${where}: chance must be 0..1`);
    }
  }

  private validateEntries(entries: LootEntry[] | undefined, where: string, report: ValidationReport, raw: Readonly<Record<string, LootTable>>, depth: number): void {
    if (!Array.isArray(entries) || entries.length === 0) return report.error(`${where}: needs at least one entry`);
    if (depth > MAX_DEPTH) return report.error(`${where}: entries nested too deeply`);
    for (const e of entries) {
      if (e.type === 'item' && !this.items.get(e.item ?? '')) report.error(`${where}: unknown item "${e.item}"`);
      if (e.type === 'table' && !raw[e.table ?? '']) report.error(`${where}: unknown table "${e.table}"`);
      if (e.type === 'alternatives') this.validateEntries(e.children, where, report, raw, depth + 1);
      if (!['item', 'empty', 'alternatives', 'table'].includes(e.type)) report.error(`${where}: unknown entry type "${e.type}"`);
      if (e.weight !== undefined && !(e.weight > 0)) report.error(`${where}: weight must be positive`);
      this.validateConditions(e.conditions, where, report);
      for (const f of e.functions ?? []) {
        if (!FUNCTIONS.includes(f?.function)) report.error(`${where}: unknown function "${f?.function}"`);
        if (f.function === 'set_count' && !(f.min >= 0 && f.max >= f.min && f.max <= 64)) report.error(`${where}: set_count needs 0 <= min <= max <= 64`);
      }
    }
  }

  has(id: string): boolean {
    return this.tables.has(id);
  }

  ids(): string[] {
    return [...this.tables.keys()].sort();
  }

  private test(conds: Condition[] | undefined, ctx: LootContext): boolean {
    for (const c of conds ?? []) {
      switch (c.condition) {
        case 'random_chance':
          if (!(ctx.random.float() < c.chance)) return false;
          break;
        case 'tool':
        case 'not_tool': {
          const def = ctx.tool ? this.items.get(ctx.tool.item) : undefined;
          const match = !!def && (c.type ? def.tool?.type === c.type : true) && (c.tag ? def.tags.has(c.tag) : true);
          if (match !== (c.condition === 'tool')) return false;
          break;
        }
        case 'silk_touch':
          if (!((ctx.enchantments?.silk_touch ?? 0) > 0)) return false;
          break;
        case 'block_property':
          if (ctx.blockState === undefined || this.blocks.getProperty(ctx.blockState, c.property) !== c.value) return false;
          break;
        case 'killed_by_player':
          if (!ctx.killedByPlayer) return false;
          break;
        case 'survives_explosion':
          if (ctx.explosionRadius && !(ctx.random.float() < 1 / ctx.explosionRadius)) return false;
          break;
      }
    }
    return true;
  }

  private applyFunctions(stack: ItemStack, fns: LootFunction[] | undefined, ctx: LootContext): ItemStack {
    let count = stack.count;
    for (const f of fns ?? []) {
      switch (f.function) {
        case 'set_count':
          count = ctx.random.range(f.min, f.max);
          break;
        case 'set_count_by_property': {
          const v = ctx.blockState === undefined ? undefined : this.blocks.getProperty(ctx.blockState, f.property);
          count = (v !== undefined ? f.counts[v] : undefined) ?? f.default;
          break;
        }
        case 'ore_bonus': {
          // Each level adds a chance of extra multiples (the fortune-like effect).
          const level = ctx.enchantments?.ore_bonus ?? 0;
          if (level > 0) count *= Math.max(1, ctx.random.int(level + 2));
          break;
        }
        case 'limit_count':
          count = Math.min(count, f.max);
          break;
      }
    }
    return { ...stack, count };
  }

  private rollEntry(e: LootEntry, ctx: LootContext, out: ItemStack[], depth: number): boolean {
    if (depth > MAX_DEPTH || !this.test(e.conditions, ctx)) return false;
    switch (e.type) {
      case 'empty':
        return true;
      case 'item': {
        const s = this.applyFunctions({ item: e.item!, count: 1 }, e.functions, ctx);
        if (s.count > 0) out.push(s);
        return true;
      }
      case 'alternatives':
        for (const child of e.children ?? []) if (this.rollEntry(child, ctx, out, depth + 1)) return true;
        return false;
      case 'table':
        out.push(...this.rollTable(e.table!, ctx, depth + 1));
        return true;
    }
  }

  private rollTable(id: string, ctx: LootContext, depth: number): ItemStack[] {
    const table = this.tables.get(id);
    if (!table) {
      throw new GameError(`Unknown loot table "${id}"`, { subsystem: 'content', code: 'loot.missing_table', context: { id } });
    }
    const out: ItemStack[] = [];
    for (const pool of table.pools) {
      if (!this.test(pool.conditions, ctx)) continue;
      const rolls = typeof pool.rolls === 'number' ? pool.rolls : ctx.random.range(pool.rolls.min, pool.rolls.max);
      for (let r = 0; r < rolls; r++) {
        const eligible = pool.entries;
        const total = eligible.reduce((n, e) => n + (e.weight ?? 1), 0);
        let pick = ctx.random.float() * total;
        for (const e of eligible) {
          pick -= e.weight ?? 1;
          if (pick < 0) {
            this.rollEntry(e, ctx, out, depth);
            break;
          }
        }
      }
    }
    return out;
  }

  /** Rolls a table. Results are merged per item and split into legal stack sizes. */
  roll(id: string, ctx: LootContext): ItemStack[] {
    const merged = new Map<string, number>();
    for (const s of this.rollTable(id, ctx, 0)) merged.set(s.item, (merged.get(s.item) ?? 0) + s.count);
    const out: ItemStack[] = [];
    for (const [item, total] of merged) {
      const max = this.items.maxStack(item);
      for (let left = total; left > 0; left -= max) out.push({ item, count: Math.min(max, left) });
    }
    return out;
  }

  /** Drops for breaking a block, honouring the harvest rule (right tool and tier where required). */
  blockDrops(state: number, ctx: LootContext, canHarvest: boolean): ItemStack[] {
    if (!canHarvest) return [];
    return this.roll(this.blocks.defOf(state).loot, { ...ctx, blockState: state });
  }

  /**
   * Runs a table many times and reports what comes out: the loot simulator tool from the spec.
   * `impossible` lists anything outside the registry or with an illegal count (should be empty).
   */
  simulate(id: string, makeCtx: (i: number) => LootContext, samples: number): { mean: Record<string, number>; variance: Record<string, number>; chanceAny: Record<string, number>; impossible: string[] } {
    const sums = new Map<string, number>();
    const squares = new Map<string, number>();
    const seen = new Map<string, number>();
    const impossible: string[] = [];
    for (let i = 0; i < samples; i++) {
      const per = new Map<string, number>();
      for (const s of this.roll(id, makeCtx(i))) {
        if (!this.items.get(s.item) || s.count < 1 || s.count > this.items.maxStack(s.item)) impossible.push(`${s.item} x${s.count}`);
        per.set(s.item, (per.get(s.item) ?? 0) + s.count);
      }
      for (const [item, n] of per) {
        sums.set(item, (sums.get(item) ?? 0) + n);
        squares.set(item, (squares.get(item) ?? 0) + n * n);
        seen.set(item, (seen.get(item) ?? 0) + 1);
      }
    }
    const mean: Record<string, number> = {};
    const variance: Record<string, number> = {};
    const chanceAny: Record<string, number> = {};
    for (const [item, s] of sums) {
      mean[item] = s / samples;
      variance[item] = squares.get(item)! / samples - mean[item]! ** 2;
      chanceAny[item] = seen.get(item)! / samples;
    }
    return { mean, variance, chanceAny, impossible };
  }
}
