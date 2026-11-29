import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  SURVIVAL,
  addExhaustion,
  applyDamage,
  canEat,
  eat,
  fallDamage,
  levelOf,
  newVitals,
  sanitizeVitals,
  serializeVitals,
  tickVitals,
  xpForLevel,
  type Difficulty,
} from '../src/survival/vitals.ts';

const calm = (difficulty: Difficulty = 'normal') => ({ eyesInFluid: false, eyesInSolid: false, inVoid: false, difficulty });
const noArmor = { defense: 0, toughness: 0 };

test('vitals: damage pipeline (modes, immunity frames, armor, death)', () => {
  const v = newVitals();
  // Creative/spectator (not vulnerable) ignore damage, except /kill.
  assert.equal(applyDamage(v, 5, 'fall', { vulnerable: false, difficulty: 'normal', armor: noArmor }).dealt, 0);
  assert.equal(v.health, 20);
  const r = applyDamage(v, 5, 'fall', { vulnerable: true, difficulty: 'normal', armor: noArmor });
  assert.equal(r.dealt, 5);
  assert.equal(v.health, 15);
  // A weaker hit right after is absorbed; a stronger one only deals the difference.
  assert.equal(applyDamage(v, 3, 'generic', { vulnerable: true, difficulty: 'normal', armor: noArmor }).dealt, 0);
  assert.equal(applyDamage(v, 7, 'generic', { vulnerable: true, difficulty: 'normal', armor: noArmor }).dealt, 2);
  for (let i = 0; i < SURVIVAL.invulnerableTicks; i++) tickVitals(v, calm());
  // Armor reduces normal damage and is worn; fall damage ignores armor.
  const before = v.health;
  const armored = applyDamage(v, 8, 'generic', { vulnerable: true, difficulty: 'normal', armor: { defense: 15, toughness: 0 } });
  assert.ok(armored.dealt < 8 && armored.dealt > 0);
  assert.equal(armored.armorWear, 2);
  assert.ok(Math.abs(v.health - (before - armored.dealt)) < 1e-9);
  for (let i = 0; i < SURVIVAL.invulnerableTicks; i++) tickVitals(v, calm());
  const fall = applyDamage(v, 2, 'fall', { vulnerable: true, difficulty: 'normal', armor: { defense: 20, toughness: 3 } });
  assert.equal(fall.dealt, 2);
  assert.equal(fall.armorWear, 0);
  // /kill gets through anything.
  const kill = applyDamage(newVitals(), 1e9, 'kill', { vulnerable: false, difficulty: 'peaceful', armor: { defense: 20, toughness: 3 } });
  assert.equal(kill.died, true);
  // The dead take no more damage.
  const dead = newVitals();
  dead.health = 0;
  assert.equal(applyDamage(dead, 4, 'generic', { vulnerable: true, difficulty: 'normal', armor: noArmor }).dealt, 0);
});

test('vitals: falls, hunger, eating, regeneration and starvation by difficulty', () => {
  assert.equal(fallDamage(70, 67), 0, 'three blocks are free');
  assert.equal(fallDamage(70, 66), 1);
  assert.equal(fallDamage(80, 60), 17);

  // Exhaustion burns saturation first, then food; peaceful never gets hungry.
  const v = newVitals();
  v.saturation = 1;
  addExhaustion(v, 4, 'normal');
  assert.equal(v.saturation, 0);
  assert.equal(v.food, 20);
  addExhaustion(v, 8, 'normal');
  assert.equal(v.food, 18);
  addExhaustion(v, 100, 'peaceful');
  assert.equal(v.food, 18);

  // Eating restores food and saturation (capped by food), and only when not full.
  const apple = { nutrition: 4, saturation: 0.3 };
  assert.equal(canEat(v, apple), true);
  eat(v, apple);
  assert.equal(v.food, 20);
  assert.ok(Math.abs(v.saturation - 1.2) < 1e-9);
  assert.equal(canEat(v, apple), false);
  assert.equal(canEat(v, { ...apple, alwaysEdible: true }), true);

  // Natural healing with a well-fed stomach, paid for in hunger.
  const h = newVitals();
  h.health = 10;
  h.food = 18;
  h.saturation = 0;
  for (let i = 0; i < SURVIVAL.regenInterval * 5; i++) tickVitals(h, calm());
  // Each heal costs food; healing stops once food drops below the threshold.
  assert.equal(h.health, 12);
  assert.equal(h.food, SURVIVAL.regenFood - 1);

  // Starvation: easy stops at 10, normal at 1, hard kills.
  const starve = (d: Difficulty): number => {
    const s = newVitals();
    s.food = 0;
    s.saturation = 0;
    for (let i = 0; i < SURVIVAL.starveInterval * 30; i++) {
      const hz = tickVitals(s, calm(d));
      if (hz) applyDamage(s, hz.amount, hz.source, { vulnerable: true, difficulty: d, armor: noArmor });
    }
    return s.health;
  };
  assert.equal(starve('easy'), 10);
  assert.equal(starve('normal'), 1);
  assert.equal(starve('hard'), 0);
  // Peaceful refills food and heals over time.
  const p = newVitals();
  p.health = 5;
  p.food = 3;
  for (let i = 0; i < 400; i++) tickVitals(p, calm('peaceful'));
  assert.equal(p.food, 20);
  assert.equal(p.health, 15);
});

test('vitals: air, drowning, suffocation, void; experience levels; save round trip', () => {
  const v = newVitals();
  const water = { eyesInFluid: true, eyesInSolid: false, inVoid: false, difficulty: 'normal' as Difficulty };
  let drowned = 0;
  for (let i = 0; i < SURVIVAL.maxAir + 100; i++) {
    const hz = tickVitals(v, water);
    if (hz?.source === 'drown') drowned++;
  }
  assert.equal(v.air, 0);
  assert.equal(drowned, 6, 'one hit per second once out of air (from the tick it runs out)');
  tickVitals(v, calm());
  assert.equal(v.air, SURVIVAL.airRecovery, 'air comes back out of the water');
  const solid = { ...calm(), eyesInSolid: true };
  const s = newVitals();
  let hits = 0;
  for (let i = 0; i < 40; i++) if (tickVitals(s, solid)?.source === 'suffocate') hits++;
  assert.equal(hits, 4);
  const vo = newVitals();
  let voidHit = null;
  for (let i = 0; i < 10; i++) voidHit = tickVitals(vo, { ...calm(), inVoid: true }) ?? voidHit;
  assert.equal(voidHit?.source, 'void');

  assert.deepEqual(levelOf(0), { level: 0, progress: 0 });
  assert.equal(levelOf(xpForLevel(0)).level, 1);
  assert.equal(levelOf(xpForLevel(0) + xpForLevel(1) + xpForLevel(2)).level, 3);
  assert.ok(Math.abs(levelOf(5).progress - 0.5) < 1e-9);

  const saved = newVitals();
  saved.health = 7.5;
  saved.food = 9;
  saved.saturation = 3;
  saved.air = 120;
  const back = sanitizeVitals(JSON.parse(JSON.stringify(serializeVitals(saved))));
  assert.equal(back.health, 7.5);
  assert.equal(back.food, 9);
  assert.equal(back.saturation, 3);
  assert.equal(back.air, 120);
  // Impossible values are clamped; garbage falls back to fresh vitals.
  assert.equal(sanitizeVitals({ health: 999, food: -4, saturation: 50, air: 1e9 }).health, 20);
  assert.equal(sanitizeVitals({ health: 999, food: -4 }).food, 0);
  assert.equal(sanitizeVitals({ food: 5, saturation: 50 }).saturation, 5);
  assert.deepEqual(sanitizeVitals('nope'), newVitals());
});
