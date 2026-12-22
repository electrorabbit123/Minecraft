/**
 * Advancements: goals worked out from the player's statistics, so they need no saved state of
 * their own and old worlds get credit for what was already done. Client and server share this.
 */
import { isStatKey } from './stats.ts';

export interface AdvancementDef {
  readonly id: string;
  /** Item drawn beside it. */
  readonly icon: string;
  /** Statistics that count toward it (added together). */
  readonly stats: readonly string[];
  /** Total needed (default 1). */
  readonly count?: number;
  /** Part of the opening tutorial, shown one at a time in list order. */
  readonly tutorial?: boolean;
}

export const advancementProgress = (def: AdvancementDef, values: Readonly<Record<string, number>>): number =>
  Math.min(1, def.stats.reduce((n, k) => n + (values[k] ?? 0), 0) / (def.count ?? 1));

/** The tutorial goal to show next, or null when all are done. */
export const nextTutorial = (defs: readonly AdvancementDef[], values: Readonly<Record<string, number>>): AdvancementDef | null =>
  defs.find((d) => d.tutorial && advancementProgress(d, values) < 1) ?? null;

export const validateAdvancements = (defs: readonly AdvancementDef[], hasItem: (id: string) => boolean): string[] => {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const d of defs) {
    if (seen.has(d.id)) problems.push(`advancement "${d.id}" is defined twice`);
    seen.add(d.id);
    if (!hasItem(d.icon)) problems.push(`advancement "${d.id}" has unknown icon "${d.icon}"`);
    if (d.stats.length === 0) problems.push(`advancement "${d.id}" counts nothing`);
    for (const k of d.stats) if (!isStatKey(k)) problems.push(`advancement "${d.id}" uses unknown statistic "${k}"`);
    if (d.count !== undefined && !(Number.isInteger(d.count) && d.count > 0)) problems.push(`advancement "${d.id}" needs a positive whole count`);
  }
  return problems;
};
