import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FluidSystem } from '../src/server/fluids.ts';
import { content, makeFlatWorld } from './helpers.ts';

/** A flat world with a fluid system wired to it the way the server wires it. */
const setup = () => {
  const { blocks } = content();
  const { world, groundY } = makeFlatWorld(1, 10, false);
  const washed: string[] = [];
  const fluids = new FluidSystem(world, blocks, {
    setBlock: (x, y, z, s) => void world.setState(x, y, z, s),
    washedAway: (_x, _y, _z, s) => void washed.push(blocks.stateToString(s)),
  });
  world.onBlockChange((x, y, z) => fluids.onBlockChange(x, y, z));
  const run = (ticks: number) => {
    for (let i = 0; i < ticks; i++) fluids.tick();
  };
  const at = (x: number, y: number, z: number) => blocks.stateToString(world.getState(x, y, z));
  return { blocks, world, y: groundY + 1, fluids, run, at, washed };
};

test('fluids: a source spreads out with increasing levels up to its flow distance, then stops', () => {
  const { blocks, world, y, fluids, run, at } = setup();
  world.setState(0, y, 0, blocks.stateOf('lw:water'));
  run(200);
  assert.equal(at(0, y, 0), 'lw:water[level=0]');
  assert.equal(at(1, y, 0), 'lw:water[level=1]');
  assert.equal(at(3, y, 0), 'lw:water[level=3]');
  assert.equal(at(2, y, 2), 'lw:water[level=4]', 'diagonals are reached around the corner');
  assert.equal(at(7, y, 0), 'lw:water[level=7]');
  assert.equal(at(8, y, 0), 'lw:air', 'no further than the flow distance');
  assert.equal(fluids.pending, 0, 'it settles: nothing left scheduled');
  // Cut the source off: everything flowing dries up.
  world.setState(0, y, 0, blocks.airState);
  run(200);
  for (const x of [1, 3, 7]) assert.equal(at(x, y, 0), 'lw:air');
});

test('fluids: falling columns, new sources between two, magma hardening, plants washed out, budget', () => {
  const { blocks, world, y, fluids, run, at, washed } = setup();
  // A ledge: a pillar of stone 3 high with a source on top.
  for (let dy = 0; dy < 3; dy++) world.setState(5, y + dy, 5, blocks.stateOf('lw:stone'));
  world.setState(5, y + 3, 5, blocks.stateOf('lw:water'));
  run(100);
  assert.equal(at(6, y + 3, 5), 'lw:water[level=1]', 'spreads off the top');
  assert.equal(at(6, y + 2, 5), 'lw:water[level=1]', 'and falls down beside the pillar');
  assert.equal(at(6, y, 5), 'lw:water[level=1]', 'reaching the ground as a falling column');
  assert.equal(at(7, y, 5), 'lw:water[level=1]', 'then spreads from where it lands at full strength');
  assert.equal(at(8, y, 5), 'lw:water[level=2]');

  // Two sources with a one-block gap over solid ground make a third.
  world.setState(-6, y, -6, blocks.stateOf('lw:water'));
  world.setState(-4, y, -6, blocks.stateOf('lw:water'));
  run(60);
  assert.equal(at(-5, y, -6), 'lw:water[level=0]', 'a new source forms between two');

  // Magma meets water: a magma source becomes scorchstone.
  world.setState(-8, y, 8, blocks.stateOf('lw:magma'));
  run(5);
  world.setState(-7, y, 8, blocks.stateOf('lw:water'));
  run(80);
  assert.equal(at(-8, y, 8), 'lw:scorchstone');

  // Flowing water washes a plant away (and the server drops its loot).
  world.setState(12, y, -12, blocks.stateOf('lw:grass_tuft'));
  world.setState(11, y, -12, blocks.stateOf('lw:water'));
  run(40);
  assert.ok(washed.includes('lw:grass_tuft'));
  assert.equal(at(12, y, -12), 'lw:water[level=1]');

  // Water heads for the nearest drop instead of spreading evenly.
  world.setState(24, y - 1, 24, blocks.airState);
  world.setState(21, y, 24, blocks.stateOf('lw:water'));
  run(60);
  assert.equal(at(22, y, 24), 'lw:water[level=1]', 'toward the hole');
  assert.equal(at(20, y, 24), 'lw:air', 'not away from it');
  assert.equal(at(21, y, 25), 'lw:air', 'nor to the sides');
  assert.equal(at(24, y - 1, 24), 'lw:water[level=1]', 'and down into it');

  // Torches are washed away too; flowing magma beside water hardens instead of flowing into it.
  world.setState(12, y, 12, blocks.stateOf('lw:torch'));
  world.setState(11, y, 12, blocks.stateOf('lw:water'));
  run(40);
  assert.ok(washed.includes('lw:torch[attach=down]'));
  world.setState(8, y, -14, blocks.stateOf('lw:water'));
  run(40);
  world.setState(4, y, -14, blocks.stateOf('lw:magma'));
  run(200);
  assert.equal(at(4, y, -14), 'lw:scorchstone', 'the magma source hardened where the water reached it');
  assert.notEqual(at(6, y, -14), 'lw:magma[level=1]');

  // The per-tick budget bounds work.
  fluids.budget = 3;
  const before = fluids.steps;
  for (let x = -14; x <= -10; x++) world.setState(x, y, 12, blocks.stateOf('lw:water'));
  fluids.tick();
  fluids.tick();
  fluids.tick();
  fluids.tick();
  fluids.tick();
  fluids.tick();
  assert.ok(fluids.steps - before <= 18, 'never more than the budget per tick');
});

test('buckets: scoop up a source, pour it out where you look, and it flows', async () => {
  const { MemoryStore } = await import('../src/server/save/store.ts');
  const { newWorld, openHarness } = await import('./serverHarness.ts');
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'buckets', 'S', 'survive'));
  const c = await h.join();
  await h.run(20);
  const { blocks } = content();
  const p = h.server.players.find((q) => q.phase === 'playing')!;
  const x = Math.floor(p.x), z = Math.floor(p.z);
  const y = h.server.world.getHeight(x, z) + 1;
  for (let dx = -8; dx <= 8; dx++) for (let dz = -8; dz <= 8; dz++) {
    h.server.setBlock(x + dx, y - 1, z + dz, blocks.stateOf('lw:stone'));
    for (let dy = 0; dy < 4; dy++) h.server.setBlock(x + dx, y + dy, z + dz, blocks.airState);
  }
  h.server.setBlock(x + 3, y - 1, z, blocks.stateOf('lw:water'));
  c.send({ t: 'command', text: `/tp ${x + 0.5} ${y} ${z + 0.5}` });
  c.send({ t: 'command', text: '/give bucket' });
  await h.run(5);
  const lookAt = (tx: number, ty: number, tz: number) => {
    const dx = tx - (x + 0.5), dz = tz - (z + 0.5), dy = ty - (y + 1.62);
    c.send({ t: 'move', seq: ++c.seq, x: x + 0.5, y, z: z + 0.5, yaw: Math.atan2(dx, -dz), pitch: Math.atan2(dy, Math.hypot(dx, dz)), onGround: true, flags: 0 });
  };
  c.send({ t: 'select', slot: c.inventory.findIndex((s) => s?.item === 'lw:bucket') });
  lookAt(x + 3.6, y - 0.05, z + 0.5);
  await h.run(1);
  c.send({ t: 'useItem', state: 'start' });
  await h.run(3);
  assert.equal(c.count('lw:water_bucket'), 1, 'the bucket filled');
  assert.equal(h.server.world.getState(x + 3, y - 1, z), blocks.airState, 'the source was taken');
  // Pour it on the floor two blocks the other way.
  lookAt(x - 2.5, y - 0.02, z + 0.5);
  await h.run(1);
  c.send({ t: 'useItem', state: 'start' });
  await h.run(3);
  assert.equal(c.count('lw:bucket'), 1, 'emptied');
  assert.equal(blocks.stateToString(h.server.world.getState(x - 3, y, z)), 'lw:water[level=0]', 'poured onto the floor in front of the block looked at');
  await h.run(60);
  assert.equal(blocks.stateToString(h.server.world.getState(x - 5, y, z)), 'lw:water[level=2]', 'and it flows');
  await h.server.shutdown();
});
