import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Dir } from '../src/core/coords.ts';
import { MemoryStore } from '../src/server/save/store.ts';
import type { GameServer } from '../src/server/gameServer.ts';
import { content } from './helpers.ts';
import { TestClient, newWorld, openHarness, type Harness } from './serverHarness.ts';

const me = (h: Harness) => h.server.players.find((p) => p.phase === 'playing')!;

/** Two flat dry ground cells side by side along +X near (x,z), with air above. */
const bedSite = (server: GameServer, x: number, z: number): { x: number; y: number; z: number } => {
  const { blocks } = content();
  const ok = (bx: number, bz: number, y: number) => {
    const s = server.world.getState(bx, y, bz);
    return blocks.opaque[s] === 1 && blocks.fluid[s] === 0 && server.world.getHeight(bx, bz) === y && server.world.getState(bx, y + 1, bz) === blocks.airState;
  };
  for (let r = 2; r < 8; r++) {
    for (let dz = -r; dz <= r; dz++) {
      for (let dx = -r; dx <= r; dx++) {
        const bx = Math.floor(x) + dx, bz = Math.floor(z) + dz;
        const y = server.world.getHeight(bx, bz);
        if (ok(bx, bz, y) && ok(bx + 1, bz, y)) return { x: bx, y, z: bz };
      }
    }
  }
  throw new Error('no bed site');
};

const lastOf = <T extends string>(c: TestClient, t: T) => [...c.received].reverse().find((m) => m.t === t) as Extract<typeof c.received[number], { t: T }> | undefined;

test('beds: two halves, break together with one drop, set the spawn point, sleep through the night', async () => {
  const store = new MemoryStore();
  const id = await newWorld(store, 'beds', 'S', 'survive');
  let h = await openHarness(store, id);
  let c = await h.join();
  await h.run(20);
  const { blocks } = content();
  let p = me(h);
  c.send({ t: 'command', text: '/give bed 2' });
  c.send({ t: 'command', text: '/weather rain 600' });
  await h.run(2);
  const site = bedSite(h.server, p.x, p.z);
  // Stand west of the site looking east (+X) so the bed's head lies to the east.
  c.send({ t: 'command', text: `/tp ${site.x - 0.5} ${site.y + 1} ${site.z + 0.5}` });
  await h.run(2);
  c.send({ t: 'move', seq: ++c.seq, x: site.x - 0.5, y: site.y + 1, z: site.z + 0.5, yaw: Math.PI / 2, pitch: 0.6, onGround: true, flags: 0 });
  await h.run(1);
  c.send({ t: 'select', slot: c.inventory.findIndex((s) => s?.item === 'lw:bed') });
  c.send({ t: 'place', x: site.x, y: site.y, z: site.z, face: Dir.Up, hitY: 1, block: 'lw:bed' });
  await h.run(2);
  const foot = h.server.world.getState(site.x, site.y + 1, site.z);
  const head = h.server.world.getState(site.x + 1, site.y + 1, site.z);
  assert.equal(blocks.stateToString(foot), 'lw:bed[facing=east,part=foot]');
  assert.equal(blocks.stateToString(head), 'lw:bed[facing=east,part=head]');
  assert.equal(c.count('lw:bed'), 1, 'one bed item used for both halves');

  // Using it in the day sets the spawn point but does not sleep.
  c.send({ t: 'command', text: '/time set noon' });
  await h.run(2);
  c.send({ t: 'use', x: site.x, y: site.y + 1, z: site.z });
  await h.run(2);
  assert.deepEqual(p.spawnPoint, { x: site.x + 1, y: site.y + 1, z: site.z }, 'the spawn point is the head');
  assert.equal(p.sleeping, null);
  assert.ok(c.notices.some((n) => n.key === 'bed.not_night'));

  // At night: lie down, and with everyone asleep the night passes and the rain stops.
  c.send({ t: 'command', text: '/time set midnight' });
  await h.run(2);
  c.send({ t: 'use', x: site.x + 1, y: site.y + 1, z: site.z });
  await h.run(2);
  assert.ok(p.sleeping, 'in bed');
  assert.ok(lastOf(c, 'sleep'));
  // Moves are ignored while in bed.
  c.move(p.x + 3, p.y, p.z);
  await h.run(2);
  assert.ok(Math.abs(p.x - (site.x + 1.5)) < 0.01);
  const dayBefore = Math.floor(h.server.meta.dayTime / 24000);
  await h.run(110);
  assert.equal(p.sleeping, null, 'woke up');
  assert.equal(lastOf(c, 'wake')?.morning, true);
  assert.equal(Math.floor(h.server.meta.dayTime / 24000), dayBefore + 1, 'it is the next morning');
  assert.ok((h.server.meta.dayTime % 24000) < 1000);
  assert.equal(h.server.meta.weather.kind, 'clear', 'sleeping clears the weather');
  assert.equal(p.stats.get('times_slept'), 1);

  // Dying respawns at the bed; the spawn point is saved.
  c.send({ t: 'command', text: '/kill' });
  await h.run(2);
  c.send({ t: 'respawn' });
  await h.run(5);
  assert.ok(Math.abs(p.x - (site.x + 1.5)) < 3 && Math.abs(p.z - (site.z + 0.5)) < 3, `respawned by the bed (${p.x}, ${p.z})`);
  assert.equal((await h.server.shutdown()).ok, true);
  h = await openHarness(store, id);
  c = await h.join();
  await h.run(20);
  p = me(h);
  assert.deepEqual(p.spawnPoint, { x: site.x + 1, y: site.y + 1, z: site.z });

  // Breaking the foot removes the head too, with exactly one bed dropped.
  c.send({ t: 'command', text: '/gamemode creative' });
  await h.run(2);
  const bedsOnGround = (): number => [...h.server.itemEntities.all.values()].filter((e) => e.stack.item === 'lw:bed').reduce((n, e) => n + e.stack.count, 0);
  // Beds anywhere (on the ground or carried): breaking the placed bed must add exactly one.
  const bedsBefore = bedsOnGround() + c.count('lw:bed');
  c.send({ t: 'command', text: '/gamemode survival' });
  await h.run(2);
  c.send({ t: 'command', text: `/tp ${site.x - 0.5} ${site.y + 1} ${site.z + 0.5}` });
  await h.run(2);
  c.send({ t: 'dig', x: site.x, y: site.y + 1, z: site.z, action: 'start' });
  await h.run(10);
  c.send({ t: 'break', x: site.x, y: site.y + 1, z: site.z });
  await h.run(3);
  assert.equal(h.server.world.getState(site.x, site.y + 1, site.z), blocks.airState);
  assert.equal(h.server.world.getState(site.x + 1, site.y + 1, site.z), blocks.airState, 'the head went with it');
  assert.equal(bedsOnGround() + c.count('lw:bed') - bedsBefore, 1, 'one bed dropped');
  // With the bed gone, dying returns the player to the world spawn and says so.
  c.send({ t: 'command', text: '/kill' });
  await h.run(2);
  c.send({ t: 'respawn' });
  await h.run(5);
  assert.equal(p.spawnPoint, null);
  assert.ok(c.notices.some((n) => n.key === 'bed.missing'));
  await h.server.shutdown();
});

test('weather, effects, magma and statistics', async () => {
  const store = new MemoryStore();
  const id = await newWorld(store, 'weather', 'S', 'survive');
  let h = await openHarness(store, id);
  let c = await h.join();
  await h.run(20);
  let p = me(h);
  assert.ok(lastOf(c, 'weather'), 'weather is sent on join');
  c.send({ t: 'command', text: '/weather thunder 30' });
  await h.run(2);
  assert.equal(lastOf(c, 'weather')?.kind, 'thunder');
  assert.equal(h.server.canSleepNow(), true, 'thunderstorms allow sleeping');
  await h.run(600);
  assert.equal(h.server.meta.weather.kind, 'clear', 'the storm passed after 30 seconds');

  // Effects: given by command, sent to the client with their attribute changes, saved.
  c.send({ t: 'command', text: '/effect give speed 60 2' });
  c.send({ t: 'command', text: '/effect give haste 60 1' });
  await h.run(2);
  const fx = lastOf(c, 'effects')!;
  assert.deepEqual(fx.effects.map((e) => e.id).sort(), ['haste', 'speed']);
  assert.ok(Math.abs(fx.attributes.movement_speed! - 1.4) < 1e-9);
  // Poison never kills; regeneration heals; resistance reduces damage.
  p.vitals.food = 12;
  p.vitals.saturation = 0;
  c.send({ t: 'command', text: '/effect give poison 30 3' });
  await h.run(400);
  assert.equal(p.vitals.health, 1, 'poison stops at half a heart');
  c.send({ t: 'command', text: '/effect clear' });
  c.send({ t: 'command', text: '/effect give regeneration 10 2' });
  await h.run(100);
  assert.ok(p.vitals.health >= 4, 'regeneration heals');
  c.send({ t: 'command', text: '/heal' });
  c.send({ t: 'command', text: '/effect give resistance 30 2' });
  await h.run(15);
  const resisted = h.server.survival.damage(p, 10, 'generic');
  assert.ok(Math.abs(resisted - 6) < 1e-9, `resistance II takes 40% off (${resisted})`);

  // A gilded apple gives its effects (and can be eaten when full).
  c.send({ t: 'command', text: '/effect clear' });
  c.send({ t: 'command', text: '/give gilded_apple' });
  await h.run(2);
  p.vitals.food = 20;
  c.send({ t: 'select', slot: c.inventory.findIndex((s) => s?.item === 'lw:gilded_apple') });
  c.send({ t: 'useItem', state: 'start' });
  await h.run(40);
  assert.equal(p.effects.level('regeneration'), 2);
  assert.ok(p.effects.has('resistance'));

  // Magma burns, unless fire resistance protects.
  c.send({ t: 'command', text: '/effect clear' });
  c.send({ t: 'command', text: '/heal' });
  await h.run(15);
  const { blocks } = content();
  const at = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
  h.server.setBlock(at.x, at.y, at.z, blocks.stateOf('lw:magma'));
  await h.run(25);
  assert.ok(p.vitals.health <= 12, `magma burns (${p.vitals.health})`);
  c.send({ t: 'command', text: '/heal' });
  c.send({ t: 'command', text: '/effect give fire_resistance 60' });
  await h.run(25);
  assert.equal(p.vitals.health, 20, 'fire resistance protects');
  h.server.setBlock(at.x, at.y, at.z, blocks.airState);
  await h.run(2);

  // Statistics from what was done here, on request and after a restart.
  c.send({ t: 'requestStats' });
  await h.run(2);
  const st = lastOf(c, 'playerStats')!;
  assert.ok(st.values.play_time! > 1000);
  assert.ok(st.values.damage_taken! > 0);
  assert.equal(st.values['eaten:lw:gilded_apple'], 1);
  assert.equal((await h.server.shutdown()).ok, true);
  h = await openHarness(store, id);
  c = await h.join();
  await h.run(5);
  p = me(h);
  assert.equal(p.stats.get('eaten:lw:gilded_apple'), 1);
  assert.ok(p.effects.has('fire_resistance'), 'effects are saved');
  assert.equal(h.server.meta.weather.kind, 'clear');
  await h.server.shutdown();
});
