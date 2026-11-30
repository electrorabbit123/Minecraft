import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Random } from '../src/core/rng.ts';
import { GrowthSystem } from '../src/server/growth.ts';
import { content, makeFlatWorld } from './helpers.ts';

const setup = () => {
  const c = content();
  const { world, groundY } = makeFlatWorld(1, 10, true);
  const growth = new GrowthSystem(world, c, new Random(7), { setBlock: (x, y, z, s) => void world.setState(x, y, z, s) });
  const at = (x: number, y: number, z: number) => c.blocks.stateToString(world.getState(x, y, z));
  return { ...c, world, y: groundY, growth, at };
};

test('farming: tilling, moisture near water, crops growing in stages, ripe harvests, compost', () => {
  const { blocks, loot, world, y, growth, at } = setup();
  assert.equal(growth.till(0, y, 0), true, 'a hoe tills grass');
  assert.equal(at(0, y, 0), 'lw:farmland[moist=false]');
  world.setState(3, y, 3, blocks.stateOf('lw:stone'));
  assert.equal(growth.till(3, y, 3), false, 'not stone');
  // Water within four blocks makes farmland moist over time.
  world.setState(2, y, 0, blocks.stateOf('lw:water'));
  for (let i = 0; i < 20; i++) growth.randomTick(0, y, 0);
  assert.equal(at(0, y, 0), 'lw:farmland[moist=true]');
  // Plant grain and give it random ticks: it grows through all stages.
  world.setState(0, y + 1, 0, blocks.stateOf('lw:grain_crop'));
  for (let i = 0; i < 200; i++) growth.randomTick(0, y + 1, 0);
  assert.equal(at(0, y + 1, 0), 'lw:grain_crop[age=7]');
  // Moist farmland grows crops faster than dry farmland.
  const timeToRipen = (moist: boolean, x: number): number => {
    world.setState(x, y, 8, blocks.withProperty(blocks.stateOf('lw:farmland'), 'moist', String(moist)));
    world.setState(x, y + 1, 8, blocks.stateOf('lw:grain_crop'));
    let n = 0;
    while (at(x, y + 1, 8) !== 'lw:grain_crop[age=7]' && n < 5000) {
      // Keep dry farmland dry for the comparison (it would otherwise revert or stay as it is).
      growth.randomTick(x, y + 1, 8);
      n++;
    }
    return n;
  };
  let wet = 0, dry = 0;
  for (let k = 0; k < 6; k++) {
    wet += timeToRipen(true, -10 + k);
    dry += timeToRipen(false, 10 - k);
  }
  assert.ok(wet < dry, `moist farmland is faster (${wet} vs ${dry} ticks)`);
  // Ripe grain drops grain and seeds; unripe only seeds.
  const r = new Random(3);
  const ripe = loot.blockDrops(blocks.withProperty(blocks.stateOf('lw:grain_crop'), 'age', '7'), { random: r }, true);
  const young = loot.blockDrops(blocks.stateOf('lw:grain_crop'), { random: r }, true);
  assert.ok(ripe.some((s) => s.item === 'lw:grain'));
  assert.deepEqual(young.map((s) => s.item), ['lw:grain_seeds']);
  // Compost jumps a crop ahead.
  world.setState(5, y, -5, blocks.stateOf('lw:farmland'));
  world.setState(5, y + 1, -5, blocks.stateOf('lw:sweetroot_crop'));
  assert.equal(growth.fertilize(5, y + 1, -5), true);
  assert.ok(Number(blocks.getProperty(world.getState(5, y + 1, -5), 'age')) >= 2);
  // A solid block on farmland turns it back to dirt; dry, unplanted farmland reverts in time.
  world.setState(-3, y, -3, blocks.stateOf('lw:farmland'));
  world.setState(-3, y + 1, -3, blocks.stateOf('lw:stone'));
  growth.randomTick(-3, y, -3);
  assert.equal(at(-3, y, -3), 'lw:dirt');
  world.setState(-6, y, -12, blocks.stateOf('lw:farmland'));
  for (let i = 0; i < 60; i++) growth.randomTick(-6, y, -12);
  assert.equal(at(-6, y, -12), 'lw:dirt');
  // Trampling.
  world.setState(7, y, 7, blocks.stateOf('lw:farmland'));
  growth.trample(7, y, 7);
  assert.equal(at(7, y, 7), 'lw:dirt');
});

test('growth: saplings become trees, grass spreads to lit dirt and dies under blocks', () => {
  const { blocks, world, y, growth, at } = setup();
  world.setState(0, y + 1, 0, blocks.stateOf('lw:fir_sapling'));
  assert.equal(growth.growTree(0, y + 1, 0), true);
  assert.equal(at(0, y + 1, 0), 'lw:fir_log[axis=y]');
  assert.equal(at(0, y + 4, 0), 'lw:fir_log[axis=y]');
  let leaves = 0;
  for (let dy = 2; dy < 10; dy++) for (let dz = -2; dz <= 2; dz++) for (let dx = -2; dx <= 2; dx++) if (at(dx, y + 1 + dy, dz) === 'lw:fir_leaves') leaves++;
  assert.ok(leaves > 15, `the tree has a crown (${leaves} leaves)`);
  // No room: a sapling under a roof stays a sapling.
  world.setState(6, y + 1, 6, blocks.stateOf('lw:alder_sapling'));
  world.setState(6, y + 3, 6, blocks.stateOf('lw:stone'));
  assert.equal(growth.growTree(6, y + 1, 6), false);
  assert.equal(at(6, y + 1, 6), 'lw:alder_sapling');
  // Grass spreads onto dirt beside it.
  for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) if (dx || dz) world.setState(-8 + dx, y, -8 + dz, blocks.stateOf('lw:dirt'));
  for (let i = 0; i < 400; i++) growth.randomTick(-8, y, -8);
  let grass = 0;
  for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) if ((dx || dz) && at(-8 + dx, y, -8 + dz) === 'lw:grass_block') grass++;
  assert.ok(grass >= 4, `grass spread (${grass} of 8)`);
  // ... and dies under a solid block.
  world.setState(-8, y + 1, -8, blocks.stateOf('lw:stone'));
  growth.randomTick(-8, y, -8);
  assert.equal(at(-8, y, -8), 'lw:dirt');
});

test('farming in the game: hoe, plant seeds, harvest', async () => {
  const { MemoryStore } = await import('../src/server/save/store.ts');
  const { newWorld, openHarness } = await import('./serverHarness.ts');
  const { Dir } = await import('../src/core/coords.ts');
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'farm', 'S', 'survive'));
  const c = await h.join();
  await h.run(20);
  const { blocks } = content();
  const p = h.server.players.find((q) => q.phase === 'playing')!;
  const x = Math.floor(p.x) + 2, z = Math.floor(p.z);
  const y = h.server.world.getHeight(x, z);
  h.server.setBlock(x, y, z, blocks.stateOf('lw:grass_block'));
  h.server.setBlock(x, y + 1, z, blocks.airState);
  h.server.setBlock(x, y + 2, z, blocks.airState);
  c.send({ t: 'command', text: '/give stone_hoe' });
  c.send({ t: 'command', text: '/give grain_seeds 4' });
  c.send({ t: 'command', text: `/tp ${x - 1.5} ${y + 1} ${z + 0.5}` });
  await h.run(5);
  c.send({ t: 'select', slot: c.inventory.findIndex((s) => s?.item === 'lw:stone_hoe') });
  c.send({ t: 'use', x, y, z });
  await h.run(2);
  assert.equal(blocks.defOf(h.server.world.getState(x, y, z)).id, 'lw:farmland');
  c.send({ t: 'select', slot: c.inventory.findIndex((s) => s?.item === 'lw:grain_seeds') });
  c.send({ t: 'place', x, y, z, face: Dir.Up, hitY: 1, block: 'lw:grain_crop' });
  await h.run(2);
  assert.equal(blocks.stateToString(h.server.world.getState(x, y + 1, z)), 'lw:grain_crop[age=0]', 'seeds planted');
  assert.equal(c.count('lw:grain_seeds'), 3);
  // Ripen it and harvest: grain comes out.
  h.server.setBlock(x, y + 1, z, blocks.withProperty(blocks.stateOf('lw:grain_crop'), 'age', '7'));
  c.send({ t: 'dig', x, y: y + 1, z, action: 'start' });
  c.send({ t: 'break', x, y: y + 1, z });
  await h.run(5);
  const grain = [...h.server.itemEntities.all.values()].filter((e) => e.stack.item === 'lw:grain');
  assert.ok(grain.length >= 1 || c.count('lw:grain') >= 1, 'harvested grain');
  await h.server.shutdown();
});
