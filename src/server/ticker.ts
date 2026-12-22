import type { GameServer } from './gameServer.ts';

/** Runs the server's ticks in real time. Returns a function that stops them. */
export const startTicking = (server: GameServer, ticksPerSecond: number): (() => void) => {
  const interval = 1000 / ticksPerSecond;
  let next = performance.now() + interval;
  const timer = setInterval(() => {
    // Catch up after a stall, but never spiral: at most a few ticks per wake-up.
    let ran = 0;
    const now = performance.now();
    while (now >= next && ran < 4) {
      server.tick();
      next += interval;
      ran++;
    }
    if (now - next > interval * 20) next = now + interval;
  }, interval / 2);
  return () => clearInterval(timer);
};
