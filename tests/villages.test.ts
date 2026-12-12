import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGenerator } from '../src/content/content.ts';
import { parseSeed } from '../src/core/rng.ts';
import { MemoryStore } from '../src/server/save/store.ts';
import type { Creature } from '../src/server/creatureSystem.ts';
import { content } from './helpers.ts';
import { newWorld, openHarness, type Harness } from './serverHarness.ts';

test('villages: planned around a plaza with houses facing roads; generated with beds, workstations and villagers', () => {
  const g = createGenerator(content(), 'lw:overworld', parseSeed('village-a'));
  const v = g.structures!.locate('villages', 0, 0, 10);
  assert.ok(v, 'a village exists');
  assert.equal(v!.pieces[0]!.template.id, 'plaza');
  const houses = v!.pieces.filter((p) => p.template.id.startsWith('house_'));
  assert.ok(houses.length >= 2, `has houses (${houses.length})`);
  assert.ok(v!.paths.length > 30, 'and roads');
  // Generate every chunk of the village: the blocks and villagers are there.
  const { blocks } = content();
  let beds = 0, stations = 0, bells = 0, villagers = 0;
  for (let cz = Math.floor(v!.z0 / 16); cz <= Math.floor(v!.z1 / 16); cz++) {
    for (let cx = Math.floor(v!.x0 / 16); cx <= Math.floor(v!.x1 / 16); cx++) {
      const chunk = g.generateChunk(cx, cz);
      villagers += chunk.savedEntities.filter((e) => e.data.kind === 'lw:villager').length;
      for (let y = v!.y - 8; y < v!.y + 16; y++) for (let lz = 0; lz < 16; lz++) for (let lx = 0; lx < 16; lx++) {
        const s = chunk.getState(lx, y, lz);
        const d = blocks.defOf(s);
        if (d.modelType === 'bed' && blocks.getProperty(s, 'part') === 'head') beds++;
        if (d.tags.has('workstation')) stations++;
        if (d.tags.has('bell')) bells++;
      }
    }
  }
  assert.equal(bells, 1, 'one bell, in the plaza');
  assert.equal(beds, houses.length, 'a bed in every house');
  assert.ok(stations >= houses.length, 'a workstation in every house');
  assert.equal(villagers, houses.length + 1, 'a villager per house, plus one at the plaza');
});

const me = (h: Harness) => h.server.players.find((p) => p.phase === 'playing')!;

test('villagers: work at their station by day, gather at the bell, sleep in bed at night; the jobless take a free station', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'village-life', 'S', 'build'));
  const c = await h.join();
  await h.run(20);
  h.server.meta.rules.creatureSpawning = false;
  c.send({ t: 'command', text: '/kill creatures' });
  await h.run(2);
  const p = me(h);
  c.send({ t: 'command', text: `/structure place village ${Math.floor(p.x)} ${Math.floor(p.y)} ${Math.floor(p.z) + 30}` });
  await h.run(3);
  const built = c.notices.find((n) => n.key === 'command.structure.village');
  assert.ok(built, `a village was built (${c.notices.map((n) => n.key).join(', ')})`);
  const villagers = (): Creature[] => [...h.server.creatures.all.values()].filter((x) => x.villager);
  assert.ok(villagers().length >= 3, `villagers moved in (${villagers().length})`);
  const len = h.server.dimension.dayLength;
  const setTime = (f: number): void => {
    h.server.meta.dayTime = Math.floor(len * f);
  };
  // Morning: each employed villager finds its workstation and goes to stand by it.
  setTime(0.05);
  await h.run(400);
  const workers = villagers().filter((x) => x.villager!.profession !== 'none' && x.villager!.workstation);
  assert.ok(workers.length >= 2, `villagers found their workstations (${workers.length})`);
  const atWork = workers.filter((x) => Math.hypot(x.x - x.villager!.workstation![0] - 0.5, x.z - x.villager!.workstation![2] - 0.5) < 2.5);
  assert.ok(atWork.length >= workers.length - 1, `and walked to them (${atWork.length}/${workers.length})`);
  // The plaza villager had no trade: a spare workstation near it gives it one.
  const jobless = villagers().find((x) => x.villager!.profession === 'none');
  if (jobless) {
    const [hx, hy, hz] = jobless.villager!.home;
    h.server.setBlock(hx + 2, hy, hz, content().blocks.stateOf('lw:fletching_bench'));
    jobless.villager!.lookAt = 0;
    await h.run(5);
    assert.equal(jobless.villager!.profession, 'fletcher', 'took up the free workstation');
  }
  // Afternoon: they gather around the bell.
  setTime(0.36);
  await h.run(400);
  const withBell = villagers().filter((x) => x.villager!.bell);
  assert.ok(withBell.length >= 1, 'villagers know where the bell is');
  // Night: they go home and sleep in bed.
  setTime(0.6);
  let sleeping = 0;
  for (let i = 0; i < 12 && sleeping < 2; i++) {
    await h.run(100);
    sleeping = villagers().filter((x) => x.villager!.sleeping).length;
  }
  assert.ok(sleeping >= 2, `villagers asleep at night (${sleeping})`);
  const sleeper = villagers().find((x) => x.villager!.sleeping)!;
  assert.ok(Math.hypot(sleeper.x - sleeper.villager!.bed![0] - 0.5, sleeper.z - sleeper.villager!.bed![2] - 0.5) < 0.2, 'in their beds');
  assert.ok(c.received.some((m) => m.t === 'creatureEvent' && m.event === 'sleep'), 'clients are told (to lay them down)');
  // Morning again: they wake.
  setTime(0.02);
  await h.run(40);
  assert.equal(villagers().filter((x) => x.villager!.sleeping).length, 0, 'everyone up at dawn');
  // Saved and restored with their profession and home.
  const prof = workers[0]!.villager!.profession;
  const home = workers[0]!.villager!.home;
  await h.server.shutdown();
  const h2 = await openHarness(store, (await h2Id(store)));
  await h2.join();
  await h2.run(30);
  const back = [...h2.server.creatures.all.values()].find((x) => x.villager && x.villager.home.join() === home.join());
  assert.equal(back?.villager?.profession, prof, 'profession kept after a restart');
  await h2.server.shutdown();
});

const h2Id = async (store: MemoryStore): Promise<string> => {
  const { listWorlds } = await import('../src/server/save/worldStorage.ts');
  const worlds = await listWorlds(store);
  return worlds[0]!.id;
};
