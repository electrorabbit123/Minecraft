/**
 * Central gameplay event bus.
 *
 * Ordering contract: listeners run synchronously in registration order (lower `priority` first).
 * Events emitted from inside a listener are queued and dispatched after the current event has
 * finished, so there is no hidden recursion; a runaway chain is cut off with a logged error.
 */
import { getLogger } from './log.ts';

const log = getLogger('events');
const MAX_CHAIN = 10_000;

interface Listener<T> {
  readonly fn: (event: T) => void;
  readonly priority: number;
  readonly order: number;
}

export class EventBus<Events extends object> {
  private readonly listeners = new Map<keyof Events, Listener<never>[]>();
  private readonly queue: { type: keyof Events; event: unknown }[] = [];
  private dispatching = false;
  private counter = 0;

  on<K extends keyof Events>(type: K, fn: (event: Events[K]) => void, priority = 0): () => void {
    let list = this.listeners.get(type);
    if (!list) {
      list = [];
      this.listeners.set(type, list);
    }
    const entry: Listener<Events[K]> = { fn, priority, order: this.counter++ };
    list.push(entry as Listener<never>);
    list.sort((a, b) => a.priority - b.priority || a.order - b.order);
    return () => {
      const l = this.listeners.get(type);
      if (!l) return;
      const i = l.indexOf(entry as Listener<never>);
      if (i >= 0) l.splice(i, 1);
    };
  }

  emit<K extends keyof Events>(type: K, event: Events[K]): void {
    this.queue.push({ type, event });
    if (this.dispatching) return;
    this.dispatching = true;
    let processed = 0;
    try {
      while (this.queue.length > 0) {
        const next = this.queue.shift()!;
        if (++processed > MAX_CHAIN) {
          log.error('Event chain exceeded limit; dropping remaining events', {
            limit: MAX_CHAIN,
            lastType: String(next.type),
            dropped: this.queue.length,
          });
          this.queue.length = 0;
          break;
        }
        const list = this.listeners.get(next.type);
        if (!list) continue;
        // Copy so listeners may unsubscribe while being dispatched.
        for (const l of list.slice()) {
          try {
            (l.fn as (e: unknown) => void)(next.event);
          } catch (e) {
            log.error('Event listener threw', { type: String(next.type), error: e });
          }
        }
      }
    } finally {
      this.dispatching = false;
    }
  }
}
