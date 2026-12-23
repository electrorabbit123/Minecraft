/** Sounds, captions, background sounds and generated music. */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import en from '../data/lang/en.json' with { type: 'json' };
import { ambienceFor } from '../src/client/ambience.ts';
import { captionKey } from '../src/client/captions.ts';
import { MOODS, compose, urgent } from '../src/client/music.ts';
import { SOUND_NAMES, hasVoice } from '../src/client/sounds.ts';
import { content } from './helpers.ts';

test('every block, creature and server event has its sound, and every sound its caption', () => {
  const c = content();
  const materials = new Set([...c.blocks.defs.values()].map((d) => d.sound));
  materials.delete('none');
  for (const m of materials) for (const touch of ['step', 'dig', 'break', 'place']) assert.ok(SOUND_NAMES.includes(`${touch}_${m}`), `${touch}_${m}`);
  for (const d of c.creatures.defs.values()) if (d.category !== 'vehicle' && !d.stationary && !d.boss && d.id !== 'lw:player') assert.ok(hasVoice(d.id), `${d.id} has a voice`);
  // Names the server sends, straight from its source.
  for (const f of readdirSync('src/server').filter((n) => n.endsWith('.ts'))) {
    for (const m of readFileSync(`src/server/${f}`, 'utf8').matchAll(/(?:playSound|hooks\.sound\??\.?)\('(\w+)'/g)) assert.ok(SOUND_NAMES.includes(m[1]!), `${m[1]} from ${f}`);
  }
  const text = en as Record<string, string>;
  for (const name of SOUND_NAMES) {
    const k = captionKey(name);
    if (!k) continue;
    assert.ok(text[k.key], `caption for ${name}`);
    if (k.creature) assert.ok(text[k.creature], k.creature);
  }
});

test('background sounds follow the place, the hour and the weather', () => {
  const at = { dimension: 'lw:overworld', sky: 15, day: 0.25, rain: 0, y: 70, submerged: false, boss: false };
  assert.deepEqual([ambienceFor(at).mood, ambienceFor(at).now], ['day', ['bird']]);
  assert.deepEqual([ambienceFor({ ...at, day: 0.75 }).mood, ambienceFor({ ...at, day: 0.75 }).now], ['night', ['cricket']]);
  assert.equal(ambienceFor({ ...at, sky: 0 }).mood, 'cave');
  assert.equal(ambienceFor({ ...at, sky: 0, rain: 1 }).loops.rain, 0, 'no rain deep in a cave');
  assert.equal(ambienceFor({ ...at, rain: 1 }).loops.rain, 1);
  assert.deepEqual(ambienceFor({ ...at, submerged: true }).loops, { water: 1 });
  assert.equal(ambienceFor({ ...at, dimension: 'lw:stillvoid', boss: true }).mood, 'boss');
  assert.equal(urgent('day', 'night'), false);
  assert.equal(urgent('stillvoid', 'boss'), true);
});

test('composed music: every mood gives a whole, playable piece', () => {
  let seed = 7;
  const rnd = (): number => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (const mood of MOODS) {
    const notes = compose(mood, rnd);
    assert.ok(notes.some((n) => n.voice === 'bell') && notes.some((n) => n.voice === 'pad'), mood);
    for (const [i, n] of notes.entries()) {
      assert.ok(n.midi >= 21 && n.midi <= 100 && n.dur > 0 && n.gain > 0 && n.gain < 0.2, `${mood} ${JSON.stringify(n)}`);
      assert.ok(i === 0 || n.at >= notes[i - 1]!.at, 'in order');
    }
    const length = Math.max(...notes.map((n) => n.at + n.dur));
    assert.ok(length > 20 && length < 100, `${mood} lasts ${length}`);
    assert.notDeepEqual(compose(mood, rnd), notes, 'different every time');
  }
});
