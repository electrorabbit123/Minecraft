/**
 * Processing-machine core shared by furnace-like, smoker-like and blast-like machines.
 *
 * Slots: 0 input, 1 fuel, 2 output; kettles also have 3, the ingredient. A machine type differs only in which recipe family it runs
 * and how fast. The machine "sleeps" (needs no tick) when it is not burning and cannot start;
 * `step` reports that so the scheduler only ticks machines with work to do.
 */
import type { RecipeBook } from '../crafting/recipes.ts';
import { Container } from '../items/inventory.ts';
import { canMerge, type ItemRegistry } from '../items/items.ts';
import { BREW_TICKS, FLASKS_PER_BREW, findBrew } from './brewing.ts';

export interface MachineType {
  readonly id: string;
  /** Recipe family this machine runs ("smelting", "smoking", "blasting"). */
  readonly recipes: string;
  /** Progress per tick (2 = twice as fast as a furnace). */
  readonly speed: number;
}

export const MACHINES: Readonly<Record<string, MachineType>> = {
  furnace: { id: 'furnace', recipes: 'smelting', speed: 1 },
  smoker: { id: 'smoker', recipes: 'smoking', speed: 2 },
  kettle: { id: 'kettle', recipes: 'brewing', speed: 1 },
  blast_furnace: { id: 'blast_furnace', recipes: 'blasting', speed: 2 },
};

export interface MachineState {
  /** Ticks of fuel left in the current burn. */
  burnLeft: number;
  /** Length of the current burn, for the flame gauge. */
  burnTotal: number;
  /** Progress on the current item. */
  progress: number;
  /** Ticks the current recipe needs. */
  progressTotal: number;
  /** Experience banked by completed items, paid out when the output is taken. */
  storedXp: number;
}

export const newMachineState = (): MachineState => ({ burnLeft: 0, burnTotal: 0, progress: 0, progressTotal: 0, storedXp: 0 });

export const createMachineContainer = (type = 'furnace'): Container => new Container(type === 'kettle' ? 4 : 3);

export interface StepResult {
  /** Container or state changed (needs saving / sending). */
  changed: boolean;
  /** Still has work: keep ticking. False means the machine can sleep until its slots change. */
  active: boolean;
  /** Burning right now (the block shows a lit face). */
  lit: boolean;
}

/** Whether the current input can produce output that fits. */
const canProcess = (items: ItemRegistry, book: RecipeBook, type: MachineType, c: Container): { time: number; xp: number; takes: number; result: { item: string; count: number } } | null => {
  if (type.id === 'kettle') {
    const brew = findBrew(c.slots[0], c.slots[3]);
    if (!brew) return null;
    const out = c.slots[2];
    if (out && out.item !== brew.result) return null;
    const takes = Math.min(FLASKS_PER_BREW, c.slots[0]!.count, items.maxStack(brew.result) - (out?.count ?? 0));
    return takes > 0 ? { time: BREW_TICKS, xp: takes, takes, result: { item: brew.result, count: takes } } : null;
  }
  const recipe = book.processing(type.recipes, c.slots[0] ?? null);
  if (!recipe) return null;
  const result = { item: recipe.result.item, count: recipe.resultCount };
  const out = c.slots[2];
  if (out && (!canMerge(out, result) || out.count + result.count > items.maxStack(out.item))) return null;
  return { time: recipe.time, xp: recipe.xp ?? 0, takes: 1, result };
};

/** Advances a machine by one tick. Deterministic; callers only invoke it for active machines. */
export const stepMachine = (items: ItemRegistry, book: RecipeBook, type: MachineType, c: Container, s: MachineState): StepResult => {
  let changed = false;
  const job = canProcess(items, book, type, c);

  // Light new fuel only when there is something to process.
  if (s.burnLeft <= 0 && job) {
    const fuel = c.slots[1];
    const burn = fuel ? (items.get(fuel.item)?.fuel ?? 0) : 0;
    if (fuel && burn > 0) {
      s.burnLeft = burn;
      s.burnTotal = burn;
      c.slots[1] = fuel.count > 1 ? { ...fuel, count: fuel.count - 1 } : null;
      c.markChanged();
      changed = true;
    }
  }

  const burning = s.burnLeft > 0;
  if (burning) {
    s.burnLeft--;
    changed = true;
  }

  if (burning && job) {
    if (s.progressTotal !== job.time) s.progressTotal = job.time;
    s.progress += type.speed;
    changed = true;
    if (s.progress >= s.progressTotal) {
      s.progress = 0;
      const input = c.slots[0]!;
      c.slots[0] = input.count > job.takes ? { ...input, count: input.count - job.takes } : null;
      const ingredient = c.slots[3];
      if (ingredient) c.slots[3] = ingredient.count > 1 ? { ...ingredient, count: ingredient.count - 1 } : null;
      const out = c.slots[2];
      c.slots[2] = out ? { ...out, count: out.count + job.result.count } : { ...job.result };
      s.storedXp += job.xp;
      c.markChanged();
    }
  } else if (s.progress > 0) {
    // Without heat, progress cools back down.
    s.progress = Math.max(0, s.progress - 2);
    changed = true;
  }

  const lit = s.burnLeft > 0;
  const active = lit || s.progress > 0 || (job !== null && (items.get(c.slots[1]?.item ?? '')?.fuel ?? 0) > 0);
  return { changed, active, lit };
};
