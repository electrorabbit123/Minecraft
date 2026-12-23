/** Particles, graphics presets and the first-person hand. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DynamicMeshBuilder } from '../src/client/render/dynamicMesh.ts';
import { buildHand, resetHand } from '../src/client/render/hand.ts';
import { Particles } from '../src/client/render/particles.ts';
import { DEFAULT_SETTINGS, GRAPHICS_PRESETS, presetOf, sanitizeSettings, type Preset } from '../src/client/settings.ts';
import { content } from './helpers.ts';

const dot = { life: 1, size: 0.1, layer: 0, rgb: [255, 255, 255], gravity: 10 };

test('particles stay within their budget, fall, land and run out', () => {
  const p = new Particles();
  p.burst(10, { x: 0, y: 5, z: 0, spread: 0, speed: 0 }, dot);
  assert.equal(p.count, 0, 'none when turned off');
  p.budget = 50;
  p.burst(400, { x: 0, y: 5, z: 0, spread: 0.2, speed: 1 }, { ...dot, life: 5 });
  assert.equal(p.count, 50);
  const floor = (_x: number, y: number): boolean => y < 1;
  const m = new DynamicMeshBuilder();
  let lowest = Infinity;
  for (let i = 0; i < 40; i++) {
    p.update(0.05, floor);
    m.reset(0, 0, 0);
    p.build(m, [1, 0, 0], [0, 1, 0], (_x, y) => ((lowest = Math.min(lowest, y)), 0xf0));
  }
  assert.ok(m.quads === p.count && p.count > 0);
  assert.ok(lowest >= 1 && lowest < 1.6, `they rest on the floor (${lowest})`);
  for (let i = 0; i < 200; i++) p.update(0.05, floor);
  assert.equal(p.count, 0);
});

test('graphics presets are recognised, and damaged choices fall back', () => {
  for (const name of Object.keys(GRAPHICS_PRESETS) as Preset[]) {
    const s = sanitizeSettings({ ...DEFAULT_SETTINGS, ...GRAPHICS_PRESETS[name] });
    assert.equal(presetOf(s), name);
    assert.equal(presetOf({ ...s, clouds: !s.clouds }), null);
  }
  assert.equal(presetOf(DEFAULT_SETTINGS), 'medium');
  assert.equal(sanitizeSettings({ shadows: 'lots', particles: 3 }).shadows, DEFAULT_SETTINGS.shadows);
});

test('the hand shows a block, a tool or the bare arm', () => {
  const { blocks, items } = content();
  const layers = new Map([['player_sleeve', 0], ['player_skin', 1], ...[...items.defs.values()].flatMap((d) => (d.texture ? [[d.texture, 2] as [string, number]] : []))]);
  const quads = (item: string | null): number => {
    const m = new DynamicMeshBuilder();
    resetHand(m);
    buildHand(m, blocks, items, layers, { item, swing: 0.5, lowered: 0, swayX: 0, swayY: 0 }, 0xf0);
    return m.quads;
  };
  assert.equal(quads('lw:stone'), 6);
  assert.equal(quads('lw:iron_pickaxe'), 4);
  assert.equal(quads(null), 12);
});
