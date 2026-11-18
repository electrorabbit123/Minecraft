import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GameError } from '../src/core/errors.ts';
import { Random } from '../src/core/rng.ts';
import { Chunk, ChunkStatus } from '../src/world/chunk.ts';
import { decodeChunk, encodeChunk } from '../src/world/chunkCodec.ts';
import { PalettedStorage } from '../src/world/palette.ts';
import { TEST_DIM, content, makeFlatWorld, snapshotLight } from './helpers.ts';

test('palette: matches a plain array under random writes and grows through every width', () => {
  const rng = new Random(1);
  const storage = new PalettedStorage(0);
  const reference = new Uint16Array(4096);
  assert.equal(storage.bits, 0);
  const widths = new Set<number>();
  for (let round = 0; round < 6; round++) {
    const variety = [1, 2, 4, 16, 200, 3000][round]!;
    for (let n = 0; n < 6000; n++) {
      const i = rng.int(4096);
      const s = rng.int(variety + 1);
      const prev = storage.set(i, s);
      assert.equal(prev, reference[i]);
      reference[i] = s;
    }
    widths.add(storage.bits);
    for (let i = 0; i < 4096; i++) assert.equal(storage.get(i), reference[i]);
  }
  assert.deepEqual([...widths].sort((a, b) => a - b), [1, 2, 4, 8, 16]);
  const out = new Uint16Array(4096);
  storage.unpack(out);
  assert.deepEqual(out, reference);

  // Compaction shrinks storage once variety drops.
  reference.fill(7);
  for (let i = 0; i < 4096; i++) storage.set(i, 7);
  storage.compact();
  assert.equal(storage.bits, 0);
  assert.deepEqual(storage.palette, [7]);
});

test('palette: pack builds a minimal palette and rejects inconsistent parts', () => {
  const states = new Uint16Array(4096);
  for (let i = 0; i < 4096; i++) states[i] = i % 5;
  const s = new PalettedStorage();
  s.pack(states);
  assert.equal(s.bits, 4);
  assert.equal(s.palette.length, 5);
  const out = new Uint16Array(4096);
  s.unpack(out);
  assert.deepEqual(out, states);
  assert.throws(() => PalettedStorage.fromParts([1, 2], 3, new Uint32Array(384)), GameError);
  assert.throws(() => PalettedStorage.fromParts([1, 2], 1, new Uint32Array(5)), GameError);
  assert.throws(() => PalettedStorage.fromParts([1, 2, 3], 1, new Uint32Array(128)), GameError);
  // Indices pointing past the palette are clamped rather than read as undefined.
  const clamped = PalettedStorage.fromParts([4, 5, 6], 2, new Uint32Array(256).fill(0xffffffff));
  for (let i = 0; i < 4096; i += 97) assert.equal(clamped.get(i), 4);
});

test('chunk: heightmap and non-air counts follow edits', () => {
  const { blocks } = content();
  const chunk = new Chunk(0, 0, TEST_DIM.minY, TEST_DIM.sectionCount, blocks.airState);
  const stone = blocks.stateOf('lw:stone');
  const glass = blocks.stateOf('lw:glass');
  assert.equal(chunk.heightmap[0], TEST_DIM.minY - 1);
  chunk.setStateRaw(0, 5, 0, stone, blocks);
  chunk.setStateRaw(0, 20, 0, stone, blocks);
  chunk.setStateRaw(0, 30, 0, glass, blocks);
  assert.equal(chunk.heightmap[0], 20, 'glass does not block sky light');
  chunk.setStateRaw(0, 20, 0, blocks.airState, blocks);
  assert.equal(chunk.heightmap[0], 5);
  assert.equal(chunk.sections[(5 + 64) >> 4]!.nonAir, 1);
  assert.equal(chunk.setStateRaw(0, 9999, 0, stone, blocks), -1);
  assert.equal(chunk.getState(0, 9999, 0), 0);
  assert.equal(chunk.getLight(0, 9999, 0), 0xf0);
  const copy = chunk.heightmap.slice();
  chunk.recomputeDerived(blocks);
  assert.deepEqual(chunk.heightmap, copy);
});

const sampleChunk = (): Chunk => {
  const { blocks } = content();
  const { world } = makeFlatWorld(1, 10);
  world.setState(4, 11, 4, blocks.stateOf('lw:torch'));
  world.setState(5, 11, 5, blocks.stateOf('lw:alder_log', { axis: 'z' }));
  world.setState(6, 11, 6, blocks.stateOf('lw:stone_slab', { half: 'top' }));
  const chunk = world.getChunk(0, 0)!;
  chunk.biomes.fill(3);
  chunk.biomes[17] = 5;
  chunk.playerModified = true;
  return chunk;
};

test('codec: save and net modes round-trip blocks, biomes, light and flags', () => {
  const { blocks, biomes } = content();
  const chunk = sampleChunk();
  chunk.status = ChunkStatus.Lit;
  for (const mode of ['save', 'net'] as const) {
    const bytes = encodeChunk(chunk, blocks, biomes, mode);
    const { chunk: back, hasLight, unknownStates } = decodeChunk(bytes, blocks, biomes);
    assert.equal(hasLight, true);
    assert.deepEqual(unknownStates, []);
    assert.equal(back.cx, chunk.cx);
    assert.equal(back.status, ChunkStatus.Lit);
    assert.equal(back.playerModified, true);
    assert.deepEqual(back.biomes, chunk.biomes);
    assert.deepEqual(back.heightmap, chunk.heightmap);
    for (let y = chunk.minY; y <= chunk.maxY; y++) {
      for (let lz = 0; lz < 16; lz++) {
        for (let lx = 0; lx < 16; lx++) {
          assert.equal(back.getState(lx, y, lz), chunk.getState(lx, y, lz));
          assert.equal(back.getLight(lx, y, lz), chunk.getLight(lx, y, lz));
        }
      }
    }
    for (let i = 0; i < chunk.sectionCount; i++) assert.equal(back.sections[i]!.nonAir, chunk.sections[i]!.nonAir);
  }
  assert.ok(encodeChunk(chunk, blocks, biomes, 'net').length < 16000, 'a mostly uniform chunk stays small');
});

test('codec: unknown saved content becomes a visible fallback, never a crash or silent air', () => {
  const { blocks, biomes } = content();
  const chunk = sampleChunk();
  const bytes = encodeChunk(chunk, blocks, biomes, 'save');
  // Rename a block id inside the encoded palette to simulate content removed in a later build.
  const text = new TextDecoder('latin1').decode(bytes).replace('lw:alder_log[axis=z]', 'lw:elder_log[axis=z]');
  const patched = Uint8Array.from(text, (c) => c.charCodeAt(0));
  const { chunk: back, unknownStates } = decodeChunk(patched, blocks, biomes);
  assert.deepEqual(unknownStates, ['lw:elder_log[axis=z]']);
  assert.equal(back.getState(5, 11, 5), blocks.stateOf('lw:unknown'));
  const migrated = decodeChunk(patched, blocks, biomes, { onUnknownState: () => blocks.stateOf('lw:alder_planks') });
  assert.equal(migrated.chunk.getState(5, 11, 5), blocks.stateOf('lw:alder_planks'));
});

test('codec: truncated and corrupted input is rejected with a structured error', () => {
  const { blocks, biomes } = content();
  const bytes = encodeChunk(sampleChunk(), blocks, biomes, 'net');
  for (const cut of [0, 1, 5, 12, 40, 300, bytes.length - 1]) {
    assert.throws(() => decodeChunk(bytes.subarray(0, cut), blocks, biomes), GameError, `cut at ${cut}`);
  }
  const extra = new Uint8Array(bytes.length + 3);
  extra.set(bytes);
  assert.throws(() => decodeChunk(extra, blocks, biomes), GameError);
  const badVersion = bytes.slice();
  badVersion[0] = 99;
  assert.throws(() => decodeChunk(badVersion, blocks, biomes), /codec version/);

  // Random corruption must either decode into a structurally valid chunk or throw GameError;
  // it may never throw anything else or hang.
  const rng = new Random(123);
  let rejected = 0;
  for (let n = 0; n < 300; n++) {
    const fuzzed = bytes.slice();
    const flips = 1 + rng.int(4);
    for (let f = 0; f < flips; f++) fuzzed[rng.int(Math.min(fuzzed.length, 600))] = rng.int(256);
    try {
      const { chunk } = decodeChunk(fuzzed, blocks, biomes);
      for (let i = 0; i < 16; i++) assert.ok(chunk.getState(i, 0, i) < blocks.stateCount);
    } catch (e) {
      assert.ok(e instanceof GameError, `unexpected error type: ${String(e)}`);
      rejected++;
    }
  }
  assert.ok(rejected > 20);
});

test('light: open sky, shade under a roof, and sideways falloff', () => {
  const { blocks } = content();
  const { world, light, groundY } = makeFlatWorld(1, 10);
  const stone = blocks.stateOf('lw:stone');
  assert.equal(world.getSkyLight(0, groundY + 1, 0), 15);
  assert.equal(world.getSkyLight(0, 180, 0), 15);
  assert.equal(world.getSkyLight(0, groundY, 0), 0, 'inside the ground');
  assert.equal(world.getBlockLight(0, groundY + 1, 0), 0);

  // A 7x7 roof three blocks up: the centre underneath is lit only from the sides.
  for (let x = -3; x <= 3; x++) {
    for (let z = -3; z <= 3; z++) {
      world.setState(x, groundY + 4, z, stone);
      light.onBlockChanged(x, groundY + 4, z, blocks.airState, stone);
    }
  }
  assert.equal(world.getSkyLight(0, groundY + 5, 0), 15, 'above the roof');
  assert.equal(world.getSkyLight(4, groundY + 1, 0), 15, 'just outside the roof');
  assert.equal(world.getSkyLight(3, groundY + 1, 0), 14);
  assert.equal(world.getSkyLight(0, groundY + 1, 0), 11);

  // Opening a hole restores full light straight down.
  world.setState(0, groundY + 4, 0, blocks.airState);
  light.onBlockChanged(0, groundY + 4, 0, stone, blocks.airState);
  assert.equal(world.getSkyLight(0, groundY + 1, 0), 15);
  assert.equal(world.getSkyLight(1, groundY + 1, 0), 14);
});

test('light: torch placement and removal restores the exact previous state', () => {
  const { blocks } = content();
  const { world, light, groundY } = makeFlatWorld(1, 10);
  const torch = blocks.stateOf('lw:torch');
  const before = snapshotLight(world);
  // Near a chunk corner so light crosses into three neighbours.
  const x = 15, y = groundY + 1, z = 15;
  world.setState(x, y, z, torch);
  light.onBlockChanged(x, y, z, blocks.airState, torch);
  assert.equal(world.getBlockLight(x, y, z), 14);
  assert.equal(world.getBlockLight(x + 1, y, z), 13, 'crosses the chunk border');
  assert.equal(world.getBlockLight(x + 3, y, z + 3), 8);
  assert.equal(world.getBlockLight(x + 14, y, z), 0);
  assert.equal(world.getBlockLight(x, groundY, z), 0, 'does not enter solid ground');
  assert.ok((world.getChunk(1, 1)!.dirtySections & (1 << ((y + 64) >> 4))) !== 0, 'neighbour section flagged for resend');

  world.setState(x, y, z, blocks.airState);
  light.onBlockChanged(x, y, z, torch, blocks.airState);
  const after = snapshotLight(world);
  for (const [key, data] of before) assert.deepEqual(after.get(key), data, `chunk ${key} returned to baseline`);
});

test('light: two emitters, removing one keeps the other', () => {
  const { blocks } = content();
  const { world, light, groundY } = makeFlatWorld(1, 10);
  const torch = blocks.stateOf('lw:torch');
  const y = groundY + 1;
  for (const x of [0, 6]) {
    world.setState(x, y, 0, torch);
    light.onBlockChanged(x, y, 0, blocks.airState, torch);
  }
  assert.equal(world.getBlockLight(3, y, 0), 11);
  world.setState(0, y, 0, blocks.airState);
  light.onBlockChanged(0, y, 0, torch, blocks.airState);
  assert.equal(world.getBlockLight(6, y, 0), 14);
  assert.equal(world.getBlockLight(3, y, 0), 11);
  assert.equal(world.getBlockLight(0, y, 0), 8);
});

test('light: incremental edits match a full relight (fuzz)', () => {
  const { blocks } = content();
  const edited = makeFlatWorld(1, 10);
  const rng = new Random(2024);
  const palette = ['lw:stone', 'lw:air', 'lw:torch', 'lw:glass', 'lw:alder_leaves', 'lw:water', 'lw:air', 'lw:glowmoss'].map((id) => blocks.stateOf(id));
  const edits: [number, number, number, number][] = [];
  for (let n = 0; n < 600; n++) {
    const x = rng.range(-12, 27);
    const z = rng.range(-12, 27);
    const y = rng.range(8, 16);
    const state = rng.pick(palette);
    const old = edited.world.getState(x, y, z);
    if (edited.world.setState(x, y, z, state)) edited.light.onBlockChanged(x, y, z, old, state);
    edits.push([x, y, z, state]);
  }
  // Reference: same final blocks, lit from scratch.
  const fresh = makeFlatWorld(1, 10, false);
  for (const [x, y, z, state] of edits) fresh.world.setState(x, y, z, state);
  for (const chunk of fresh.world.allChunks()) fresh.light.lightChunk(chunk);

  const a = snapshotLight(edited.world);
  const b = snapshotLight(fresh.world);
  for (const [key, data] of a) {
    const ref = b.get(key)!;
    let mismatches = 0;
    for (let i = 0; i < data.length; i++) if (data[i] !== ref[i]) mismatches++;
    assert.equal(mismatches, 0, `chunk ${key} light differs from a full relight`);
  }
});

test('light: chunk lighting order does not matter and loaded light re-stitches', () => {
  const { blocks, biomes } = content();
  const build = (order: number[]) => {
    const w = makeFlatWorld(1, 10, false);
    w.world.setState(15, 11, 8, blocks.stateOf('lw:glowmoss'));
    w.world.setState(0, 12, 0, blocks.stateOf('lw:stone'));
    const chunks = [...w.world.allChunks()];
    for (const i of order) w.light.lightChunk(chunks[i]!);
    return w;
  };
  const forward = build([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  const shuffled = build([8, 3, 4, 0, 7, 1, 6, 2, 5]);
  const a = snapshotLight(forward.world);
  const b = snapshotLight(shuffled.world);
  for (const [key, data] of a) assert.deepEqual(b.get(key), data, `chunk ${key}`);
  assert.equal(forward.world.getBlockLight(16, 11, 8), 7, 'emitter light crossed into the next chunk');

  // Unload a chunk, change light next to it, reload from bytes: stitching brings the new light in.
  const w = forward;
  const saved = encodeChunk(w.world.getChunk(1, 0)!, blocks, biomes, 'save');
  w.world.removeChunk(1, 0);
  const torch = blocks.stateOf('lw:torch');
  w.world.setState(15, 11, 0, torch);
  w.light.onBlockChanged(15, 11, 0, blocks.airState, torch);
  const { chunk } = decodeChunk(saved, blocks, biomes);
  w.world.addChunk(chunk);
  assert.equal(w.world.getBlockLight(16, 11, 0), 0, 'the reloaded chunk still has its old light');
  w.light.stitchLoaded(chunk);
  assert.equal(w.world.getBlockLight(16, 11, 0), 13);
  assert.equal(w.world.getBlockLight(18, 11, 0), 11);
});
