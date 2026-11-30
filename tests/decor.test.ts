import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BANNER_PATTERNS, craftBanner, sanitizeBanner, sanitizeBook, sanitizeSignLines } from '../src/items/decor.ts';
import { validateClientMessage } from '../src/net/protocol.ts';
import { MemoryStore } from '../src/server/save/store.ts';
import { content } from './helpers.ts';
import { newWorld, openHarness } from './serverHarness.ts';

test('decor: sign, book and banner data is cleaned and bounded', () => {
  assert.deepEqual(sanitizeSignLines(['Hello', 'a\u0000b\nc', 'x'.repeat(40)]), ['Hello', 'ab c', 'x'.repeat(18), '']);
  const book = sanitizeBook({ pages: Array.from({ length: 80 }, () => 'p'.repeat(500)), title: '  My\u0007 Story ', author: 'Ann' })!;
  assert.equal(book.pages.length, 50);
  assert.equal(book.pages[0]!.length, 320);
  assert.equal(book.title, 'My Story');
  assert.deepEqual(sanitizeBanner({ base: 'mauve', layers: [{ pattern: 'cross', color: 'red' }, { pattern: 'nope', color: 'red' }] }), { base: 'white', layers: [{ pattern: 'cross', color: 'red' }] });
  // Protocol rejects oversized input outright and cleans the rest.
  assert.equal(validateClientMessage({ t: 'signText', x: 0, y: 0, z: 0, lines: ['a', 'b', 'c', 'd', 'e'] }), null);
  assert.deepEqual(validateClientMessage({ t: 'signText', x: 1, y: 2, z: 3, lines: ['hi'] }), { t: 'signText', x: 1, y: 2, z: 3, lines: ['hi', '', '', ''] });
});

test('decor: banner crafting sets a base colour and adds pattern layers by dye position', () => {
  const dye = (i: string): string | null => /^lw:(\w+)_dye$/.exec(i)?.[1] ?? null;
  const B = 'lw:banner', R = 'lw:red_dye', K = 'lw:black_dye';
  assert.deepEqual(craftBanner([B, R, null, null], null, dye), { base: 'red', layers: [] }, 'a dye on a plain banner colours it');
  const stripe = craftBanner([K, K, K, null, B, null, null, null, null], { base: 'red', layers: [] }, dye);
  assert.deepEqual(stripe, { base: 'red', layers: [{ pattern: 'stripe_top', color: 'black' }] });
  const cross = craftBanner([R, null, R, null, R, null, R, B, R], stripe, dye);
  assert.equal(cross?.layers.at(-1)?.pattern, 'cross');
  assert.equal(craftBanner([R, K, null, null, B, null, null, null, null], null, dye), null, 'mixed colours do nothing');
  // Every pattern mask is reachable and distinct.
  const masks = Object.values(BANNER_PATTERNS).map((p) => p.mask.join(','));
  assert.equal(new Set(masks).size, masks.length);
  // And crafting through the real recipe book keeps the design on the result.
  const { recipes } = content();
  const grid = [{ item: B, count: 1, data: { banner: { base: 'blue', layers: [] } } }, { item: 'lw:yellow_dye', count: 1 }, null, null, null, null, null, null, null].map((s) => s as never);
  const m = recipes.matchGrid((i) => grid[i] ?? null, 3);
  assert.equal(m?.result.item, 'lw:banner');
  assert.ok(m?.result.data?.banner, 'the result carries its design');
});

test('decor in the game: signs are written and seen by others, banners keep their design, books are written and signed', async () => {
  const store = new MemoryStore();
  const id = await newWorld(store, 'decor', 'S', 'survive');
  let h = await openHarness(store, id);
  const c = await h.join();
  await h.run(20);
  h.server.meta.rules.creatureSpawning = false;
  const { blocks } = content();
  const p = h.server.players.find((q) => q.phase === 'playing')!;
  const x = Math.floor(p.x) + 2, z = Math.floor(p.z);
  const y = h.server.world.getHeight(x, z) + 1;
  for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
    h.server.setBlock(x + dx, y - 1, z + dz, blocks.stateOf('lw:stone'));
    for (let dy = 0; dy < 4; dy++) h.server.setBlock(x + dx, y + dy, z + dz, blocks.airState);
  }
  c.send({ t: 'command', text: `/tp ${x - 1.5} ${y} ${z + 0.5}` });
  c.send({ t: 'command', text: '/give alder_sign' });
  await h.run(5);
  c.send({ t: 'select', slot: c.inventory.findIndex((s) => s?.item === 'lw:alder_sign') });
  await h.run(1);
  c.send({ t: 'place', x, y: y - 1, z, face: 1, hitY: 1, block: 'lw:alder_sign' });
  await h.run(2);
  assert.match(blocks.stateToString(h.server.world.getState(x, y, z)), /^lw:alder_sign\[mount=/);
  const edit = c.received.find((m) => m.t === 'editSign');
  assert.ok(edit, 'placing a sign opens the editor');
  c.send({ t: 'signText', x, y, z, lines: ['Welcome', 'to the', 'workshop', ''] });
  await h.run(2);
  const decor = [...c.received].reverse().find((m) => m.t === 'decor' && m.x === x);
  assert.deepEqual(decor && decor.t === 'decor' ? decor.lines : null, ['Welcome', 'to the', 'workshop', '']);

  // A dye on the sign colours its writing (and is used up).
  p.items.inventory.slots[3] = { item: 'lw:blue_dye', count: 2 };
  p.items.inventory.markChanged();
  c.send({ t: 'select', slot: 3 });
  await h.run(1);
  c.send({ t: 'use', x, y, z });
  await h.run(2);
  const coloured = [...c.received].reverse().find((m) => m.t === 'decor' && m.x === x && m.z === z);
  assert.equal(coloured && coloured.t === 'decor' ? coloured.color : '', 'blue', 'the sign text turned blue');
  assert.equal(p.items.inventory.slots[3]?.count, 1);

  // A banner placed from a designed item keeps its design, and drops with it when broken.
  const design = { base: 'blue', layers: [{ pattern: 'stripe_top', color: 'yellow' }] };
  p.items.inventory.slots[1] = { item: 'lw:banner', count: 1, data: { banner: design } };
  p.items.inventory.markChanged();
  c.send({ t: 'select', slot: 1 });
  await h.run(2);
  c.send({ t: 'place', x: x + 1, y: y - 1, z, face: 1, hitY: 1, block: 'lw:banner' });
  await h.run(2);
  const banner = h.server.blockEntities.get(x + 1, y, z);
  assert.ok(banner?.type === 'banner' && banner.design.layers[0]?.color === 'yellow', 'the placed banner has the design');
  assert.ok(c.received.some((m) => m.t === 'decor' && m.banner?.base === 'blue'), 'clients are told');

  // Books: write, then sign with a title (the player becomes the author).
  p.items.inventory.slots[2] = { item: 'lw:notebook', count: 1 };
  p.items.inventory.markChanged();
  c.send({ t: 'select', slot: 2 });
  await h.run(1);
  c.send({ t: 'book', pages: ['Day one: built a sign.', 'Day two: a banner.'] });
  await h.run(1);
  assert.deepEqual(p.items.held()?.data?.book?.pages, ['Day one: built a sign.', 'Day two: a banner.']);
  c.send({ t: 'book', pages: ['Day one: built a sign.', 'Day two: a banner.'], title: 'Diary' });
  await h.run(1);
  assert.equal(p.items.held()?.item, 'lw:signed_book');
  assert.equal(p.items.held()?.data?.book?.title, 'Diary');
  assert.equal(p.items.held()?.data?.book?.author, p.name);
  c.send({ t: 'book', pages: ['tampered'] });
  await h.run(1);
  assert.equal(p.items.held()?.data?.book?.pages[0], 'Day one: built a sign.', 'a signed book cannot be rewritten');

  // Saved: the sign text and banner come back after a restart.
  await h.server.shutdown();
  h = await openHarness(store, id);
  const c2 = await h.join();
  await h.run(20);
  assert.ok(c2.received.some((m) => m.t === 'decor' && m.lines?.[0] === 'Welcome' && m.color === 'blue'), 'the sign text and colour were saved');
  assert.ok(c2.received.some((m) => m.t === 'decor' && m.banner?.layers[0]?.pattern === 'stripe_top'), 'the banner was saved');
  h.server.setBlock(x + 1, y, z, content().blocks.airState);
  await h.run(2);
  const dropped = [...h.server.itemEntities.all.values()].find((e) => e.stack.item === 'lw:banner');
  assert.equal(dropped?.stack.data?.banner?.base, 'blue', 'a broken banner drops with its design');
  await h.server.shutdown();
});
