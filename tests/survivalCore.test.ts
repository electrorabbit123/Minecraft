import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryStore } from '../src/server/save/store.ts';
import type { GameServer } from '../src/server/gameServer.ts';
import { content } from './helpers.ts';
import { TestClient, newWorld, openHarness, type Harness } from './serverHarness.ts';

const me = (h: Harness) => h.server.players.find((p) => p.phase === 'playing')!;
const vitals = (c: TestClient) => [...c.received].reverse().find((m) => m.t === 'vitals') as Extract<typeof c.received[number], { t: 'vitals' }> | undefined;

/** Ground column near the player (top block solid and dry, two air above). */
const dryGround = (server: GameServer, x: number, z: number): { x: number; y: number; z: number } => {
  const { blocks } = content();
  for (let r = 0; r < 8; r++) {
    for (let dz = -r; dz <= r; dz++) {
      for (let dx = -r; dx <= r; dx++) {
        const bx = Math.floor(x) + dx, bz = Math.floor(z) + dz;
        const y = server.world.getHeight(bx, bz);
        const s = server.world.getState(bx, y, bz);
        if (blocks.solid[s] === 1 && blocks.fluid[s] === 0 && server.world.getState(bx, y + 1, bz) === blocks.airState) return { x: bx, y, z: bz };
      }
    }
  }
  throw new Error('no dry ground');
};

/** Drops the player from `height` blocks above the ground at a steady 1 block per tick. */
const fall = async (h: Harness, c: TestClient, g: { x: number; y: number; z: number }, height: number): Promise<void> => {
  const top = g.y + 1 + height;
  c.send({ t: 'command', text: `/tp ${g.x + 0.5} ${top} ${g.z + 0.5}` });
  await h.run(2);
  for (let y = top; y > g.y + 1; y -= 1) {
    c.move(g.x + 0.5, Math.max(g.y + 1, y - 1), g.z + 0.5);
    await h.run(1);
  }
  c.move(g.x + 0.5, g.y + 1, g.z + 0.5);
  await h.run(2);
};

test('survival core: fall damage, eating, vitals sent to the client, difficulty command', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'vitals-fall', 'S', 'survive'));
  const c = await h.join();
  await h.run(20);
  const p = me(h);
  assert.equal(vitals(c)?.health, 20, 'vitals are sent on join');
  const g = dryGround(h.server, p.x, p.z);
  await fall(h, c, g, 3);
  assert.equal(p.vitals.health, 20, 'a three block fall is free');
  await h.run(12);
  await fall(h, c, g, 9);
  assert.equal(p.vitals.health, 14, 'nine blocks: six damage');
  assert.ok(c.received.some((m) => m.t === 'hurt' && m.source === 'fall'));
  await h.run(3);
  assert.equal(vitals(c)?.health, 14);
  // Creative players take no fall damage.
  c.send({ t: 'command', text: '/gamemode creative' });
  await h.run(2);
  await fall(h, c, g, 12);
  assert.equal(p.vitals.health, 20, 'creative is always whole');
  c.send({ t: 'command', text: '/gamemode survival' });
  await h.run(2);

  // Eating: hold use with an apple for its eating time.
  p.vitals.food = 10;
  p.vitals.saturation = 0;
  c.send({ t: 'command', text: '/give apple 2' });
  await h.run(2);
  c.send({ t: 'select', slot: c.inventory.findIndex((s) => s?.item === 'lw:apple') });
  c.send({ t: 'useItem', state: 'start' });
  await h.run(10);
  c.send({ t: 'useItem', state: 'stop' });
  await h.run(40);
  assert.equal(p.vitals.food, 10, 'letting go early cancels the meal');
  assert.equal(c.count('lw:apple'), 2);
  c.send({ t: 'useItem', state: 'start' });
  await h.run(10);
  assert.ok((vitals(c)?.eating ?? 0) > 0, 'the client is told a meal is in progress');
  await h.run(30);
  assert.equal(p.vitals.food, 14);
  assert.equal(c.count('lw:apple'), 1);
  const sounds = c.received.filter((m) => m.t === 'sound').map((m) => (m.t === 'sound' ? m.name : ''));
  assert.ok(sounds.filter((n) => n === 'eat').length >= 4, 'munching while eating');
  assert.ok(sounds.includes('burp'), 'and a burp when the meal is finished');
  // Use is still held: the next apple is started straight away, like holding the button down.
  assert.ok(p.eating, 'holding on starts the next bite');
  c.send({ t: 'useItem', state: 'stop' });
  await h.run(1);
  // Full stomach: cannot eat.
  p.vitals.food = 20;
  c.send({ t: 'useItem', state: 'start' });
  await h.run(40);
  assert.equal(c.count('lw:apple'), 1);

  c.send({ t: 'command', text: '/difficulty peaceful' });
  await h.run(2);
  assert.equal(h.server.meta.difficulty, 'peaceful');
  assert.equal(h.server.survival.difficulty, 'peaceful');
  await h.server.shutdown();
});

test('survival core: drowning, death drops everything, respawn, armor wear, saved vitals', async () => {
  const store = new MemoryStore();
  const id = await newWorld(store, 'vitals-death', 'S', 'survive');
  let h = await openHarness(store, id);
  let c = await h.join();
  await h.run(20);
  let p = me(h);
  for (const give of ['/give cobble 10', '/give iron_cuirass', '/xp 50']) c.send({ t: 'command', text: give });
  await h.run(3);
  c.send({ t: 'select', slot: c.inventory.findIndex((s) => s?.item === 'lw:iron_cuirass') });
  c.send({ t: 'useItem', state: 'start' });
  await h.run(2);
  assert.equal(c.inventory[37]?.item, 'lw:iron_cuirass');

  // Generic damage is reduced by armor and wears it.
  const before = p.vitals.health;
  h.server.survival.damage(p, 6, 'generic');
  assert.ok(before - p.vitals.health < 6);
  await h.run(2);
  assert.ok((c.inventory[37]?.data?.damage ?? 0) > 0, 'the cuirass took wear');

  // Out of air under water: drowning damage.
  p.vitals.air = 0;
  // Not hungry enough to heal, so the damage shows up whole.
  p.vitals.food = 12;
  p.vitals.saturation = 0;
  const g = dryGround(h.server, p.x, p.z);
  const { blocks } = content();
  const water = blocks.stateOf('lw:water');
  // Flood the two cells the player occupies so their eyes are under water.
  h.server.setBlock(g.x, g.y + 1, g.z, water);
  h.server.setBlock(g.x, g.y + 2, g.z, water);
  c.send({ t: 'command', text: `/tp ${g.x + 0.5} ${g.y + 1} ${g.z + 0.5}` });
  await h.run(2);
  const hpBefore = p.vitals.health;
  await h.run(45);
  assert.ok(p.vitals.health <= hpBefore - 4, `drowning hurts (${hpBefore} -> ${p.vitals.health})`);
  h.server.setBlock(g.x, g.y + 1, g.z, blocks.airState);
  h.server.setBlock(g.x, g.y + 2, g.z, blocks.airState);
  await h.run(2);

  // Death: everything carried drops, experience is lost, the client gets the death screen.
  const dropsBefore = h.server.itemEntities.count;
  c.send({ t: 'command', text: '/kill' });
  await h.run(2);
  assert.equal(p.dead, true);
  const death = c.received.find((m) => m.t === 'death') as { cause: string; level: number } | undefined;
  assert.equal(death?.cause, 'kill');
  assert.ok((death?.level ?? 0) >= 2, 'the level that was lost is reported');
  assert.ok(c.inventory.every((s) => s === null), 'nothing is left in the inventory');
  assert.ok(h.server.itemEntities.count >= dropsBefore + 2, 'cobble and cuirass were dropped');
  assert.equal(p.items.xp, 0);
  // While dead, edits and moves are ignored.
  const deadAt = { x: p.x, y: p.y, z: p.z };
  c.move(p.x + 3, p.y, p.z);
  await h.run(2);
  assert.equal(p.x, deadAt.x);
  // Quitting while dead and coming back: alive again at the world spawn.
  assert.equal((await h.server.shutdown()).ok, true);
  h = await openHarness(store, id);
  c = await h.join();
  await h.run(20);
  p = me(h);
  assert.equal(p.dead, false);
  assert.equal(p.vitals.health, 20);

  // Respawn from the death screen, and saved vitals survive a restart.
  c.send({ t: 'command', text: '/kill' });
  await h.run(2);
  assert.equal(p.dead, true);
  c.send({ t: 'respawn' });
  await h.run(3);
  assert.equal(p.dead, false);
  assert.equal(p.vitals.health, 20);
  assert.ok(c.received.some((m) => m.t === 'position' && m.reason === 'spawn' && Math.abs(m.x - (h.server.meta.spawn?.x ?? 0)) < 9), 'moved to the spawn point');
  p.vitals.health = 9;
  p.vitals.food = 11;
  assert.equal((await h.server.shutdown()).ok, true);
  h = await openHarness(store, id);
  c = await h.join();
  await h.run(10);
  p = me(h);
  assert.equal(p.vitals.health, 9);
  assert.equal(p.vitals.food, 11);
  await h.server.shutdown();
});
