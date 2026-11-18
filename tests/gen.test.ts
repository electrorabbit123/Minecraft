import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseSeed } from '../src/core/rng.ts';
import { createGenerator } from '../src/content/content.ts';
import { GENERATION_VERSION } from '../src/gen/overworld.ts';
import type { Chunk } from '../src/world/chunk.ts';
import { encodeChunk } from '../src/world/chunkCodec.ts';
import { content, hashBytes } from './helpers.ts';

const FIXTURE = new URL('./fixtures/generation-hashes.json', import.meta.url);

const gen = (seed: string) => createGenerator(content(), 'lw:overworld', parseSeed(seed));
const encode = (chunk: Chunk): Uint8Array => {
  const c = content();
  return encodeChunk(chunk, c.blocks, c.biomes, 'save', false);
};

/**
 * Canonical terrain fingerprint: every cell's stable state name (run-length encoded) plus every
 * column's biome id. Independent of the chunk file format, so format changes never move it;
 * only real terrain changes do.
 */
const canonical = (chunk: Chunk): Uint8Array => {
  const c = content();
  const parts: string[] = [];
  let last = '';
  let run = 0;
  for (let y = chunk.minY; y <= chunk.maxY; y++) {
    for (let lz = 0; lz < 16; lz++) {
      for (let lx = 0; lx < 16; lx++) {
        const s = c.blocks.stateToString(chunk.getState(lx, y, lz));
        if (s === last) run++;
        else {
          if (run) parts.push(`${last}*${run}`);
          last = s;
          run = 1;
        }
      }
    }
  }
  parts.push(`${last}*${run}`);
  for (let i = 0; i < 256; i++) parts.push(c.biomes.idOf(chunk.biomes[i]!));
  return new TextEncoder().encode(parts.join(';'));
};

test('generation: same seed gives identical chunks, different seeds differ', () => {
  const a = encode(gen('1234').generateChunk(3, -2));
  const b = encode(gen('1234').generateChunk(3, -2));
  const c = encode(gen('1235').generateChunk(3, -2));
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
});

test('generation: a chunk does not depend on what was generated before it', () => {
  const coords: [number, number][] = [[0, 0], [1, 0], [0, 1], [-1, -1], [5, 5]];
  const forward = gen('order');
  const backward = gen('order');
  const first = new Map<string, string>();
  for (const [cx, cz] of coords) first.set(`${cx},${cz}`, hashBytes(encode(forward.generateChunk(cx, cz))));
  for (const [cx, cz] of [...coords].reverse()) {
    assert.equal(hashBytes(encode(backward.generateChunk(cx, cz))), first.get(`${cx},${cz}`), `chunk ${cx},${cz}`);
  }
});

test('generation: output matches the committed fixtures for this generation version', () => {
  const cases: [string, number, number][] = [['loam', 0, 0], ['loam', -7, 12], ['loam', 40, -33], ['8675309', 2, 2], ['8675309', -20, -20]];
  const actual: Record<string, string> = {};
  for (const [seed, cx, cz] of cases) actual[`${seed}@${cx},${cz}`] = hashBytes(canonical(gen(seed).generateChunk(cx, cz)));
  const record = { generationVersion: GENERATION_VERSION, format: 'canonical-v1', hashes: actual };
  if (process.env.UPDATE_FIXTURES === '1' || !existsSync(FIXTURE)) {
    writeFileSync(FIXTURE, `${JSON.stringify(record, null, 2)}\n`);
    return;
  }
  const expected = JSON.parse(readFileSync(FIXTURE, 'utf8')) as typeof record;
  assert.deepEqual(
    record,
    expected,
    'Generated terrain changed. If intentional: bump GENERATION_VERSION, document it in docs/GENERATION_CHANGES.md and rerun with UPDATE_FIXTURES=1.',
  );
});

test('generation: terrain is continuous across chunk borders', () => {
  const g = gen('seams');
  for (const [cx, cz] of [[0, 0], [10, -4], [-30, 22]] as const) {
    const a = g.generateChunk(cx, cz);
    const east = g.generateChunk(cx + 1, cz);
    const south = g.generateChunk(cx, cz + 1);
    const solidTop = (chunk: Chunk, lx: number, lz: number): number => {
      const c = content();
      for (let y = chunk.maxY; y >= chunk.minY; y--) {
        const s = chunk.getState(lx, y, lz);
        if (c.blocks.opaque[s] === 1 && !c.blocks.hasTag(s, 'log')) return y;
      }
      return chunk.minY - 1;
    };
    let worst = 0;
    for (let i = 0; i < 16; i++) {
      worst = Math.max(worst, Math.abs(solidTop(a, 15, i) - solidTop(east, 0, i)), Math.abs(solidTop(a, i, 15) - solidTop(south, i, 0)));
    }
    assert.ok(worst <= 12, `height step across a border was ${worst}`);
  }
});

test('generation: structural invariants hold over a sample of chunks', () => {
  const c = content();
  const g = gen('invariants');
  const blocks = c.blocks;
  const floor = blocks.stateOf('lw:worldstone');
  const water = blocks.stateOf('lw:water');
  const biomesSeen = new Set<string>();
  const oreCounts = new Map<string, number>();
  let logs = 0;
  let plants = 0;
  let waterCells = 0;
  let caveAir = 0;
  const sample: [number, number][] = [];
  for (let i = 0; i < 48; i++) sample.push([(i % 8) * 37 - 120, Math.floor(i / 8) * 53 - 150]);

  for (const [cx, cz] of sample) {
    const chunk = g.generateChunk(cx, cz);
    for (let i = 0; i < 256; i++) biomesSeen.add(c.biomes.idOf(chunk.biomes[i]!));
    for (let lz = 0; lz < 16; lz++) {
      for (let lx = 0; lx < 16; lx++) {
        assert.equal(chunk.getState(lx, chunk.minY, lz), floor, 'unbreakable floor');
        const top = chunk.heightmap[(lz << 4) | lx]!;
        for (let y = chunk.minY + 1; y <= chunk.maxY; y++) {
          const s = chunk.getState(lx, y, lz);
          if (s === blocks.airState) {
            if (y < top - 12) caveAir++;
            continue;
          }
          const def = blocks.defOf(s);
          if (s === water) {
            waterCells++;
            assert.ok(y <= c.overworld.seaLevel || y <= c.overworld.aquifer.maxLevel, 'water never above its table');
          } else if (def.tags.has('ore')) {
            oreCounts.set(def.id, (oreCounts.get(def.id) ?? 0) + 1);
          } else if (def.tags.has('log')) {
            logs++;
            const below = chunk.getState(lx, y - 1, lz);
            assert.ok(blocks.hasTag(below, 'log') || blocks.opaque[below] === 1, `log at ${lx},${y},${lz} in chunk ${cx},${cz} is supported`);
          } else if (def.tags.has('plant')) {
            plants++;
            const below = chunk.getState(lx, y - 1, lz);
            assert.ok(def.supportBelow.some((tag) => blocks.hasTag(below, tag)), `${def.id} stands on valid ground`);
          }
        }
      }
    }
  }
  assert.ok(biomesSeen.size >= 6, `only ${biomesSeen.size} biomes in the sample: ${[...biomesSeen].join(', ')}`);
  assert.ok(waterCells > 0 && logs > 0 && plants > 0 && caveAir > 0, `water=${waterCells} logs=${logs} plants=${plants} caveAir=${caveAir}`);
  const perChunk = (id: string): number => (oreCounts.get(id) ?? 0) / sample.length;
  assert.ok(perChunk('lw:coal_ore') > 20, `coal per chunk ${perChunk('lw:coal_ore')}`);
  assert.ok(perChunk('lw:iron_ore') > 8, `iron per chunk ${perChunk('lw:iron_ore')}`);
  assert.ok(perChunk('lw:coal_ore') > perChunk('lw:gold_ore'), 'common ores outnumber rare ones');
  assert.ok(perChunk('lw:gold_ore') > perChunk('lw:glimmer_ore'), 'rarity ordering holds');
});

test('generation: trees are whole across chunk borders', () => {
  const c = content();
  const blocks = c.blocks;
  // Find a forested area, then check that leaves next to a border have their trunk in either chunk.
  const g = gen('forest');
  let checked = 0;
  for (let cx = 0; cx < 60 && checked < 3; cx++) {
    const dbg = g.debugColumn(cx * 16 + 8, 8);
    if (!['lw:whisperwood', 'lw:needlewood', 'lw:palegrove', 'lw:rainwild'].includes(dbg.biome)) continue;
    const a = g.generateChunk(cx, 0);
    const b = g.generateChunk(cx + 1, 0);
    const get = (x: number, y: number, z: number): number => (x < 16 ? a.getState(x, y, z) : b.getState(x - 16, y, z));
    for (let y = a.minY; y <= a.maxY; y++) {
      for (let z = 4; z < 12; z++) {
        for (const x of [15, 16]) {
          if (!blocks.hasTag(get(x, y, z), 'leaves')) continue;
          let foundLog = false;
          for (let dx = -4; dx <= 4 && !foundLog; dx++) {
            for (let dz = -4; dz <= 4 && !foundLog; dz++) {
              for (let dy = -12; dy <= 3 && !foundLog; dy++) {
                const xx = x + dx;
                if (xx < 0 || xx > 31 || z + dz < 0 || z + dz > 15) continue;
                if (blocks.hasTag(get(xx, y + dy, z + dz), 'log')) foundLog = true;
              }
            }
          }
          assert.ok(foundLog, `leaves at ${x},${y},${z} near border of chunk ${cx} have a trunk`);
        }
      }
    }
    checked++;
  }
  assert.ok(checked > 0, 'found forest to test');
});

test('generation: speed stays within the chunk budget', () => {
  const g = gen('speed');
  g.generateChunk(0, 0);
  const start = performance.now();
  const n = 40;
  for (let i = 0; i < n; i++) g.generateChunk(1 + (i % 8), 1 + Math.floor(i / 8));
  const perChunk = (performance.now() - start) / n;
  assert.ok(perChunk < 40, `generation took ${perChunk.toFixed(1)} ms per chunk`);
});
