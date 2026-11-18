import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ByteReader, ByteWriter, crc32, deflate, inflate } from '../src/core/binary.ts';
import {
  Dir,
  WORLD_LIMIT,
  blockToChunk,
  blockToLocal,
  chunkKey,
  chunkKeyX,
  chunkKeyZ,
  chunkToRegion,
  dirFromYaw,
  isBlockPosValid,
  isChunkInRange,
  lookVector,
  rotateY,
  sectionIndex,
  toLocal,
  toWorld,
} from '../src/core/coords.ts';
import { GameError } from '../src/core/errors.ts';
import { EventBus } from '../src/core/events.ts';
import { AABB } from '../src/core/math.ts';
import { Curve, FractalNoise, SimplexNoise } from '../src/core/noise.ts';
import { Registry } from '../src/core/registry.ts';
import { Random, hash2, parseSeed, streamSeed } from '../src/core/rng.ts';

test('coords: block/chunk conversion is correct on both sides of zero', () => {
  assert.equal(blockToChunk(0), 0);
  assert.equal(blockToChunk(15), 0);
  assert.equal(blockToChunk(16), 1);
  assert.equal(blockToChunk(-1), -1);
  assert.equal(blockToChunk(-16), -1);
  assert.equal(blockToChunk(-17), -2);
  assert.equal(blockToLocal(-1), 15);
  assert.equal(blockToLocal(-16), 0);
  assert.equal(blockToLocal(31), 15);
  assert.equal(chunkToRegion(-1), -1);
  assert.equal(chunkToRegion(16), 1);
  for (const x of [-33, -17, -16, -1, 0, 1, 15, 16, 4097]) {
    const p = { x, y: 7, z: 0 - x };
    const back = toWorld({ cx: blockToChunk(p.x), cz: blockToChunk(p.z) }, toLocal(p));
    assert.deepEqual(back, p);
  }
});

test('coords: chunk keys round-trip and reject out-of-range input', () => {
  for (const [cx, cz] of [[0, 0], [-1, -1], [123456, -654321], [-(1 << 20), (1 << 20) - 1]] as const) {
    const k = chunkKey(cx, cz);
    assert.ok(Number.isSafeInteger(k));
    assert.equal(chunkKeyX(k), cx);
    assert.equal(chunkKeyZ(k), cz);
  }
  assert.equal(isChunkInRange(1 << 20, 0), false);
  assert.equal(isChunkInRange(0.5, 0), false);
  assert.equal(isChunkInRange(Number.NaN, 0), false);
  assert.equal(isBlockPosValid(WORLD_LIMIT + 1, 0, 0), false);
  assert.equal(isBlockPosValid(1e300, 0, 0), false);
  assert.equal(isBlockPosValid(5, 5, 5), true);
  assert.equal(sectionIndex(15, 15, 15), 4095);
});

test('coords: direction conventions', () => {
  assert.equal(dirFromYaw(0), Dir.North);
  assert.equal(dirFromYaw(Math.PI / 2), Dir.East);
  assert.equal(dirFromYaw(Math.PI), Dir.South);
  assert.equal(dirFromYaw(-Math.PI / 2), Dir.West);
  assert.equal(rotateY(Dir.North), Dir.East);
  assert.equal(rotateY(Dir.West), Dir.North);
  assert.equal(rotateY(Dir.Up), Dir.Up);
  const north = lookVector(0, 0);
  assert.ok(Math.abs(north.z + 1) < 1e-9 && Math.abs(north.x) < 1e-9);
  assert.ok(lookVector(0, Math.PI / 2).y > 0.999);
});

test('math: AABB sweep expansion and intersection', () => {
  const a = AABB.fromFeet(0.5, 0, 0.5, 0.6, 1.8);
  assert.ok(Math.abs(a.minX - 0.2) < 1e-12 && Math.abs(a.maxY - 1.8) < 1e-12);
  const swept = a.expandedBy(-1, 0.5, 0);
  assert.ok(Math.abs(swept.minX + 0.8) < 1e-12 && Math.abs(swept.maxY - 2.3) < 1e-12);
  assert.equal(a.intersectsBox(0.8, 0, 0, 1.8, 1, 1), false, 'touching faces do not intersect');
  assert.equal(a.intersectsBox(0.79, 0, 0, 1.8, 1, 1), true);
});

test('rng: seeds, streams and generators are deterministic and independent', () => {
  assert.deepEqual(parseSeed('12345'), parseSeed(' 12345 '));
  assert.notDeepEqual(parseSeed('12345'), parseSeed('12346'));
  assert.notDeepEqual(parseSeed('-1'), parseSeed('1'));
  const text = parseSeed('hello world');
  assert.equal(text.text, 'hello world');
  const seed = parseSeed('42');
  assert.notEqual(streamSeed(seed, 'terrain'), streamSeed(seed, 'ores'));
  assert.equal(streamSeed(seed, 'terrain'), streamSeed(parseSeed('42'), 'terrain'));

  const a = new Random(7);
  const b = new Random(7);
  for (let i = 0; i < 100; i++) assert.equal(a.nextU32(), b.nextU32());
  const state = a.getState();
  const expected = [a.float(), a.float(), a.float()];
  a.setState(state);
  assert.deepEqual([a.float(), a.float(), a.float()], expected);

  const r = new Random(99);
  let sum = 0;
  for (let i = 0; i < 20000; i++) {
    const f = r.float();
    assert.ok(f >= 0 && f < 1);
    sum += f;
    const n = r.range(-3, 3);
    assert.ok(n >= -3 && n <= 3);
  }
  assert.ok(Math.abs(sum / 20000 - 0.5) < 0.02, 'mean is near 0.5');
  assert.notEqual(hash2(1, 0, 1), hash2(1, 1, 0));
  assert.notEqual(hash2(1, -1, 0), hash2(1, 1, 0));
});

test('noise: deterministic, bounded and continuous', () => {
  const n1 = new SimplexNoise(5);
  const n2 = new SimplexNoise(5);
  const n3 = new SimplexNoise(6);
  let differs = false;
  let max = 0;
  for (let i = 0; i < 2000; i++) {
    const x = i * 0.173 - 90;
    const z = i * 0.091 + 12;
    const v = n1.noise2(x, z);
    assert.equal(v, n2.noise2(x, z));
    if (v !== n3.noise2(x, z)) differs = true;
    max = Math.max(max, Math.abs(v), Math.abs(n1.noise3(x, z, x * 0.5)));
    assert.ok(Math.abs(n1.noise2(x + 0.001, z) - v) < 0.05, 'small step, small change');
  }
  assert.ok(differs);
  assert.ok(max <= 1.05 && max > 0.6, `amplitude ${max}`);
  const f = new FractalNoise(3, { scale: 100, octaves: 4 });
  assert.ok(Math.abs(f.sample2(10, 20)) <= 1.05);
  assert.equal(f.sample3(1, 2, 3), new FractalNoise(3, { scale: 100, octaves: 4 }).sample3(1, 2, 3));
});

test('noise: curves interpolate and validate', () => {
  const c = new Curve([[-1, 0], [0, 10], [1, 30]]);
  assert.equal(c.eval(-5), 0);
  assert.equal(c.eval(-0.5), 5);
  assert.equal(c.eval(0.5), 20);
  assert.equal(c.eval(9), 30);
  assert.throws(() => new Curve([[0, 0], [0, 1]]));
});

test('registry: stable ids, duplicates and missing entries fail clearly', () => {
  const reg = new Registry<{ id: string }>('thing');
  assert.equal(reg.register({ id: 'lw:a' }), 0);
  assert.equal(reg.register({ id: 'lw:b' }), 1);
  assert.throws(() => reg.register({ id: 'lw:a' }), (e: unknown) => e instanceof GameError && e.code === 'registry.duplicate_id');
  assert.throws(() => reg.register({ id: 'No Namespace' }), (e: unknown) => e instanceof GameError && e.code === 'registry.invalid_id');
  assert.throws(() => reg.require('lw:missing'), (e: unknown) => e instanceof GameError && e.severity === 'fatal');
  assert.equal(reg.indexOf('lw:b'), 1);
  reg.freeze();
  assert.throws(() => reg.register({ id: 'lw:c' }), (e: unknown) => e instanceof GameError && e.code === 'registry.frozen');
});

test('events: ordered delivery and no re-entrant dispatch', () => {
  const bus = new EventBus<{ a: number; b: string }>();
  const seen: string[] = [];
  bus.on('a', (n) => {
    seen.push(`first:${n}`);
    if (n === 1) bus.emit('b', 'nested');
    seen.push(`first-done:${n}`);
  });
  bus.on('a', (n) => seen.push(`early:${n}`), -10);
  const off = bus.on('b', (s) => seen.push(`b:${s}`));
  bus.emit('a', 1);
  assert.deepEqual(seen, ['early:1', 'first:1', 'first-done:1', 'b:nested']);
  off();
  bus.emit('b', 'ignored');
  assert.equal(seen.length, 4);
  bus.on('a', () => {
    throw new Error('listener failure must not stop delivery');
  });
  let after = 0;
  bus.on('a', () => after++);
  bus.emit('a', 2);
  assert.equal(after, 1);
});

test('binary: writer/reader round trip and bounds checks', async () => {
  const w = new ByteWriter(4);
  w.u8(200).i16(-1234).u16(65535).i32(-70000).u32(4000000000).f64(Math.PI).varint(0).varint(300).varint(0xffffffff).string('héllo ✓');
  const bytes = w.finish();
  const r = new ByteReader(bytes);
  assert.equal(r.u8(), 200);
  assert.equal(r.i16(), -1234);
  assert.equal(r.u16(), 65535);
  assert.equal(r.i32(), -70000);
  assert.equal(r.u32(), 4000000000);
  assert.equal(r.f64(), Math.PI);
  assert.equal(r.varint(), 0);
  assert.equal(r.varint(), 300);
  assert.equal(r.varint(), 0xffffffff);
  assert.equal(r.string(), 'héllo ✓');
  assert.equal(r.remaining, 0);
  assert.throws(() => r.u8(), (e: unknown) => e instanceof GameError && e.code === 'binary.truncated');

  // A length prefix that claims far more data than exists must be rejected before allocating.
  const lying = new ByteWriter().varint(1_000_000).finish();
  assert.throws(() => new ByteReader(lying).string(), GameError);
  assert.throws(() => new ByteReader(new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff])).varint(), GameError);
  assert.throws(() => new ByteReader(new Uint8Array([2, 0xff, 0xfe])).string(), (e: unknown) => e instanceof GameError && e.code === 'binary.bad_utf8');

  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
  const original = new Uint8Array(5000).map((_, i) => (i * 7) & 31);
  const packed = await deflate(original);
  assert.ok(packed.length < original.length);
  assert.deepEqual(await inflate(packed), original);
  await assert.rejects(inflate(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])), GameError);
});
