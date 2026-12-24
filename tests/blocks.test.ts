import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Dir } from '../src/core/coords.ts';
import { GameError } from '../src/core/errors.ts';
import { FACE_ORIGIN, FACE_U, FACE_V, boxQuads } from '../src/blocks/faces.ts';
import { canSurvive, resolvePlacement } from '../src/blocks/placement.ts';
import { BlockRegistry, ModelKind, RenderLayer } from '../src/blocks/registry.ts';
import { content, makeFlatWorld } from './helpers.ts';

test('blocks: every state round-trips through its stable string', () => {
  const { blocks } = content();
  assert.equal(blocks.airState, 0);
  assert.ok(blocks.stateCount > 60);
  const seen = new Set<string>();
  for (let s = 0; s < blocks.stateCount; s++) {
    const text = blocks.stateToString(s);
    assert.equal(seen.has(text), false, `duplicate state string ${text}`);
    seen.add(text);
    assert.equal(blocks.parseState(text), s);
  }
});

test('blocks: properties, defaults and tolerant parsing', () => {
  const { blocks } = content();
  const log = blocks.stateOf('lw:alder_log');
  assert.equal(blocks.getProperty(log, 'axis'), 'y');
  const logX = blocks.withProperty(log, 'axis', 'x');
  assert.notEqual(logX, log);
  assert.equal(blocks.stateToString(logX), 'lw:alder_log[axis=x]');
  assert.equal(blocks.withProperty(logX, 'axis', 'bogus'), logX);
  assert.equal(blocks.withProperty(logX, 'nope', 'x'), logX);
  // Old saves may lack a property or carry one that no longer exists.
  assert.equal(blocks.parseState('lw:alder_log'), log);
  assert.equal(blocks.parseState('lw:alder_log[axis=z,removed_prop=1]'), blocks.withProperty(log, 'axis', 'z'));
  assert.equal(blocks.parseState('lw:does_not_exist'), -1);
  assert.equal(blocks.parseState('garbage[['), -1);
  assert.throws(() => blocks.stateOf('lw:does_not_exist'), GameError);
});

test('blocks: derived state tables', () => {
  const { blocks } = content();
  const stone = blocks.stateOf('lw:stone');
  const water = blocks.stateOf('lw:water');
  const leaves = blocks.stateOf('lw:alder_leaves');
  const torch = blocks.stateOf('lw:torch');
  const slab = blocks.stateOf('lw:stone_slab');
  const double = blocks.withProperty(slab, 'half', 'double');
  assert.equal(blocks.opaque[stone], 1);
  assert.equal(blocks.lightOpacity[stone], 15);
  assert.equal(blocks.opaque[water], 0);
  assert.equal(blocks.fluid[water], 1);
  assert.equal(blocks.solid[water], 0);
  assert.equal(blocks.replaceable[water], 1);
  assert.equal(blocks.modelKind[water], ModelKind.Fluid);
  assert.equal(blocks.opaque[leaves], 0);
  assert.equal(blocks.renderLayer[leaves], RenderLayer.Cutout);
  assert.equal(blocks.lightOpacity[leaves], 1);
  assert.equal(blocks.emission[torch], 14);
  assert.equal(blocks.solid[torch], 0);
  assert.ok(blocks.selectionBoxes(torch).length === 6);
  assert.equal(blocks.fullCube[slab], 0);
  assert.equal(blocks.solid[slab], 1);
  assert.deepEqual([...blocks.collisionBoxes(slab)], [0, 0, 0, 1, 0.5, 1]);
  assert.equal(blocks.opaque[double], 1);
  assert.equal(blocks.modelKind[double], ModelKind.Cube);
  assert.ok(blocks.hasTag(stone, 'base_stone'));
  assert.equal(blocks.hasTag(stone, 'soil'), false);
  assert.ok(blocks.blocksWithTag('log').length >= 3);
});

test('blocks: every texture referenced by a model is listed once', () => {
  const { blocks } = content();
  assert.deepEqual(blocks.textureNames, [...new Set(blocks.textureNames)].sort());
  for (let s = 0; s < blocks.stateCount; s++) {
    const cube = blocks.cubeModel(s);
    if (cube) for (const l of cube.layers) assert.ok(l >= 0 && l < blocks.textureNames.length);
    const quads = blocks.quadModel(s);
    if (quads) for (const q of quads) assert.ok(q.layer >= 0 && q.layer < blocks.textureNames.length);
  }
});

test('blocks: invalid definitions are all reported together', () => {
  const bad = [
    { id: 'lw:air', model: { type: 'none' } },
    { id: 'Bad Id', model: { type: 'cube', textures: { all: 'x' } } },
    { id: 'lw:no_texture', model: { type: 'cube' } },
    { id: 'lw:weird', model: { type: 'hologram' } },
    { id: 'lw:bright', model: { type: 'cube', textures: { all: 'x' } }, luminance: 99 },
  ];
  assert.throws(
    () => BlockRegistry.fromData(bad),
    (e: unknown) => {
      assert.ok(e instanceof GameError);
      assert.equal(e.severity, 'fatal');
      for (const needle of ['Bad Id', 'lw:no_texture', 'hologram', 'luminance']) assert.ok(e.message.includes(needle), `mentions ${needle}`);
      return true;
    },
  );
  assert.throws(() => BlockRegistry.fromData([{ id: 'lw:stone', model: { type: 'cube', textures: { all: 's' } } }]), /first block definition/);
});

test('faces: U x V equals the outward normal and box quads face outward', () => {
  const normals = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]];
  for (let d = 0; d < 6; d++) {
    const u = FACE_U[d]!;
    const v = FACE_V[d]!;
    const cross = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    assert.deepEqual(cross.map((c) => c + 0), normals[d]);
    assert.ok(FACE_ORIGIN[d]!.every((c) => c === 0 || c === 1));
  }
  const quads = boxQuads({ x0: 0, y0: 0, z0: 0, x1: 1, y1: 0.5, z1: 1 }, [0, 1, 2, 3, 4, 5], [0, 0, 0, 0, 0, 0]);
  assert.equal(quads.length, 6);
  for (const q of quads) {
    const p = q.positions;
    const e1 = [p[3]! - p[0]!, p[4]! - p[1]!, p[5]! - p[2]!];
    const e2 = [p[6]! - p[0]!, p[7]! - p[1]!, p[8]! - p[2]!];
    const n = [e1[1]! * e2[2]! - e1[2]! * e2[1]!, e1[2]! * e2[0]! - e1[0]! * e2[2]!, e1[0]! * e2[1]! - e1[1]! * e2[0]!];
    const expected = normals[q.face]!;
    assert.ok(n[0]! * expected[0]! + n[1]! * expected[1]! + n[2]! * expected[2]! > 0, `face ${q.face} winds outward`);
    for (const uv of q.uvs) assert.ok(uv >= 0 && uv <= 1);
  }
  // The top of a bottom slab is inside the block, so it is never culled by a neighbour.
  assert.equal(quads[Dir.Up]!.cull, -1);
  assert.equal(quads[Dir.Down]!.cull, Dir.Down);
});

test('placement: adjacency, replaceable targets, pillars, slabs and support', () => {
  const { blocks } = content();
  const { world, groundY } = makeFlatWorld(0, 10, false);
  const def = (id: string) => blocks.defs.require(id);
  const stone = blocks.stateOf('lw:stone');

  // Clicking the top of the ground places above it.
  let r = resolvePlacement(blocks, world, { x: 3, y: groundY, z: 3, face: Dir.Up, hitY: 1, def: def('lw:stone') });
  assert.deepEqual(r, { x: 3, y: groundY + 1, z: 3, state: stone });

  // Occupied destination is refused.
  world.setState(3, groundY + 1, 3, stone);
  assert.equal(resolvePlacement(blocks, world, { x: 3, y: groundY, z: 3, face: Dir.Up, hitY: 1, def: def('lw:stone') }), null);

  // Clicking a replaceable plant replaces it in place.
  world.setState(5, groundY + 1, 5, blocks.stateOf('lw:grass_tuft'));
  r = resolvePlacement(blocks, world, { x: 5, y: groundY + 1, z: 5, face: Dir.North, hitY: 0.5, def: def('lw:stone') });
  assert.deepEqual(r, { x: 5, y: groundY + 1, z: 5, state: stone });

  // Pillars align with the clicked face.
  r = resolvePlacement(blocks, world, { x: 3, y: groundY + 1, z: 3, face: Dir.East, hitY: 0.5, def: def('lw:alder_log') });
  assert.equal(blocks.getProperty(r!.state, 'axis'), 'x');
  r = resolvePlacement(blocks, world, { x: 3, y: groundY + 1, z: 3, face: Dir.South, hitY: 0.5, def: def('lw:alder_log') });
  assert.equal(blocks.getProperty(r!.state, 'axis'), 'z');

  // Slabs: half chosen by where the side was hit, and two halves merge.
  r = resolvePlacement(blocks, world, { x: 3, y: groundY + 1, z: 3, face: Dir.West, hitY: 0.8, def: def('lw:stone_slab') });
  assert.equal(blocks.getProperty(r!.state, 'half'), 'top');
  r = resolvePlacement(blocks, world, { x: 8, y: groundY, z: 8, face: Dir.Up, hitY: 1, def: def('lw:stone_slab') });
  assert.equal(blocks.getProperty(r!.state, 'half'), 'bottom');
  world.setState(r!.x, r!.y, r!.z, r!.state);
  const merged = resolvePlacement(blocks, world, { x: 8, y: groundY + 1, z: 8, face: Dir.Up, hitY: 0.5, def: def('lw:stone_slab') });
  assert.deepEqual({ x: merged!.x, y: merged!.y, z: merged!.z }, { x: 8, y: groundY + 1, z: 8 });
  assert.equal(blocks.getProperty(merged!.state, 'half'), 'double');
  // A different slab type does not merge.
  assert.equal(resolvePlacement(blocks, world, { x: 8, y: groundY + 1, z: 8, face: Dir.Up, hitY: 0.5, def: def('lw:alder_slab') })!.y, groundY + 2);

  // Support rules.
  const flower = blocks.stateOf('lw:sunbloom');
  assert.equal(canSurvive(blocks, world, 1, groundY + 1, 1, flower), true, 'flower on grass');
  assert.equal(canSurvive(blocks, world, 3, groundY + 2, 3, flower), false, 'flower on stone');
  assert.equal(resolvePlacement(blocks, world, { x: 3, y: groundY + 1, z: 3, face: Dir.Up, hitY: 1, def: def('lw:sunbloom') }), null);
  assert.ok(resolvePlacement(blocks, world, { x: 3, y: groundY + 1, z: 3, face: Dir.Up, hitY: 1, def: def('lw:torch') }), 'torch on a solid block');
  assert.equal(resolvePlacement(blocks, world, { x: 8, y: groundY + 1, z: 8, face: Dir.Up, hitY: 1, def: def('lw:torch') }), null, 'no torch on a half slab');
  // On a wall a torch leans out of the block it hangs on, needs that block, and stays inside its own cell.
  world.setState(3, groundY + 4, 3, blocks.stateOf('lw:stone'));
  for (const [face, attach, dx, dz] of [[Dir.East, 'west', 1, 0], [Dir.West, 'east', -1, 0], [Dir.South, 'north', 0, 1], [Dir.North, 'south', 0, -1]] as const) {
    const r = resolvePlacement(blocks, world, { x: 3, y: groundY + 4, z: 3, face, hitY: 0.5, def: def('lw:torch') })!;
    assert.deepEqual([r.x, r.z, blocks.getProperty(r.state, 'attach')], [3 + dx, 3 + dz, attach]);
    const p = blocks.quadModel(r.state)!.flatMap((q) => [...q.positions]);
    assert.ok(p.every((v) => v >= 0 && v <= 1), 'inside the cell');
    const axis = dx ? 0 : 2;
    const at = (top: boolean): number => { const ys = p.filter((_, i) => i % 3 === 1); const y = top ? Math.max(...ys) : Math.min(...ys); return p[p.findIndex((v, i) => i % 3 === 1 && v === y) - 1 + axis]!; };
    assert.ok((at(true) - at(false)) * (dx + dz) > 0.1, 'the flame is further from the wall than the foot');
    assert.equal(canSurvive(blocks, { getState: () => blocks.airState }, r.x, r.y, r.z, r.state), false);
  }
  assert.equal(resolvePlacement(blocks, world, { x: 3, y: groundY + 4, z: 3, face: Dir.Down, hitY: 0, def: def('lw:torch') }), null, 'none under a ceiling');
  assert.equal(resolvePlacement(blocks, world, { x: 1, y: groundY, z: 1, face: Dir.Up, hitY: 1, def: def('lw:air') }), null);
});
