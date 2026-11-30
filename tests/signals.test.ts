import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryStore } from '../src/server/save/store.ts';
import { content } from './helpers.ts';
import { newWorld, openHarness, type Harness, type TestClient } from './serverHarness.ts';

const me = (h: Harness) => h.server.players.find((p) => p.phase === 'playing')!;

/** A flat stone test floor near the player, clear of terrain. */
const lab = async (seed: string): Promise<{ h: Harness; c: TestClient; x: number; y: number; z: number; set: (dx: number, dy: number, dz: number, id: string, props?: Record<string, string>) => void; at: (dx: number, dy: number, dz: number) => string }> => {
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
    for (let dy = 0; dy < 5; dy++) h.server.setBlock(x + dx, y + dy, z + dz, blocks.airState);
  }
  // Stand out of the way.
  c.send({ t: 'command', text: `/tp ${x - 1.5} ${y} ${z - 5.5}` });
  await h.run(5);
  const set = (dx: number, dy: number, dz: number, id: string, props?: Record<string, string>): void => void h.server.setBlock(x + dx, y + dy, z + dz, blocks.stateOf(id, props));
  const at = (dx: number, dy: number, dz: number): string => blocks.stateToString(h.server.world.getState(x + dx, y + dy, z + dz));
  return { h, c, x, y, z, set, at };
};

const power = (s: string): number => Number(/power=(\d+)/.exec(s)?.[1] ?? -1);

test('signals: a lever powers wire that fades one level per cell; a lamp lights in reach and not beyond', async () => {
  const { h, x, y, z, set, at } = await lab('sig-wire');
  // Line A: 16 cells of wire, so the lamp at its end gets nothing.
  set(0, 0, 0, 'lw:stone');
  set(0, 1, 0, 'lw:lever', { attach: 'down' });
  for (let dx = 1; dx <= 16; dx++) set(dx, 0, 0, 'lw:copper_wire');
  set(17, 0, 0, 'lw:signal_lamp');
  // Line B: 10 cells from a second lever, then a lamp, and a lamp beside the line (not pointed at).
  set(0, 0, 3, 'lw:stone');
  set(0, 1, 3, 'lw:lever', { attach: 'down' });
  for (let dx = 1; dx <= 10; dx++) set(dx, 0, 3, 'lw:copper_wire');
  set(11, 0, 3, 'lw:signal_lamp');
  set(5, 0, 4, 'lw:signal_lamp');
  await h.run(3);
  assert.equal(power(at(1, 0, 0)), 0, 'nothing on before the lever is thrown');
  assert.match(at(1, 0, 0), /east=side/, 'wire joins wire');
  h.server.signals.use(x, y + 1, z);
  h.server.signals.use(x, y + 1, z + 3);
  await h.run(4);
  assert.equal(power(at(1, 0, 0)), 15, 'the wire beside the strongly powered block is at full power');
  assert.equal(power(at(5, 0, 0)), 11);
  assert.equal(power(at(15, 0, 0)), 1);
  assert.equal(power(at(16, 0, 0)), 0, 'and dead after fifteen cells');
  assert.match(at(17, 0, 0), /lit=false/, 'a lamp beyond reach stays dark');
  assert.match(at(11, 0, 3), /lit=true/, 'a lamp at the end of a live line lights');
  assert.match(at(5, 0, 4), /lit=false/, 'a straight line does not power what is beside it');
  h.server.signals.use(x, y + 1, z + 3);
  await h.run(8);
  assert.equal(power(at(1, 0, 3)), 0, 'switching off drains the whole line');
  assert.match(at(11, 0, 3), /lit=false/, 'and the lamp goes out after a moment');
  await h.server.shutdown();
});

test('signals: torches invert, relays repeat at full strength after their delay and lock from the side, wire climbs blocks', async () => {
  const { h, x, y, z, set, at } = await lab('sig-parts');
  // Lever -> block -> torch on its side: the torch goes dark when the block is powered.
  set(0, 0, 0, 'lw:stone');
  set(0, 1, 0, 'lw:lever', { attach: 'down' });
  set(1, 0, 0, 'lw:signal_torch', { attach: 'west' });
  await h.run(4);
  assert.match(at(1, 0, 0), /lit=true/, 'an unpowered torch is lit');
  h.server.signals.use(x, y + 1, z);
  await h.run(1);
  assert.match(at(1, 0, 0), /lit=true/, 'torches take a moment to react');
  await h.run(3);
  assert.match(at(1, 0, 0), /lit=false/, 'and then invert');
  h.server.signals.use(x, y + 1, z);
  await h.run(4);

  // A weak line, a relay, then fresh full power: lamp at the far end of 14 more cells.
  set(0, 0, 3, 'lw:stone');
  set(0, 1, 3, 'lw:lever', { attach: 'down' });
  for (let dx = 1; dx <= 12; dx++) set(dx, 0, 3, 'lw:copper_wire');
  set(13, 0, 3, 'lw:relay', { facing: 'east', delay: '4' });
  for (let dx = 14; dx <= 20; dx++) set(dx, 0, 3, 'lw:copper_wire');
  set(21, 0, 3, 'lw:signal_lamp');
  await h.run(3);
  h.server.signals.use(x, y + 1, z + 3);
  await h.run(3);
  assert.equal(power(at(12, 0, 3)), 4, 'weak by the time it reaches the relay');
  assert.match(at(13, 0, 3), /powered=false/, 'the relay waits its delay');
  await h.run(8);
  assert.match(at(13, 0, 3), /powered=true/);
  await h.run(2);
  assert.equal(power(at(14, 0, 3)), 15, 'and sends out full strength');
  assert.match(at(21, 0, 3), /lit=true/);
  // A powered relay pointing into its side locks it: switching the input off no longer reaches the output.
  set(13, 0, 2, 'lw:relay', { facing: 'south', delay: '1' });
  set(13, 0, 1, 'lw:signal_block');
  await h.run(6);
  assert.match(at(13, 0, 3), /locked=true/, 'locked from the side');
  h.server.signals.use(x, y + 1, z + 3);
  await h.run(12);
  assert.match(at(13, 0, 3), /powered=true/, 'a locked relay holds its output');
  set(13, 0, 1, 'lw:stone');
  await h.run(14);
  assert.match(at(13, 0, 3), /locked=false,?/);
  assert.match(at(13, 0, 3), /powered=false/, 'unlocked, it follows its input again');

  // Wire up the side of a block onto wire on top.
  set(0, 0, -3, 'lw:signal_block');
  set(1, 0, -3, 'lw:copper_wire');
  set(2, 0, -3, 'lw:stone');
  set(2, 1, -3, 'lw:copper_wire');
  await h.run(3);
  assert.match(at(1, 0, -3), /east=up/, 'wire climbs the face of the block');
  assert.equal(power(at(2, 1, -3)), 14, 'and carries power to the top');
  await h.server.shutdown();
});

test('signals: comparators read chests; latches flip per pulse; plates, buttons, doors, kegs, timers and burnout', async () => {
  const { h, c, x, y, z, set, at } = await lab('sig-more');
  const { blocks } = content();
  // Chest -> comparator -> lamp. Empty: dark. A few stacks: lit, output proportional.
  set(0, 0, 0, 'lw:chest');
  set(1, 0, 0, 'lw:comparator', { facing: 'east' });
  set(2, 0, 0, 'lw:copper_wire');
  set(3, 0, 0, 'lw:signal_lamp');
  await h.run(4);
  assert.match(at(1, 0, 0), /output=0/);
  const be = h.server.blockEntities.ensureFor(x, y, z)!;
  for (let i = 0; i < 14; i++) be.container.slots[i] = { item: 'lw:cobble', count: 64 };
  h.server.signals.containerChanged(x, y, z);
  await h.run(4);
  assert.match(at(1, 0, 0), /output=8/, 'a half-full chest reads 8');
  assert.match(at(3, 0, 0), /lit=true/);
  assert.equal(h.server.containerSignal(x, y, z), 8);

  // Latch: each press of a button toggles its output.
  set(0, 0, 3, 'lw:stone');
  set(0, 1, 3, 'lw:stone_button', { attach: 'down' });
  set(1, 0, 3, 'lw:latch', { facing: 'east' });
  set(2, 0, 3, 'lw:signal_lamp');
  await h.run(3);
  h.server.signals.use(x, y + 1, z + 3);
  await h.run(5);
  assert.match(at(1, 0, 3), /powered=true/, 'first pulse: on');
  assert.match(at(2, 0, 3), /lit=true/);
  await h.run(25);
  assert.match(at(0, 1, 3), /powered=false/, 'the button pops back out');
  assert.match(at(1, 0, 3), /powered=true/, 'the latch holds');
  h.server.signals.use(x, y + 1, z + 3);
  await h.run(5);
  assert.match(at(1, 0, 3), /powered=false/, 'second pulse: off');

  // A pressure plate opens a door while stood on, and closes it after.
  set(6, 0, 0, 'lw:stone_plate');
  set(7, 0, 0, 'lw:alder_door', { half: 'lower', facing: 'west' });
  set(7, 1, 0, 'lw:alder_door', { half: 'upper', facing: 'west' });
  c.send({ t: 'command', text: `/tp ${x + 6.5} ${y} ${z + 0.5}` });
  await h.run(4);
  assert.match(at(6, 0, 0), /powered=true/, 'stepping on the plate presses it');
  assert.match(at(7, 0, 0), /open=true/, 'the door opens');
  assert.match(at(7, 1, 0), /open=true/, 'both halves');
  assert.ok(c.received.some((m) => m.t === 'sound' && m.name === 'door_open'));
  c.send({ t: 'command', text: `/tp ${x - 1.5} ${y} ${z - 5.5}` });
  await h.run(30);
  assert.match(at(6, 0, 0), /powered=false/, 'stepping off releases it');
  assert.match(at(7, 0, 0), /open=false/);

  // Power primes a blast keg.
  set(10, 0, 3, 'lw:blast_keg');
  set(11, 0, 3, 'lw:signal_block');
  await h.run(2);
  assert.equal(h.server.world.getState(x + 10, y, z + 3), blocks.airState, 'the keg became a primed body');
  assert.equal([...h.server.creatures.projectiles.values()].filter((p) => p.kind === 'keg').length, 1);
  h.server.creatures.projectiles.clear();

  // A timer pulses on its period.
  set(14, 0, -3, 'lw:timer', { period: '1' });
  set(15, 0, -3, 'lw:signal_lamp');
  let pulses = 0, was = false;
  for (let i = 0; i < 60; i++) {
    await h.run(1);
    const on = /powered=true/.test(at(14, 0, -3));
    if (on && !was) pulses++;
    was = on;
  }
  assert.ok(pulses >= 5 && pulses <= 7, `a one-period timer pulses every half second (${pulses} in 3 s)`);

  // A torch whose output comes back round (wire, then a relay) to power its own block flickers,
  // then burns out instead of running forever.
  set(20, 0, -3, 'lw:stone');
  set(21, 0, -3, 'lw:signal_torch', { attach: 'west' });
  set(21, 0, -2, 'lw:copper_wire');
  set(21, 0, -1, 'lw:copper_wire');
  set(20, 0, -1, 'lw:copper_wire');
  set(20, 0, -2, 'lw:relay', { facing: 'north', delay: '1' });
  let flips = 0, last = at(21, 0, -3);
  let quietFrom = -1;
  for (let i = 0; i < 160; i++) {
    await h.run(1);
    const now = at(21, 0, -3);
    if (now !== last) {
      flips++;
      quietFrom = i;
    }
    last = now;
  }
  assert.ok(flips >= 6, `the loop oscillates (${flips} flips)`);
  assert.ok(flips <= 12, `but the torch burns out rather than flickering on (${flips} flips)`);
  assert.ok(160 - quietFrom > 60, 'and then stays dark for a while');
  assert.match(at(21, 0, -3), /lit=false/);
  await h.server.shutdown();
});

test('signals: boost rails speed carts up and brake them; detector rails give power while a cart sits on them', async () => {
  const { h, x, y, z, set, at } = await lab('sig-rails');
  set(-1, 0, 0, 'lw:stone');
  set(0, 0, 0, 'lw:boost_rail');
  for (let dx = 1; dx <= 3; dx++) set(dx, 0, 0, 'lw:boost_rail');
  for (let dx = 4; dx <= 16; dx++) set(dx, 0, 0, 'lw:rail');
  set(12, 0, 0, 'lw:detector_rail');
  set(12, 0, 1, 'lw:signal_lamp');
  set(2, 0, 1, 'lw:signal_block');
  await h.run(3);
  assert.match(at(0, 0, 0), /powered=true/, 'boost rails beside a power source are on');
  assert.match(at(3, 0, 0), /powered=true/, 'and pass it along the line');
  assert.match(at(0, 0, 0), /shape=east_west/);
  const cart = h.server.creatures.spawn('lw:cart', x + 0.5, y, z + 0.5, { persistent: true })!;
  await h.run(10);
  assert.ok(cart.vx > 0.2, `kicked off away from the block and boosted (${cart.vx.toFixed(3)})`);
  let lit = false;
  for (let i = 0; i < 40 && !lit; i++) {
    await h.run(1);
    lit = /lit=true/.test(at(12, 0, 1));
  }
  assert.ok(lit, 'the detector rail lit the lamp as the cart passed');
  // A sun sensor in the open reads daylight; inverted, it reads the dark instead.
  h.server.meta.dayTime = Math.floor(h.server.dimension.dayLength * 0.25);
  set(14, 0, 4, 'lw:sun_sensor');
  await h.run(25);
  const day = power(at(14, 0, 4));
  assert.ok(day >= 10, `bright at noon (${day})`);
  h.server.signals.use(x + 14, y, z + 4);
  await h.run(3);
  assert.equal(power(at(14, 0, 4)), 15 - day, 'inverted');
  await h.server.shutdown();
});
