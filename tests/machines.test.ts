import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryStore } from '../src/server/save/store.ts';
import { content } from './helpers.ts';
import { newWorld, openHarness, type Harness } from './serverHarness.ts';

const me = (h: Harness) => h.server.players.find((p) => p.phase === 'playing')!;

const lab = async (seed: string) => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, seed, 'S', 'build'));
  const c = await h.join();
  await h.run(20);
  h.server.meta.rules.creatureSpawning = false;
  c.send({ t: 'command', text: '/kill creatures' });
  await h.run(2);
  const { blocks } = content();
  const p = me(h);
  const x = Math.floor(p.x) + 3, z = Math.floor(p.z) + 3;
  const y = h.server.world.getHeight(x, z) + 1;
  for (let dx = -2; dx <= 24; dx++) for (let dz = -6; dz <= 6; dz++) {
    h.server.setBlock(x + dx, y - 1, z + dz, blocks.stateOf('lw:stone'));
    for (let dy = 0; dy < 6; dy++) h.server.setBlock(x + dx, y + dy, z + dz, blocks.airState);
  }
  c.send({ t: 'command', text: `/tp ${x - 1.5} ${y} ${z - 5.5}` });
  await h.run(5);
  const set = (dx: number, dy: number, dz: number, id: string, props?: Record<string, string>): void => void h.server.setBlock(x + dx, y + dy, z + dz, blocks.stateOf(id, props));
  const at = (dx: number, dy: number, dz: number): string => blocks.stateToString(h.server.world.getState(x + dx, y + dy, z + dz));
  return { h, c, x, y, z, set, at };
};

test('pistons push a line of blocks, crush plants, refuse heavy or storage loads, and sticky ones pull back', async () => {
  const { h, c: c2, x, y, z, set, at } = await lab('pistons');
  const slides = (): number[][] => c2.received.filter((m) => m.t === 'piston').map((m) => (m.t === 'piston' ? m.pieces : []));
  // Piston facing east with three blocks in front and a flower at the end of the line.
  set(0, 0, 0, 'lw:piston', { facing: 'east' });
  for (let dx = 1; dx <= 3; dx++) set(dx, 0, 0, 'lw:cobble');
  set(4, 0, 0, 'lw:sunbloom');
  set(0, 0, 1, 'lw:lever', { attach: 'down' });
  set(0, -1, 1, 'lw:stone');
  await h.run(2);
  h.server.signals.use(x, y, z + 1);
  await h.run(3);
  assert.match(at(0, 0, 0), /extended=true/);
  assert.match(at(1, 0, 0), /^lw:piston_head\[facing=east,sticky=false\]/);
  // Clients are sent the pieces to slide: three blocks and the head, moving east.
  const first = slides()[0]!;
  assert.equal(first.length, 4 * 8, 'three blocks and the head slide');
  assert.deepEqual(first.slice(4, 7), [1, 0, 0]);
  assert.equal(at(2, 0, 0), 'lw:cobble');
  assert.equal(at(4, 0, 0), 'lw:cobble', 'the line moved one block');
  assert.ok([...h.server.itemEntities.all.values()].some((e) => e.stack.item === 'lw:sunbloom'), 'the flower was crushed and dropped');
  h.server.signals.use(x, y, z + 1);
  await h.run(3);
  assert.match(at(0, 0, 0), /extended=false/);
  assert.equal(at(1, 0, 0), 'lw:air', 'a plain piston leaves its load behind');
  assert.equal(at(2, 0, 0), 'lw:cobble');

  // Too long a line (13) or a chest in the line: nothing moves.
  set(0, 0, 3, 'lw:piston', { facing: 'east' });
  for (let dx = 1; dx <= 13; dx++) set(dx, 0, 3, 'lw:cobble');
  set(-1, 0, 3, 'lw:signal_block');
  await h.run(3);
  assert.match(at(0, 0, 3), /extended=false/, 'twelve blocks is the limit');
  set(0, 0, -3, 'lw:piston', { facing: 'east' });
  set(1, 0, -3, 'lw:chest');
  set(-1, 0, -3, 'lw:signal_block');
  await h.run(3);
  assert.match(at(0, 0, -3), /extended=false/, 'storage cannot be pushed');

  // Sticky piston: pushes, then pulls the block back. Breaking the head retracts it.
  set(10, 0, -3, 'lw:sticky_piston', { facing: 'north' });
  set(10, 0, -4, 'lw:bricks');
  set(11, 0, -3, 'lw:lever', { attach: 'down' });
  await h.run(2);
  h.server.signals.use(x + 11, y, z - 3);
  await h.run(3);
  assert.equal(at(10, 0, -5), 'lw:bricks');
  h.server.signals.use(x + 11, y, z - 3);
  await h.run(3);
  assert.equal(at(10, 0, -4), 'lw:bricks', 'pulled back');
  assert.equal(at(10, 0, -5), 'lw:air');
  h.server.signals.use(x + 11, y, z - 3);
  await h.run(3);
  h.server.setBlock(x + 10, y, z - 4, content().blocks.airState);
  await h.run(1);
  // Still powered, it pushes straight back out; either way it is never left extended without a head.
  assert.ok(!/extended=true/.test(at(10, 0, -3)) || /^lw:piston_head/.test(at(10, 0, -4)), 'piston and head stay whole');
  h.server.signals.use(x + 11, y, z - 3);
  await h.run(3);
  h.server.setBlock(x + 10, y, z - 3, content().blocks.airState);
  await h.run(1);
  assert.doesNotMatch(at(10, 0, -4), /^lw:piston_head/, 'breaking a piston takes its head with it');

  // A piston pushing up under a player lifts them.
  set(16, -1, 0, 'lw:piston', { facing: 'up' });
  set(17, -1, 0, 'lw:stone');
  set(17, 0, 0, 'lw:lever', { attach: 'down' });
  c2.send({ t: 'command', text: `/tp ${x + 16.5} ${y} ${z + 0.5}` });
  await h.run(5);
  h.server.signals.use(x + 17, y, z);
  await h.run(3);
  assert.ok(me(h).y >= y + 0.99, `lifted by the head (${me(h).y.toFixed(2)})`);
  await h.server.shutdown();
});

test('observers pulse when what they watch changes; dispensers shoot, pour and throw; droppers fill a chest', async () => {
  const { h, x, y, z, set, at } = await lab('dispensers');
  const { blocks } = content();
  // Observer watching west, output east into a lamp.
  set(1, 0, 0, 'lw:observer', { facing: 'west' });
  set(2, 0, 0, 'lw:copper_wire');
  set(3, 0, 0, 'lw:signal_lamp');
  await h.run(6);
  assert.match(at(3, 0, 0), /lit=false/);
  set(0, 0, 0, 'lw:cobble');
  let lit = false;
  for (let i = 0; i < 8 && !lit; i++) {
    await h.run(1);
    lit = /lit=true/.test(at(3, 0, 0));
  }
  assert.ok(lit, 'a change in front of the observer flashed the lamp');
  await h.run(12);
  assert.match(at(1, 0, 0), /powered=false/, 'only a short pulse');

  // Dispenser facing east: arrows fly, a water bucket pours (and comes back empty), others are thrown.
  set(0, 0, 3, 'lw:dispenser', { facing: 'east' });
  // A lever on top (water poured in front would wash a button on the side away).
  set(0, 1, 3, 'lw:lever', { attach: 'down' });
  await h.run(2);
  const pulse = async (): Promise<void> => {
    h.server.signals.use(x, y + 1, z + 3);
    await h.run(3);
    h.server.signals.use(x, y + 1, z + 3);
    await h.run(3);
  };
  const be = h.server.blockEntities.ensureFor(x, y, z + 3)!;
  be.container.slots[0] = { item: 'lw:thorn_arrow', count: 1 };
  h.server.signals.use(x, y + 1, z + 3);
  await h.run(3);
  assert.equal([...h.server.creatures.projectiles.values()].filter((p) => p.kind === 'arrow').length, 1, 'an arrow was shot');
  assert.match(at(0, 0, 3), /triggered=true/);
  h.server.signals.use(x, y + 1, z + 3);
  await h.run(3);
  assert.match(at(0, 0, 3), /triggered=false/, 'ready again once the power goes');
  be.container.slots[0] = { item: 'lw:water_bucket', count: 1 };
  await pulse();
  assert.ok(blocks.fluid[h.server.world.getState(x + 1, y, z + 3)] === 1, 'water poured in front');
  assert.equal(be.container.slots[0]?.item, 'lw:bucket', 'the bucket stays behind, empty');
  await pulse();
  assert.equal(be.container.slots[0]?.item, 'lw:water_bucket', 'and an empty bucket scoops the source back up');
  be.container.slots[0] = { item: 'lw:cobble', count: 5 };
  await pulse();
  assert.equal(be.container.slots[0]?.count, 4);
  assert.ok([...h.server.itemEntities.all.values()].some((e) => e.stack.item === 'lw:cobble'), 'anything else is thrown out');

  // Dropper facing a chest: items go into the chest.
  set(6, 0, -3, 'lw:dropper', { facing: 'east' });
  set(7, 0, -3, 'lw:chest');
  set(6, 1, -3, 'lw:lever', { attach: 'down' });
  await h.run(2);
  const drop = h.server.blockEntities.ensureFor(x + 6, y, z - 3)!;
  drop.container.slots[4] = { item: 'lw:bricks', count: 3 };
  h.server.signals.use(x + 6, y + 1, z - 3);
  await h.run(3);
  const chest = h.server.blockEntities.ensureFor(x + 7, y, z - 3)!;
  assert.equal(chest.container.slots.reduce((n, s) => n + (s?.count ?? 0), 0), 1, 'one brick moved into the chest');
  assert.equal(drop.container.slots[4]?.count, 2);
  await h.server.shutdown();
});

test('hoppers carry items from a chest to a furnace and chest; filters sort; chutes drop fast; power locks a hopper', async () => {
  const { h, x, y, z, set, at } = await lab('hoppers');
  // Chest on top -> hopper pointing east -> chest beside it.
  set(0, 1, 0, 'lw:chest');
  set(0, 0, 0, 'lw:hopper', { facing: 'east' });
  set(1, 0, 0, 'lw:chest');
  await h.run(2);
  const top = h.server.blockEntities.ensureFor(x, y + 1, z)!;
  top.container.slots[0] = { item: 'lw:cobble', count: 4 };
  top.container.markChanged();
  await h.run(60);
  const out = h.server.blockEntities.ensureFor(x + 1, y, z)!;
  assert.equal(out.container.slots.reduce((n, s) => n + (s?.count ?? 0), 0), 4, 'all four moved through the hopper (one per 8 ticks)');
  assert.equal(top.container.slots[0], null);
  // A comparator reads the hopper while it holds items.
  assert.ok(h.server.containerSignal(x + 1, y, z) >= 1);

  // A lever on the hopper locks it.
  set(0, 0, 1, 'lw:stone');
  set(0, 1, 1, 'lw:lever', { attach: 'down' });
  await h.run(1);
  h.server.signals.use(x, y + 1, z + 1);
  await h.run(3);
  assert.match(at(0, 0, 0), /enabled=false/, 'locked by power');
  top.container.slots[0] = { item: 'lw:cobble', count: 2 };
  top.container.markChanged();
  await h.run(30);
  assert.equal(top.container.slots[0]?.count, 2, 'a locked hopper moves nothing');

  // Hopper into a furnace from above fills the input; ore smelts.
  set(4, 1, 0, 'lw:hopper', { facing: 'down' });
  set(4, 0, 0, 'lw:furnace');
  set(5, 0, 0, 'lw:hopper', { facing: 'west' });
  await h.run(2);
  const h1 = h.server.blockEntities.ensureFor(x + 4, y + 1, z)!;
  const h2 = h.server.blockEntities.ensureFor(x + 5, y, z)!;
  h1.container.slots[0] = { item: 'lw:raw_iron', count: 1 };
  h2.container.slots[0] = { item: 'lw:coal', count: 1 };
  h1.container.markChanged();
  h2.container.markChanged();
  await h.run(20);
  const furnace = h.server.blockEntities.ensureFor(x + 4, y, z)!;
  assert.ok(furnace.container.slots[0]?.item === 'lw:raw_iron' || furnace.container.slots[2]?.item === 'lw:iron_ingot', 'ore went into the input');
  assert.ok(furnace.container.slots[1]?.item === 'lw:coal' || h2.container.slots[0] === null, 'coal went into the fuel slot from the side');

  // Filter: a line of mixed items; the filter only passes cobble.
  set(8, 1, 0, 'lw:hopper', { facing: 'down' });
  set(8, 0, 0, 'lw:filter', { facing: 'east' });
  set(9, 0, 0, 'lw:chest');
  await h.run(2);
  const feed = h.server.blockEntities.ensureFor(x + 8, y + 1, z)!;
  const filter = h.server.blockEntities.ensureFor(x + 8, y, z)!;
  filter.container.slots[0] = { item: 'lw:cobble', count: 1 };
  feed.container.slots[0] = { item: 'lw:bricks', count: 2 };
  feed.container.slots[1] = { item: 'lw:cobble', count: 3 };
  feed.container.markChanged();
  filter.container.markChanged();
  await h.run(80);
  const sorted = h.server.blockEntities.ensureFor(x + 9, y, z)!;
  const items = sorted.container.slots.filter(Boolean).map((s) => `${s!.item}x${s!.count}`);
  assert.deepEqual(items, ['lw:cobblex3'], `only cobble passed the filter (${items.join(', ')})`);
  assert.equal(filter.container.slots[0]?.count, 1, 'the pattern stays');
  assert.equal(feed.container.slots[0]?.item, 'lw:bricks', 'bricks were left behind');

  // Chute stack: a dropped item falls in at the top and comes out of the bottom quickly.
  for (let dy = 1; dy <= 4; dy++) set(12, dy, 0, 'lw:chute');
  set(12, 0, 0, 'lw:chest');
  await h.run(2);
  h.server.itemEntities.spawn({ item: 'lw:apple', count: 1 }, x + 12.5, y + 5.2, z + 0.5, 0, 0, 0);
  await h.run(30);
  const bottom = h.server.blockEntities.ensureFor(x + 12, y, z)!;
  assert.equal(bottom.container.slots.find(Boolean)?.item, 'lw:apple', 'the apple dropped down the chutes into the chest');
  await h.server.shutdown();
});
