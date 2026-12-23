/**
 * Long play, sped up: several players wander, dig, build and change dimension while the world
 * saves itself, and it is closed and reopened along the way. Fails if a system logs an error, if
 * ticks get slow, or if memory keeps growing.
 *
 *   npm run soak -- --minutes 20      (minutes of game time; default 20)
 */
import { logHub } from '../src/core/log.ts';
import { Random } from '../src/core/rng.ts';
import { MemoryStore } from '../src/server/save/store.ts';
import { newWorld, openHarness, type TestClient } from '../tests/serverHarness.ts';

const flag = process.argv.indexOf('--minutes');
const minutes = flag > 0 ? Number(process.argv[flag + 1]) : 20;
const ROUNDS = 5;
const rng = new Random(1);
const errors: string[] = [];
logHub.addSink((r) => {
  if (r.level === 'error') errors.push(`${r.message} ${JSON.stringify(r.fields ?? {})}`);
});
const heap = (): number => {
  (globalThis as { gc?: () => void }).gc?.();
  return process.memoryUsage().heapUsed / 1048576;
};

const store = new MemoryStore();
const id = await newWorld(store, 'soak', 'Soak', 'build');
const sizes: number[] = [];
let slowest = 0;
for (let round = 0; round < ROUNDS; round++) {
  const h = await openHarness(store, id, { autosaveIntervalTicks: 1200 });
  const clients: TestClient[] = [];
  for (const name of ['Ann', 'Bob', 'Cid']) clients.push(await h.join(name, 3));
  const ticks = Math.round((minutes * 1200) / ROUNDS);
  const heading = clients.map(() => rng.float() * 6.28);
  let spent = 0;
  for (let t = 0; t < ticks; t++) {
    h.server.allPlayers.forEach((p, i) => {
      const c = clients[i]!;
      // The clients keep everything they were ever sent; that is the harness's memory, not the game's.
      c.received.length = 0;
      if (p.phase !== 'playing') return;
      if (rng.int(100) === 0) heading[i] = rng.float() * 6.28;
      const x = p.x + Math.sin(heading[i]!) * 0.4, z = p.z - Math.cos(heading[i]!) * 0.4;
      c.send({ t: 'move', seq: ++c.seq, x, y: Math.max(p.y, h.server.runtimeOf(p).world.getHeight(Math.floor(x), Math.floor(z)) + 2), z, yaw: heading[i]!, pitch: 0, onGround: false, flags: 4 });
      if (t % 40 === 0) c.send({ t: 'break', x: Math.floor(p.x), y: Math.floor(p.y) - 2, z: Math.floor(p.z) });
      if (t === Math.floor(ticks / 2) && i === round % 3) c.send({ t: 'command', text: `/dimension ${round % 2 ? 'stillvoid' : 'cinderdeep'}` });
      if (t % 900 === 0) c.send({ t: 'command', text: `/summon ${rng.pick(['mossback', 'gloomwalker', 'dunfowl'])}` });
    });
    const start = performance.now();
    await h.run(1);
    spent += performance.now() - start;
  }
  slowest = Math.max(slowest, spent / ticks);
  const r = await h.server.shutdown();
  if (!r.ok) errors.push(`round ${round}: ${r.failed} parts were not saved`);
  sizes.push(heap());
  console.log(`round ${round + 1}/${ROUNDS}: ${(spent / ticks).toFixed(2)} ms a tick, heap ${sizes.at(-1)!.toFixed(0)} MB, saved ${(([...store.data.values()].reduce((n, v) => n + v.length, 0)) / 1048576).toFixed(1)} MB`);
}
const saved = [...store.data.values()].reduce((n, v) => n + v.length, 0) / 1048576;
if (slowest > 50) errors.push(`ticks took ${slowest.toFixed(1)} ms on average; the game needs under 50`);
if (sizes.at(-1)! - sizes[1]! > 40 + saved) errors.push(`memory grew from ${sizes[1]!.toFixed(0)} to ${sizes.at(-1)!.toFixed(0)} MB after closing the world`);
if (errors.length > 0) {
  console.error(`soak failed:\n  ${[...new Set(errors)].slice(0, 20).join('\n  ')}`);
  process.exit(1);
}
console.log(`soak passed: ${minutes} minutes of play`);
