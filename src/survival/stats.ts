/**
 * Player statistics: named counters that only ever go up.
 *
 * General counters have fixed ids (distance walked, deaths, ...). Per-thing counters are written
 * "<kind>:<id>", for example "mined:lw:stone" or "crafted:lw:workbench". Distances are kept in
 * centimetres so they stay whole numbers. Unknown or malformed entries in saved data are dropped.
 */

export const GENERAL_STATS = [
  'play_time',
  'distance_walked',
  'distance_sprinted',
  'distance_swum',
  'distance_fallen',
  'distance_flown',
  'jumps',
  'deaths',
  'damage_taken',
  'food_eaten',
  'blocks_placed',
  'times_slept',
  'creatures_killed',
  'damage_dealt',
  'fish_caught',
  'trades',
  'animals_bred',
  'runes_set',
  'brews_drunk',
] as const;
export type GeneralStat = (typeof GENERAL_STATS)[number];

export const STAT_KINDS = ['mined', 'crafted', 'placed', 'eaten', 'killed_by', 'killed', 'entered'] as const;
export type StatKind = (typeof STAT_KINDS)[number];

/** Upper bound on distinct counters per player, so saved data cannot grow without limit. */
export const MAX_STATS = 4096;

const VALID_KEY = new RegExp(`^(?:${GENERAL_STATS.join('|')}|(?:${STAT_KINDS.join('|')}):[a-z0-9_]+(?::[a-z0-9_./-]+)?)$`);

export const isStatKey = (key: string): boolean => key.length <= 128 && VALID_KEY.test(key);

export class Stats {
  private readonly values = new Map<string, number>();
  /** Set when anything changed since the flag was last cleared (for saving and sending). */
  dirty = false;

  add(key: string, amount = 1): void {
    if (!(amount > 0) || !Number.isFinite(amount) || !isStatKey(key)) return;
    if (!this.values.has(key) && this.values.size >= MAX_STATS) return;
    this.values.set(key, Math.min(Number.MAX_SAFE_INTEGER, (this.values.get(key) ?? 0) + amount));
    this.dirty = true;
  }

  addFor(kind: StatKind, id: string, amount = 1): void {
    this.add(`${kind}:${id}`, amount);
  }

  get(key: string): number {
    return this.values.get(key) ?? 0;
  }

  /** Sum of all per-thing counters of a kind (e.g. every block mined). */
  total(kind: StatKind): number {
    let n = 0;
    for (const [k, v] of this.values) if (k.startsWith(`${kind}:`)) n += v;
    return n;
  }

  /** The largest per-thing counters of a kind, most first. */
  top(kind: StatKind, count: number): { id: string; value: number }[] {
    const out: { id: string; value: number }[] = [];
    for (const [k, v] of this.values) if (k.startsWith(`${kind}:`)) out.push({ id: k.slice(kind.length + 1), value: v });
    return out.sort((a, b) => b.value - a.value || a.id.localeCompare(b.id)).slice(0, count);
  }

  serialize(): Record<string, number> {
    return Object.fromEntries([...this.values].map(([k, v]) => [k, Math.floor(v)]));
  }

  restore(raw: unknown): number {
    this.values.clear();
    let skipped = 0;
    if (typeof raw !== 'object' || raw === null) return 0;
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || !isStatKey(k) || this.values.size >= MAX_STATS) {
        skipped++;
        continue;
      }
      this.values.set(k, Math.floor(v));
    }
    return skipped;
  }
}
