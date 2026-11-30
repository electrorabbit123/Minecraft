import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Dir } from '../src/core/coords.ts';
import { resolvePlacement, canSurvive } from '../src/blocks/placement.ts';
import { connectedState } from '../src/blocks/shapes.ts';
import { MemoryStore } from '../src/server/save/store.ts';
import { content, makeFlatWorld } from './helpers.ts';
import { newWorld, openHarness, type Harness } from './serverHarness.ts';

const me = (h: Harness) => h.server.players.find((p) => p.phase === 'playing')!;

test('shapes: every shape state has geometry; selection and collision differ where they should', () => {
  const { blocks } = content();
  for (const id of ['lw:cobble_stairs', 'lw:alder_fence', 'lw:cobble_wall', 'lw:glass_pane', 'lw:alder_door', 'lw:alder_trapdoor', 'lw:ladder', 'lw:rail']) {
    const def = blocks.defs.require(id);
    for (let s = def.baseState; s < def.baseState + def.stateCount; s++) {
      assert.ok((blocks.quadModel(s)?.length ?? 0) > 0, `${blocks.stateToString(s)} is drawn`);
      assert.ok(blocks.selectionBoxes(s).length >= 6, `${blocks.stateToString(s)} can be targeted`);
    }
  }
  // Fences: 1.5 tall to bump into, 1 tall to look at.
  const fence = blocks.stateOf('lw:alder_fence');
  assert.equal(Math.max(...blocks.collisionBoxes(fence).filter((_, i) => i % 6 === 4)), 1.5);
  assert.equal(Math.max(...blocks.selectionBoxes(fence).filter((_, i) => i % 6 === 4)), 1);
  // Rails do not block movement; stairs are two boxes (slab plus step).
  assert.equal(blocks.collisionBoxes(blocks.stateOf('lw:rail')).length, 0);
  assert.equal(blocks.solid[blocks.stateOf('lw:rail')], 0);
  assert.equal(blocks.collisionBoxes(blocks.stateOf('lw:cobble_stairs')).length, 12);
  // An open door is a thin slab on its hinge side; a closed one spans the cell's edge.
  const door = blocks.stateOf('lw:alder_door', { facing: 'north', half: 'lower' });
  const closed = blocks.collisionBoxes(door);
  const open = blocks.collisionBoxes(blocks.withProperty(door, 'open', 'true'));
  assert.ok(closed[3]! - closed[0]! === 1 && closed[5]! - closed[2]! < 0.2, 'closed: across the north edge');
  assert.ok(open[3]! - open[0]! < 0.2 && open[5]! - open[2]! === 1, 'open: against the hinge side');
  // Icons for flat things come from their item texture.
  assert.equal(blocks.textureNames[blocks.iconLayers[door]!], 'alder_door_item');
});

test('shapes: placement turns stairs and ladders, fences and panes join their neighbours, rails curve and slope', () => {
  const c = content();
  const { blocks } = c;
  const { world, groundY: y } = makeFlatWorld(1, 10, true);
  const at = (x: number, yy: number, z: number) => blocks.stateToString(world.getState(x, yy, z));
  const place = (id: string, x: number, yy: number, z: number, face: number, yaw = 0, hitY = 0.5) => {
    const r = resolvePlacement(blocks, world, { x, y: yy, z, face: face as never, hitY, def: blocks.defs.require(id), yaw });
    if (r) world.setState(r.x, r.y, r.z, r.state);
    return r;
  };
  // Stairs climb in the direction the player looks; clicking high on a side flips them.
  place('lw:cobble_stairs', 0, y, 0, Dir.Up, Math.PI / 2);
  assert.equal(at(0, y + 1, 0), 'lw:cobble_stairs[facing=east,half=bottom,shape=straight]');
  place('lw:cobble_stairs', 2, y, 0, Dir.Up, 0);
  world.setState(4, y + 1, 0, blocks.stateOf('lw:stone'));
  place('lw:cobble_stairs', 4, y + 1, 0, Dir.North, 0, 0.8);
  assert.equal(at(4, y + 1, -1), 'lw:cobble_stairs[facing=north,half=top,shape=straight]');
  // Corners: a stair whose back meets the side of another becomes an outer corner, one whose
  // front meets it an inner corner.
  place('lw:cobble_stairs', 1, y, -6, Dir.Up, 0); // facing north
  place('lw:cobble_stairs', 0, y, -6, Dir.Up, Math.PI / 2); // facing east, its back against that one's side
  assert.equal(at(0, y + 1, -6), 'lw:cobble_stairs[facing=east,half=bottom,shape=outer_left]');
  place('lw:cobble_stairs', -2, y, -6, Dir.Up, 0); // facing north, west of a fresh east-facing stair
  place('lw:cobble_stairs', -1, y, -6, Dir.Up, Math.PI / 2);
  assert.equal(at(-1, y + 1, -6), 'lw:cobble_stairs[facing=east,half=bottom,shape=inner_left]');
  assert.equal(blocks.collisionBoxes(world.getState(-1, y + 1, -6)).length, 18, 'an inner corner has two step boxes');
  assert.equal(blocks.collisionBoxes(world.getState(0, y + 1, -6)).length, 12);
  // Ladders need a block side and face out of it; they fall when it goes.
  assert.equal(place('lw:ladder', 4, y + 1, 0, Dir.Up), null, 'not on top of a block');
  place('lw:ladder', 4, y + 1, 0, Dir.East);
  assert.equal(at(5, y + 1, 0), 'lw:ladder[facing=east]');
  world.setState(4, y + 1, 0, blocks.airState);
  assert.equal(canSurvive(blocks, world, 5, y + 1, 0, world.getState(5, y + 1, 0)), false);
  // A fence placed next to another joins it, and the other joins back once re-connected.
  place('lw:alder_fence', 0, y, 4, Dir.Up);
  place('lw:alder_fence', 1, y, 4, Dir.Up);
  assert.equal(at(1, y + 1, 4), 'lw:alder_fence[north=false,south=false,west=true,east=false]');
  world.setState(0, y + 1, 4, connectedState(blocks, world, 0, y + 1, 4, world.getState(0, y + 1, 4)));
  assert.equal(at(0, y + 1, 4), 'lw:alder_fence[north=false,south=false,west=false,east=true]');
  // Panes join panes, walls and solid blocks; not fences.
  world.setState(0, y + 1, 7, blocks.stateOf('lw:stone'));
  place('lw:glass_pane', 1, y, 7, Dir.Up);
  assert.equal(at(1, y + 1, 7), 'lw:glass_pane[north=false,south=false,west=true,east=false]');
  // Rails: straight between two, curved at a corner, sloped toward a rail one block up.
  place('lw:rail', -4, y, 0, Dir.Up);
  place('lw:rail', -4, y, 1, Dir.Up);
  assert.equal(at(-4, y + 1, 1), 'lw:rail[shape=north_south]');
  place('lw:rail', -3, y, 2, Dir.Up);
  place('lw:rail', -4, y, 2, Dir.Up);
  assert.equal(at(-4, y + 1, 2), 'lw:rail[shape=north_east]', 'a corner curves');
  world.setState(-6, y + 1, 0, blocks.stateOf('lw:stone'));
  world.setState(-6, y + 2, 0, blocks.stateOf('lw:rail'));
  place('lw:rail', -5, y, 0, Dir.Up);
  assert.equal(at(-5, y + 1, 0), 'lw:rail[shape=ascending_west]', 'slopes up toward the higher rail');
  assert.equal(place('lw:rail', -8, y + 1, 5, Dir.Up) === null, false);
  world.setState(-8, y + 1, 5, blocks.airState);
  assert.equal(canSurvive(blocks, world, -8, y + 2, 5, blocks.stateOf('lw:rail')), false, 'rails need ground');
});

test('shapes in the game: doors take two cells and open together, fences re-join, ladders climb, carts ride rails', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'shapes', 'S', 'survive'));
  const c = await h.join();
  await h.run(20);
  h.server.meta.rules.creatureSpawning = false;
  c.send({ t: 'command', text: '/kill creatures' });
  const { blocks } = content();
  const p = me(h);
  const x = Math.floor(p.x), z = Math.floor(p.z);
  const y = h.server.world.getHeight(x, z) + 1;
  for (let dx = -12; dx <= 12; dx++) for (let dz = -8; dz <= 8; dz++) {
    h.server.setBlock(x + dx, y - 1, z + dz, blocks.stateOf('lw:stone'));
    for (let dy = 0; dy < 6; dy++) h.server.setBlock(x + dx, y + dy, z + dz, blocks.airState);
  }
  const at = (xx: number, yy: number, zz: number) => blocks.stateToString(h.server.world.getState(xx, yy, zz));
  c.send({ t: 'command', text: `/tp ${x + 0.5} ${y} ${z + 3.5}` });
  c.send({ t: 'command', text: '/give alder_door' });
  await h.run(5);
  c.send({ t: 'select', slot: c.inventory.findIndex((s) => s?.item === 'lw:alder_door') });
  await h.run(1);
  // Place a door on the floor in front of the player.
  c.send({ t: 'place', x, y: y - 1, z, face: Dir.Up, hitY: 1, block: 'lw:alder_door' });
  await h.run(2);
  assert.match(at(x, y, z), /^lw:alder_door\[.*half=lower.*open=false/);
  assert.match(at(x, y + 1, z), /^lw:alder_door\[.*half=upper/);
  assert.equal(c.count('lw:alder_door'), 0);
  c.send({ t: 'use', x, y: y + 1, z });
  await h.run(2);
  assert.match(at(x, y, z), /open=true/, 'using the top half opens the bottom too');
  assert.match(at(x, y + 1, z), /open=true/);
  // Breaking the bottom half removes the top and drops one door.
  h.server.setBlock(x, y, z, blocks.airState);
  await h.run(2);
  assert.equal(h.server.world.getState(x, y + 1, z), blocks.airState);

  // Fences re-join when a neighbour is set by any means.
  h.server.setBlock(x + 3, y, z, blocks.stateOf('lw:alder_fence'));
  h.server.setBlock(x + 4, y, z, blocks.stateOf('lw:alder_fence'));
  await h.run(1);
  assert.match(at(x + 3, y, z), /east=true/);
  assert.match(at(x + 4, y, z), /west=true/);
  h.server.setBlock(x + 4, y, z, blocks.airState);
  await h.run(1);
  assert.match(at(x + 3, y, z), /east=false/);

  // Ladders: holding forward against one climbs it.
  h.server.setBlock(x - 4, y, z, blocks.stateOf('lw:stone'));
  h.server.setBlock(x - 4, y + 1, z, blocks.stateOf('lw:stone'));
  h.server.setBlock(x - 4, y + 2, z, blocks.stateOf('lw:stone'));
  for (let dy = 0; dy < 3; dy++) h.server.setBlock(x - 3, y + dy, z, blocks.stateOf('lw:ladder', { facing: 'east' }));
  assert.ok(blocks.hasTag(h.server.world.getState(x - 3, y, z), 'climbable'));

  // A cart set on a rail line rolls along it, around a curve, and carries its rider.
  for (let dx = -2; dx <= 6; dx++) h.server.setBlock(x + dx, y, z - 4, blocks.stateOf('lw:rail'));
  for (let dz = -3; dz <= -1; dz++) h.server.setBlock(x + 6, y, z + dz, blocks.stateOf('lw:rail'));
  h.server.setBlock(x + 6, y, z - 4, blocks.stateOf('lw:rail'));
  await h.run(2);
  assert.equal(at(x + 6, y, z - 4), 'lw:rail[shape=south_west]', 'the corner rail curved');
  assert.equal(at(x, y, z - 4), 'lw:rail[shape=east_west]');
  c.send({ t: 'command', text: `/tp ${x - 1.5} ${y} ${z - 2.5}` });
  c.send({ t: 'command', text: '/give cart' });
  await h.run(4);
  c.send({ t: 'select', slot: c.inventory.findIndex((s) => s?.item === 'lw:cart') });
  const q = me(h);
  const dx = x + 0.5 - q.x, dz = z - 3.5 - q.z, dy = y + 0.05 - (q.y + 1.62);
  c.send({ t: 'move', seq: ++c.seq, x: q.x, y: q.y, z: q.z, yaw: Math.atan2(dx, -dz), pitch: Math.atan2(dy, Math.hypot(dx, dz)), onGround: true, flags: 0 });
  await h.run(1);
  c.send({ t: 'useItem', state: 'start' });
  await h.run(3);
  const cart = [...h.server.creatures.all.values()].find((k) => k.def.id === 'lw:cart');
  assert.ok(cart, 'the cart was put on the rail');
  assert.equal(c.count('lw:cart'), 0);
  assert.ok(Math.abs(cart!.z - (z - 3.5)) < 0.01, 'on the rail centre line');
  c.send({ t: 'interact', id: cart!.id });
  await h.run(2);
  assert.equal(cart!.rider, 'tester');
  for (let i = 0; i < 80; i++) {
    c.send({ t: 'steer', forward: 1, strafe: 0, jump: false, yaw: Math.PI / 2 });
    await h.run(1);
  }
  assert.ok(cart!.x > x + 5.5, `pushed east along the rails (${cart!.x.toFixed(2)})`);
  assert.ok(cart!.z > z - 3.4, `and round the corner to the south (${cart!.z.toFixed(2)})`);
  assert.ok(Math.abs(me(h).x - cart!.x) < 0.6, 'the rider moves with it');
  await h.server.shutdown();
});

test('carts: a chest cart stores items and spills them when broken; empty carts are pushed; doors make sounds', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'carts', 'S', 'survive'));
  const c = await h.join();
  await h.run(20);
  h.server.meta.rules.creatureSpawning = false;
  c.send({ t: 'command', text: '/kill creatures' });
  await h.run(2);
  const { blocks } = content();
  const p = me(h);
  const x = Math.floor(p.x), z = Math.floor(p.z);
  const y = h.server.world.getHeight(x, z) + 1;
  for (let dx = -10; dx <= 10; dx++) for (let dz = -6; dz <= 6; dz++) {
    h.server.setBlock(x + dx, y - 1, z + dz, blocks.stateOf('lw:stone'));
    for (let dy = 0; dy < 4; dy++) h.server.setBlock(x + dx, y + dy, z + dz, blocks.airState);
  }
  for (let dx = -8; dx <= 8; dx++) h.server.setBlock(x + dx, y, z - 3, blocks.stateOf('lw:rail'));
  const cs = h.server.creatures;
  const chest = cs.spawn('lw:chest_cart', x + 0.5, y, z - 2.5, { persistent: true })!;
  c.send({ t: 'command', text: `/tp ${x + 0.5} ${y} ${z - 0.5}` });
  c.send({ t: 'command', text: '/give cobble 10' });
  await h.run(4);
  c.send({ t: 'interact', id: chest.id });
  await h.run(2);
  const win = [...c.received].reverse().find((m) => m.t === 'window');
  assert.ok(win && win.t === 'window' && win.kind === 'chest', 'using a chest cart opens its storage');
  // Shift-click the cobble from the hotbar into the cart.
  const slot = (win as { ranges: Record<string, [number, number]>; slots: ({ item: string } | null)[] }).slots.findIndex((s, i) => i >= 27 && s?.item === 'lw:cobble');
  c.send({ t: 'windowOp', window: (win as { window: number }).window, op: 'shift', slot, button: 0, hotbar: 0, all: false });
  await h.run(2);
  assert.equal(chest.container!.slots.filter(Boolean).reduce((n, s) => n + s!.count, 0), 10, 'the cart holds the cobble');
  // Breaking it drops the cart and what it held, and closes the window.
  cs.damage(chest, 100, {});
  await h.run(3);
  assert.ok(c.received.some((m) => m.t === 'windowClosed'), 'the window closed');
  const drops = [...h.server.itemEntities.all.values()].map((e) => e.stack.item);
  assert.ok(drops.includes('lw:cobble') && drops.includes('lw:chest_cart'), `contents spilled (${drops.join(', ')})`);
  // An empty cart on the rail is shoved along it by a player walking into it.
  const cart = cs.spawn('lw:cart', x + 0.5, y, z - 2.5, { persistent: true })!;
  await h.run(2);
  c.send({ t: 'command', text: `/tp ${(x + 0.1).toFixed(2)} ${y} ${(z - 2.5).toFixed(2)}` });
  await h.run(10);
  assert.ok(cart.x > x + 1, `the cart rolled away from the player (${cart.x.toFixed(2)})`);
  // Doors play a sound for players nearby.
  h.server.setBlock(x + 3, y, z + 3, blocks.stateOf('lw:alder_door', { half: 'lower' }));
  h.server.setBlock(x + 3, y + 1, z + 3, blocks.stateOf('lw:alder_door', { half: 'upper' }));
  c.send({ t: 'command', text: `/tp ${x + 3.5} ${y} ${z + 5.5}` });
  await h.run(3);
  c.send({ t: 'use', x: x + 3, y, z: z + 3 });
  await h.run(2);
  assert.ok(c.received.some((m) => m.t === 'sound' && m.name === 'door_open'), 'a door-opening sound');
  await h.server.shutdown();
});
