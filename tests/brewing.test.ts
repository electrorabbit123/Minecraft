import assert from 'node:assert/strict';
import { test } from 'node:test';
import en from '../data/lang/en.json' with { type: 'json' };
import { BREWS, BREW_TICKS } from '../src/machines/brewing.ts';
import { MACHINES, createMachineContainer, newMachineState, stepMachine } from '../src/machines/processing.ts';
import { MemoryStore } from '../src/server/save/store.ts';
import { content } from './helpers.ts';
import { newWorld, openHarness } from './serverHarness.ts';

test('every brew names real items, can be reached from water, and never clashes', () => {
  const { items } = content();
  const text = en as Record<string, string>;
  const reached = new Set(['lw:water_flask']);
  const seen = new Set<string>();
  for (const b of BREWS) {
    assert.ok(reached.has(b.base), `${b.result} starts from something brewable`);
    for (const id of [b.base, b.ingredient, b.result]) assert.ok(items.get(id), id);
    assert.ok(text[`item.${b.result.replace(':', '.')}`], b.result);
    const key = `${b.base}+${b.ingredient}`;
    assert.ok(!seen.has(key), key);
    seen.add(key);
    reached.add(b.result);
  }
  for (const d of items.defs.values()) if (d.tags.has('brew')) assert.ok(reached.has(d.id), `${d.id} can be brewed`);
});

test('a kettle treats three flasks with one ingredient and leaves the rest', () => {
  const { items, recipes } = content();
  const c = createMachineContainer('kettle');
  c.slots[0] = { item: 'lw:water_flask', count: 5 };
  c.slots[1] = { item: 'lw:coal', count: 1 };
  c.slots[3] = { item: 'lw:ember_shard', count: 1 };
  const s = newMachineState();
  const step = () => stepMachine(items, recipes, MACHINES.kettle!, c, s);
  for (let i = 0; i < BREW_TICKS - 1; i++) step();
  assert.equal(c.slots[2] ?? null, null, 'not early');
  step();
  assert.deepEqual([c.slots[0], c.slots[2], c.slots[3]], [{ item: 'lw:water_flask', count: 2 }, { item: 'lw:kindled_brew', count: 3 }, null]);
  c.slots[3] = { item: 'lw:feather', count: 1 };
  assert.equal(stepMachine(items, recipes, MACHINES.kettle!, c, newMachineState()).active, false, 'water does not take a feather');
});

test('filling a flask, using a kettle, saving it, and drinking', async () => {
  const store = new MemoryStore();
  const id = await newWorld(store, 'brew', 'Brew', 'survive');
  const h = await openHarness(store, id);
  const c = await h.join();
  await h.run(5);
  const { blocks } = content();
  const p = h.server.allPlayers[0]!;
  const [x, y, z] = [Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)];
  const inv = p.items.inventory;
  p.items.selected = 0;
  // Head in water, so the look always meets it.
  h.server.setBlock(x, y + 1, z, blocks.stateOf('lw:water'));
  inv.slots[0] = { item: 'lw:flask', count: 2 };
  c.send({ t: 'useItem', state: 'start' });
  await h.run(1);
  assert.equal(c.count('lw:water_flask'), 1);
  assert.equal(c.count('lw:flask'), 1);
  h.server.setBlock(x, y + 1, z, blocks.airState);

  h.server.setBlock(x + 1, y, z, blocks.stateOf('lw:kettle'));
  inv.slots.fill(null);
  inv.slots[0] = { item: 'lw:kindled_brew', count: 3 };
  inv.slots[1] = { item: 'lw:feather', count: 2 };
  inv.slots[2] = { item: 'lw:coal', count: 1 };
  c.send({ t: 'use', x: x + 1, y, z });
  await h.run(2);
  const win = () => [...c.windows.values()].find((w) => w.kind === 'kettle')!;
  for (let i = 0; i < 3; i++) c.send({ t: 'windowOp', window: win().window, op: 'shift', slot: win().ranges.hotbar![0] + i, button: 0, hotbar: 0, all: false });
  await h.run(100);
  assert.equal(win().slots[3]?.item, 'lw:feather', 'shift-click sorts the ingredient');
  assert.ok((win().progress ?? 0) > 0.1 && (win().burn ?? 0) > 0);
  await h.server.shutdown();

  const again = await openHarness(store, id);
  const c2 = await again.join();
  await again.run(BREW_TICKS);
  const p2 = again.server.allPlayers[0]!;
  c2.send({ t: 'use', x: x + 1, y, z });
  await again.run(2);
  const w2 = [...c2.windows.values()].find((w) => w.kind === 'kettle')!;
  assert.deepEqual(w2.slots[2], { item: 'lw:brew_speed', count: 3 }, 'finished after a restart');
  c2.send({ t: 'windowOp', window: w2.window, op: 'shift', slot: 2, button: 0, hotbar: 0, all: false });
  c2.send({ t: 'closeWindow', window: w2.window });
  await again.run(2);
  p2.items.inventory.slots.fill(null);
  p2.items.inventory.slots[0] = { item: 'lw:brew_speed', count: 1 };
  p2.items.selected = 0;
  c2.send({ t: 'useItem', state: 'start' });
  await again.run(40);
  assert.equal(p2.effects.level('speed'), 1);
  assert.equal(c2.count('lw:flask'), 1, 'the flask comes back');
  await again.server.shutdown();
});
