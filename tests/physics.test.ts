import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Dir } from '../src/core/coords.ts';
import { AABB } from '../src/core/math.ts';
import { isSpaceFree, moveWithCollisions, raycastBlocks } from '../src/physics/collision.ts';
import { MoveState, NO_INPUT, createBody, stepPlayer, type PlayerBody, type PlayerInput } from '../src/physics/player.ts';
import type { World } from '../src/world/world.ts';
import { content, makeFlatWorld } from './helpers.ts';

const GROUND = 10;
const FLOOR = GROUND + 1; // y of feet when standing on the flat world

const setup = (radius = 1) => {
  const c = content();
  const { world } = makeFlatWorld(radius, GROUND, false);
  const set = (x: number, y: number, z: number, id: string, props?: Record<string, string>): void => {
    world.setState(x, y, z, c.blocks.stateOf(id, props));
  };
  return { c, world, set };
};

const run = (body: PlayerBody, world: World, ticks: number, input: Partial<PlayerInput> = {}, mode: 'build' | 'spectate' = 'build'): void => {
  const c = content();
  for (let i = 0; i < ticks; i++) stepPlayer(body, { ...NO_INPUT, ...input }, world, c.blocks, c.physics, mode);
};

const near = (a: number, b: number, tol = 1e-6): boolean => Math.abs(a - b) <= tol;

test('physics: falls, lands exactly on the ground and stays put', () => {
  const { world } = setup();
  const body = createBody(0.5, FLOOR + 6, 0.5);
  run(body, world, 60);
  assert.ok(near(body.y, FLOOR), `landed at ${body.y}`);
  assert.equal(body.onGround, true);
  assert.equal(body.state, MoveState.Walking);
  assert.ok(body.vy <= 0 && body.vy > -0.1, 'only the resting pull of gravity remains');
  assert.equal(body.fallDistance, 0, 'fall distance resets on landing');
  const y = body.y;
  run(body, world, 200);
  assert.equal(body.y, y, 'no drift or sinking while standing');
});

test('physics: fall distance accumulates until landing', () => {
  const { world } = setup();
  const body = createBody(0.5, FLOOR + 10, 0.5);
  let peak = 0;
  for (let i = 0; i < 80 && !body.onGround; i++) {
    run(body, world, 1);
    peak = Math.max(peak, body.fallDistance);
  }
  assert.ok(peak > 8.5 && peak <= 10, `tracked ${peak} of a 10 block fall`);
});

test('physics: jump height, and jumping under a ceiling', () => {
  const { world, set } = setup();
  const body = createBody(0.5, FLOOR, 0.5);
  run(body, world, 2);
  let top = body.y;
  run(body, world, 1, { jump: true });
  for (let i = 0; i < 30; i++) {
    run(body, world, 1);
    top = Math.max(top, body.y);
  }
  assert.ok(top - FLOOR > 1.15 && top - FLOOR < 1.35, `jump apex ${(top - FLOOR).toFixed(3)} blocks`);
  assert.ok(near(body.y, FLOOR));

  // Ceiling two blocks above the feet: 0.2 of headroom.
  set(0, FLOOR + 2, 0, 'lw:stone');
  top = body.y;
  run(body, world, 1, { jump: true });
  for (let i = 0; i < 30; i++) {
    run(body, world, 1);
    top = Math.max(top, body.y);
  }
  assert.ok(top - FLOOR <= 0.2 + 1e-6, `head stopped at the ceiling (rose ${(top - FLOOR).toFixed(3)})`);
  assert.ok(near(body.y, FLOOR));
});

test('physics: walking and sprinting reach their terminal speeds', () => {
  const { world } = setup(2);
  const speedAfter = (input: Partial<PlayerInput>): number => {
    const body = createBody(0.5, FLOOR, 0.5);
    run(body, world, 40, input);
    const z = body.z;
    run(body, world, 1, input);
    return Math.abs(body.z - z);
  };
  const walk = speedAfter({ forward: 1 });
  const sprint = speedAfter({ forward: 1, sprint: true });
  const crouch = speedAfter({ forward: 1, crouch: true });
  assert.ok(walk > 0.2 && walk < 0.23, `walk ${walk.toFixed(4)} blocks/tick`);
  assert.ok(near(sprint / walk, 1.3, 0.02), 'sprint is 30% faster');
  assert.ok(crouch < walk * 0.4);
  // Yaw 0 faces north (-Z).
  const body = createBody(0.5, FLOOR, 0.5);
  run(body, world, 10, { forward: 1 });
  assert.ok(body.z < 0.5 && near(body.x, 0.5));
  body.yaw = Math.PI / 2;
  run(body, world, 30, { forward: 1 });
  assert.ok(body.x > 1, 'yaw +90 degrees faces east (+X)');
  // Diagonal input is not faster than straight input.
  const diag = createBody(0.5, FLOOR, 0.5);
  run(diag, world, 40, { forward: 1, strafe: 1 });
  const before = { x: diag.x, z: diag.z };
  run(diag, world, 1, { forward: 1, strafe: 1 });
  assert.ok(near(Math.hypot(diag.x - before.x, diag.z - before.z), walk, 0.002));
});

test('physics: walls stop movement, corners slide, no tunnelling at speed', () => {
  const { world, set } = setup();
  // Wall along z = -3 (two high).
  for (let x = -4; x <= 4; x++) for (let y = FLOOR; y <= FLOOR + 1; y++) set(x, y, -3, 'lw:stone');
  const body = createBody(0.5, FLOOR, 0.5);
  run(body, world, 80, { forward: 1, sprint: true });
  assert.ok(near(body.z, -2 + 0.3), `stopped flush against the wall at z=${body.z}`);
  assert.equal(body.vz, 0);
  // Sliding: push diagonally into the wall and keep moving along it.
  const x0 = body.x;
  run(body, world, 20, { forward: 1, strafe: 1 });
  assert.ok(body.x > x0 + 1.5, 'slides along the wall');
  assert.ok(near(body.z, -1.7));

  // A very fast body still cannot pass through a one-block wall.
  const c = content();
  const box = AABB.fromFeet(0.5, FLOOR, 0.5, 0.6, 1.8);
  const r = moveWithCollisions(world, c.blocks, box, 0, 0, -30, 0, true);
  assert.ok(near(box.minZ, -2), `swept box stopped at ${box.minZ}`);
  assert.equal(r.collidedZ, true);

  // Inside corner: blocked on both axes, ends flush in the corner.
  for (let z = -3; z <= 4; z++) for (let y = FLOOR; y <= FLOOR + 1; y++) set(4, y, z, 'lw:stone');
  const corner = createBody(2.5, FLOOR, -1.5);
  corner.yaw = Math.PI / 4;
  run(corner, world, 60, { forward: 1, sprint: true });
  assert.ok(near(corner.x, 3.7) && near(corner.z, -1.7), `corner rest at ${corner.x},${corner.z}`);
});

test('physics: steps up slabs, not full blocks; lands on slabs correctly', () => {
  const { world, set } = setup();
  // Lane at x=0: slab, then a block half a step above the slab (a staircase).
  set(0, FLOOR, -2, 'lw:stone_slab', { half: 'bottom' });
  set(0, FLOOR, -3, 'lw:stone');
  const body = createBody(0.5, FLOOR, 0.5);
  run(body, world, 9, { forward: 1 });
  assert.ok(near(body.y, FLOOR + 0.5), `walked onto the slab without jumping (y=${body.y})`);
  assert.equal(body.onGround, true);
  run(body, world, 6, { forward: 1 });
  assert.ok(near(body.y, FLOOR + 1), 'slab then block works as a staircase');

  // Lane at x=5: a full block straight from the ground is too high to step.
  set(5, FLOOR, -2, 'lw:stone');
  const blocked = createBody(5.5, FLOOR, 0.5);
  run(blocked, world, 40, { forward: 1 });
  assert.ok(near(blocked.y, FLOOR) && near(blocked.z, -1 + 0.3), 'a full block needs a jump');
  run(blocked, world, 1, { forward: 1, jump: true });
  run(blocked, world, 12, { forward: 1 });
  assert.ok(near(blocked.y, FLOOR + 1), 'jumped onto the block');

  // Falling onto a slab rests on its top surface, not the cell boundary.
  const faller = createBody(0.5, FLOOR + 5, -1.5);
  run(faller, world, 60);
  assert.ok(near(faller.y, FLOOR + 0.5));
  // Top-half slab: can stand underneath it only when crouched room allows; its top is at +1.
  set(3, FLOOR, 3, 'lw:stone_slab', { half: 'top' });
  const high = createBody(3.5, FLOOR + 4, 3.5);
  run(high, world, 60);
  assert.ok(near(high.y, FLOOR + 1));
});

test('physics: crouching stops at ledges and lowers the body', () => {
  const { world, set } = setup();
  // A two-block-deep pit north of the start.
  for (let x = -2; x <= 2; x++) for (let z = -6; z <= -2; z++) for (let y = GROUND - 1; y <= GROUND; y++) set(x, y, z, 'lw:air');
  const careful = createBody(0.5, FLOOR, 0.5);
  run(careful, world, 120, { forward: 1, crouch: true });
  assert.ok(near(careful.y, FLOOR), 'still on the upper level');
  assert.ok(careful.z > -1.3 - 1e-6 && careful.z < -0.9, `stopped at the edge (z=${careful.z})`);
  assert.equal(careful.state, MoveState.Crouching);
  const careless = createBody(0.5, FLOOR, 0.5);
  run(careless, world, 120, { forward: 1 });
  assert.ok(careless.y < FLOOR - 1, 'walking normally falls in');

  // Crouch height: fits under a 1.5-block gap and cannot stand up inside it.
  const c = content();
  set(5, FLOOR + 1, 5, 'lw:stone_slab', { half: 'top' });
  const low = createBody(5.5, FLOOR, 6.5);
  run(low, world, 5, { crouch: true });
  assert.equal(low.crouching, true);
  low.z = 5.5;
  assert.ok(isSpaceFree(world, c.blocks, AABB.fromFeet(low.x, low.y, low.z, c.physics.player.width, c.physics.player.crouchHeight)));
  run(low, world, 10);
  assert.equal(low.crouching, true, 'stays crouched while there is no headroom');
  low.z = 7.5;
  run(low, world, 2);
  assert.equal(low.crouching, false);
});

test('physics: swimming, buoyancy and narrow flooded passages', () => {
  const { world, set } = setup();
  // A 5x5 pool, four deep, filled with water.
  for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) for (let y = GROUND - 3; y <= GROUND; y++) set(x, y, z, 'lw:water');
  const body = createBody(0.5, GROUND - 2, 0.5);
  run(body, world, 3);
  assert.equal(body.state, MoveState.Swimming);
  assert.equal(body.inWater, true);
  const sinkRate = body.vy;
  assert.ok(sinkRate < 0 && sinkRate > -0.1, 'sinks slowly, far below free-fall speed');
  run(body, world, 60, { jump: true });
  assert.ok(body.y > GROUND - 1.2, `swam up to the surface (y=${body.y})`);
  assert.equal(body.fallDistance, 0, 'no fall distance accumulates in water');

  // One-block-wide flooded tunnel: the body fits and can move through it.
  const { world: w2, set: set2 } = setup();
  for (let z = -6; z <= 0; z++) {
    set2(0, GROUND, z, 'lw:water');
    set2(0, GROUND - 1, z, 'lw:water');
    set2(0, GROUND + 1, z, 'lw:stone');
  }
  const diver = createBody(0.5, GROUND - 1, 0.5);
  run(diver, w2, 80, { forward: 1 });
  assert.ok(diver.z < -3, `swam through the tunnel (z=${diver.z})`);
  assert.ok(near(diver.x, 0.5, 0.01), 'stayed centred between the walls');
});

test('physics: movement is identical across chunk borders and at negative coordinates', () => {
  const { world } = setup(2);
  const trace = (startX: number, startZ: number): number[] => {
    const body = createBody(startX, FLOOR, startZ);
    body.yaw = Math.PI * 0.75;
    const out: number[] = [];
    for (let i = 0; i < 60; i++) {
      run(body, world, 1, { forward: 1, sprint: true, jump: i % 15 === 0 });
      out.push(body.x - startX, body.y, body.z - startZ);
    }
    return out;
  };
  const inside = trace(4.5, 4.5);
  const crossing = trace(12.5, 12.5); // crosses x=16 and z=16
  const negative = trace(-20.5, -20.5); // crosses x=-16 and z=-16
  for (let i = 0; i < inside.length; i++) {
    assert.ok(near(crossing[i]!, inside[i]!, 1e-9), `step ${i} differs across a positive border`);
    assert.ok(near(negative[i]!, inside[i]!, 1e-9), `step ${i} differs at negative coordinates`);
  }
});

test('physics: flight, landing and spectator no-clip', () => {
  const { world } = setup();
  const body = createBody(0.5, FLOOR, 0.5);
  body.flying = true;
  run(body, world, 20, { jump: true });
  assert.equal(body.state, MoveState.Flying);
  assert.ok(body.y > FLOOR + 3);
  run(body, world, 20);
  const y = body.y;
  run(body, world, 40);
  assert.ok(Math.abs(body.y - y) < 0.01, 'hovers without input once momentum has drained');
  run(body, world, 80, { crouch: true });
  assert.ok(near(body.y, FLOOR), 'descends to the ground');
  assert.equal(body.flying, false, 'touching down ends flight');

  const ghost = createBody(0.5, FLOOR, 0.5);
  run(ghost, world, 30, { crouch: true }, 'spectate');
  assert.equal(ghost.state, MoveState.NoClip);
  assert.ok(ghost.y < FLOOR - 2, 'spectators pass through terrain');
});

test('physics: identical inputs give bit-identical results', () => {
  const { world, set } = setup();
  set(2, FLOOR, -2, 'lw:stone');
  set(-1, FLOOR, -4, 'lw:stone_slab');
  const simulate = (): PlayerBody => {
    const body = createBody(0.5, FLOOR + 3, 0.5);
    for (let i = 0; i < 300; i++) {
      body.yaw = Math.sin(i * 0.05) * 2;
      run(body, world, 1, { forward: i % 7 < 5 ? 1 : 0, strafe: i % 11 < 4 ? -1 : 0, jump: i % 23 === 0, sprint: i % 40 < 25, crouch: i % 90 > 80 });
    }
    return body;
  };
  assert.deepEqual(simulate(), simulate());
});

test('raycast: faces, partial shapes, fluids and range', () => {
  const { c, world, set } = setup();
  const cast = (ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, max = 6, fluids = false) => {
    const len = Math.hypot(dx, dy, dz);
    return raycastBlocks(world, c.blocks, ox, oy, oz, dx / len, dy / len, dz / len, max, fluids);
  };
  // Straight down onto the ground.
  let hit = cast(0.5, FLOOR + 1.6, 0.5, 0, -1, 0);
  assert.ok(hit);
  assert.deepEqual([hit.x, hit.y, hit.z, hit.face], [0, GROUND, 0, Dir.Up]);
  assert.ok(near(hit.distance, 1.6) && near(hit.hitY, FLOOR));

  // Each side face of a pillar.
  set(0, FLOOR, -4, 'lw:stone');
  assert.equal(cast(0.5, FLOOR + 0.5, 0.5, 0, 0, -1)!.face, Dir.South);
  assert.equal(cast(0.5, FLOOR + 0.5, -8.5, 0, 0, 1, 6)!.face, Dir.North);
  assert.equal(cast(-3.5, FLOOR + 0.5, -3.5, 1, 0, 0)!.face, Dir.West);
  assert.equal(cast(4.5, FLOOR + 0.5, -3.5, -1, 0, 0)!.face, Dir.East);
  assert.equal(cast(0.5, FLOOR + 4, -3.5, 0, -1, 0)!.face, Dir.Up);

  // Out of range.
  assert.equal(cast(0.5, FLOOR + 0.5, 0.5, 0, 0, -1, 3), null);
  // Grazing past a corner misses it.
  assert.equal(cast(1.01, FLOOR + 0.5, 0.5, 0, 0, -1, 12), null);

  // Half slab: a ray through the empty upper half passes; through the lower half hits.
  set(3, FLOOR, 0, 'lw:stone_slab', { half: 'bottom' });
  assert.equal(cast(0.5, FLOOR + 0.75, 0.5, 1, 0, 0, 5), null);
  hit = cast(0.5, FLOOR + 0.25, 0.5, 1, 0, 0, 5);
  assert.deepEqual([hit!.x, hit!.face], [3, Dir.West]);
  hit = cast(3.5, FLOOR + 2, 0.5, 0, -1, 0);
  assert.ok(near(hit!.hitY, FLOOR + 0.5), 'top of the slab is at half height');

  // Plants can be targeted though they do not collide; fluids are skipped unless asked for.
  set(-3, FLOOR, 0, 'lw:sunbloom');
  assert.equal(cast(0.5, FLOOR + 0.4, 0.5, -1, 0, 0)!.x, -3);
  set(0, FLOOR, 3, 'lw:water');
  set(0, FLOOR, 4, 'lw:stone');
  assert.equal(cast(0.5, FLOOR + 0.5, 0.5, 0, 0, 1)!.z, 4);
  assert.equal(cast(0.5, FLOOR + 0.5, 0.5, 0, 0, 1, 6, true)!.z, 3);

  // Starting inside a block reports that block at distance zero.
  hit = cast(0.5, GROUND - 0.5, 0.5, 0, 1, 0);
  assert.equal(hit!.distance, 0);
  // Across a chunk border at negative coordinates.
  set(-2, FLOOR, -2, 'lw:stone');
  hit = cast(1.5, FLOOR + 0.5, -1.5, -1, 0, 0);
  assert.deepEqual([hit!.x, hit!.z, hit!.face], [-2, -2, Dir.East]);
});

test('physics: many bodies over many ticks stay inside the world and within budget', () => {
  const { world, set } = setup(2);
  for (let i = 0; i < 300; i++) set(((i * 37) % 60) - 30, FLOOR + (i % 3), ((i * 91) % 60) - 30, i % 4 === 0 ? 'lw:stone_slab' : 'lw:stone');
  const bodies: PlayerBody[] = [];
  for (let i = 0; i < 200; i++) bodies.push(createBody(((i * 13) % 50) - 25 + 0.5, FLOOR + 8, ((i * 29) % 50) - 25 + 0.5));
  const c = content();
  const start = performance.now();
  for (let tick = 0; tick < 200; tick++) {
    for (let i = 0; i < bodies.length; i++) {
      const b = bodies[i]!;
      b.yaw = (i + tick * 0.01) % 6.28;
      stepPlayer(b, { forward: 1, strafe: 0, jump: (tick + i) % 20 === 0, sprint: i % 2 === 0, crouch: false }, world, c.blocks, c.physics, 'build');
    }
  }
  const perStep = ((performance.now() - start) * 1000) / (200 * 200);
  for (const b of bodies) {
    assert.ok(Number.isFinite(b.x + b.y + b.z));
    assert.ok(b.y >= FLOOR - 1e-6 || !world.isLoaded(Math.floor(b.x), Math.floor(b.z)), `body sank into the ground at ${b.x},${b.y},${b.z}`);
    if (world.isLoaded(Math.floor(b.x), Math.floor(b.z))) {
      assert.ok(isSpaceFree(world, c.blocks, AABB.fromFeet(b.x, b.y + 1e-4, b.z, 0.6 - 1e-3, 1.8 - 1e-3)), 'no body ended inside a block');
    }
  }
  assert.ok(perStep < 60, `${perStep.toFixed(1)} microseconds per body step`);
});

test('physics: walking into a ladder climbs it; crouching holds still on it; stairs are walked up', () => {
  const { world, set } = setup();
  for (let y = FLOOR; y < FLOOR + 5; y++) {
    set(3, y, 0, 'lw:stone');
    set(2, y, 0, 'lw:ladder', { facing: 'west' });
  }
  const body = createBody(1.5, FLOOR, 0.5);
  body.yaw = Math.PI / 2; // facing east, toward the wall
  run(body, world, 40, { forward: 1 }, 'survive' as never);
  assert.ok(body.y > FLOOR + 3, `climbed the ladder (${body.y.toFixed(2)})`);
  assert.ok(body.x < 2 + 14 / 16, 'stayed in front of the rungs');
  const held = body.y;
  run(body, world, 20, { crouch: true }, 'survive' as never);
  assert.ok(Math.abs(body.y - held) < 0.2, 'crouching on a ladder does not slide down');
  // A step of stairs is a half block at a time, so it is walked up without jumping.
  const { world: w2, set: set2 } = setup();
  set2(2, FLOOR, 0, 'lw:cobble_stairs', { facing: 'east', half: 'bottom' });
  set2(3, FLOOR, 0, 'lw:stone');
  const b2 = createBody(0.5, FLOOR, 0.5);
  b2.yaw = Math.PI / 2;
  let top = 0;
  for (let i = 0; i < 40 && b2.x < 4; i++) {
    run(b2, w2, 1, { forward: 1 }, 'survive' as never);
    top = Math.max(top, b2.y);
  }
  assert.ok(top >= FLOOR + 1 - 1e-6 && b2.x > 3, `up the stairs onto the block (${b2.x.toFixed(2)}, top ${top.toFixed(2)})`);
});

test('physics: eating or drawing a bow slows walking to a creep and stops sprinting', () => {
  const { world } = setup();
  const walk = createBody(0.5, FLOOR, 0.5);
  const eat = createBody(0.5, FLOOR, 0.5);
  run(walk, world, 20, { forward: 1, sprint: true }, 'survive' as never);
  run(eat, world, 20, { forward: 1, sprint: true, using: true }, 'survive' as never);
  const d = (b: PlayerBody): number => Math.hypot(b.x - 0.5, b.z - 0.5);
  assert.ok(d(eat) < d(walk) * 0.3, `eating creeps (${d(eat).toFixed(2)} vs ${d(walk).toFixed(2)})`);
  assert.notEqual(eat.state, MoveState.Sprinting);
});
