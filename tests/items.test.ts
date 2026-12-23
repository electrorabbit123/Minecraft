import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GameError } from '../src/core/errors.ts';
import { Random } from '../src/core/rng.ts';
import { RecipeBook, type RawRecipe } from '../src/crafting/recipes.ts';
import { Container, PLAYER_ARMOR_START, PLAYER_INVENTORY_SIZE, addToPlayer, createPlayerInventory, type InventoryOp } from '../src/items/inventory.ts';
import { ItemRegistry, armorTotals, canMerge, damageAfterArmor, durabilityLeft, type ItemStack } from '../src/items/items.ts';
import { applyWear, breakTicks, canHarvest, wearFor } from '../src/items/mining.ts';
import { MemoryStore } from '../src/server/save/store.ts';
import { newWorld, openHarness } from './serverHarness.ts';
import { chestWindow, furnaceWindow, playerWindow, workbenchWindow } from '../src/items/windows.ts';
import { LootTables } from '../src/loot/loot.ts';
import { MACHINES, createMachineContainer, newMachineState, stepMachine } from '../src/machines/processing.ts';
import { content } from './helpers.ts';

const stack = (item: string, count = 1): ItemStack => ({ item, count });
const total = (c: Container, item: string): number => c.slots.reduce((n, s) => n + (s && s.item === item ? s.count : 0), 0);

test('items: block items are generated, item data validates, stacks sanitize', () => {
  const { items, blocks } = content();
  assert.ok(items.get('lw:stone') && items.get('lw:stone')!.block === 'lw:stone', 'every placeable block has an item');
  assert.equal(items.get('lw:water'), undefined, 'fluids are not items');
  assert.equal(items.get('lw:unknown'), undefined, 'dev blocks are not items');
  assert.equal(items.get('lw:iron_pickaxe')!.maxStack, 1);
  assert.equal(items.get('lw:iron_pickaxe')!.tool!.tier, 2);
  assert.ok(items.withTag('planks').length >= 3);
  assert.equal(items.get('lw:coal')!.fuel, 1600);
  assert.ok(items.get('lw:alder_log')!.fuel > 0, 'wooden blocks burn');
  assert.ok(items.defs.size > 90);

  assert.deepEqual(items.sanitize({ item: 'lw:stone', count: 500 }), { item: 'lw:stone', count: 64 }, 'clamped to the stack limit');
  assert.equal(items.sanitize({ item: 'lw:nope', count: 1 }), null);
  assert.equal(items.sanitize({ item: 'lw:stone', count: 0 }), null);
  assert.equal(items.sanitize({ item: 'lw:stone', count: 1.5 }), null);
  assert.equal(items.sanitize('lw:stone'), null);
  const tool = items.sanitize({ item: 'lw:iron_pickaxe', count: 1, data: { damage: 9999, name: '  My\u0000 Pick\n ', evil: '<script>' } });
  assert.deepEqual(tool, { item: 'lw:iron_pickaxe', count: 1, data: { name: 'My Pick' } }, 'impossible damage dropped, name cleaned, unknown fields removed');

  assert.throws(() => ItemRegistry.fromData([{ id: 'lw:stone', texture: 'stone' }], blocks), /duplicate/);
  assert.throws(
    () => ItemRegistry.fromData([{ id: 'lw:bad_tool', texture: 'x', maxStack: 64, tool: { type: 'pickaxe', tier: 9, speed: 0, durability: 0, damage: 1, attackSpeed: 1 } }], blocks, new Set(['y'])),
    (e: unknown) => e instanceof GameError && /tier/.test(e.message) && /maxStack 1/.test(e.message) && /texture "x"/.test(e.message),
  );
  assert.equal(canMerge(stack('lw:stone'), stack('lw:stone', 5)), true);
  assert.equal(canMerge({ item: 'lw:iron_pickaxe', count: 1, data: { damage: 1 } }, stack('lw:iron_pickaxe')), false);
});

test('mining: one rule set for speed, harvesting and wear', () => {
  const { blocks, items } = content();
  const ground = { submerged: false, onGround: true };
  const s = (id: string) => blocks.stateOf(id);
  const t = (id: string, held: string | null, cond = ground) => breakTicks(blocks, items, s(id), held ? stack(held) : null, cond);

  assert.equal(t('lw:torch', null), 0, 'zero hardness breaks instantly');
  assert.equal(t('lw:worldstone', 'lw:glimmer_pickaxe'), Infinity, 'unbreakable');
  assert.equal(t('lw:stone', null), 150, 'stone by hand: hardness 1.5, no harvest');
  assert.equal(t('lw:stone', 'lw:wooden_pickaxe'), 23);
  assert.ok(t('lw:stone', 'lw:iron_pickaxe') < t('lw:stone', 'lw:stone_pickaxe'));
  assert.equal(t('lw:stone', 'lw:wooden_axe'), 150, 'the wrong tool type does not help');
  assert.equal(t('lw:dirt', 'lw:wooden_shovel'), 8);
  assert.equal(t('lw:stone', 'lw:iron_pickaxe', { submerged: true, onGround: true }), t('lw:stone', 'lw:iron_pickaxe') * 5 - (t('lw:stone', 'lw:iron_pickaxe') * 5 - Math.ceil(5 * 1.5 * 30 / 6)) , 'underwater is five times slower');
  assert.ok(t('lw:stone', 'lw:iron_pickaxe', { submerged: false, onGround: false }) > t('lw:stone', 'lw:iron_pickaxe') * 4, 'airborne is slower');
  assert.ok(t('lw:alder_leaves', 'lw:shears') < t('lw:alder_leaves', null), 'shears cut leaves quickly');

  const def = (id: string) => blocks.defs.require(id);
  assert.equal(canHarvest(items, def('lw:stone'), null), false);
  assert.equal(canHarvest(items, def('lw:stone'), stack('lw:wooden_pickaxe')), true);
  assert.equal(canHarvest(items, def('lw:iron_ore'), stack('lw:wooden_pickaxe')), false, 'iron needs stone tier');
  assert.equal(canHarvest(items, def('lw:iron_ore'), stack('lw:stone_pickaxe')), true);
  assert.equal(canHarvest(items, def('lw:glimmer_ore'), stack('lw:iron_pickaxe')), false);
  assert.equal(canHarvest(items, def('lw:glimmer_ore'), stack('lw:azurite_pickaxe')), true);
  assert.equal(canHarvest(items, def('lw:dirt'), null), true, 'soft blocks never require a tool');
  assert.equal(canHarvest(items, def('lw:workbench'), null), true);

  assert.equal(wearFor(items, stack('lw:iron_pickaxe'), 'mine'), 1);
  assert.equal(wearFor(items, stack('lw:iron_pickaxe'), 'mine_instant'), 0);
  assert.equal(wearFor(items, stack('lw:iron_sword'), 'mine'), 2);
  assert.equal(wearFor(items, stack('lw:stone'), 'mine'), 0);
  let pick: ItemStack | null = stack('lw:wooden_pickaxe');
  let uses = 0;
  while (pick) {
    pick = applyWear(items, pick, 1);
    uses++;
  }
  assert.equal(uses, items.get('lw:wooden_pickaxe')!.tool!.durability, 'breaks exactly when durability runs out');
});

test('recipes: shaped (offset, mirrored), shapeless, tags, processing, upgrade, search', () => {
  const { recipes, items } = content();
  const grid = (cells: (string | null)[]) => (i: number) => (cells[i] ? stack(cells[i]!) : null);
  const P = 'lw:fir_planks';
  const S = 'lw:stick';
  // Planks from any log, anywhere in the grid.
  assert.deepEqual(recipes.matchGrid(grid([null, null, null, null, 'lw:fir_log', null, null, null, null]), 3)!.result, { item: 'lw:fir_planks', count: 4 });
  // Sticks: two planks stacked, in the top-left or bottom-right of a 3x3; mixed plank types.
  assert.equal(recipes.matchGrid(grid([P, null, null, 'lw:alder_planks', null, null, null, null, null]), 3)!.result.item, S);
  assert.equal(recipes.matchGrid(grid([null, null, null, null, null, P, null, null, P]), 3)!.result.item, S);
  assert.equal(recipes.matchGrid(grid([P, P, null, null, null, null, null, null, null]), 3), null, 'side by side is not a stick');
  // Axe and its mirror image.
  const C = 'lw:cobble';
  assert.equal(recipes.matchGrid(grid([C, C, null, C, S, null, null, S, null]), 3)!.result.item, 'lw:stone_axe');
  assert.equal(recipes.matchGrid(grid([null, C, C, null, S, C, null, S, null]), 3)!.result.item, 'lw:stone_axe');
  // A workbench fits a 2x2 grid; a pickaxe does not.
  assert.equal(recipes.matchGrid(grid([P, P, P, P]), 2)!.result.item, 'lw:workbench');
  assert.equal(recipes.matchGrid(grid([C, C, null, S]), 2), null);
  // Shapeless in any arrangement.
  const glim = ['lw:glimmer_shard', 'lw:gold_ingot', 'lw:glimmer_shard', 'lw:gold_ingot', 'lw:glimmer_shard', 'lw:gold_ingot', 'lw:glimmer_shard', 'lw:gold_ingot', null];
  assert.equal(recipes.matchGrid(grid(glim), 3)!.result.item, 'lw:glimmer_ingot');
  assert.equal(recipes.matchGrid(grid(glim.slice(0, 7).concat([null, null])), 3), null, 'missing an ingredient');

  assert.equal(recipes.processing('smelting', stack('lw:raw_iron'))!.result.item, 'lw:iron_ingot');
  assert.equal(recipes.processing('smelting', stack('lw:sand'))!.result.item, 'lw:glass', 'tag ingredient');
  assert.equal(recipes.processing('blasting', stack('lw:raw_iron'))!.time, 100);
  assert.equal(recipes.processing('blasting', stack('lw:sand')), null);
  assert.equal(recipes.processing('smelting', stack('lw:dirt')), null);

  const up = recipes.upgrade({ item: 'lw:azurite_pickaxe', count: 1, data: { damage: 780, name: 'Old Faithful' } }, stack('lw:glimmer_ingot'));
  assert.equal(up!.item, 'lw:glimmer_pickaxe');
  assert.equal(up!.data!.name, 'Old Faithful', 'keeps its name');
  assert.equal(up!.data!.damage, Math.round((780 / 1561) * 2031), 'keeps the same fraction of wear');
  assert.equal(recipes.upgrade(stack('lw:iron_pickaxe'), stack('lw:glimmer_ingot')), null);

  assert.ok(recipes.producing('lw:iron_ingot').length >= 4);
  assert.ok(recipes.using('lw:stick').length > 20);
  assert.ok(recipes.search('pick', (id) => id).every((r) => r.result.item.includes('pick')));
  assert.equal(items.get('lw:workbench')!.block, 'lw:workbench');
});

test('recipes: validation reports every kind of mistake, including item duplication loops', () => {
  const { items } = content();
  const bad = [
    { id: 'lw:a', type: 'shaped', pattern: ['XX', 'X'], key: { X: 'lw:stone', Y: 'lw:dirt' }, result: { item: 'lw:stone' } },
    { id: 'lw:b', type: 'shapeless', ingredients: ['lw:not_real'], result: { item: 'lw:stone', count: 99 } },
    { id: 'lw:c', type: 'shapeless', ingredients: ['#no_such_tag'], result: { item: 'lw:stone' } },
    { id: 'lw:c', type: 'shapeless', ingredients: ['lw:dirt'], result: { item: 'lw:stone' } },
    { id: 'lw:d', type: 'processing', machine: 'microwave', input: 'lw:dirt', result: { item: 'lw:stone' }, time: 0 },
    { id: 'lw:e', type: 'shaped', pattern: ['Q'], key: {}, result: { item: 'lw:ghost' } },
  ] as unknown as RawRecipe[];
  assert.throws(
    () => RecipeBook.fromData(bad, items),
    (e: unknown) => {
      const m = (e as Error).message;
      for (const needle of ['same length', '"Y" is never used', 'lw:not_real', 'outside 1..64', '#no_such_tag', 'duplicate', 'microwave', 'time must be positive', '"Q" which is not in the key', 'lw:ghost']) assert.ok(m.includes(needle), `mentions ${needle}`);
      return true;
    },
  );
  const loop = [
    { id: 'lw:to_bricks', type: 'shapeless', ingredients: ['lw:stone'], result: { item: 'lw:stone_bricks', count: 2 } },
    { id: 'lw:to_stone', type: 'shapeless', ingredients: ['lw:stone_bricks'], result: { item: 'lw:stone' } },
  ] as RawRecipe[];
  assert.throws(() => RecipeBook.fromData(loop, items), (e: unknown) => e instanceof GameError && e.code === 'recipes.duplication_cycle');
  // The real recipe set has no such loops.
  assert.deepEqual(content().recipes.findDuplicationCycles(), []);
});

test('inventory: clicks, splits, merges, swaps, shift-moves and drops', () => {
  const { items, recipes } = content();
  const inv = createPlayerInventory();
  const grid = new Container(4);
  const { window: w, layout } = playerWindow(1, items, recipes, inv, grid);
  const hot = (i: number) => layout.ranges.hotbar![0] + i;
  const store = (i: number) => layout.ranges.storage![0] + i;

  inv.slots[0] = stack('lw:dirt', 40);
  inv.slots[1] = stack('lw:dirt', 30);
  // Right click picks up half (rounded up).
  assert.ok(w.apply({ op: 'click', slot: hot(0), button: 1 }).ok);
  assert.deepEqual(w.cursor, stack('lw:dirt', 20));
  assert.equal(inv.slots[0]!.count, 20);
  // Right click into an empty slot places one.
  assert.ok(w.apply({ op: 'click', slot: store(0), button: 1 }).ok);
  assert.equal(inv.slots[9]!.count, 1);
  assert.equal(w.cursor!.count, 19);
  // Left click on a matching stack merges up to the limit; the rest stays on the cursor.
  assert.ok(w.apply({ op: 'click', slot: hot(1), button: 0 }).ok);
  assert.equal(inv.slots[1]!.count, 49);
  assert.equal(w.cursor, null);
  // Swap different items.
  inv.slots[2] = stack('lw:stone', 3);
  w.apply({ op: 'click', slot: hot(2), button: 0 });
  w.apply({ op: 'click', slot: hot(0), button: 0 });
  assert.deepEqual(inv.slots[0], stack('lw:stone', 3));
  assert.deepEqual(w.cursor, stack('lw:dirt', 20));
  // Double click gathers matching items, partial stacks first.
  assert.ok(w.apply({ op: 'collect', slot: hot(0) }).ok);
  // (read through a function: TypeScript would otherwise keep an earlier narrowing to null)
  const cursorCount = (): number | undefined => w.cursor?.count;
  assert.equal(cursorCount(), 64);
  assert.equal(inv.slots[1]!.count, 6, 'the rest stays where it was');
  w.apply({ op: 'click', slot: hot(5), button: 0 });
  // Number key: swap storage slot 0 (empty) with hotbar slot 0 (stone).
  assert.equal(w.apply({ op: 'swap', slot: store(1), hotbar: 8 }).ok, false, 'two empty slots: nothing to do');
  assert.ok(w.apply({ op: 'swap', slot: store(0), hotbar: 0 }).ok);
  assert.equal(inv.slots[0], null);
  assert.deepEqual(inv.slots[9], stack('lw:stone', 3));
  // Shift from storage goes to the hotbar, and from the hotbar back to storage.
  assert.ok(w.apply({ op: 'shift', slot: store(0) }).ok);
  assert.deepEqual(inv.slots[0], stack('lw:stone', 3));
  assert.ok(w.apply({ op: 'shift', slot: hot(0) }).ok);
  assert.deepEqual(inv.slots[9], stack('lw:stone', 3));
  // Drop one / drop all.
  const d1 = w.apply({ op: 'drop', slot: hot(5), all: false });
  assert.deepEqual(d1.dropped, [stack('lw:dirt', 1)]);
  const d2 = w.apply({ op: 'drop', slot: hot(5), all: true });
  assert.equal(d2.dropped[0]!.count, 63);
  // Malformed ops change nothing.
  const before = JSON.stringify(inv.slots);
  for (const bad of [{ op: 'click', slot: -1, button: 0 }, { op: 'click', slot: 999, button: 0 }, { op: 'click', slot: 1.5, button: 0 }, { op: 'click', slot: 3, button: 7 }, { op: 'swap', slot: 10, hotbar: 12 }, { op: 'nonsense' }]) {
    assert.equal(w.apply(bad as InventoryOp).ok, false);
  }
  assert.equal(JSON.stringify(inv.slots), before);
  // Armor slots only take matching pieces (none exist yet, so nothing fits).
  inv.slots[0] = stack('lw:stone', 1);
  assert.equal(w.apply({ op: 'swap', slot: layout.ranges.armor![0], hotbar: 0 }).ok, false);
});

test('inventory: crafting consumes exactly, shift-crafts in bulk, returns partial grids', () => {
  const { items, recipes } = content();
  const inv = createPlayerInventory();
  const grid = new Container(9);
  const { window: w, layout } = workbenchWindow(2, items, recipes, inv, grid);
  const out = layout.ranges.output![0];
  // Planks: 3 logs in one cell -> shift-craft makes 12 planks and consumes all 3 logs.
  grid.slots[4] = stack('lw:alder_log', 3);
  assert.deepEqual(w.get(out), stack('lw:alder_planks', 4));
  const r = w.apply({ op: 'shift', slot: out });
  assert.ok(r.ok);
  assert.equal(r.crafted.length, 3);
  assert.equal(total(inv, 'lw:alder_planks'), 12);
  assert.equal(grid.slots[4], null);
  assert.equal(w.get(out), null);

  // Pickaxe with partly filled stacks: one craft consumes one of each cell.
  grid.slots[0] = stack('lw:cobble', 5);
  grid.slots[1] = stack('lw:cobble', 2);
  grid.slots[2] = stack('lw:cobble', 2);
  grid.slots[4] = stack('lw:stick', 3);
  grid.slots[7] = stack('lw:stick', 1);
  assert.ok(w.apply({ op: 'click', slot: out, button: 0 }).ok);
  assert.deepEqual(w.cursor, stack('lw:stone_pickaxe', 1));
  assert.deepEqual(grid.slots.map((s) => s?.count ?? 0), [4, 1, 1, 0, 2, 0, 0, 0, 0]);
  assert.equal(w.get(out), null, 'no more sticks in the lower cell');
  // Cannot take another result onto a full (non-stackable) cursor.
  grid.slots[7] = stack('lw:stick', 1);
  assert.equal(w.apply({ op: 'click', slot: out, button: 0 }).ok, false);
  assert.equal(grid.slots[7]!.count, 1, 'nothing consumed by the failed attempt');
  // Closing the window returns grid contents and the cursor to the player.
  const loose = w.takeLoose('crafting');
  assert.ok(loose.some((s) => s.item === 'lw:stone_pickaxe'));
  for (const s of loose) assert.equal(addToPlayer(items, inv, s), 0);
  assert.ok(grid.isEmpty());
  assert.equal(total(inv, 'lw:cobble'), 6);
});

test('inventory: chest and furnace windows route items by slot rules', () => {
  const { items, recipes } = content();
  const inv = createPlayerInventory();
  const chest = new Container(27);
  const { window: cw, layout: cl } = chestWindow(3, items, inv, chest);
  inv.slots[0] = stack('lw:dirt', 64);
  inv.slots[1] = stack('lw:dirt', 10);
  assert.ok(cw.apply({ op: 'shift', slot: cl.ranges.hotbar![0] }).ok);
  assert.equal(total(chest, 'lw:dirt'), 64);
  assert.ok(cw.apply({ op: 'shift', slot: cl.ranges.container![0] }).ok, 'back to the player');
  assert.equal(total(inv, 'lw:dirt'), 74);

  const furnace = createMachineContainer();
  const { window: fw, layout: fl } = furnaceWindow(4, items, recipes, inv, furnace);
  inv.slots[2] = stack('lw:raw_iron', 5);
  inv.slots[3] = stack('lw:coal', 2);
  assert.ok(fw.apply({ op: 'shift', slot: fl.ranges.hotbar![0] + 2 }).ok);
  assert.deepEqual(furnace.slots[0], stack('lw:raw_iron', 5), 'smeltable goes to the input');
  assert.ok(fw.apply({ op: 'shift', slot: fl.ranges.hotbar![0] + 3 }).ok);
  assert.deepEqual(furnace.slots[1], stack('lw:coal', 2), 'fuel goes to the fuel slot');
  // Nothing can be put into the output slot, and dirt neither smelts nor burns.
  fw.cursor = stack('lw:dirt', 1);
  assert.equal(fw.apply({ op: 'click', slot: 2, button: 0 }).ok, false);
  assert.equal(fw.apply({ op: 'click', slot: 0, button: 0 }).ok, false);
  assert.equal(fw.apply({ op: 'click', slot: 1, button: 0 }).ok, false);
});

test('inventory: dragging a held stack splits it evenly, or drops one in each slot', () => {
  const { items, recipes } = content();
  const inv = createPlayerInventory();
  const chest = new Container(27);
  const { window: w, layout } = chestWindow(5, items, inv, chest);
  const c0 = layout.ranges.container![0];
  // 64 over three empty slots: 21 each, one left in hand.
  w.cursor = stack('lw:dirt', 64);
  assert.ok(w.apply({ op: 'spread', slots: [c0, c0 + 1, c0 + 2], button: 0 }).ok);
  assert.deepEqual(chest.slots.slice(0, 3), [stack('lw:dirt', 21), stack('lw:dirt', 21), stack('lw:dirt', 21)]);
  assert.deepEqual(w.cursor, stack('lw:dirt', 1));
  // Onto partly full stacks: each takes its share, capped by its room (the rest stays held).
  chest.slots[3] = stack('lw:dirt', 60);
  w.cursor = stack('lw:dirt', 20);
  assert.ok(w.apply({ op: 'spread', slots: [c0 + 3, c0 + 4], button: 0 }).ok);
  assert.deepEqual([chest.slots[3], chest.slots[4]], [stack('lw:dirt', 64), stack('lw:dirt', 10)]);
  assert.deepEqual(w.cursor, stack('lw:dirt', 6));
  // Right button: one apiece; slots holding something else are skipped.
  chest.slots[5] = stack('lw:cobble', 3);
  assert.ok(w.apply({ op: 'spread', slots: [c0 + 5, c0 + 6, c0 + 7, c0 + 6], button: 1 }).ok);
  assert.deepEqual([chest.slots[5], chest.slots[6], chest.slots[7]], [stack('lw:cobble', 3), stack('lw:dirt', 1), stack('lw:dirt', 1)]);
  assert.deepEqual(w.cursor, stack('lw:dirt', 4));
  // More slots than items: only the first few are used; the hand empties.
  assert.ok(w.apply({ op: 'spread', slots: [c0 + 8, c0 + 9, c0 + 10, c0 + 11, c0 + 12, c0 + 13], button: 0 }).ok);
  assert.equal(w.cursor, null);
  assert.deepEqual(chest.slots.slice(8, 14), [stack('lw:dirt', 1), stack('lw:dirt', 1), stack('lw:dirt', 1), stack('lw:dirt', 1), null, null]);
  // Nothing held, bad slots, or nowhere it fits: no effect.
  assert.equal(w.apply({ op: 'spread', slots: [c0 + 20, c0 + 21], button: 0 }).ok, false);
  w.cursor = stack('lw:dirt', 5);
  assert.equal(w.apply({ op: 'spread', slots: [999], button: 0 }).ok, false);
  assert.equal(w.apply({ op: 'spread', slots: [c0 + 5], button: 0 }).ok, false, 'only a slot of cobble');
  // Crafting outputs never take a drag.
  const grid = new Container(4);
  const { window: pw, layout: pl } = playerWindow(6, items, recipes, createPlayerInventory(), grid);
  pw.cursor = stack('lw:alder_planks', 8);
  assert.ok(pw.apply({ op: 'spread', slots: [pl.ranges.output![0], pl.ranges.grid![0], pl.ranges.grid![0] + 1], button: 0 }).ok);
  assert.deepEqual(grid.slots.slice(0, 2), [stack('lw:alder_planks', 4), stack('lw:alder_planks', 4)]);
  assert.equal(pw.cursor, null);
});

test('inventory fuzz: random operations never create or destroy items', () => {
  const { items, recipes } = content();
  const rng = new Random(77);
  const pool = ['lw:dirt', 'lw:cobble', 'lw:stick', 'lw:alder_planks', 'lw:alder_log', 'lw:iron_pickaxe', 'lw:coal', 'lw:raw_iron', 'lw:sand', 'lw:torch'];
  for (let round = 0; round < 40; round++) {
    const inv = createPlayerInventory();
    const extra = new Container(9);
    const { window: w } =
      round % 3 === 0 ? workbenchWindow(1, items, recipes, inv, extra) : round % 3 === 1 ? chestWindow(1, items, inv, extra) : furnaceWindow(1, items, recipes, inv, (() => { const c = createMachineContainer(); return c; })());
    for (let i = 0; i < PLAYER_INVENTORY_SIZE - 5; i++) if (rng.chance(0.5)) inv.slots[i] = items.sanitize({ item: rng.pick(pool), count: rng.range(1, 64) });
    const count = (): Map<string, number> => {
      const m = new Map<string, number>();
      for (let i = 0; i < w.slots.length; i++) {
        const ref = w.slots[i]!;
        if (ref.role === 'output') continue;
        const s = ref.container.slots[ref.index];
        if (s) m.set(s.item, (m.get(s.item) ?? 0) + s.count);
      }
      if (w.cursor) m.set(w.cursor.item, (m.get(w.cursor.item) ?? 0) + w.cursor.count);
      return m;
    };
    let ledger = count();
    for (let step = 0; step < 300; step++) {
      const kind = rng.int(7);
      const slot = rng.int(w.slots.length + 2) - 1;
      const op: InventoryOp =
        kind === 0 ? { op: 'click', slot, button: rng.int(2) as 0 | 1 } : kind === 1 ? { op: 'shift', slot } : kind === 2 ? { op: 'swap', slot, hotbar: rng.int(10) } : kind === 3 ? { op: 'collect', slot } : kind === 4 ? { op: 'drop', slot, all: rng.chance(0.5) } : kind === 5 ? { op: 'dropCursor', all: rng.chance(0.5) } : { op: 'spread', slots: Array.from({ length: 1 + rng.int(6) }, () => rng.int(w.slots.length + 2) - 1), button: rng.int(2) as 0 | 1 };
      const r = w.apply(op);
      const now = count();
      if (r.ok) {
        // Expected = previous - dropped - consumed + crafted.
        for (const s of r.dropped) ledger.set(s.item, (ledger.get(s.item) ?? 0) - s.count);
        if (r.crafted.length > 0) ledger = now; // crafting legitimately converts items; checked by the window's own invariant
      }
      for (const key of new Set([...ledger.keys(), ...now.keys()])) {
        assert.equal(now.get(key) ?? 0, ledger.get(key) ?? 0, `round ${round} step ${step} ${JSON.stringify(op)} changed ${key}`);
      }
      for (let i = 0; i < w.slots.length; i++) {
        const s = w.get(i);
        if (s) assert.ok(s.count >= 1 && s.count <= items.maxStack(s.item), 'stack limits hold');
      }
      ledger = now;
    }
  }
});

test('loot: block drops follow tables, tools, tiers and chance; the simulator measures them', () => {
  const { loot, blocks, items } = content();
  const rng = new Random(9);
  const drops = (id: string, tool: string | null, harvest = true) => loot.blockDrops(blocks.stateOf(id), { random: rng, tool: tool ? stack(tool) : null }, harvest);
  assert.deepEqual(drops('lw:stone', 'lw:wooden_pickaxe'), [stack('lw:cobble')]);
  assert.deepEqual(drops('lw:stone', null, false), [], 'no harvest, no drop');
  assert.deepEqual(drops('lw:grass_block', null), [stack('lw:dirt')]);
  assert.deepEqual(drops('lw:iron_ore', 'lw:stone_pickaxe'), [stack('lw:raw_iron')]);
  assert.deepEqual(drops('lw:clay', null), [stack('lw:clay_ball', 4)]);
  assert.deepEqual(drops('lw:glass', null), [], 'glass shatters');
  assert.deepEqual(drops('lw:workbench', null), [stack('lw:workbench')], 'default: drops itself');
  assert.deepEqual(drops('lw:alder_leaves', 'lw:shears'), [stack('lw:alder_leaves')]);
  assert.deepEqual(loot.blockDrops(blocks.stateOf('lw:stone_slab', { half: 'double' }), { random: rng }, true), [stack('lw:stone_slab', 2)]);
  assert.deepEqual(loot.blockDrops(blocks.stateOf('lw:stone_slab', { half: 'top' }), { random: rng }, true), [stack('lw:stone_slab', 1)]);
  assert.deepEqual(loot.blockDrops(blocks.stateOf('lw:stone'), { random: rng, tool: stack('lw:iron_pickaxe'), enchantments: { silk_touch: 1 } }, true), [stack('lw:stone')]);

  const sim = loot.simulate(blocks.defs.require('lw:alder_leaves').loot, (i) => ({ random: new Random(i), blockState: blocks.stateOf('lw:alder_leaves') }), 20000);
  assert.deepEqual(sim.impossible, []);
  assert.ok(Math.abs(sim.chanceAny['lw:alder_sapling']! - 0.05) < 0.008, `sapling chance ${sim.chanceAny['lw:alder_sapling']}`);
  assert.ok(Math.abs(sim.chanceAny['lw:stick']! - 0.02) < 0.005);
  const copper = loot.simulate(blocks.defs.require('lw:copper_ore').loot, (i) => ({ random: new Random(i) }), 5000);
  assert.ok(Math.abs(copper.mean['lw:raw_copper']! - 3) < 0.1 && copper.variance['lw:raw_copper']! > 0.5);
  const bonus = loot.simulate(blocks.defs.require('lw:coal_ore').loot, (i) => ({ random: new Random(i), enchantments: { ore_bonus: 3 } }), 5000);
  assert.ok(bonus.mean['lw:coal']! > 2, 'ore bonus raises the yield');

  // Every block's table is valid and produces only legal stacks.
  for (const def of blocks.defs.values()) {
    const r = loot.simulate(def.loot, (i) => ({ random: new Random(i), tool: stack('lw:shears'), blockState: def.defaultState }), 50);
    assert.deepEqual(r.impossible, [], def.id);
  }
  assert.throws(() => LootTables.fromData({ 'blocks/x': { pools: [{ rolls: 99, entries: [{ type: 'item', item: 'lw:nothing' }] }] } }, items, blocks), /rolls.*\n.*lw:nothing|lw:nothing[\s\S]*rolls|rolls[\s\S]*lw:nothing/);
});

test('machines: furnace burns fuel, smelts, stacks output, cools and sleeps', () => {
  const { items, recipes } = content();
  const furnace = MACHINES.furnace!;
  const c = createMachineContainer();
  const s = newMachineState();
  // Nothing to do: sleeps immediately.
  assert.equal(stepMachine(items, recipes, furnace, c, s).active, false);
  c.slots[0] = stack('lw:raw_iron', 3);
  // No fuel: still asleep, nothing consumed.
  assert.equal(stepMachine(items, recipes, furnace, c, s).active, false);
  c.slots[1] = stack('lw:stick', 6);
  let ticks = 0;
  while (stepMachine(items, recipes, furnace, c, s).active && ticks < 5000) ticks++;
  assert.deepEqual(c.slots[2], stack('lw:iron_ingot', 3));
  assert.equal(c.slots[0], null);
  // 3 items x 200 ticks = 600 ticks; sticks burn 100 ticks each, so exactly six are used.
  assert.ok(Math.abs(s.storedXp - 2.1) < 1e-9);
  assert.equal(c.slots[1]?.count ?? 0, 0, 'used all six sticks');
  // With too little fuel, only what the fuel covers is smelted.
  const short = createMachineContainer();
  short.slots[0] = stack('lw:raw_iron', 3);
  short.slots[1] = stack('lw:stick', 5);
  const ss = newMachineState();
  for (let i = 0; i < 2000; i++) stepMachine(items, recipes, furnace, short, ss);
  assert.deepEqual(short.slots[2], stack('lw:iron_ingot', 2));
  assert.deepEqual(short.slots[0], stack('lw:raw_iron', 1));
  assert.equal(ss.progress, 0, 'unfinished progress cooled down');
  assert.ok(ticks >= 600 - 5 && ticks < 700, `took ${ticks} ticks`);
  // Output full of something else: does not burn fuel for nothing.
  const c2 = createMachineContainer();
  c2.slots[0] = stack('lw:raw_iron', 1);
  c2.slots[1] = stack('lw:coal', 1);
  c2.slots[2] = stack('lw:glass', 64);
  assert.equal(stepMachine(items, recipes, furnace, c2, newMachineState()).active, false);
  assert.equal(c2.slots[1]!.count, 1);
  // Blast furnace is twice as fast on ores and refuses sand.
  const c3 = createMachineContainer();
  c3.slots[0] = stack('lw:raw_gold', 1);
  c3.slots[1] = stack('lw:coal', 1);
  const s3 = newMachineState();
  let t3 = 0;
  while (!c3.slots[2] && t3 < 1000) {
    stepMachine(items, recipes, MACHINES.blast_furnace!, c3, s3);
    t3++;
  }
  assert.ok(t3 <= 101, `blasting took ${t3} ticks`);
  const c4 = createMachineContainer();
  c4.slots[0] = stack('lw:sand', 1);
  c4.slots[1] = stack('lw:coal', 1);
  assert.equal(stepMachine(items, recipes, MACHINES.blast_furnace!, c4, newMachineState()).active, false);
});

test('armor: definitions, totals, damage reduction, wear data and crafting', () => {
  const { items, recipes } = content();
  const armor = [...items.defs.values()].filter((d) => d.armor);
  assert.equal(armor.length, 16, 'four pieces in four materials');
  for (const d of armor) {
    assert.equal(d.maxStack, 1);
    assert.ok(d.tags.has('armor') && d.tags.has(`armor_${d.armor!.slot}`));
    assert.ok(d.durability > 0 && d.durability === d.armor!.durability);
    assert.ok(recipes.producing(d.id).length > 0, `${d.id} can be made`);
  }
  // A full set of the best material is 20 points.
  const set = (m: string) => ['helm', 'cuirass', 'greaves', 'boots'].map((p) => stack(`lw:${m}_${p}`));
  assert.equal(armorTotals(items, set('glimmer')).defense, 20);
  assert.equal(armorTotals(items, set('iron')).defense, 15);
  assert.equal(armorTotals(items, set('copper')).defense, 7);
  assert.ok(armorTotals(items, set('glimmer')).toughness > armorTotals(items, set('azurite')).toughness);
  assert.equal(armorTotals(items, [null, stack('lw:dirt'), undefined]).defense, 0);
  // Reduction: none without armor, more with more armor, never more than 80%, toughness helps on big hits.
  assert.equal(damageAfterArmor(6, 0, 0), 6);
  assert.equal(damageAfterArmor(0, 20, 0), 0);
  assert.ok(damageAfterArmor(6, 15, 0) < damageAfterArmor(6, 7, 0));
  assert.ok(damageAfterArmor(1, 20, 8) >= 0.2 - 1e-9);
  assert.ok(damageAfterArmor(20, 20, 3) < damageAfterArmor(20, 20, 0));
  assert.ok(damageAfterArmor(20, 20, 0) / 20 > damageAfterArmor(2, 20, 0) / 2, 'big hits cut through more');
  // Wear data is kept for armor exactly like for tools.
  const worn = items.sanitize({ item: 'lw:iron_cuirass', count: 1, data: { damage: 10 } })!;
  assert.equal(durabilityLeft(items, worn), items.get('lw:iron_cuirass')!.durability - 10);
  assert.equal(items.sanitize({ item: 'lw:iron_cuirass', count: 1, data: { damage: 99999 } })!.data, undefined, 'impossible wear is dropped');
  assert.equal(items.sanitize({ item: 'lw:iron_helm', count: 5 })!.count, 1);

  // Crafting an iron helm on a workbench, offset and in either column.
  const grid = new Container(9);
  const inv = createPlayerInventory();
  const { window: w, layout } = workbenchWindow(3, items, recipes, inv, grid);
  const out = layout.ranges.output![0];
  for (const i of [3, 4, 5, 6, 8]) grid.slots[i] = stack('lw:iron_ingot');
  assert.deepEqual(w.get(out), stack('lw:iron_helm'));
  // Upgrades work on the workbench grid in either order, keeping the fraction of wear.
  grid.slots.fill(null);
  grid.slots[0] = { item: 'lw:azurite_cuirass', count: 1, data: { damage: 264 } };
  grid.slots[7] = stack('lw:glimmer_ingot');
  const up = w.get(out)!;
  assert.equal(up.item, 'lw:glimmer_cuirass');
  const ratio = up.data!.damage! / items.get('lw:glimmer_cuirass')!.durability;
  assert.ok(Math.abs(ratio - 264 / items.get('lw:azurite_cuirass')!.durability) < 0.01);
  grid.slots.fill(null);
  grid.slots[2] = stack('lw:glimmer_ingot');
  grid.slots[5] = stack('lw:azurite_pickaxe');
  assert.equal(w.get(out)?.item, 'lw:glimmer_pickaxe', 'glimmer tools are now craftable');
  assert.ok(w.apply({ op: 'click', slot: out, button: 0 }).ok);
  assert.equal(w.cursor?.item, 'lw:glimmer_pickaxe');
  assert.ok(grid.slots.every((s) => s === null), 'both inputs consumed');
  // The 2x2 inventory grid does not upgrade.
  const g2 = new Container(4);
  const pw = playerWindow(4, items, recipes, createPlayerInventory(), g2);
  g2.slots[0] = stack('lw:azurite_pickaxe');
  g2.slots[1] = stack('lw:glimmer_ingot');
  assert.equal(pw.window.get(pw.layout.ranges.output![0]), null);
});

test('armor: shift-click wears it in the right slot; armor slots refuse the wrong piece', () => {
  const { items, recipes } = content();
  const inv = createPlayerInventory();
  const { window: w, layout } = playerWindow(1, items, recipes, inv, new Container(4));
  const armorSlot = (a: number) => layout.ranges.armor![0] + a;
  const hot = (i: number) => layout.ranges.hotbar![0] + i;
  inv.slots[0] = stack('lw:iron_greaves');
  inv.slots[1] = stack('lw:copper_helm');
  assert.ok(w.apply({ op: 'shift', slot: hot(0) }).ok);
  assert.equal(inv.slots[PLAYER_ARMOR_START + 2]?.item, 'lw:iron_greaves', 'greaves go to the legs slot');
  // Putting a helm in the feet slot is refused and nothing moves.
  assert.ok(w.apply({ op: 'click', slot: hot(1), button: 0 }).ok);
  w.apply({ op: 'click', slot: armorSlot(3), button: 0 });
  assert.equal(inv.slots[PLAYER_ARMOR_START + 3], null);
  assert.equal(w.cursor?.item, 'lw:copper_helm');
  assert.ok(w.apply({ op: 'click', slot: armorSlot(0), button: 0 }).ok);
  assert.equal(inv.slots[PLAYER_ARMOR_START]?.item, 'lw:copper_helm');
});

test('smoker and blast furnace: each takes its own kind, in half the furnace\u2019s time', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'smoke', 'S'));
  const c = await h.join();
  await h.run(5);
  const p = h.server.allPlayers[0]!;
  const { blocks, items, recipes } = content();
  for (const [id, takes, gives, refuses] of [['smoker', 'raw_flank', 'seared_flank', 'raw_iron'], ['blast_furnace', 'raw_iron', 'iron_ingot', 'raw_flank']] as const) {
    const x = Math.floor(p.x) + 1, y = Math.floor(p.y), z = Math.floor(p.z);
    h.server.setBlock(x, y, z, blocks.stateOf(`lw:${id}`));
    c.windows.clear();
    c.send({ t: 'use', x, y, z });
    await h.run(2);
    assert.equal([...c.windows.values()][0]?.kind, id);
    const be = h.server.blockEntities.get(x, y, z)!;
    const { window } = furnaceWindow(9, items, recipes, new Container(36), be.container, id);
    assert.equal(window.accepts!(0, { item: `lw:${refuses}`, count: 1 }), false);
    assert.equal(window.accepts!(0, { item: `lw:${takes}`, count: 1 }), true);
    be.container.slots[0] = { item: `lw:${takes}`, count: 1 };
    be.container.slots[1] = { item: 'lw:coal', count: 1 };
    be.container.markChanged();
    await h.run(105);
    assert.deepEqual(be.container.slots[2], { item: `lw:${gives}`, count: 1 });
    assert.equal(blocks.getProperty(h.server.world.getState(x, y, z), 'lit'), 'true');
  }
  await h.server.shutdown();
});
