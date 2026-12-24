/**
 * Content completeness: can a survival player, starting with nothing, get every item, and does
 * every block and creature turn up somewhere? Works it out from the data and writes docs/CONTENT.md.
 *
 *   npm run report
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadContent } from '../src/content/content.ts';
import { MACHINES } from '../src/machines/processing.ts';
import { BREWS, FLASKS_PER_BREW } from '../src/machines/brewing.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (path: string): string => readFileSync(root + path, 'utf8');
const idsIn = (text: string): Set<string> => new Set(text.match(/lw:[a-z0-9_]+/g) ?? []);

/** Items that come from doing something rather than from a table, and what it takes. */
const BY_HAND: Record<string, string[]> = {
  'lw:water_bucket': ['lw:bucket'],
  'lw:magma_bucket': ['lw:bucket'],
  'lw:water_flask': ['lw:flask'],
  'lw:signed_book': ['lw:notebook'],
};

export interface Completeness {
  /** How each obtainable item can be had. */
  sources: Map<string, Set<string>>;
  unobtainable: string[];
  /** Not found in generated land and with no item to place them. */
  unreachableBlocks: string[];
  neverSpawn: string[];
  /** Items nothing uses: not a tool, food, block, ingredient, fuel or trade. */
  useless: string[];
}

export const analyse = (): Completeness => {
  const c = loadContent();
  const items = [...c.items.defs.values()];
  const loot = JSON.parse(read('data/loot.json')) as Record<string, unknown>;
  const lootOf = (table: string): Set<string> => idsIn(JSON.stringify(loot[table] ?? {}));
  const trades = JSON.parse(read('data/trades.json')) as { currency: string; professions: Record<string, { buy: { item: string }; buy2?: { item: string }; sell: { item: string } }[][]> };
  const generators = readdirSync(`${root}src/gen`).map((f) => read(`src/gen/${f}`)).join();
  const natural = idsIn(['data/worldgen/overworld.json', 'data/biomes.json', 'data/dimensions.json', 'data/structures.json'].map(read).join() + generators);
  const spawnable = new Set([...natural].filter((id) => c.creatures.get(id)));
  for (const d of c.creatures.defs.values()) if (d.spawn || d.boss) spawnable.add(d.id);
  const bossCode = idsIn(read('src/server/bossSystem.ts') + read('src/server/gameServer.ts'));
  // What a boss calls up is named with the boss.
  for (const id of idsIn(JSON.stringify([...c.creatures.defs.values()].map((d) => d.boss ?? null)))) bossCode.add(id);
  for (const id of bossCode) if (c.creatures.get(id)) spawnable.add(id);

  const sources = new Map<string, Set<string>>();
  let grew = true;
  const got = (id: string): boolean => sources.has(id);
  const add = (id: string, how: string): void => {
    if (!c.items.get(id)) return;
    let s = sources.get(id);
    if (!s) {
      sources.set(id, (s = new Set()));
      grew = true;
    }
    s.add(how);
  };
  /** An ingredient, or for "#tag" any item that has it. */
  const have = (ingredient: string): boolean => (ingredient.startsWith('#') ? items.some((i) => i.tags.has(ingredient.slice(1)) && got(i.id)) : got(ingredient));

  while (grew) {
    grew = false;
    for (const b of c.blocks.defs.values()) {
      const placeable = items.some((i) => i.block === b.id && got(i.id));
      // A block without a table of its own drops itself.
      const drops = `blocks/${b.id.slice(3)}` in loot ? lootOf(`blocks/${b.id.slice(3)}`) : b.hardness >= 0 ? items.filter((i) => i.block === b.id).map((i) => i.id) : [];
      if (natural.has(b.id) || placeable) for (const id of drops) add(id, natural.has(b.id) ? 'mining' : 'breaking what you placed');
    }
    for (const id of spawnable) for (const drop of [...lootOf(`creatures/${id.slice(3)}`), ...lootOf(`bosses/${id.slice(3)}`)]) add(drop, 'creatures');
    for (const table of Object.keys(loot)) if (table.startsWith('chests/') && read('data/structures.json').includes(table)) for (const id of lootOf(table)) add(id, 'treasure chests');
    if (have('#fishing_pole') || got('lw:fishing_pole')) for (const id of lootOf('gameplay/fishing')) add(id, 'fishing');
    for (const r of c.recipes.all) {
      const needs = r.type === 'shaped' ? [...new Set(r.pattern.join('').replaceAll(' ', ''))].map((k) => r.key[k]!) : r.type === 'shapeless' ? r.ingredients : r.type === 'upgrade' ? [r.base, r.addition] : [r.input];
      // Something has to do the heating.
      if (r.type === 'processing' && ![...c.blocks.defs.values()].some((b) => MACHINES[b.blockEntity ?? '']?.recipes === r.machine && items.some((i) => i.block === b.id && got(i.id)))) continue;
      if (needs.every(have)) add(r.result.item, r.type === 'processing' ? 'smelting' : r.type === 'upgrade' ? 'upgrading' : 'crafting');
    }
    for (const b of BREWS) if (got('lw:kettle') && got(b.base) && got(b.ingredient)) add(b.result, 'brewing');
    for (const offers of Object.values(trades.professions).flat(2)) if (got(offers.buy.item) && (!offers.buy2 || got(offers.buy2.item))) add(offers.sell.item, 'trading');
    for (const [id, needs] of Object.entries(BY_HAND)) if (needs.every(got)) add(id, 'by hand');
  }

  const used = new Set<string>([trades.currency]);
  for (const r of c.recipes.all) for (const id of idsIn(JSON.stringify({ ...r, id: '', result: null }))) used.add(id);
  for (const r of c.recipes.all) for (const tag of JSON.stringify(r).match(/#[a-z0-9_:]+/g) ?? []) for (const i of items) if (i.tags.has(tag.slice(1))) used.add(i.id);
  for (const b of BREWS) used.add(b.base).add(b.ingredient);
  for (const o of Object.values(trades.professions).flat(2)) used.add(o.buy.item);
  // Named in the rules themselves: keys, charms, lures...
  for (const f of readdirSync(`${root}src/server`).filter((n) => n.endsWith('.ts'))) for (const id of idsIn(read(`src/server/${f}`))) used.add(id);
  for (const id of idsIn(read('data/creatures.json') + read('src/client/main.ts'))) used.add(id);
  /** Unbreakable blocks and development markers are for builders only. */
  const creativeOnly = (id: string | undefined): boolean => {
    const b = id ? c.blocks.defs.get(id) : undefined;
    return !!b && (b.hardness < 0 || b.tags.has('dev'));
  };
  const placed = new Set(items.filter((i) => i.block).map((i) => i.block));
  return {
    sources,
    unobtainable: items.filter((i) => !got(i.id) && !creativeOnly(i.block)).map((i) => i.id),
    unreachableBlocks: [...c.blocks.defs.values()].filter((b) => !natural.has(b.id) && !placed.has(b.id) && !b.tags.has('dev') && !b.tags.has('noitem') && b.modelType !== 'none').map((b) => b.id),
    neverSpawn: [...c.creatures.defs.values()].filter((d) => !spawnable.has(d.id) && d.category !== 'vehicle' && d.id !== 'lw:player').map((d) => d.id),
    useless: items.filter((i) => !i.block && !i.tool && !i.food && !i.fuel && !used.has(i.id) && !BREWS.some((b) => b.result === i.id) && !i.places && ![...i.tags].some((t) => /armor|arrow|fertilizer|fishing|dye|vehicle|bow|weapon|shield|igniter|bucket|bed|rune/.test(t))).map((i) => i.id),
  };
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const c = loadContent();
  const r = analyse();
  const names = JSON.parse(read('data/lang/en.json')) as Record<string, string>;
  const name = (id: string): string => names[`item.${id.replace(':', '.')}`] ?? names[`block.${id.replace(':', '.')}`] ?? names[`creature.${id.replace(':', '.')}`] ?? id;
  const list = (ids: readonly string[]): string => (ids.length === 0 ? 'None.' : ids.map((id) => `- ${name(id)} (\`${id}\`)`).join('\n'));
  const text = `# Content report

Written by \`npm run report\` from the game's data. It follows a survival player who starts with nothing.

| | Count |
|---|---|
| Blocks | ${c.blocks.defs.size} |
| Items | ${c.items.defs.size} |
| Recipes | ${c.recipes.all.length} (and ${BREWS.length} brews, ${FLASKS_PER_BREW} flasks at a time) |
| Creatures | ${c.creatures.defs.size - 1} |
| Biomes | ${c.biomes.defs.size} |
| Dimensions | ${[...c.dimensions.values()].length} |
| Advancements | ${c.advancements.length} |

## Items that cannot be obtained in survival

${list(r.unobtainable)}

## Blocks that appear nowhere and cannot be placed

${list(r.unreachableBlocks)}

## Creatures that never appear

${list(r.neverSpawn)}

## Items nothing uses

${list(r.useless)}

## Where every item comes from

| Item | Sources |
|---|---|
${[...r.sources].map(([id, how]) => `| ${name(id)} | ${[...how].sort().join(', ')} |`).sort().join('\n')}
`;
  writeFileSync(`${root}docs/CONTENT.md`, text);
  console.log(`unobtainable ${r.unobtainable.length}, unreachable blocks ${r.unreachableBlocks.length}, never spawn ${r.neverSpawn.length}, useless ${r.useless.length}: see docs/CONTENT.md`);
}
