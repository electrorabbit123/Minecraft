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
  // Night: they go home and sleep in bed (watched from the middle of the village, so the
  // client hears about it).
  const bedded = villagers().filter((x) => x.villager!.bed);
  const avg = (f: (x: Creature) => number): number => bedded.reduce((a, x) => a + f(x), 0) / bedded.length;
  c.send({ t: 'command', text: `/tp ${avg((x) => x.x).toFixed(1)} ${(avg((x) => x.y) + 12).toFixed(1)} ${avg((x) => x.z).toFixed(1)}` });
  setTime(0.6);
  let sleeping = 0;
  for (let i = 0; i < 24 && sleeping < 2; i++) {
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

test('trading: offers by profession, payment filled on choosing, sold out after its uses, levels up, restocks at work', async () => {
  const store = new MemoryStore();
  const h = await openHarness(store, await newWorld(store, 'village-trade', 'S', 'survive'));
  const c = await h.join();
  await h.run(20);
  h.server.meta.rules.creatureSpawning = false;
  c.send({ t: 'command', text: '/kill creatures' });
  await h.run(2);
  const p = me(h);
  c.send({ t: 'command', text: `/structure place village ${Math.floor(p.x)} ${Math.floor(p.y)} ${Math.floor(p.z) + 30}` });
  await h.run(3);
  const farmer = [...h.server.creatures.all.values()].find((x) => x.villager?.profession === 'farmer') ?? [...h.server.creatures.all.values()].find((x) => x.villager && x.villager.profession !== 'none');
  assert.ok(farmer, 'a villager with a trade');
  const v = farmer!.villager!;
  // Walk up to it (and keep it still for the test).
  h.server.meta.dayTime = Math.floor(h.server.dimension.dayLength * 0.05);
  c.send({ t: 'command', text: `/tp ${farmer!.x.toFixed(2)} ${farmer!.y.toFixed(2)} ${farmer!.z.toFixed(2)}` });
  await h.run(1);
  c.send({ t: 'interact', id: farmer!.id });
  await h.run(2);
  const win = [...c.received].reverse().find((m) => m.t === 'window');
  assert.ok(win && win.t === 'window' && win.kind === 'trade' && win.trade, 'a trade window opened');
  const view = (win as { trade: { offers: { buy: { item: string; count: number }; buy2?: unknown; sell: { item: string; count: number }; maxUses: number }[]; level: number } }).trade;
  assert.ok(view.offers.length >= 1 && view.level === 1, 'with novice offers');
  // Pick an offer that does not need a second item, and give the player plenty of its price.
  const index = view.offers.findIndex((o) => !o.buy2);
  const offer = view.offers[index]!;
  const inv = h.server.players.find((q) => q.id === me(h).id)!.items.inventory;
  for (let i = 0; i < 6; i++) inv.slots[9 + i] = { item: offer.buy.item, count: Math.min(64, offer.buy.count * 4) };
  inv.markChanged();
  const windowId = (win as { window: number }).window;
  c.send({ t: 'tradeSelect', window: windowId, index });
  await h.run(2);
  const filled = [...c.received].reverse().find((m) => m.t === 'window');
  assert.equal((filled as { slots: ({ item: string } | null)[] }).slots[0]?.item, offer.buy.item, 'choosing the offer moved its price into the payment slot');
  assert.equal((filled as { slots: ({ item: string } | null)[] }).slots[2]?.item, offer.sell.item, 'and the result is shown');
  const before = c.count(offer.sell.item);
  c.send({ t: 'windowOp', window: windowId, op: 'shift', slot: 2, button: 0, hotbar: 0, all: false });
  await h.run(2);
  const traded = v.offers[index]!.uses;
  assert.ok(traded >= 1, `the trade was made (${traded} times)`);
  assert.equal(c.count(offer.sell.item) - before, traded * offer.sell.count, 'the goods arrived');
  assert.ok(v.xp > 0, 'the villager learned from it');
  // Use it up: sold out.
  v.offers[index]!.uses = offer.maxUses;
  c.send({ t: 'tradeSelect', window: windowId, index });
  await h.run(2);
  const sold = [...c.received].reverse().find((m) => m.t === 'window') as { slots: (unknown | null)[]; trade: { offers: { uses: number; maxUses: number }[] } };
  assert.equal(sold.slots[2], null, 'a sold-out offer gives nothing');
  // Level up with experience: a new offer appears.
  // (Shift-taking may already have traded enough to level up, so start from wherever it is.)
  const offersBefore = v.offers.length;
  const levelBefore = v.level;
  v.xp = h.server.trading.nextLevelXp(v)!;
  h.server.trading.traded(v, index, 0, { float: () => 0.5 } as never);
  assert.equal(v.level, levelBefore + 1, 'reached the next level');
  assert.ok(v.offers.length > offersBefore, 'with new offers');
  // A new working day restocks.
  c.send({ t: 'closeWindow', window: windowId });
  h.server.meta.dayTime += h.server.dimension.dayLength;
  for (let i = 0; i < 40 && v.offers[index]!.uses !== 0; i++) await h.run(50);
  assert.equal(v.offers[index]!.uses, 0, 'restocked after working');
  await h.server.shutdown();
});
