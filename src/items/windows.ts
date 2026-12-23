/**
 * The window layouts players can open. Slot order here is the protocol: the client lays out the
 * same indices. Each builder returns a Window plus the ranges the UI needs.
 */
import { MACHINES } from '../machines/processing.ts';
import { isBrewBase, isBrewIngredient } from '../machines/brewing.ts';
import type { RecipeBook } from '../crafting/recipes.ts';
import { Container, PLAYER_ARMOR_START, PLAYER_HOTBAR, PLAYER_MAIN, PLAYER_OFFHAND, Window, type OutputProvider, type SlotRef } from './inventory.ts';
import type { ItemRegistry, ItemStack } from './items.ts';
import { RUNE_IDS, RUNES } from './runes.ts';

/** Windows with something to heat, fuel and an output. */
export type FurnaceKind = 'furnace' | 'smoker' | 'blast_furnace';
export const isFurnace = (kind: string): kind is FurnaceKind => kind === 'furnace' || kind === 'smoker' || kind === 'blast_furnace';
export type WindowKind = 'player' | 'workbench' | 'chest' | FurnaceKind | 'dispenser' | 'dropper' | 'hopper' | 'trade' | 'runes' | 'kettle';

export interface WindowLayout {
  kind: WindowKind;
  /** Named slot ranges [start, end) for the UI. */
  ranges: Record<string, [number, number]>;
}

const playerSlots = (inv: Container, withArmor: boolean): SlotRef[] => {
  const refs: SlotRef[] = [];
  if (withArmor) for (let a = 0; a < 4; a++) refs.push({ container: inv, index: PLAYER_ARMOR_START + a, role: 'armor', group: 'player', armor: a });
  for (let i = PLAYER_HOTBAR; i < PLAYER_MAIN; i++) refs.push({ container: inv, index: i, role: 'normal', group: 'player' });
  for (let i = 0; i < PLAYER_HOTBAR; i++) refs.push({ container: inv, index: i, role: 'normal', group: 'player' });
  if (withArmor) refs.push({ container: inv, index: PLAYER_OFFHAND, role: 'offhand', group: 'player' });
  return refs;
};

/** Crafting output over grid slots [start, start+size*size). */
const craftingOutput = (book: RecipeBook, start: number, size: number): OutputProvider => ({
  peek: (get) => {
    const m = book.matchGrid((i) => get(start + i), size);
    return m ? m.result : null;
  },
  consume: (get, set) => {
    const m = book.matchGrid((i) => get(start + i), size);
    if (!m) return null;
    const consumed: ItemStack[] = [];
    for (const i of m.slots) {
      const s = get(start + i)!;
      consumed.push({ item: s.item, count: 1 });
      set(start + i, s.count > 1 ? { ...s, count: s.count - 1 } : null);
    }
    return { consumed, produced: [] };
  },
});

const gridRefs = (grid: Container): SlotRef[] => grid.slots.map((_, i) => ({ container: grid, index: i, role: 'input' as const, group: 'crafting' }));

/** Player inventory: 2x2 grid [0,4), output 4, armor [5,9), storage [9,36), hotbar [36,45), offhand 45. */
export const playerWindow = (id: number, items: ItemRegistry, book: RecipeBook, inv: Container, grid2: Container): { window: Window; layout: WindowLayout } => {
  const out = new Container(1);
  const refs = [...gridRefs(grid2), { container: out, index: 0, role: 'output' as const, group: 'crafting' }, ...playerSlots(inv, true)];
  const window = new Window(id, items, refs);
  window.outputs.set(4, craftingOutput(book, 0, 2));
  return { window, layout: { kind: 'player', ranges: { grid: [0, 4], output: [4, 5], armor: [5, 9], storage: [9, 36], hotbar: [36, 45], offhand: [45, 46] } } };
};

/** Workbench: 3x3 grid [0,9), output 9, storage [10,37), hotbar [37,46). */
export const workbenchWindow = (id: number, items: ItemRegistry, book: RecipeBook, inv: Container, grid3: Container): { window: Window; layout: WindowLayout } => {
  const out = new Container(1);
  const refs = [...gridRefs(grid3), { container: out, index: 0, role: 'output' as const, group: 'crafting' }, ...playerSlots(inv, false)];
  const window = new Window(id, items, refs);
  window.outputs.set(9, craftingOutput(book, 0, 3));
  return { window, layout: { kind: 'workbench', ranges: { grid: [0, 9], output: [9, 10], storage: [10, 37], hotbar: [37, 46] } } };
};

/** Chest (and other plain storage): container [0,n), storage [n,n+27), hotbar [n+27,n+36). */
export const chestWindow = (id: number, items: ItemRegistry, inv: Container, chest: Container, kind: 'chest' | 'dispenser' | 'dropper' | 'hopper' = 'chest'): { window: Window; layout: WindowLayout } => {
  const refs: SlotRef[] = [...chest.slots.map((_, i) => ({ container: chest, index: i, role: 'normal' as const, group: 'container' })), ...playerSlots(inv, false)];
  return { window: new Window(id, items, refs), layout: { kind, ranges: { container: [0, chest.size], storage: [chest.size, chest.size + 27], hotbar: [chest.size + 27, chest.size + 36] } } };
};

/** Rune table: the item 0, storage [1,28), hotbar [28,37). Runes are chosen from a list beside it. */
export const runeWindow = (id: number, items: ItemRegistry, inv: Container): { window: Window; layout: WindowLayout } => {
  const refs: SlotRef[] = [{ container: new Container(1), index: 0, role: 'input', group: 'container' }, ...playerSlots(inv, false)];
  const window = new Window(id, items, refs);
  window.accepts = (slot, stack) => slot !== 0 || RUNE_IDS.some((r) => RUNES[r].fits(items.require(stack.item)));
  return { window, layout: { kind: 'runes', ranges: { input: [0, 1], storage: [1, 28], hotbar: [28, 37] } } };
};

/** Kettle: flasks 0, fuel 1, output 2 (take-only), ingredient 3, storage [4,31), hotbar [31,40). */
export const kettleWindow = (id: number, items: ItemRegistry, inv: Container, kettle: Container): { window: Window; layout: WindowLayout } => {
  const roles = ['input', 'fuel', 'normal', 'input'] as const;
  const window = new Window(id, items, [...roles.map((role, index): SlotRef => ({ container: kettle, index, role, group: 'container' })), ...playerSlots(inv, false)]);
  window.accepts = (slot, stack) => (slot === 2 ? false : slot === 0 ? isBrewBase(stack.item) : slot === 3 ? isBrewIngredient(stack.item) : true);
  return { window, layout: { kind: 'kettle', ranges: { input: [0, 1], fuel: [1, 2], output: [2, 3], ingredient: [3, 4], storage: [4, 31], hotbar: [31, 40] } } };
};

/** Furnace, smoker or blast furnace: input 0, fuel 1, output 2 (take-only), storage [3,30), hotbar [30,39). */
export const furnaceWindow = (id: number, items: ItemRegistry, book: RecipeBook, inv: Container, furnace: Container, kind: FurnaceKind = 'furnace'): { window: Window; layout: WindowLayout } => {
  const refs: SlotRef[] = [
    { container: furnace, index: 0, role: 'input', group: 'container' },
    { container: furnace, index: 1, role: 'fuel', group: 'container' },
    // The output is real storage that players may only take from.
    { container: furnace, index: 2, role: 'normal', group: 'container' },
    ...playerSlots(inv, false),
  ];
  const window = new Window(id, items, refs);
  window.accepts = (slot, stack) => {
    if (slot === 2) return false;
    if (slot === 0) return book.processing(MACHINES[kind]!.recipes, stack) !== null;
    return true;
  };
  return { window, layout: { kind, ranges: { input: [0, 1], fuel: [1, 2], output: [2, 3], storage: [3, 30], hotbar: [30, 39] } } };
};
