/** Particles, graphics presets and the first-person hand. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DynamicMeshBuilder } from '../src/client/render/dynamicMesh.ts';
import { buildHand, resetHand } from '../src/client/render/hand.ts';
import { Particles } from '../src/client/render/particles.ts';
import { DEFAULT_SKIN, OUTFIT_TEXTURES, SKINS, dress, isSkin } from '../src/entities/outfit.ts';
import { FigurePainter } from '../src/client/render/figure.ts';
import { CHUNK_FS, CHUNK_VS } from '../src/client/render/shaders.ts';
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
  // The old default moves on to real shadows; a choice made since then stays.
  assert.equal(sanitizeSettings({ version: 2, shadows: 'simple' }).shadows, 'full');
  assert.equal(sanitizeSettings({ version: 2, shadows: 'off' }).shadows, 'off');
  assert.equal(sanitizeSettings({ version: 3, shadows: 'simple' }).shadows, 'simple');
  assert.equal(sanitizeSettings({ shadows: 'lots', particles: 3 }).shadows, DEFAULT_SETTINGS.shadows);
});

test('the hand shows a block, a tool or the bare arm', () => {
  const { blocks, items } = content();
  const layers = new Map([['player_sleeve', 0], ['player_skin', 1], ...[...items.defs.values()].flatMap((d) => (d.texture ? [[d.texture, 2] as [string, number]] : []))]);
  const quads = (item: string | null): number => {
    const m = new DynamicMeshBuilder();
    resetHand(m);
    buildHand(m, blocks, items, layers, { item, swing: 0.5, lowered: 0, swayX: 0, swayY: 0, skin: DEFAULT_SKIN }, 0xf0);
    return m.quads;
  };
  assert.equal(quads('lw:stone'), 6);
  assert.equal(quads('lw:iron_pickaxe'), 4);
  assert.equal(quads(null), 12);
});

test('water: waves repeat exactly every 64 blocks, so the sheets of neighbouring sections always meet', () => {
  // The shaders get positions modulo 64: every factor of a position inside a wave must be whole turns.
  assert.match(CHUNK_VS, /float W = 6\.28318530718 \/ 64\.0;/);
  const factors = [...CHUNK_VS.matchAll(/world\.[xz] \* ([\d.]+)/g), ...CHUNK_FS.matchAll(/\bw\.[xy] \* ([\d.]+)/g)].map((m) => Number(m[1]));
  assert.ok(factors.length >= 12 && factors.every(Number.isInteger), factors.join(', '));
});

test('skins: six colours, checked before use; armor covers the parts it is worn on', () => {
  for (const skin of Object.values(SKINS)) assert.ok(isSkin(skin));
  for (const bad of [null, '', 'red', DEFAULT_SKIN + '0', DEFAULT_SKIN.toUpperCase()]) assert.equal(isSkin(bad), false);
  assert.equal(sanitizeSettings({ skin: '<script>' }).skin, DEFAULT_SKIN);
  const { creatures, items } = content();
  const worn = (armor: (string | null)[]): Set<string> => new Set(creatures.get('lw:player')!.model.flatMap((p) => dress(p, { skin: DEFAULT_SKIN, armor, shield: 'none' }).over.map((o) => o.tex)));
  assert.ok(worn([null, null, null, null]).has('player_hair'));
  assert.deepEqual([...worn(['lw:iron_helm', 'lw:copper_cuirass', 'lw:azurite_greaves', 'lw:glimmer_boots'])].sort(), ['player_skin', 'worn_azurite', 'worn_copper', 'worn_glimmer', 'worn_iron']);
  // Every armor in the game is made of a material there is a picture for.
  const known = new Set<string>(OUTFIT_TEXTURES);
  for (const d of items.defs.values()) if (d.armor) for (const tex of worn([d.id, d.id, d.id, d.id])) assert.ok(known.has(tex) || tex.startsWith('player_'), `${d.id}: ${tex}`);
});

test('the figure painter keeps the nearest face and leaves holes open', () => {
  const plain = (r: number, a: number): Uint8ClampedArray => { const t = new Uint8ClampedArray(16 * 16 * 4); for (let i = 0; i < 256; i++) t.set([r, 0, 0, a], i * 4); return t; };
  const p = new FigurePainter(8, 8, [plain(200, 255), plain(100, 255), plain(50, 0)]);
  const square = (z: number, layer: number): void => void p.quad([0, 0, z, 4, 0, z, 4, 4, z, 0, 4, z], [0, 1, 1, 1, 1, 0, 0, 0], layer, 15, 15, 1, [255, 255, 255]);
  square(5, 0);
  square(1, 1);
  square(9, 2);
  // Bottom left is drawn, from the nearer square; the rest stays clear.
  assert.deepEqual([...p.pixels.slice(7 * 8 * 4, 7 * 8 * 4 + 4)], [200, 0, 0, 255]);
  assert.equal(p.pixels[3], 0);
});
