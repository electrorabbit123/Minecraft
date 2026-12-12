/**
 * Trading with villagers.
 *
 * Each profession has offers at five levels (data/trades.json). A villager starts with two
 * novice offers; trading earns it experience, and each new level adds up to two offers from
 * that level. Every offer can be used a limited number of times before it is sold out; working
 * at its workstation each day restocks it.
 *
 * The trade window has two payment slots and a result slot. Choosing an offer moves the payment
 * it needs out of the player's inventory into the payment slots; taking the result pays.
 */
import { Container, Window, type OutputProvider, type SlotRef } from '../items/inventory.ts';
import { PLAYER_HOTBAR, PLAYER_MAIN } from '../items/inventory.ts';
import type { ItemRegistry, ItemStack } from '../items/items.ts';
import type { WindowLayout } from '../items/windows.ts';
import type { Random } from '../core/rng.ts';
import type { VillagerState } from './creatureSystem.ts';

export interface TradeOffer {
  buy: { item: string; count: number };
  buy2?: { item: string; count: number };
  sell: { item: string; count: number };
  maxUses: number;
  xp: number;
}

export interface TradeData {
  currency: string;
  /** Experience needed to reach each level (index 0 = level 1). */
  levelXp: number[];
  professions: Record<string, TradeOffer[][]>;
}

export const LEVEL_NAMES = ['novice', 'apprentice', 'journeyman', 'expert', 'master'] as const;

/** Checks trade data against the item registry; returns problems. */
export const validateTrades = (data: TradeData, items: ItemRegistry): string[] => {
  const problems: string[] = [];
  for (const [prof, levels] of Object.entries(data.professions)) {
    if (levels.length !== 5) problems.push(`trades: ${prof} needs 5 levels`);
    levels.forEach((offers, li) =>
      offers.forEach((o, oi) => {
        for (const part of [o.buy, o.buy2, o.sell]) {
          if (!part) continue;
          if (!items.get(part.item)) problems.push(`trades: ${prof} level ${li + 1} offer ${oi + 1}: unknown item "${part.item}"`);
          if (!(part.count >= 1 && part.count <= items.maxStack(part.item))) problems.push(`trades: ${prof} level ${li + 1} offer ${oi + 1}: bad count for "${part.item}"`);
        }
        if (!(o.maxUses >= 1) || !(o.xp >= 0)) problems.push(`trades: ${prof} level ${li + 1} offer ${oi + 1}: bad maxUses or xp`);
      }),
    );
  }
  return problems;
};

export class Trading {
  readonly data: TradeData;

  constructor(data: TradeData) {
    this.data = data;
  }

  /** All of a profession's offers in level order (an offer's index here is what villagers store). */
  private flat(profession: string): { offer: TradeOffer; level: number }[] {
    return (this.data.professions[profession] ?? []).flatMap((offers, li) => offers.map((offer) => ({ offer, level: li + 1 })));
  }

  offer(profession: string, index: number): TradeOffer | undefined {
    return this.flat(profession)[index]?.offer;
  }

  /** Adds up to two not-yet-known offers of a level. */
  private unlock(v: VillagerState, level: number, random: Random): void {
    const all = this.flat(v.profession);
    const fresh = all.map((e, i) => ({ ...e, i })).filter((e) => e.level === level && !v.offers.some((o) => o.offer === e.i));
    for (let n = 0; n < 2 && fresh.length > 0; n++) {
      const pick = fresh.splice(Math.floor(random.float() * fresh.length), 1)[0]!;
      v.offers.push({ offer: pick.i, uses: 0 });
    }
  }

  /** Makes sure a villager with a trade has its offers (first meeting, or after a restore). */
  ensureOffers(v: VillagerState, random: Random): boolean {
    if (!this.data.professions[v.profession]) return false;
    // Drop offers that no longer exist (data changed); then fill each reached level.
    const count = this.flat(v.profession).length;
    v.offers = v.offers.filter((o) => o.offer >= 0 && o.offer < count);
    for (let level = 1; level <= v.level; level++) {
      const has = v.offers.some((o) => this.flat(v.profession)[o.offer]?.level === level);
      if (!has) this.unlock(v, level, random);
    }
    return v.offers.length > 0;
  }

  /** Experience needed for the next level, or null at master. */
  nextLevelXp(v: VillagerState): number | null {
    return v.level >= 5 ? null : (this.data.levelXp[v.level] ?? null);
  }

  /** A trade was made `times` times: uses go up, the villager learns, perhaps reaching a new level. */
  traded(v: VillagerState, index: number, times: number, random: Random): void {
    const o = v.offers[index];
    const offer = o ? this.offer(v.profession, o.offer) : undefined;
    if (!o || !offer) return;
    o.uses += times;
    v.xp += offer.xp * times;
    while (v.level < 5 && v.xp >= (this.data.levelXp[v.level] ?? Infinity)) {
      v.level++;
      this.unlock(v, v.level, random);
    }
  }

  restock(v: VillagerState): void {
    for (const o of v.offers) o.uses = 0;
  }

  /** What the client is shown about a villager's offers. */
  describe(v: VillagerState, selected: number): TradeView {
    return {
      profession: v.profession,
      level: v.level,
      xp: v.xp,
      levelXp: this.data.levelXp[v.level - 1] ?? 0,
      nextXp: this.nextLevelXp(v),
      selected,
      offers: v.offers.map((o) => {
        const offer = this.offer(v.profession, o.offer)!;
        return { buy: offer.buy, ...(offer.buy2 ? { buy2: offer.buy2 } : {}), sell: offer.sell, uses: o.uses, maxUses: offer.maxUses };
      }),
    };
  }
}

export interface TradeView {
  profession: string;
  level: number;
  xp: number;
  /** Experience at the start of this level and needed for the next (null at master). */
  levelXp: number;
  nextXp: number | null;
  selected: number;
  offers: { buy: { item: string; count: number }; buy2?: { item: string; count: number }; sell: { item: string; count: number }; uses: number; maxUses: number }[];
}

const playerSlots = (inv: Container): SlotRef[] => {
  const refs: SlotRef[] = [];
  for (let i = PLAYER_HOTBAR; i < PLAYER_MAIN; i++) refs.push({ container: inv, index: i, role: 'normal', group: 'player' });
  for (let i = 0; i < PLAYER_HOTBAR; i++) refs.push({ container: inv, index: i, role: 'normal', group: 'player' });
  return refs;
};

/**
 * Trade window: payment [0,2), result 2, storage [3,30), hotbar [30,39). `current` gives the
 * selected offer (or null); the payment must be in the slot matching each part of the price.
 */
export const tradeWindow = (
  id: number,
  items: ItemRegistry,
  inv: Container,
  current: () => { offer: TradeOffer; soldOut: boolean } | null,
): { window: Window; layout: WindowLayout; payment: Container } => {
  const payment = new Container(2);
  const out = new Container(1);
  const refs: SlotRef[] = [
    { container: payment, index: 0, role: 'input', group: 'crafting' },
    { container: payment, index: 1, role: 'input', group: 'crafting' },
    { container: out, index: 0, role: 'output', group: 'crafting' },
    ...playerSlots(inv),
  ];
  const window = new Window(id, items, refs);
  const pays = (get: (slot: number) => ItemStack | null): TradeOffer | null => {
    const c = current();
    if (!c || c.soldOut) return null;
    const { offer } = c;
    const a = get(0), b = get(1);
    if (!a || a.item !== offer.buy.item || a.count < offer.buy.count) return null;
    if (offer.buy2 ? !b || b.item !== offer.buy2.item || b.count < offer.buy2.count : false) return null;
    return offer;
  };
  const provider: OutputProvider = {
    peek: (get) => {
      const offer = pays(get);
      return offer ? { item: offer.sell.item, count: offer.sell.count } : null;
    },
    consume: (get, set) => {
      const offer = pays(get);
      if (!offer) return null;
      const consumed: ItemStack[] = [];
      const take = (slot: number, n: number): void => {
        const s = get(slot)!;
        consumed.push({ item: s.item, count: n });
        set(slot, s.count > n ? { ...s, count: s.count - n } : null);
      };
      take(0, offer.buy.count);
      if (offer.buy2) take(1, offer.buy2.count);
      return { consumed, produced: [] };
    },
  };
  window.outputs.set(2, provider);
  return { window, payment, layout: { kind: 'trade', ranges: { payment: [0, 2], output: [2, 3], storage: [3, 30], hotbar: [30, 39] } } };
};
