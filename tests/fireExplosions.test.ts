import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Random } from '../src/core/rng.ts';
import { ExplosionSystem, blastDamage } from '../src/server/explosions.ts';
import { FireSystem } from '../src/server/fire.ts';
import { content, makeFlatWorld } from './helpers.ts';

const setup = (raining = false) => {
  const c = content();
  const { world, groundY } = makeFlatWorld(1, 10, true);
  const set = (x: number, y: number, z: number, s: number) => void world.setState(x, y, z, s);
  const fire = new FireSystem(world, c.blocks, new Random(11), { setBlock: set, rainingAt: () => raining });
  world.onBlockChange((x, y, z) => fire.onBlockChange(x, y, z));
  const destroyed: string[] = [];
  const blasts = new ExplosionSystem(world, c.blocks, new Random(5), { setBlock: set, destroyed: (_x, _y, _z, s) => void destroyed.push(c.blocks.stateToString(s)) });
  const at = (x: number, y: number, z: number) => c.blocks.stateToString(world.getState(x, y, z));
  return { ...c, world, y: groundY + 1, fire, blasts, destroyed, at };
};

test('fire: spreads through a wooden structure, burns it away, and dies out', () => {
  const { blocks, world, y, fire, at } = setup();
  // A small wooden hut: a 3x3 platform of planks with a planks wall on top.
  for (let x = 0; x < 5; x++) for (let z = 0; z < 5; z++) world.setState(x, y, z, blocks.stateOf('lw:alder_planks'));
  for (let x = 0; x < 5; x++) world.setState(x, y + 1, 0, blocks.stateOf('lw:alder_planks'));
  assert.equal(fire.ignite(2, y + 1, 2), true, 'lit on top of the planks');
  assert.equal(fire.ignite(20, y + 5, 20), false, 'cannot burn in mid-air');
  let maxFires = 0;
  for (let t = 0; t < 4000; t++) {
    fire.tick();
    if (t % 50 === 0) {
      let n = 0;
      for (let x = -1; x < 6; x++) for (let z = -1; z < 6; z++) for (let dy = 0; dy < 4; dy++) if (at(x, y + dy, z).startsWith('lw:fire')) n++;
      maxFires = Math.max(maxFires, n);
    }
  }
  assert.ok(maxFires >= 3, `the fire spread (${maxFires} burning at once)`);
  let planks = 0;
  for (let x = 0; x < 5; x++) for (let z = 0; z < 5; z++) for (let dy = 0; dy < 2; dy++) if (at(x, y + dy, z) === 'lw:alder_planks') planks++;
  assert.ok(planks < 20, `much of the wood burned away (${planks} of 30 left)`);
  assert.equal(fire.pending === 0 || maxFires > 0, true);
  // Fire on stone with nothing to burn goes out.
  world.setState(15, y - 1, 15, blocks.stateOf('lw:stone'));
  fire.ignite(15, y, 15);
  for (let t = 0; t < 1000; t++) fire.tick();
  assert.equal(at(15, y, 15), 'lw:air');
});

test('fire: rain puts it out', () => {
  const { blocks, world, y, fire, at } = setup(true);
  for (let x = 0; x < 3; x++) world.setState(x, y, 0, blocks.stateOf('lw:alder_planks'));
  fire.ignite(1, y + 1, 0);
  for (let t = 0; t < 400; t++) fire.tick();
  assert.equal(at(1, y + 1, 0), 'lw:air');
  assert.ok(at(0, y, 0) === 'lw:alder_planks' || at(2, y, 0) === 'lw:alder_planks', 'most wood survived');
});

test('explosions: break nearby blocks, are shadowed by hard blocks, expose bodies unequally', () => {
  const { blocks, world, y, blasts, at } = setup();
  // A dirt pile, with a scorchstone wall to the east sheltering more dirt behind it.
  for (let x = -3; x <= 6; x++) for (let z = -3; z <= 3; z++) for (let dy = 0; dy < 3; dy++) world.setState(x, y + dy, z, blocks.stateOf('lw:dirt'));
  for (let z = -3; z <= 3; z++) for (let dy = 0; dy < 4; dy++) world.setState(3, y + dy, z, blocks.stateOf('lw:scorchstone'));
  const n = blasts.explode(0.5, y + 1.5, 0.5, 4);
  assert.ok(n > 20, `a crater (${n} blocks)`);
  assert.equal(at(0, y + 1, 0), 'lw:air', 'the centre is gone');
  assert.equal(at(3, y + 1, 0), 'lw:scorchstone', 'the hard wall stands');
  assert.equal(at(5, y + 1, 0), 'lw:dirt', 'and shelters what is behind it');
  assert.ok(at(-3, y + 1, 0) === 'lw:air' || at(-2, y + 1, 0) === 'lw:air', 'the open side is blown out');
  // Bodies: in the open they are hurt badly; behind the wall, hardly or not at all.
  const open = blasts.bodyHit(0.5, y + 1.5, 0.5, 4, -2.5, y, 0.5, 0.6, 1.8)!;
  const covered = blasts.bodyHit(0.5, y + 1.5, 0.5, 4, 5.5, y + 1, 0.5, 0.6, 1.8);
  assert.ok(open.impact > 0.4, `exposed body (${open.impact.toFixed(2)})`);
  assert.ok(!covered || covered.impact < open.impact / 3, 'the wall protects');
  assert.ok(blastDamage(open.impact, 4) > 6);
  assert.equal(blasts.bodyHit(0.5, y + 1.5, 0.5, 4, 30, y, 30, 0.6, 1.8), null, 'out of range');
});

test('fire and blasts in the game: firestriker, kegs chain, players burn and take blast damage', async () => {
  const { MemoryStore } = await import('../src/server/save/store.ts');
  const { newWorld, openHarness } = await import('./serverHarness.ts');
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'blasts', 'S', 'survive'));
  const c = await h.join();
  await h.run(20);
  h.server.meta.rules.creatureSpawning = false;
  const { blocks } = content();
  const p = h.server.players.find((q) => q.phase === 'playing')!;
  const x = Math.floor(p.x), z = Math.floor(p.z);
  const y = h.server.world.getHeight(x, z) + 1;
  for (let dx = -12; dx <= 12; dx++) for (let dz = -6; dz <= 6; dz++) {
    h.server.setBlock(x + dx, y - 1, z + dz, blocks.stateOf('lw:stone'));
    for (let dy = 0; dy < 4; dy++) h.server.setBlock(x + dx, y + dy, z + dz, blocks.airState);
  }
  c.send({ t: 'command', text: `/tp ${x + 0.5} ${y} ${z + 0.5}` });
  c.send({ t: 'command', text: '/give firestriker' });
  await h.run(5);
  // Standing in fire sets the player alight; it hurts until it burns out.
  h.server.setBlock(x, y, z, blocks.stateOf('lw:fire'));
  await h.run(3);
  assert.ok(p.vitals.burning > 0, 'on fire');
  h.server.setBlock(x, y, z, blocks.airState);
  const hp0 = p.vitals.health;
  await h.run(60);
  assert.ok(p.vitals.health < hp0, 'burning hurts');
  assert.ok(c.received.some((m) => m.t === 'vitals' && m.burning), 'the client is told');
  // Firestriker on a keg: it primes, flies up a little and explodes after its fuse, setting off
  // a second keg next to it; the blast breaks stone around and hurts the player.
  h.server.setBlock(x + 6, y, z, blocks.stateOf('lw:blast_keg'));
  h.server.setBlock(x + 8, y, z, blocks.stateOf('lw:blast_keg'));
  c.send({ t: 'command', text: '/heal' });
  c.send({ t: 'select', slot: c.inventory.findIndex((s) => s?.item === 'lw:firestriker') });
  c.send({ t: 'command', text: `/tp ${x + 3.5} ${y} ${z + 0.5}` });
  await h.run(3);
  c.send({ t: 'use', x: x + 6, y, z });
  await h.run(2);
  assert.equal(h.server.world.getState(x + 6, y, z), blocks.airState, 'the keg is now a primed body');
  assert.equal([...h.server.creatures.projectiles.values()].filter((q) => q.kind === 'keg').length, 1);
  await h.run(85);
  assert.ok(c.received.some((m) => m.t === 'explosion'), 'it blew up');
  assert.equal(h.server.world.getState(x + 8, y, z), blocks.airState, 'the neighbouring keg was set off');
  assert.ok(h.server.world.getState(x + 6, y - 1, z) === blocks.airState, 'a crater in the stone floor');
  assert.ok(p.vitals.health < 20, 'the player was hurt');
  assert.ok(c.received.some((m) => m.t === 'knockback'));
  await h.run(40);
  // Lighting a fire with the striker on the ground.
  c.send({ t: 'command', text: `/tp ${x - 6.5} ${y} ${z + 0.5}` });
  await h.run(3);
  c.send({ t: 'use', x: x - 9, y: y - 1, z });
  await h.run(2);
  assert.ok(blocks.hasTag(h.server.world.getState(x - 9, y, z), 'fire'), 'the striker lit a fire on the floor');
  await h.server.shutdown();
});
