import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseSeed } from '../src/core/rng.ts';
import { buildTintTables, canMesh, extractSection } from '../src/client/mesh/meshInput.ts';
import { POS_SCALE, VERTEX_BYTES, VertexFlag, meshSection, type LayerMesh } from '../src/client/mesh/mesher.ts';
import { GENERATOR_NAMES, bakeTextures, validateTextureSet, type TextureSet } from '../src/client/render/textureGen.ts';
import { createGenerator } from '../src/content/content.ts';
import { ChunkStatus } from '../src/world/chunk.ts';
import { LightEngine } from '../src/world/light.ts';
import { World } from '../src/world/world.ts';
import { TEST_DIM, content, makeFlatWorld } from './helpers.ts';

const GROUND = 10;
const SY = (GROUND + 64) >> 4; // section containing the ground surface
const BASE_Y = -64 + SY * 16;

interface Vertex { x: number; y: number; z: number; layer: number; u: number; v: number; sky: number; block: number; ao: number; flags: number; r: number; g: number; b: number }

const vertices = (mesh: LayerMesh): Vertex[] => {
  const view = new DataView(mesh.data);
  const out: Vertex[] = [];
  for (let o = 0; o < mesh.data.byteLength; o += VERTEX_BYTES) {
    out.push({
      x: view.getUint16(o, true) / POS_SCALE, y: view.getUint16(o + 2, true) / POS_SCALE, z: view.getUint16(o + 4, true) / POS_SCALE,
      layer: view.getUint16(o + 6, true), u: view.getUint16(o + 8, true) / POS_SCALE, v: view.getUint16(o + 10, true) / POS_SCALE,
      sky: view.getUint8(o + 12), block: view.getUint8(o + 13), ao: view.getUint8(o + 14), flags: view.getUint8(o + 15),
      r: view.getUint8(o + 16), g: view.getUint8(o + 17), b: view.getUint8(o + 18),
    });
  }
  return out;
};

const quadArea = (q: Vertex[]): number => {
  const e1 = [q[1]!.x - q[0]!.x, q[1]!.y - q[0]!.y, q[1]!.z - q[0]!.z];
  const e2 = [q[3]!.x - q[0]!.x, q[3]!.y - q[0]!.y, q[3]!.z - q[0]!.z];
  return Math.hypot(e1[1]! * e2[2]! - e1[2]! * e2[1]!, e1[2]! * e2[0]! - e1[0]! * e2[2]!, e1[0]! * e2[1]! - e1[1]! * e2[0]!);
};

const quadsOf = (mesh: LayerMesh): Vertex[][] => {
  const v = vertices(mesh);
  const out: Vertex[][] = [];
  for (let i = 0; i < v.length; i += 4) out.push(v.slice(i, i + 4));
  return out;
};

const normalOf = (q: Vertex[]): number[] => {
  const e1 = [q[1]!.x - q[0]!.x, q[1]!.y - q[0]!.y, q[1]!.z - q[0]!.z];
  const e2 = [q[2]!.x - q[0]!.x, q[2]!.y - q[0]!.y, q[2]!.z - q[0]!.z];
  const n = [e1[1]! * e2[2]! - e1[2]! * e2[1]!, e1[2]! * e2[0]! - e1[0]! * e2[2]!, e1[0]! * e2[1]! - e1[1]! * e2[0]!];
  const len = Math.hypot(n[0]!, n[1]!, n[2]!);
  return n.map((c) => Math.round(c / len) + 0);
};

const mesh = (world: World, cx = 0, sy = SY, cz = 0) => {
  const c = content();
  return meshSection(extractSection(world, cx, sy, cz), c.blocks, buildTintTables(c.biomes));
};

test('mesher: flat ground becomes one merged quad, hidden faces are never emitted', () => {
  const { world } = makeFlatWorld(1, GROUND);
  const out = mesh(world);
  assert.equal(out.opaque.quads, 1, 'the whole 16x16 surface is a single quad');
  assert.equal(out.cutout.quads + out.translucent.quads, 0);
  const [q] = quadsOf(out.opaque);
  assert.ok(Math.abs(quadArea(q!) - 256) < 1e-6);
  assert.deepEqual(normalOf(q!), [0, 1, 0]);
  for (const v of q!) {
    assert.equal(v.y, GROUND + 1 - BASE_Y);
    assert.equal(v.sky, 255);
    assert.equal(v.ao, 255);
    assert.equal(v.flags & 7, 1, 'face direction is Up');
  }
  // UVs span the merged quad so the texture repeats once per block.
  assert.deepEqual([...new Set(q!.map((v) => v.u))].sort((a, b) => a - b), [0, 16]);
  // Fully buried and fully empty sections produce nothing.
  assert.equal(mesh(world, 0, 0).opaque.quads, 0);
  assert.equal(mesh(world, 0, 12).opaque.quads, 0);
});

test('mesher: every quad faces outward and has a valid texture layer', () => {
  const c = content();
  const { world, light } = makeFlatWorld(1, GROUND);
  const put = (x: number, y: number, z: number, id: string, props?: Record<string, string>): void => {
    const old = world.getState(x, y, z);
    const s = c.blocks.stateOf(id, props);
    world.setState(x, y, z, s);
    light.onBlockChanged(x, y, z, old, s);
  };
  put(4, GROUND + 1, 4, 'lw:stone');
  put(4, GROUND + 2, 4, 'lw:alder_log', { axis: 'x' });
  put(6, GROUND + 1, 4, 'lw:stone_slab', { half: 'bottom' });
  put(8, GROUND + 1, 4, 'lw:glass');
  put(9, GROUND + 1, 4, 'lw:glass');
  put(10, GROUND + 1, 8, 'lw:alder_leaves');
  put(12, GROUND + 1, 8, 'lw:torch');
  put(2, GROUND + 1, 10, 'lw:sunbloom');
  const out = mesh(world);
  const layers = c.blocks.textureNames.length;
  const all = [...quadsOf(out.opaque), ...quadsOf(out.cutout), ...quadsOf(out.translucent)];
  for (const q of all) {
    const dir = q[0]!.flags & 7;
    assert.ok(q.every((v) => v.layer < layers));
    if ((q[0]!.flags & VertexFlag.Sway) === 0 && !q.some((v) => (v.flags & VertexFlag.Sway) !== 0)) {
      const expected = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]][dir]!;
      assert.deepEqual(normalOf(q), expected, `quad with direction ${dir} winds outward`);
    }
  }
  // Glass next to glass: the shared faces are culled (2 blocks -> 10 faces, minus 2 bottoms on opaque ground... kept: 8 sides/top + 0 inner).
  const glassLayer = c.blocks.textureNames.indexOf('glass');
  const glassQuads = quadsOf(out.cutout).filter((q) => q[0]!.layer === glassLayer);
  const inner = glassQuads.filter((q) => q.every((v) => v.x === 9) && Math.abs(normalOf(q)[0]!) === 1);
  assert.equal(inner.length, 0, 'no faces between two glass blocks');
  // Leaves are cutout; the slab top sits at half height.
  assert.ok(out.cutout.quads > 0);
  assert.ok(vertices(out.opaque).some((v) => Math.abs(v.y - (GROUND + 1.5 - BASE_Y)) < 1e-6), 'slab top at half height');
  // The torch lights nearby ground (block light channel non-zero on some ground vertices).
  assert.ok(vertices(out.opaque).some((v) => v.block > 150));
  // The plant sways only at its top vertices.
  const plant = vertices(out.cutout).filter((v) => v.x > 2 && v.x < 3 && v.z > 10 && v.z < 11);
  assert.ok(plant.length >= 16);
  assert.ok(plant.every((v) => ((v.flags & VertexFlag.Sway) !== 0) === (v.y - (GROUND + 1 - BASE_Y) > 0.5)));
});

test('mesher: ambient occlusion darkens inside corners and blocks merging there', () => {
  const c = content();
  const { world, light } = makeFlatWorld(1, GROUND);
  const stone = c.blocks.stateOf('lw:stone');
  world.setState(8, GROUND + 1, 8, stone);
  light.onBlockChanged(8, GROUND + 1, 8, 0, stone);
  const out = mesh(world);
  const ground = quadsOf(out.opaque).filter((q) => q.every((v) => v.y === GROUND + 1 - BASE_Y) && normalOf(q)[1] === 1);
  assert.ok(ground.length > 1, 'the ground is split around the pillar');
  const total = ground.reduce((a, q) => a + quadArea(q), 0);
  assert.ok(Math.abs(total - 255) < 1e-6, 'the ground under the pillar is not drawn, everything else is covered exactly once');
  const occluded = ground.flatMap((q) => q).filter((v) => v.ao < 255);
  assert.ok(occluded.length > 0, 'vertices next to the pillar are darkened');
  for (const v of occluded) assert.ok(Math.abs(v.x - 8.5) <= 1.5 && Math.abs(v.z - 8.5) <= 1.5, 'occlusion stays local');
});

test('mesher: water is translucent, lowered at the surface and double-sided on top', () => {
  const c = content();
  const { world, light } = makeFlatWorld(1, GROUND);
  const water = c.blocks.stateOf('lw:water');
  for (let x = 4; x <= 7; x++) for (let z = 4; z <= 7; z++) {
    world.setState(x, GROUND, z, water);
    light.onBlockChanged(x, GROUND, z, c.blocks.stateOf('lw:grass_block'), water);
  }
  const out = mesh(world);
  const quads = quadsOf(out.translucent);
  const tops = quads.filter((q) => Math.abs(normalOf(q)[1]!) === 1 && q.every((v) => (v.flags & VertexFlag.Fluid) !== 0));
  assert.equal(tops.length, 32, '16 surface cells, each with an upward and a downward-facing quad');
  for (const q of tops) for (const v of q) assert.ok(Math.abs(v.y - (GROUND + 8 / 9 - BASE_Y)) < 0.01, 'surface sits just below the block top');
  assert.equal(quads.filter((q) => Math.abs(normalOf(q)[0]!) === 1 || Math.abs(normalOf(q)[2]!) === 1).length, 0, 'no walls between water cells or against solid ground');
  // Water takes the biome water colour.
  const biome = c.biomes.get(0);
  assert.deepEqual([tops[0]![0]!.r, tops[0]![0]!.g, tops[0]![0]!.b], [...biome.waterColor]);
});

test('mesher: biome tints are uniform inside a biome and blend across a border', () => {
  const c = content();
  const { world } = makeFlatWorld(1, GROUND);
  const a = c.biomes.defs.require('lw:greenmeadow');
  const b = c.biomes.defs.require('lw:amberdune');
  for (const chunk of world.allChunks()) {
    for (let lz = 0; lz < 16; lz++) for (let lx = 0; lx < 16; lx++) chunk.biomes[(lz << 4) | lx] = chunk.cx * 16 + lx < 8 ? a.index : b.index;
  }
  const out = mesh(world);
  const verts = vertices(out.opaque);
  const colourAt = (x: number): number[] => {
    const v = verts.find((p) => Math.abs(p.x - x) < 1e-6)!;
    return [v.r, v.g, v.b];
  };
  assert.deepEqual(colourAt(0), [...a.grassColor]);
  assert.deepEqual(colourAt(16), [...b.grassColor]);
  const mid = colourAt(8);
  for (let i = 0; i < 3; i++) {
    const lo = Math.min(a.grassColor[i]!, b.grassColor[i]!);
    const hi = Math.max(a.grassColor[i]!, b.grassColor[i]!);
    assert.ok(mid[i]! >= lo && mid[i]! <= hi && (hi - lo < 8 || (mid[i]! > lo && mid[i]! < hi)), 'border vertices are a blend of both biomes');
  }
  assert.ok(out.opaque.quads > 1 && out.opaque.quads < 80, `transition cells are split, the rest still merges (${out.opaque.quads} quads)`);
});

test('mesher: neighbours matter at section edges and generated terrain meshes within budget', () => {
  const c = content();
  const dim = c.dimensions.get('lw:overworld')!;
  const world = new World(c.blocks, dim);
  const gen = createGenerator(c, 'lw:overworld', parseSeed('mesh'));
  for (let cz = -1; cz <= 2; cz++) for (let cx = -1; cx <= 2; cx++) world.addChunk(gen.generateChunk(cx, cz));
  const light = new LightEngine(world);
  for (const chunk of world.allChunks()) light.lightChunk(chunk);
  for (const chunk of world.allChunks()) chunk.status = ChunkStatus.Ready;
  assert.equal(canMesh(world, 0, 0), true);
  assert.equal(canMesh(world, 2, 2), false, 'edge chunks wait for their neighbours');

  const tints = buildTintTables(c.biomes);
  let quads = 0;
  let cells = 0;
  const start = performance.now();
  for (let cz = 0; cz <= 1; cz++) {
    for (let cx = 0; cx <= 1; cx++) {
      for (let sy = 0; sy < dim.sectionCount; sy++) {
        const out = meshSection(extractSection(world, cx, sy, cz), c.blocks, tints);
        quads += out.opaque.quads + out.cutout.quads + out.translucent.quads;
        const chunk = world.getChunk(cx, cz)!;
        cells += chunk.sections[sy]!.nonAir;
        for (const layer of [out.opaque, out.cutout, out.translucent]) assert.equal(layer.data.byteLength, layer.quads * 4 * VERTEX_BYTES);
      }
    }
  }
  const ms = (performance.now() - start) / 4;
  assert.ok(quads > 500, 'terrain produced geometry');
  assert.ok(quads < cells * 0.2, `greedy meshing keeps quads far below the block count (${quads} quads for ${cells} blocks)`);
  assert.ok(ms < 120, `meshing took ${ms.toFixed(1)} ms per chunk column`);

  // A solid cell just across a section boundary hides the face on this side.
  const flat = makeFlatWorld(1, 15); // ground top is the last layer of its section
  const sy = (15 + 64) >> 4;
  assert.equal(mesh(flat.world, 0, sy).opaque.quads, 1);
  const stone = c.blocks.stateOf('lw:stone');
  for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) flat.world.setState(x, 16, z, stone);
  assert.equal(mesh(flat.world, 0, sy).opaque.quads, 0, 'covered from the section above');
  assert.equal(TEST_DIM.minY, -64);
});

test('textures: every block texture has a recipe, recipes validate, tiles are well formed', () => {
  const c = content();
  const set = JSON.parse(readFileSync(new URL('../assets/textures.json', import.meta.url), 'utf8')) as TextureSet;
  assert.deepEqual(validateTextureSet(set), []);
  const { tiles, missing } = bakeTextures(set, c.blocks.textureNames);
  assert.deepEqual(missing, [], 'no block references a texture without a recipe');
  assert.equal(tiles.length, c.blocks.textureNames.length);
  for (const [i, tile] of tiles.entries()) {
    assert.equal(tile.length, 16 * 16 * 4);
    const name = c.blocks.textureNames[i]!;
    let opaque = 0;
    for (let p = 3; p < tile.length; p += 4) if (tile[p]! > 0) opaque++;
    assert.ok(opaque > 8, `${name} is not empty`);
  }
  // Baking is deterministic.
  assert.deepEqual(bakeTextures(set, ['stone', 'coal_ore']).tiles, bakeTextures(set, ['stone', 'coal_ore']).tiles);
  // Cutout art really has holes; opaque art has none.
  const alphaOf = (name: string): number[] => [...bakeTextures(set, [name]).tiles[0]!].filter((_, i) => i % 4 === 3);
  assert.ok(alphaOf('leaves_broad').includes(0));
  assert.ok(alphaOf('stone').every((a) => a === 255));
  // Problems are reported, not papered over.
  assert.deepEqual(bakeTextures(set, ['no_such_texture']).missing, ['no_such_texture']);
  const bad: TextureSet = { a: { gen: 'nope', colors: ['red'] }, b: { gen: 'ore', colors: ['#ffffff'], base: 'c' }, c: { gen: 'ore', colors: ['#ffffff'], base: 'b' } };
  const problems = validateTextureSet(bad).join('\n');
  for (const needle of ['unknown generator "nope"', 'invalid colour "red"', 'cyclic']) assert.ok(problems.includes(needle), needle);
  assert.ok(GENERATOR_NAMES.length >= 15);
});
