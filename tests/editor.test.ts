/** The building tools: selecting, filling, copying, undo, and structures saved in a world. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ServerMessage } from '../src/net/protocol.ts';
import { MemoryStore } from '../src/server/save/store.ts';
import { content } from './helpers.ts';
import { newWorld, openHarness } from './serverHarness.ts';

const setup = async (store = new MemoryStore(), id?: string) => {
  const h = await openHarness(store, (id ??= await newWorld(store, 'edit', 'Edit')));
  const c = await h.join();
  await h.run(3);
  const p = h.server.allPlayers[0]!;
  const { blocks } = content();
  const run = async (text: string): Promise<string> => {
    const before = c.notices.length;
    c.send({ t: 'command', text });
    // Saving answers once the disk has.
    await h.until(() => c.notices.length > before, `an answer to ${text}`, 100);
    await h.run(1);
    return c.notices[before]!.key;
  };
  const at = (x: number, y: number, z: number): string => blocks.stateToString(h.server.world.getState(x, y, z));
  // A clear platform well above the ground.
  const o = { x: Math.floor(p.x), y: 100, z: Math.floor(p.z) };
  await run(`/fill ${o.x - 8} 99 ${o.z - 8} ${o.x + 12} 99 ${o.z + 8} stone`);
  await run(`/tp ${o.x + 0.5} 100 ${o.z + 0.5}`);
  const select = async (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): Promise<void> => {
    await run(`/edit pos1 ${o.x + x0} ${o.y + y0} ${o.z + z0}`);
    await run(`/edit pos2 ${o.x + x1} ${o.y + y1} ${o.z + z1}`);
  };
  return { h, c, p, run, at, o, id, store, select, rel: (x: number, y: number, z: number) => at(o.x + x, o.y + y, o.z + z) };
};

test('select, set, walls, replace, and take it all back', async () => {
  const { h, c, run, rel, select } = await setup();
  assert.equal(await run('/edit set dirt'), 'command.edit.no_selection');
  await select(4, 2, 2, 2, 0, 0);
  const outline = c.received.filter((m) => m.t === 'outline').at(-1) as Extract<ServerMessage, { t: 'outline' }>;
  assert.equal(outline.selection, true);
  assert.deepEqual([outline.box[3]! - outline.box[0]!, outline.box[4]! - outline.box[1]!, outline.box[5]! - outline.box[2]!], [3, 3, 3]);
  assert.equal(await run('/edit set dirt'), 'command.fill.done');
  assert.equal(rel(3, 1, 1), 'lw:dirt');
  await run('/edit walls glass');
  assert.deepEqual([rel(3, 1, 1), rel(2, 1, 1)], ['lw:dirt', 'lw:glass']);
  assert.equal(await run('/edit replace dirt nonsense'), 'command.fill.unknown');
  assert.equal(rel(3, 1, 1), 'lw:dirt', 'an unknown block changes nothing');
  await run('/edit replace dirt gold_ore');
  assert.equal(rel(3, 1, 1), 'lw:gold_ore');
  await run('/edit undo');
  await run('/edit undo');
  assert.deepEqual([rel(3, 1, 1), rel(2, 1, 1)], ['lw:dirt', 'lw:dirt']);
  await run('/edit redo');
  assert.equal(rel(2, 1, 1), 'lw:glass');
  await run('/edit undo');
  await run('/edit undo');
  assert.equal(rel(3, 1, 1), 'lw:air');
  assert.equal(await run('/edit clear'), 'command.edit.cleared');
  assert.equal(await run('/edit copy'), 'command.edit.no_selection');
  await run('/edit pos1 0 0 0');
  await run('/edit pos2 200 100 200');
  assert.equal(await run('/edit set dirt'), 'command.fill.too_big');
  await h.server.shutdown();
});

test('undo brings back chests with their contents, doors and signs, and spills nothing', async () => {
  const { h, run, rel, o, select } = await setup();
  const { blocks } = content();
  const S = h.server;
  S.setBlock(o.x + 2, 100, o.z, blocks.parseState('lw:chest[facing=north]'));
  const chest = S.blockEntities.ensureFor(o.x + 2, 100, o.z)!;
  chest.container.slots[3] = { item: 'lw:gold_ingot', count: 9 };
  S.setBlock(o.x + 3, 100, o.z, blocks.parseState('lw:alder_door[facing=north,half=lower]'));
  S.setBlock(o.x + 3, 101, o.z, blocks.parseState('lw:alder_door[facing=north,half=upper]'));
  await h.run(3);
  const door = [rel(3, 0, 0), rel(3, 1, 0)];
  assert.ok(door[0]!.includes('lower') && door[1]!.includes('upper'));
  await run(`/fill ${o.x + 2} 100 ${o.z} ${o.x + 3} 101 ${o.z} stone`);
  assert.equal(rel(2, 0, 0), 'lw:stone');
  assert.equal(S.itemEntities.all.size, 0, 'nothing lies on the ground');
  await run('/edit undo');
  assert.deepEqual([rel(3, 0, 0), rel(3, 1, 0)], door);
  assert.deepEqual(S.blockEntities.get(o.x + 2, 100, o.z)!.container.slots[3], { item: 'lw:gold_ingot', count: 9 });
  await h.run(10);
  assert.deepEqual([rel(3, 0, 0), rel(3, 1, 0)], door, 'and they stay');
  // Copies take the contents along, turned a quarter.
  await select(2, 0, 0, 3, 1, 0);
  assert.equal(await run('/edit copy'), 'command.edit.copied');
  await run('/edit rotate');
  await run('/edit paste');
  assert.ok(rel(0, 0, 2).startsWith('lw:chest') && rel(0, 0, 2).includes('facing=east'), rel(0, 0, 2));
  assert.deepEqual(S.blockEntities.get(o.x, 100, o.z + 2)!.container.slots[3], { item: 'lw:gold_ingot', count: 9 });
  assert.ok(rel(0, 1, 3).includes('upper'));
  await run('/edit undo');
  assert.equal(rel(0, 0, 2), 'lw:air');
  assert.equal(S.itemEntities.all.size, 0);
  await h.server.shutdown();
});

test('a saved structure can be built again, also after a restart, and undone', async () => {
  const first = await setup();
  await first.select(2, 0, 0, 4, 1, 1);
  await first.run('/edit set stone_bricks');
  await first.run(`/fill ${first.o.x + 3} 101 ${first.o.z} ${first.o.x + 3} 101 ${first.o.z} alder_stairs[facing=east]`);
  assert.equal(await first.run('/structure save ruin'), 'command.structure.bad_name', 'the game’s own keep their names');
  assert.equal(await first.run('/structure save My.Hut'), 'command.structure.bad_name');
  assert.equal(await first.run('/structure save hut'), 'command.structure.saved');
  await first.h.server.shutdown();

  const { h, run, at, o, p } = await setup(first.store, first.id);
  p.yaw = Math.PI;
  assert.equal(await run(`/structure place hut ${o.x + 8} 105 ${o.z + 4}`), 'command.structure.placed');
  let bricks = 0;
  let stairs = '';
  for (let x = 4; x <= 12; x++) for (let z = 0; z <= 8; z++) for (let y = 105; y <= 106; y++) {
    const s = at(o.x + x, y, o.z + z);
    if (s === 'lw:stone_bricks') bricks++;
    if (s.startsWith('lw:alder_stairs')) stairs = s;
  }
  assert.equal(bricks, 11);
  assert.ok(stairs.includes('facing='), stairs);
  await run('/edit undo');
  assert.equal(at(o.x + 8, 105, o.z + 4), 'lw:air');
  assert.equal(await run('/structure delete hut'), 'command.structure.deleted');
  assert.equal(await run('/structure place hut'), 'command.structure.unknown');
  await h.server.shutdown();
});
