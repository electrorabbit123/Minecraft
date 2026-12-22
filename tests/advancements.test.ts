import assert from 'node:assert/strict';
import { test } from 'node:test';
import en from '../data/lang/en.json' with { type: 'json' };
import { MemoryStore } from '../src/server/save/store.ts';
import { advancementProgress, nextTutorial, validateAdvancements } from '../src/survival/advancements.ts';
import { content } from './helpers.ts';
import { newWorld, openHarness } from './serverHarness.ts';

test('advancements: progress from statistics, tutorial order, validation, every text present', () => {
  const defs = content().advancements;
  const by = (id: string) => defs.find((d) => d.id === id)!;
  assert.equal(advancementProgress(by('wood'), { 'mined:lw:fir_log': 3 }), 1, 'any listed statistic counts');
  assert.equal(advancementProgress(by('hunter'), { creatures_killed: 25 }), 0.5);
  assert.equal(nextTutorial(defs, {})?.id, 'wood');
  assert.equal(nextTutorial(defs, { 'mined:lw:alder_log': 1 })?.id, 'workbench');
  const all = Object.fromEntries(defs.flatMap((d) => d.stats.map((k) => [k, 1e9])));
  assert.equal(nextTutorial(defs, all), null);
  const text = en as Record<string, string>;
  for (const d of defs) assert.ok(text[`advancement.${d.id}`] && text[`advancement.${d.id}.hint`], `texts for ${d.id}`);
  assert.equal(validateAdvancements([{ id: 'x', icon: 'lw:nope', stats: ['nonsense'], count: 0 }], () => false).length, 3);
});

test('every mined or crafted goal names something that exists', () => {
  const c = content();
  for (const d of c.advancements) {
    for (const k of d.stats) {
      const [kind, ...rest] = k.split(':');
      const id = rest.join(':');
      if (kind === 'mined') assert.ok(c.blocks.defs.has(id), k);
      if (kind === 'crafted') assert.ok(c.recipes.all.some((r) => r.result.item === id && r.type !== 'processing'), k);
      if (kind === 'entered') assert.ok(c.dimensions.has(id), k);
      if (kind === 'killed') assert.ok(c.creatures.defs.has(id), k);
    }
  }
});

test('an advancement is announced once, and not again after a restart', async () => {
  const store = new MemoryStore();
  const id = await newWorld(store);
  let h = await openHarness(store, id);
  let c = await h.join();
  await h.run(25);
  c.send({ t: 'command', text: '/dimension stillvoid' });
  await h.until(() => c.notices.some((n) => n.key === 'advancements.notice'), 'the notice');
  await h.run(45);
  const earned = c.notices.filter((n) => n.key === 'advancements.notice');
  assert.deepEqual(earned.map((n) => n.params?.name), ['@advancement.stillvoid']);
  assert.equal((await h.server.shutdown()).ok, true);
  h = await openHarness(store, id);
  c = await h.join();
  await h.run(45);
  assert.equal(c.notices.filter((n) => n.key === 'advancements.notice').length, 0);
  await h.server.shutdown();
});
