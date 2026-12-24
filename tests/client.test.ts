import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatMessage, hasMessage, t } from '../src/client/i18n.ts';
import { ACTIONS, DEFAULT_BINDINGS, Input, findConflicts, sanitizeBindings } from '../src/client/input.ts';
import { boxInFrustum, cameraBasis, frustumPlanes, multiply, perspective, viewRotation } from '../src/client/render/mat4.ts';
import { NIGHT_SKY_LIGHT, computeSky, dayFraction } from '../src/client/render/sky.ts';
import { DEFAULT_SETTINGS, SETTING_RANGES, loadSettings, sanitizeSettings, saveSettings } from '../src/client/settings.ts';

test('input: actions follow bindings, including shared keys and rebinding', () => {
  const input = new Input(structuredClone(DEFAULT_BINDINGS));
  input.enabled = true;
  input.codeDown('KeyW', 0);
  assert.equal(input.isDown('move_forward'), true);
  input.codeDown('ArrowUp', 5);
  input.codeUp('KeyW');
  assert.equal(input.isDown('move_forward'), true, 'still held through the second binding');
  input.codeUp('ArrowUp');
  assert.equal(input.isDown('move_forward'), false);
  assert.equal(input.codeDown('KeyZ', 0), false, 'unbound keys are ignored');

  input.setBindings({ ...DEFAULT_BINDINGS, jump: ['KeyJ'] });
  input.codeDown('Space', 0);
  assert.equal(input.isDown('jump'), false);
  input.codeDown('KeyJ', 0);
  assert.equal(input.isDown('jump'), true);

  // While a menu is open nothing reaches gameplay, and nothing stays stuck afterwards.
  input.enabled = false;
  assert.equal(input.isDown('jump'), false);
  input.releaseAll();
  input.enabled = true;
  assert.equal(input.isDown('jump'), false);
});

test('input: presses are buffered, counted, expire, and survive slow frames', () => {
  const input = new Input(structuredClone(DEFAULT_BINDINGS));
  input.enabled = true;
  input.frameMs = 16;
  // A tap that starts and ends between two samples is still seen once.
  input.codeDown('Space', 1000);
  input.codeUp('Space');
  assert.equal(input.isDown('jump'), false);
  assert.equal(input.consumePress('jump', 1030), true);
  assert.equal(input.consumePress('jump', 1031), false, 'only once');
  // Two clicks before the next sample are both delivered.
  input.codeDown('Mouse0', 2000);
  input.codeUp('Mouse0');
  input.codeDown('Mouse0', 2040);
  input.codeUp('Mouse0');
  assert.equal(input.consumePress('attack', 2050), true);
  assert.equal(input.consumePress('attack', 2051), true);
  assert.equal(input.consumePress('attack', 2052), false);
  // A stale press is dropped rather than acted on late...
  input.codeDown('Mouse2', 3000);
  input.codeUp('Mouse2');
  assert.equal(input.consumePress('use', 3600), false);
  // ...but the window stretches with frame time, so slow frames do not swallow clicks.
  input.frameMs = 180;
  input.codeDown('Mouse2', 4000);
  input.codeUp('Mouse2');
  assert.equal(input.consumePress('use', 4400), true);
  // Presses made while a menu is open are never replayed into the game.
  input.enabled = false;
  input.codeDown('Mouse0', 5000);
  input.codeUp('Mouse0');
  input.enabled = true;
  assert.equal(input.consumePress('attack', 5010), false);
});

test('input: double taps use event times; toggles latch; conflicts are reported', () => {
  const input = new Input(structuredClone(DEFAULT_BINDINGS));
  input.enabled = true;
  input.codeDown('Space', 100);
  input.codeUp('Space');
  assert.equal(input.consumeDoubleTap('jump'), false);
  input.codeDown('Space', 320);
  assert.equal(input.consumeDoubleTap('jump'), true);
  assert.equal(input.consumeDoubleTap('jump'), false);
  input.codeUp('Space');
  // A third quick press is a new first tap, not another double tap.
  input.codeDown('Space', 450);
  input.codeUp('Space');
  assert.equal(input.consumeDoubleTap('jump'), false);
  input.codeDown('Space', 1200);
  assert.equal(input.consumeDoubleTap('jump'), false, 'too slow');

  input.options.toggleCrouch = true;
  input.codeDown('ShiftLeft', 0);
  input.codeUp('ShiftLeft');
  assert.equal(input.isDown('crouch'), true, 'latched on');
  input.codeDown('ShiftLeft', 500);
  input.codeUp('ShiftLeft');
  assert.equal(input.isDown('crouch'), false, 'latched off');

  assert.deepEqual(findConflicts(DEFAULT_BINDINGS), []);
  const clash = findConflicts({ ...DEFAULT_BINDINGS, jump: ['KeyE'] });
  assert.equal(clash.length, 1);
  assert.deepEqual(clash[0]!.actions.sort(), ['inventory', 'jump']);

  const cleaned = sanitizeBindings({ jump: ['KeyJ', 42, '../x', 'A'.repeat(99)], not_an_action: ['KeyQ'], crouch: 'nope' });
  assert.deepEqual(cleaned.jump, ['KeyJ']);
  assert.deepEqual(cleaned.crouch, DEFAULT_BINDINGS.crouch);
  assert.equal(Object.keys(cleaned).length, ACTIONS.length);

  // F5 reaches players with stored bindings once, unless they use it for something else.
  assert.deepEqual(sanitizeBindings({ camera: ['KeyV', 'Pad12'] }, 2).camera, ['F5', 'KeyV', 'Pad12']);
  assert.deepEqual(sanitizeBindings({ camera: ['KeyV'], map: ['F5'] }, 2).camera, ['KeyV']);
  assert.deepEqual(sanitizeBindings({ camera: ['KeyC'] }, 3).camera, ['KeyC']);
});

test('settings: anything stored is clamped, typed and safe to apply', () => {
  assert.deepEqual(sanitizeSettings(null), DEFAULT_SETTINGS);
  assert.deepEqual(sanitizeSettings('garbage'), DEFAULT_SETTINGS);
  const s = sanitizeSettings({ renderDistance: 9999, fov: -5, gamma: 'bright', invertY: 'yes', highContrast: true, playerName: '  Evil\u0000Name\n  ', language: '../../etc', lastWorld: '../x', uiScale: Number.NaN, extra: 1 });
  assert.equal(s.renderDistance, SETTING_RANGES.renderDistance.max);
  assert.equal(s.fov, SETTING_RANGES.fov.min);
  assert.equal(s.gamma, DEFAULT_SETTINGS.gamma);
  assert.equal(s.invertY, false);
  assert.equal(s.highContrast, true);
  assert.equal(s.playerName, 'EvilName');
  assert.equal(s.language, 'en');
  assert.equal(s.lastWorld, '');
  assert.equal(s.uiScale, 1);
  assert.equal('extra' in s, false);

  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  assert.equal(saveSettings(storage, { ...DEFAULT_SETTINGS, fov: 90, reducedMotion: true }), true);
  const loaded = loadSettings(storage);
  assert.equal(loaded.fov, 90);
  assert.equal(loaded.reducedMotion, true);
  store.set('loamwright.settings', '{not json');
  assert.deepEqual(loadSettings(storage), DEFAULT_SETTINGS);
  assert.deepEqual(loadSettings(undefined), DEFAULT_SETTINGS);
  assert.equal(saveSettings(undefined, DEFAULT_SETTINGS), false);
  assert.equal(saveSettings({ getItem: () => null, setItem: () => { throw new Error('quota'); } }, DEFAULT_SETTINGS), false);
});

test('i18n: parameters, plurals and missing keys', () => {
  assert.equal(formatMessage('Hello {name}', { name: 'Ada' }), 'Hello Ada');
  assert.equal(formatMessage('{n, plural, one {# chunk} other {# chunks}}', { n: 1 }), '1 chunk');
  assert.equal(formatMessage('{n, plural, one {# chunk} other {# chunks}}', { n: 12 }), '12 chunks');
  assert.equal(formatMessage('{n, plural, =0 {nothing} one {one} other {many}}', { n: 0 }), 'nothing');
  assert.equal(formatMessage('{a} and {missing}', { a: 1 }), '1 and {missing}', 'unknown parameters stay visible');
  assert.equal(t('settings.chunks', { count: 1 }), '1 chunk');
  assert.equal(t('settings.chunks', { count: 8 }), '8 chunks');
  assert.equal(t('no.such.key'), 'no.such.key', 'a missing key is shown, never blank');
  assert.equal(hasMessage('title.name'), true);
  // Languages with more plural categories are handled by the platform rules.
  const pl = new Intl.PluralRules('pl');
  assert.equal(formatMessage('{n, plural, one {# blok} few {# bloki} many {# bloków} other {# bloku}}', { n: 3 }, pl), '3 bloki');
  assert.equal(formatMessage('{n, plural, one {# blok} few {# bloki} many {# bloków} other {# bloku}}', { n: 5 }, pl), '5 bloków');
});

test('sky: derived purely from time, continuous, and matches the day cycle', () => {
  const sky = (f: number) => computeSky(f, 0, [0.5, 0.7, 0.95], [0.75, 0.85, 0.95]);
  assert.equal(dayFraction(6000, 24000), 0.25);
  assert.equal(dayFraction(24000 * 3 + 12000, 24000), 0.5);
  const noon = sky(0.25);
  const midnight = sky(0.75);
  const dawn = sky(0);
  assert.ok(noon.sunDir[1] > 0.9, 'sun is overhead at noon');
  assert.ok(midnight.sunDir[1] < -0.9 && midnight.moonDir[1] > 0.9);
  assert.ok(dawn.sunDir[0] > 0.9 && Math.abs(dawn.sunDir[1]) < 0.01, 'sun rises in the east (+X)');
  assert.equal(noon.skyLight, 1);
  assert.ok(Math.abs(midnight.skyLight - NIGHT_SKY_LIGHT) < 1e-9);
  assert.equal(noon.stars, 0);
  assert.equal(midnight.stars, 1);
  assert.ok(dawn.sunGlow > 0.9 && noon.sunGlow === 0);
  assert.deepEqual(noon.fog, noon.horizon, 'fog and horizon are the same colour so terrain fades into the sky');
  for (const v of [noon, midnight, dawn]) assert.ok(Math.abs(Math.hypot(...v.sunDir) - 1) < 1e-9);
  // No jumps anywhere in the cycle, including the wrap from 1 back to 0.
  let previous = sky(0);
  for (let i = 1; i <= 1000; i++) {
    const cur = sky((i / 1000) % 1);
    assert.ok(Math.abs(cur.skyLight - previous.skyLight) < 0.02, `sky light jumps at ${i / 1000}`);
    for (let c = 0; c < 3; c++) assert.ok(Math.abs(cur.zenith[c]! - previous.zenith[c]!) < 0.02 && Math.abs(cur.fog[c]! - previous.fog[c]!) < 0.03);
    previous = cur;
  }
  assert.equal(computeSky(0.3, 11, [0, 0, 0], [0, 0, 0]).moonPhase, 3);
});

test('camera: basis follows the yaw/pitch convention and frustum culling is conservative', () => {
  const r = (v: number): number => Math.round(v) + 0;
  const north = cameraBasis(0, 0);
  assert.deepEqual(north.forward.map(r), [0, 0, -1]);
  assert.deepEqual(north.right.map(r), [1, 0, 0]);
  assert.deepEqual(north.up.map(r), [0, 1, 0]);
  const east = cameraBasis(Math.PI / 2, 0);
  assert.deepEqual(east.forward.map(r), [1, 0, 0]);
  assert.deepEqual(east.right.map(r), [0, 0, 1]);

  const planes = frustumPlanes(multiply(perspective((70 * Math.PI) / 180, 16 / 9, 0.1, 200), viewRotation(north)));
  assert.equal(boxInFrustum(planes, -8, -8, -40, 8, 8, -24), true, 'straight ahead');
  assert.equal(boxInFrustum(planes, -8, -8, 24, 8, 8, 40), false, 'behind the camera');
  assert.equal(boxInFrustum(planes, 300, -8, -40, 316, 8, -24), false, 'far to the side');
  assert.equal(boxInFrustum(planes, -8, -8, -400, 8, 8, -384), false, 'beyond the far plane');
  assert.equal(boxInFrustum(planes, -1, -1, -1, 1, 1, 1), true, 'the box containing the camera');
  // A box straddling the edge of the view is kept.
  assert.equal(boxInFrustum(planes, 20, -8, -40, 60, 8, -24), true);
});

test('chests: tracked from chunks and block changes, lids ease open and shut, the model swings', async () => {
  const { ChestTracker, lidAngle, LID_MAX_ANGLE, LID_SECONDS } = await import('../src/client/render/chests.ts');
  const { DynamicMeshBuilder } = await import('../src/client/render/dynamicMesh.ts');
  const { content, makeFlatWorld } = await import('./helpers.ts');
  const { blocks } = content();
  const { world, groundY } = makeFlatWorld(1, 10);
  const chest = blocks.stateOf('lw:chest', { facing: 'east' });
  world.getChunk(0, 0)!.setStateRaw(3, groundY + 1, 4, chest, blocks);
  const tracker = new ChestTracker(blocks);
  tracker.addChunk(world.getChunk(0, 0)!);
  tracker.addChunk(world.getChunk(1, 0)!);
  assert.deepEqual([...tracker.chests.values()].map((c) => [c.x, c.y, c.z]), [[3, groundY + 1, 4]]);
  // The chest is not part of the chunk mesh, is not opaque, but still collides and can be targeted.
  assert.equal(blocks.opaque[chest], 0);
  assert.equal(blocks.solid[chest], 1);
  assert.ok(blocks.selectionBoxes(chest).length > 0);
  assert.ok(blocks.cubeModel(chest), 'icons and dropped items still have a cube model');

  // Lid animation: eases to open over LID_SECONDS and back; snaps with reduced motion.
  assert.equal(lidAngle(0), 0);
  assert.equal(lidAngle(1), LID_MAX_ANGLE);
  assert.ok(lidAngle(0.5) > LID_MAX_ANGLE / 2, 'fast start');
  tracker.setOpen(3, groundY + 1, 4, true);
  tracker.update(LID_SECONDS / 2, false);
  const c = [...tracker.chests.values()][0]!;
  assert.ok(c.progress > 0.4 && c.progress < 0.6);
  tracker.update(LID_SECONDS, false);
  assert.equal(c.progress, 1);

  const topOf = (open: boolean): number => {
    const m = new DynamicMeshBuilder();
    m.reset(0, groundY, 0);
    tracker.setOpen(3, groundY + 1, 4, open);
    tracker.update(10, true);
    tracker.build(m, 0, groundY, 0, 100, () => 0xf0);
    assert.equal(m.quads, 18, 'body, lid and latch');
    const u16 = new Uint16Array(m.data);
    let maxY = 0;
    for (let v = 0; v < m.quads * 4; v++) maxY = Math.max(maxY, u16[v * 10 + 1]!);
    return maxY;
  };
  assert.ok(topOf(true) > topOf(false), 'an open lid reaches higher than a closed one');

  // Breaking the chest stops tracking it; placing one starts.
  tracker.onBlockChange(3, groundY + 1, 4, blocks.airState);
  assert.equal(tracker.chests.size, 0);
  tracker.onBlockChange(5, groundY + 1, 5, blocks.stateOf('lw:chest'));
  assert.equal(tracker.chests.size, 1);
  tracker.removeChunk(0, 0);
  assert.equal(tracker.chests.size, 0);
});

test('pixel icons: every map is rectangular and fully coloured', async () => {
  const { validatePixelIcons, PIXEL_ICON_NAMES } = await import('../src/client/ui/pixelIcons.ts');
  assert.deepEqual(validatePixelIcons(), []);
  for (const n of ['heart-full', 'heart-half', 'heart-empty', 'food-full', 'bubble', 'armor-full']) assert.ok(PIXEL_ICON_NAMES.includes(n));
});

test('input: double-tapping forward is reported once (sprint), within 350 ms only', async () => {
  const { Input, DEFAULT_BINDINGS } = await import('../src/client/input.ts');
  const input = new Input(structuredClone(DEFAULT_BINDINGS));
  input.enabled = true;
  input.codeDown('KeyW', 1000);
  input.codeUp('KeyW');
  input.codeDown('KeyW', 1300);
  assert.equal(input.consumeDoubleTap('move_forward'), true, 'two presses 300 ms apart');
  assert.equal(input.consumeDoubleTap('move_forward'), false, 'reported once');
  input.codeUp('KeyW');
  input.codeDown('KeyW', 3000);
  input.codeUp('KeyW');
  input.codeDown('KeyW', 3400);
  assert.equal(input.consumeDoubleTap('move_forward'), false, 'too slow: just walking');
});
