/** Everything in the game can be reached by playing it (see tools/report.ts). */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyse } from '../tools/report.ts';

test('every item can be obtained, every block and creature turns up, and everything has a use', () => {
  const { sources, ...gaps } = analyse();
  assert.deepEqual(gaps, { unobtainable: [], unreachableBlocks: [], neverSpawn: [], useless: [] });
  assert.ok(sources.get('lw:iron_ingot')!.has('smelting'));
});
