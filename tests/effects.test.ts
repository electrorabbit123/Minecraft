import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AttributeSet, EffectSet } from '../src/survival/effects.ts';
import { Stats, isStatKey } from '../src/survival/stats.ts';

test('attributes: stable modifier ids, add then multiply, clamped', () => {
  const a = new AttributeSet();
  assert.equal(a.value('movement_speed'), 1);
  a.set({ id: 'effect:speed', attribute: 'movement_speed', op: 'multiply', amount: 0.4 });
  a.set({ id: 'gear:boots', attribute: 'movement_speed', op: 'add', amount: 0.5 });
  assert.ok(Math.abs(a.value('movement_speed') - 1.5 * 1.4) < 1e-9);
  // Re-applying the same id replaces instead of stacking.
  a.set({ id: 'effect:speed', attribute: 'movement_speed', op: 'multiply', amount: 0.2 });
  assert.ok(Math.abs(a.value('movement_speed') - 1.5 * 1.2) < 1e-9);
  a.remove('gear:boots');
  a.remove('effect:speed');
  assert.equal(a.value('movement_speed'), 1);
  a.set({ id: 'x', attribute: 'damage_taken', op: 'multiply', amount: -5 });
  assert.equal(a.value('damage_taken'), 0, 'clamped to the minimum');
});

test('effects: stacking policy, modifiers follow effects, periodic effects, expiry, save', () => {
  const e = new EffectSet();
  assert.equal(e.apply('speed', 1, 100), true);
  assert.ok(Math.abs(e.attributes.value('movement_speed') - 1.2) < 1e-9);
  assert.equal(e.apply('speed', 1, 50), false, 'same level, shorter: ignored');
  assert.equal(e.apply('speed', 1, 200), true, 'same level, longer: extends');
  assert.equal(e.apply('speed', 2, 20), true, 'stronger replaces even if shorter');
  assert.ok(Math.abs(e.attributes.value('movement_speed') - 1.4) < 1e-9);
  assert.equal(e.apply('speed', 1, 9999), false, 'weaker is ignored');
  // Resistance scales damage taken; mining fatigue slows mining a lot.
  e.apply('resistance', 2, 100);
  assert.ok(Math.abs(e.attributes.value('damage_taken') - 0.6) < 1e-9);
  e.apply('mining_fatigue', 1, 100);
  assert.ok(Math.abs(e.attributes.value('mining_speed') - 0.3) < 1e-9);
  // Regeneration II fires every 25 ticks.
  e.apply('regeneration', 2, 100);
  let regen = 0;
  for (let i = 0; i < 100; i++) regen += e.tick().filter((f) => f.id === 'regeneration').length;
  assert.equal(regen, 4);
  assert.equal(e.has('regeneration'), false, 'expired');
  assert.equal(e.has('speed'), false);
  assert.equal(e.attributes.value('movement_speed'), 1, 'its modifier went with it');
  // Save round trip, with bad entries skipped.
  e.apply('haste', 3, 400);
  const back = new EffectSet();
  back.restore([...e.serialize(), { id: 'flying_pigs', level: 1, ticks: 10 }, { id: 'speed', level: 'x', ticks: 1 }, null]);
  assert.equal(back.level('haste'), 3);
  assert.equal(back.active.size, 1);
  assert.ok(back.attributes.value('mining_speed') > 1.5);
  back.clear();
  assert.equal(back.attributes.value('mining_speed'), 1);
});

test('stats: counters, per-thing keys, validation, bounded size', () => {
  const s = new Stats();
  s.add('jumps');
  s.add('jumps', 2);
  s.addFor('mined', 'lw:stone', 5);
  s.addFor('mined', 'lw:dirt', 2);
  s.add('nonsense_stat', 4);
  s.add('jumps', -3);
  assert.equal(s.get('jumps'), 3);
  assert.equal(s.get('nonsense_stat'), 0);
  assert.equal(s.total('mined'), 7);
  assert.deepEqual(s.top('mined', 1), [{ id: 'lw:stone', value: 5 }]);
  assert.equal(isStatKey('mined:lw:stone'), true);
  assert.equal(isStatKey('mined:Bad Key'), false);
  const back = new Stats();
  const skipped = back.restore({ ...s.serialize(), 'evil<script>': 3, deaths: -1, jumps2: 'x' });
  assert.equal(skipped, 3);
  assert.equal(back.get('mined:lw:stone'), 5);
});
