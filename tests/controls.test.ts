/** Controllers, menus without a pointer, command suggestions and colour help. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { COLOR_VISION, correction } from '../src/client/colorVision.ts';
import { complete, usageOf } from '../src/client/completions.ts';
import { stick } from '../src/client/gamepad.ts';
import { DEFAULT_BINDINGS, Input, findConflicts, rebound } from '../src/client/input.ts';
import { sanitizeSettings } from '../src/client/settings.ts';
import { nearest } from '../src/client/ui/focusNav.ts';
import type { ServerMessage } from '../src/net/protocol.ts';
import { MemoryStore } from '../src/server/save/store.ts';
import { newWorld, openHarness } from './serverHarness.ts';

test('sticks: a dead zone, full at the edge, and joined with the keys', () => {
  assert.deepEqual(stick(0.1, -0.1), { x: 0, y: 0 });
  assert.ok(Math.abs(stick(0.96, 0).x - 1) < 1e-9);
  assert.ok(stick(0.5, 0).x > 0.3 && stick(0.5, 0).x < 0.5);
  const input = new Input(DEFAULT_BINDINGS);
  input.setStick(0.5, 1);
  assert.deepEqual(input.move(), { right: 0, forward: 0 }, 'not while a menu is open');
  input.enabled = true;
  assert.deepEqual(input.move(), { right: 0.5, forward: 1 });
  input.codeDown('KeyD', 0);
  input.codeDown('KeyS', 0);
  assert.deepEqual(input.move(), { right: 1, forward: 0 });
  input.codeDown('Pad0', 1);
  assert.equal(input.isDown('jump'), true);
});

test('controller buttons: no clashes, kept beside rebound keys, added to old settings', () => {
  assert.deepEqual(findConflicts(DEFAULT_BINDINGS), []);
  assert.deepEqual(rebound(['Space', 'Pad0'], 'KeyJ'), ['Pad0', 'KeyJ']);
  assert.deepEqual(rebound(['Space', 'Pad0'], 'Pad3'), ['Space', 'Pad3']);
  assert.deepEqual(sanitizeSettings({ version: 1, bindings: { jump: ['KeyJ'] } }).bindings.jump, ['KeyJ', 'Pad0']);
  assert.deepEqual(sanitizeSettings({ version: 2, bindings: { jump: ['KeyJ'] } }).bindings.jump, ['KeyJ'], 'removed on purpose since');
});

test('focus goes to what lies in that direction', () => {
  const at = (x: number, y: number, w = 10, h = 10) => ({ x, y, w, h });
  const around = [at(0, 20), at(20, 0), at(-20, 0), at(0, -20), at(30, 22)];
  assert.deepEqual((['down', 'right', 'left', 'up'] as const).map((d) => nearest(at(0, 0), around, d)), [0, 1, 2, 3]);
  assert.equal(nearest(at(0, 0), [at(40, 0)], 'down'), -1);
  assert.equal(nearest(at(0, 0, 100, 10), [at(200, 15), at(80, 20)], 'down'), 1, 'below a wide button');
});

test('commands are listed as this player may use them, and complete as typed', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store));
  const c = await h.join();
  c.send({ t: 'requestCommands' });
  await h.run(2);
  const msg = c.received.find((m) => m.t === 'commands') as Extract<ServerMessage, { t: 'commands' }>;
  const words = { item: ['iron_pickaxe', 'pickle', 'stone'], player: ['Ann'], creature: ['mossback'], block: ['stone'] };
  const lines = (text: string): string[] => complete(text, msg.list, words).choices.map((x) => x.line);
  assert.ok(!lines('/').includes('/ban '), 'no bans in a world of one’s own');
  assert.deepEqual(lines('/gam'), ['/gamemode ', '/gamerule ']);
  assert.deepEqual(lines('/seed'), ['/seed']);
  assert.deepEqual(lines('/give pick'), ['/give pickle ', '/give iron_pickaxe '], 'beginnings first');
  assert.deepEqual(lines('/gamemode creative '), ['/gamemode creative Ann']);
  assert.deepEqual(lines('/time set n'), ['/time set noon', '/time set night'].filter((l) => lines('/time set ').includes(l)), 'one letter only matches beginnings');
  assert.deepEqual(lines('hello'), []);
  assert.deepEqual(complete('/give ', msg.list, words).usage, ['/give <item> [count]']);
  assert.equal(usageOf('time', [{ name: 'op', type: 'enum', values: ['add'] }, { name: 'value', type: 'int' }]), '/time add <value>');
  await h.server.shutdown();
});

test('colour help leaves greys alone', () => {
  for (const kind of COLOR_VISION) {
    if (kind === 'off') continue;
    for (const row of correction(kind)) assert.ok(Math.abs(row.reduce((a, b) => a + b, 0) - 1) < 0.001, `${kind} ${row}`);
  }
});
