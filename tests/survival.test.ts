import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Dir } from '../src/core/coords.ts';
import { breakTicks } from '../src/items/mining.ts';
import { MemoryStore } from '../src/server/save/store.ts';
import type { GameServer } from '../src/server/gameServer.ts';
import { content } from './helpers.ts';
import { TestClient, newWorld, openHarness, type Harness } from './serverHarness.ts';

/** An open ground column a few blocks from the player: top block is opaque, sky above. */
const groundNear = (server: GameServer, x: number, z: number, minDist = 2): { x: number; y: number; z: number } => {
  const { blocks } = content();
  for (let ring = minDist; ring <= 6; ring++) {
    for (let dz = -ring; dz <= ring; dz++) {
      for (let dx = -ring; dx <= ring; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== ring) continue;
        const y = server.world.getHeight(x + dx, z + dz);
        if (blocks.opaque[server.world.getState(x + dx, y, z + dz)] === 1) return { x: x + dx, y, z: z + dz };
      }
    }
  }
  throw new Error('no ground nearby');
};

const playerCell = (c: TestClient) => ({ x: Math.floor(c.position!.x), y: Math.floor(c.position!.y), z: Math.floor(c.position!.z) });

/** Survival dig: start, wait the right number of ticks, finish. */
const dig = async (h: Harness, c: TestClient, x: number, y: number, z: number, held: string | null, waitFactor = 1): Promise<void> => {
  const { blocks, items } = content();
  const state = h.server.world.getState(x, y, z);
  const ticks = breakTicks(blocks, items, state, held ? { item: held, count: 1 } : null, { submerged: false, onGround: true });
  c.send({ t: 'dig', x, y, z, action: 'start' });
  await h.run(Math.max(1, Math.ceil(ticks * waitFactor)));
  c.send({ t: 'break', x, y, z });
  await h.run(2);
};

/** Walks the player to a spot next to a column so pickup reaches the drops there. */
const standBy = async (h: Harness, c: TestClient, x: number, y: number, z: number): Promise<void> => {
  // Teleport onto the column itself (server-side command; also exercises /tp).
  c.send({ t: 'command', text: `/tp ${x + 0.5} ${y + 1} ${z + 0.5}` });
  await h.run(3);
};

/** Clicks through a window by slot index. */
const click = (c: TestClient, window: number, slot: number, button: 0 | 1 = 0): void => c.send({ t: 'windowOp', window, op: 'click', slot, button, hotbar: 0, all: false });
const shift = (c: TestClient, window: number, slot: number): void => c.send({ t: 'windowOp', window, op: 'shift', slot, button: 0, hotbar: 0, all: false });
const latestWindow = (c: TestClient) => [...c.windows.values()].at(-1)!;

test('survival: dig by hand at the right speed, drops are picked up, too-fast breaks are refused', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'survive-dig', 'S', 'survive'));
  const c = await h.join();
  await h.run(20);
  const { blocks } = content();
  const p = playerCell(c);
  const spot = groundNear(h.server, p.x, p.z);
  // Breaking instantly in survival is rejected and the block resent.
  const before = h.server.world.getState(spot.x, spot.y, spot.z);
  c.send({ t: 'break', x: spot.x, y: spot.y, z: spot.z });
  await h.run(2);
  assert.equal(h.server.world.getState(spot.x, spot.y, spot.z), before);
  assert.ok(h.server.auditLog.some((e) => e.event === 'fast_break'));
  // Digging for half the required time is also rejected.
  await dig(h, c, spot.x, spot.y, spot.z, null, 0.4);
  assert.equal(h.server.world.getState(spot.x, spot.y, spot.z), before);
  // The full time succeeds and drops the block's loot.
  await dig(h, c, spot.x, spot.y, spot.z, null, 1);
  assert.equal(h.server.world.getState(spot.x, spot.y, spot.z), blocks.airState);
  const expected = blocks.defOf(before).id === 'lw:grass_block' ? 'lw:dirt' : blocks.defOf(before).id;
  assert.ok([...c.entities.values()].some((e) => e.item === expected) || c.count(expected) > 0, 'a drop appeared');
  // Walk over it: picked up into the inventory and removed from the world.
  await standBy(h, c, spot.x, spot.y - 1, spot.z);
  await h.run(30);
  assert.equal(c.count(expected), 1, 'picked up');
  assert.equal(h.server.itemEntities.count, 0);
  assert.equal(c.entities.size, 0, 'the client was told the item is gone');
  await h.server.shutdown();
});

test('survival: wood to planks to workbench to pickaxe to cobble, with tool wear', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'survive-craft', 'S', 'survive'));
  const c = await h.join();
  await h.run(20);
  const { items } = content();
  c.send({ t: 'command', text: '/give alder_log 3' });
  await h.run(3);
  assert.equal(c.count('lw:alder_log'), 3);

  // Inventory window: put the logs into the 2x2 grid, shift-click the planks out.
  c.send({ t: 'openInventory' });
  await h.run(2);
  let w = latestWindow(c);
  assert.equal(w.kind, 'player');
  const logSlot = w.slots.findIndex((s, i) => s?.item === 'lw:alder_log' && i >= w.ranges.storage![0]);
  click(c, w.window, logSlot);
  click(c, w.window, w.ranges.grid![0]);
  await h.run(2);
  w = latestWindow(c);
  assert.deepEqual(w.slots[w.ranges.output![0]], { item: 'lw:alder_planks', count: 4 }, 'output preview from the server');
  shift(c, w.window, w.ranges.output![0]);
  await h.run(2);
  assert.equal(c.count('lw:alder_planks'), 12);
  assert.equal(c.count('lw:alder_log'), 0);

  // Workbench: 4 planks in the 2x2 grid.
  w = latestWindow(c);
  const plankSlot = w.slots.findIndex((s, i) => s?.item === 'lw:alder_planks' && i >= w.ranges.storage![0]);
  click(c, w.window, plankSlot); // pick up 12
  for (let i = 0; i < 4; i++) click(c, w.window, w.ranges.grid![0] + i, 1); // one into each cell
  click(c, w.window, plankSlot); // put the rest back
  await h.run(2);
  w = latestWindow(c);
  assert.deepEqual(w.slots[w.ranges.output![0]], { item: 'lw:workbench', count: 1 });
  shift(c, w.window, w.ranges.output![0]);
  c.send({ t: 'closeWindow', window: w.window });
  await h.run(2);
  assert.equal(c.count('lw:workbench'), 1);
  assert.equal(c.count('lw:alder_planks'), 8);
  assert.equal(c.windows.size, 0);

  // Place the workbench from the hotbar (survival consumes it) and open it.
  const p = playerCell(c);
  const spot = groundNear(h.server, p.x, p.z);
  const wbSlot = c.inventory.findIndex((s) => s?.item === 'lw:workbench');
  assert.ok(wbSlot >= 0 && wbSlot < 9, 'pickups and crafts land in the hotbar first');
  c.send({ t: 'select', slot: wbSlot });
  c.send({ t: 'place', x: spot.x, y: spot.y, z: spot.z, face: Dir.Up, hitY: 1, block: 'lw:workbench' });
  await h.run(2);
  assert.equal(h.server.world.getState(spot.x, spot.y + 1, spot.z), content().blocks.stateOf('lw:workbench'));
  assert.equal(c.count('lw:workbench'), 0, 'placing consumed it');
  c.send({ t: 'use', x: spot.x, y: spot.y + 1, z: spot.z });
  await h.run(2);
  w = latestWindow(c);
  assert.equal(w.kind, 'workbench');

  // Sticks then a wooden pickaxe in the 3x3 grid.
  c.send({ t: 'command', text: '/give stick 2' });
  await h.run(2);
  w = latestWindow(c);
  const grid = w.ranges.grid![0];
  const find = (item: string) => latestWindow(c).slots.findIndex((s, i) => s?.item === item && i >= latestWindow(c).ranges.storage![0]);
  click(c, w.window, find('lw:alder_planks'));
  for (const cell of [0, 1, 2]) click(c, w.window, grid + cell, 1);
  click(c, w.window, find('lw:alder_planks'));
  await h.run(1);
  click(c, w.window, find('lw:stick'));
  for (const cell of [4, 7]) click(c, w.window, grid + cell, 1);
  await h.run(2);
  w = latestWindow(c);
  assert.deepEqual(w.slots[w.ranges.output![0]], { item: 'lw:wooden_pickaxe', count: 1 });
  shift(c, w.window, w.ranges.output![0]);
  c.send({ t: 'closeWindow', window: w.window });
  await h.run(2);
  assert.equal(c.count('lw:wooden_pickaxe'), 1);
  assert.equal(c.count('lw:alder_planks'), 5);

  // Mine stone: by hand it drops nothing, with the pickaxe it drops cobble and wears the tool.
  c.send({ t: 'command', text: '/give stone 2' });
  await h.run(2);
  const stoneSlot = c.inventory.findIndex((s) => s?.item === 'lw:stone');
  c.send({ t: 'select', slot: stoneSlot });
  const s2 = groundNear(h.server, p.x, p.z, 3);
  c.send({ t: 'place', x: s2.x, y: s2.y, z: s2.z, face: Dir.Up, hitY: 1, block: 'lw:stone' });
  await h.run(2);
  c.send({ t: 'place', x: s2.x, y: s2.y + 1, z: s2.z, face: Dir.Up, hitY: 1, block: 'lw:stone' });
  await h.run(2);
  const emptySlot = c.inventory.findIndex((s, i) => i < 9 && s === null);
  c.send({ t: 'select', slot: emptySlot });
  await dig(h, c, s2.x, s2.y + 2, s2.z, null);
  assert.equal(h.server.world.getState(s2.x, s2.y + 2, s2.z), 0, 'the stone broke');
  assert.equal(h.server.itemEntities.count, 0, 'but dropped nothing without a pickaxe');
  const pickSlot = c.inventory.findIndex((s) => s?.item === 'lw:wooden_pickaxe');
  c.send({ t: 'select', slot: pickSlot });
  await h.run(1);
  await dig(h, c, s2.x, s2.y + 1, s2.z, 'lw:wooden_pickaxe');
  assert.equal(h.server.itemEntities.count, 1);
  assert.equal([...h.server.itemEntities.all.values()][0]!.stack.item, 'lw:cobble');
  assert.deepEqual(c.inventory[pickSlot]!.data, { damage: 1 }, 'one use of durability');
  assert.ok(items.get('lw:wooden_pickaxe')!.tool!.durability > 1);
  await h.server.shutdown();
});

test('survival: no flying, and placing needs the block in hand', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'survive-rules', 'S', 'survive'));
  const c = await h.join();
  await h.run(20);
  const start = c.position!;
  c.move(start.x, start.y + 0.4, start.z, 4 /* flying */);
  await h.run(2);
  assert.ok(c.corrections >= 1 && h.server.auditLog.some((e) => e.event === 'illegal_flight'));
  const p = playerCell(c);
  const spot = groundNear(h.server, p.x, p.z);
  c.send({ t: 'place', x: spot.x, y: spot.y, z: spot.z, face: Dir.Up, hitY: 1, block: 'lw:glimmer_ore' });
  await h.run(2);
  assert.equal(h.server.world.getState(spot.x, spot.y + 1, spot.z) === content().blocks.stateOf('lw:glimmer_ore'), false);
  assert.ok(h.server.auditLog.some((e) => e.event === 'place_mismatch'));
  c.send({ t: 'creativeSet', slot: 0, item: 'lw:glimmer_ore' });
  await h.run(2);
  assert.ok(h.server.auditLog.some((e) => e.event === 'creative_set'));
  assert.equal(c.count('lw:glimmer_ore'), 0);
  await h.server.shutdown();
});

test('containers: chest storage, spill on break, and persistence of chests, furnaces, inventory and drops', async () => {
  const store = new MemoryStore();
  const id = await newWorld(store, 'survive-chest', 'S', 'survive');
  let h = await openHarness(store, id);
  let c = await h.join();
  await h.run(20);
  const { blocks } = content();
  for (const give of ['/give chest 2', '/give furnace', '/give dirt 40', '/give raw_iron 4', '/give coal 2', '/give cobble 5']) c.send({ t: 'command', text: give });
  await h.run(3);
  const p = playerCell(c);
  const chestAt = groundNear(h.server, p.x, p.z, 2);
  const furnAt = groundNear(h.server, p.x, p.z, 3);
  const select = (item: string) => c.send({ t: 'select', slot: c.inventory.findIndex((s) => s?.item === item) });
  select('lw:chest');
  c.send({ t: 'place', x: chestAt.x, y: chestAt.y, z: chestAt.z, face: Dir.Up, hitY: 1, block: 'lw:chest' });
  await h.run(2);
  select('lw:furnace');
  c.send({ t: 'place', x: furnAt.x, y: furnAt.y, z: furnAt.z, face: Dir.Up, hitY: 1, block: 'lw:furnace' });
  await h.run(2);
  const chest = { x: chestAt.x, y: chestAt.y + 1, z: chestAt.z };
  const furn = { x: furnAt.x, y: furnAt.y + 1, z: furnAt.z };
  assert.ok(h.server.blockEntities.get(chest.x, chest.y, chest.z), 'chest has a block entity');
  assert.equal(blocks.getProperty(h.server.world.getState(furn.x, furn.y, furn.z), 'facing') !== undefined, true);

  // Chest: shift 40 dirt in.
  c.send({ t: 'use', ...chest });
  await h.run(2);
  let w = latestWindow(c);
  assert.equal(w.kind, 'chest');
  shift(c, w.window, w.slots.findIndex((s, i) => s?.item === 'lw:dirt' && i >= w.ranges.container![1]));
  c.send({ t: 'closeWindow', window: w.window });
  await h.run(2);
  assert.equal(c.count('lw:dirt'), 0);

  // Furnace: raw iron in, coal as fuel; let it smelt two of four.
  c.send({ t: 'use', ...furn });
  await h.run(2);
  w = latestWindow(c);
  assert.equal(w.kind, 'furnace');
  shift(c, w.window, w.slots.findIndex((s, i) => s?.item === 'lw:raw_iron' && i >= 3));
  shift(c, w.window, w.slots.findIndex((s, i) => s?.item === 'lw:coal' && i >= 3));
  await h.run(410);
  w = latestWindow(c);
  assert.deepEqual(w.slots[2], { item: 'lw:iron_ingot', count: 2 }, 'two ingots after 400 ticks');
  assert.ok(w.progress !== undefined && w.burn! > 0, 'gauges are sent');
  assert.equal(blocks.getProperty(h.server.world.getState(furn.x, furn.y, furn.z), 'lit'), 'true', 'a burning furnace shows its lit front');
  c.send({ t: 'closeWindow', window: w.window });

  // Throw some cobble on the ground next to the chest so a dropped item is saved too.
  select('lw:cobble');
  c.send({ t: 'dropHeld', all: true });
  await h.run(40);
  assert.equal(h.server.itemEntities.count, 1, 'thrown cobble is lying in the world');
  assert.equal(c.count('lw:cobble'), 0);
  const thrown = [...h.server.itemEntities.all.values()][0]!;
  const thrownAt = { x: thrown.x, z: thrown.z };

  assert.equal((await h.server.shutdown()).ok, true);

  // ---- restart ----
  h = await openHarness(store, id);
  c = await h.join();
  await h.run(30);
  assert.equal(c.count('lw:chest'), 1, 'inventory survived');
  assert.equal(c.count('lw:raw_iron'), 0);
  assert.equal(h.server.itemEntities.count, 1, 'the dropped cobble survived');
  const back = [...h.server.itemEntities.all.values()][0]!;
  assert.ok(Math.abs(back.x - thrownAt.x) < 0.01 && Math.abs(back.z - thrownAt.z) < 0.01);
  c.send({ t: 'use', ...furn });
  await h.run(2);
  w = latestWindow(c);
  assert.equal(w.slots[2]?.count, 2);
  // The furnace resumes: the remaining raw iron finishes.
  await h.run(420);
  w = latestWindow(c);
  assert.deepEqual(w.slots[2], { item: 'lw:iron_ingot', count: 4 }, 'smelting resumed after the restart');
  shift(c, w.window, 2);
  c.send({ t: 'closeWindow', window: w.window });
  await h.run(2);
  assert.equal(c.count('lw:iron_ingot'), 4);

  // Chest contents survived; breaking the chest spills them.
  c.send({ t: 'use', ...chest });
  await h.run(2);
  w = latestWindow(c);
  assert.equal(w.slots.slice(0, 27).reduce((n, s) => n + (s?.item === 'lw:dirt' ? s.count : 0), 0), 40);
  c.send({ t: 'closeWindow', window: w.window });
  c.send({ t: 'command', text: '/gamemode creative' });
  await h.run(2);
  const before = h.server.itemEntities.count;
  c.send({ t: 'break', ...chest });
  await h.run(3);
  assert.equal(h.server.world.getState(chest.x, chest.y, chest.z), 0);
  const spilled = [...h.server.itemEntities.all.values()].filter((e) => e.stack.item === 'lw:dirt').reduce((n, e) => n + e.stack.count, 0);
  assert.equal(spilled, 40, 'every item in the chest spilled into the world');
  assert.ok(h.server.itemEntities.count > before);
  assert.equal(h.server.blockEntities.get(chest.x, chest.y, chest.z), undefined);
  await h.server.shutdown();
});

test('items: dropped items unload with their chunk and come back, never duplicated', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'survive-unload', 'S', 'build'));
  const c = await h.join('Walker', 2);
  await h.run(20);
  // Builders start with a palette; empty it so the thrown stack is exactly the one given here.
  c.send({ t: 'command', text: '/clear' });
  c.send({ t: 'command', text: '/give glass 7' });
  await h.run(2);
  c.send({ t: 'select', slot: c.inventory.findIndex((s) => s?.item === 'lw:glass') });
  c.send({ t: 'dropHeld', all: true });
  await h.run(40);
  assert.equal(h.server.itemEntities.count, 1);
  const start = c.position!;
  // Fly far away: the chunk with the item unloads (item saved with it)...
  for (let i = 1; i <= 300; i++) {
    c.move(start.x + i * 0.8, start.y + 40, start.z, 4);
    await h.run(1);
  }
  await h.run(30);
  assert.equal(h.server.itemEntities.count, 0, 'the item left memory with its chunk');
  assert.equal(h.server.world.getChunk(Math.floor(start.x / 16), Math.floor(start.z / 16)), undefined);
  // ...and come back: it is restored exactly once.
  c.send({ t: 'command', text: `/tp ${start.x} ${start.y + 5} ${start.z}` });
  await h.run(60);
  assert.equal(h.server.itemEntities.count, 1, 'restored once');
  assert.equal([...h.server.itemEntities.all.values()][0]!.stack.count, 7);
  await h.server.shutdown();
});

test('furnace: lights up while burning, glows, and goes dark when the fuel runs out; chests and furnaces are solid', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'survive-lit', 'S', 'survive'));
  const c = await h.join();
  await h.run(20);
  const { blocks } = content();
  for (const give of ['/give furnace', '/give raw_iron 4', '/give stick 1']) c.send({ t: 'command', text: give });
  await h.run(3);
  const p = playerCell(c);
  const at = groundNear(h.server, p.x, p.z, 2);
  c.send({ t: 'select', slot: c.inventory.findIndex((s) => s?.item === 'lw:furnace') });
  c.send({ t: 'place', x: at.x, y: at.y, z: at.z, face: Dir.Up, hitY: 1, block: 'lw:furnace' });
  await h.run(2);
  const furn = { x: at.x, y: at.y + 1, z: at.z };
  const state = () => h.server.world.getState(furn.x, furn.y, furn.z);
  const blockLightAbove = () => h.server.world.getChunk(furn.x >> 4, furn.z >> 4)!.getLight(furn.x & 15, furn.y + 1, furn.z & 15) & 15;
  assert.equal(blocks.getProperty(state(), 'lit'), 'false');
  assert.ok(blocks.solid[state()] === 1 && blocks.solid[blocks.stateOf('lw:chest')] === 1, 'chests and furnaces have collision');
  assert.equal(blockLightAbove(), 0);
  c.send({ t: 'use', ...furn });
  await h.run(2);
  const w = latestWindow(c);
  shift(c, w.window, w.slots.findIndex((s, i) => s?.item === 'lw:raw_iron' && i >= 3));
  shift(c, w.window, w.slots.findIndex((s, i) => s?.item === 'lw:stick' && i >= 3));
  await h.run(10);
  assert.equal(blocks.getProperty(state(), 'lit'), 'true');
  assert.equal(blocks.getProperty(state(), 'facing') !== undefined, true);
  assert.equal(blockLightAbove(), 12, 'a lit furnace emits light');
  // A stick burns for 100 ticks; then the furnace goes out and the light is removed.
  await h.run(120);
  assert.equal(blocks.getProperty(state(), 'lit'), 'false');
  assert.equal(blockLightAbove(), 0, 'the light goes out with the fire');
  // Unfinished progress cools back down, then the furnace stops ticking.
  await h.run(100);
  assert.equal(h.server.blockEntities.activeCount, 0, 'the furnace went back to sleep');
  await h.server.shutdown();
});

test('armor: using held armor puts it on and swaps with the worn piece; it is saved', async () => {
  const store = new MemoryStore();
  const id = await newWorld(store, 'survive-armor', 'S', 'survive');
  let h = await openHarness(store, id);
  let c = await h.join();
  await h.run(20);
  for (const give of ['/give iron_cuirass', '/give copper_cuirass', '/give iron_boots']) c.send({ t: 'command', text: give });
  await h.run(3);
  const select = (item: string) => c.send({ t: 'select', slot: c.inventory.findIndex((s) => s?.item === item) });
  select('lw:iron_cuirass');
  c.send({ t: 'useItem', state: 'start' });
  await h.run(2);
  assert.equal(c.inventory[37]?.item, 'lw:iron_cuirass', 'worn in the chest slot');
  assert.equal(c.count('lw:iron_cuirass'), 1);
  select('lw:copper_cuirass');
  c.send({ t: 'useItem', state: 'start' });
  select('lw:iron_boots');
  c.send({ t: 'useItem', state: 'start' });
  await h.run(2);
  assert.equal(c.inventory[37]?.item, 'lw:copper_cuirass');
  assert.equal(c.inventory[39]?.item, 'lw:iron_boots');
  assert.ok(c.inventory.slice(0, 9).some((s) => s?.item === 'lw:iron_cuirass'), 'the old piece went back to the hand');
  const player = h.server.players.find((p) => p.phase === 'playing')!;
  assert.deepEqual(h.server.itemSystem.armorOf(player), { defense: 5, toughness: 0 });
  // Using a non-armor item does nothing.
  c.send({ t: 'command', text: '/give dirt' });
  await h.run(2);
  select('lw:dirt');
  c.send({ t: 'useItem', state: 'start' });
  await h.run(2);
  assert.equal(c.count('lw:dirt'), 1);
  assert.equal((await h.server.shutdown()).ok, true);
  h = await openHarness(store, id);
  c = await h.join();
  await h.run(20);
  assert.equal(c.inventory[37]?.item, 'lw:copper_cuirass', 'worn armor is saved');
  assert.equal(c.inventory[39]?.item, 'lw:iron_boots');
  await h.server.shutdown();
});

test('chest lids: open while anyone looks inside, close after the last one leaves; newcomers see it open', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'chest-lid', 'S', 'survive'));
  const a = await h.join('A');
  await h.run(20);
  a.send({ t: 'command', text: '/give chest' });
  await h.run(2);
  const p = playerCell(a);
  const at = groundNear(h.server, p.x, p.z, 2);
  a.send({ t: 'select', slot: a.inventory.findIndex((s) => s?.item === 'lw:chest') });
  a.send({ t: 'place', x: at.x, y: at.y, z: at.z, face: Dir.Up, hitY: 1, block: 'lw:chest' });
  await h.run(2);
  const chest = { x: at.x, y: at.y + 1, z: at.z };
  const lids = (c: TestClient) => c.received.filter((m) => m.t === 'chestLid').map((m) => (m as { open: boolean }).open);
  const b = await h.join('B');
  await h.run(30);
  a.send({ t: 'use', ...chest });
  await h.run(2);
  assert.deepEqual(lids(a), [true]);
  assert.deepEqual(lids(b), [true], 'other players nearby see it open');
  b.send({ t: 'command', text: `/tp ${chest.x + 1.5} ${chest.y} ${chest.z + 0.5}` });
  await h.run(3);
  b.send({ t: 'use', ...chest });
  await h.run(2);
  assert.deepEqual(lids(a), [true], 'a second viewer does not re-send');
  a.send({ t: 'closeWindow', window: latestWindow(a).window });
  await h.run(2);
  assert.deepEqual(lids(b), [true], 'still open while B looks inside');
  // B walks away (disconnects): the last viewer leaving closes it.
  b.endpoint.close();
  await h.run(3);
  assert.deepEqual(lids(a), [true, false]);
  // A player who joins while it is open is told so with the chunk.
  a.send({ t: 'use', ...chest });
  await h.run(2);
  const c = await h.join('C');
  await h.run(30);
  assert.ok(lids(c).includes(true), 'newcomer sees the open lid');
  await h.server.shutdown();
});
