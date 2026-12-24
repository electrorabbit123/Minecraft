/**
 * Content and asset validation. Exits non-zero on any error, so CI fails when required assets or
 * strings are missing.
 *
 *   node tools/validate.ts
 *
 * Checks:
 *   - every data file loads through the same validation the game uses at startup
 *   - every texture referenced by a block has a recipe; recipes are well formed; unused recipes are reported
 *   - every block and biome has a display name; every localization key used in code exists
 *   - localization keys that nothing references are reported as warnings
 *   - generator data references only known blocks and biomes (checked by constructing the generator)
 */
import { fileURLToPath } from 'node:url';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseSeed } from '../src/core/rng.ts';
import { createGenerator, loadContent } from '../src/content/content.ts';
import { REJECT_CODES } from '../src/net/protocol.ts';
import { ACTIONS } from '../src/client/input.ts';
import { bakeTextures, validateTextureSet, type TextureSet } from '../src/client/render/textureGen.ts';
import { EFFECT_TEXTURES } from '../src/client/render/atlas.ts';
import { OUTFIT_TEXTURES } from '../src/entities/outfit.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const errors: string[] = [];
const warnings: string[] = [];

let content;
try {
  content = loadContent();
  createGenerator(content, 'lw:overworld', parseSeed('validate')).generateChunk(0, 0);
} catch (e) {
  console.error(`Content failed to load:\n${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}

/* ---- textures ---- */
const textures = JSON.parse(readFileSync(`${root}assets/textures.json`, 'utf8')) as TextureSet;
errors.push(...validateTextureSet(textures));
const baked = bakeTextures(textures, content.blocks.textureNames);
for (const name of baked.missing) errors.push(`texture "${name}" is referenced by a block but has no recipe in assets/textures.json`);
const used = new Set(content.blocks.textureNames);
for (const item of content.items.defs.values()) if (item.texture) used.add(item.texture);
for (let i = 0; i < 10; i++) used.add(`crack_${i}`);
for (const n of [...EFFECT_TEXTURES, ...OUTFIT_TEXTURES]) used.add(n);
for (const n of content.creatures.textureNames) used.add(n);
for (const name of bakeTextures(textures, content.creatures.textureNames).missing) errors.push(`creature texture "${name}" has no recipe in assets/textures.json`);
for (const name of bakeTextures(textures, [...EFFECT_TEXTURES, ...OUTFIT_TEXTURES]).missing) errors.push(`effect texture "${name}" has no recipe in assets/textures.json`);
const itemTextures = bakeTextures(textures, content.items.defs.values().filter((i) => i.texture).map((i) => i.texture));
for (const name of itemTextures.missing) errors.push(`texture "${name}" is referenced by an item but has no recipe in assets/textures.json`);
for (const r of Object.values(textures)) if (r.base) used.add(r.base);
for (const name of Object.keys(textures)) if (!used.has(name)) warnings.push(`texture "${name}" is not used by any block`);
for (const [name, r] of Object.entries(textures)) {
  if (r.dev && name !== 'dev_missing') warnings.push(`texture "${name}" is marked as development content`);
}

/* ---- localization ---- */
const messages = JSON.parse(readFileSync(`${root}data/lang/en.json`, 'utf8')) as Record<string, string>;
const required = new Set<string>();
for (const def of content.blocks.defs.values()) required.add(`block.${def.id.replace(':', '.')}`);
for (const biome of content.biomes.defs.values()) required.add(`biome.${biome.id.replace(':', '.')}`);
for (const item of content.items.defs.values()) if (!item.block) required.add(`item.${item.id.replace(':', '.')}`);
for (let tier = 0; tier <= 4; tier++) required.add(`tier.${tier}`);
for (const action of ACTIONS) required.add(`action.${action}`);
for (const dir of ['north', 'south', 'east', 'west']) required.add(`direction.${dir}`);
for (const mode of ['build', 'spectate']) required.add(`mode.${mode}`);
for (const stage of ['opening', 'terrain', 'meshing', 'ready']) required.add(`loading.${stage}`);
for (const code of REJECT_CODES) required.add(`error.rejected.${code}`);
for (let i = 0; i <= 4; i++) required.add(`input.mouse.${i}`);

// Keys used literally in source: t('key'), key: 'a.b', button('key', field('key', panel('key' ...
const sourceFiles: string[] = [];
const walk = (dir: string): void => {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path);
    else if (path.endsWith('.ts')) sourceFiles.push(path);
  }
};
// Player-visible strings live in the client; error codes elsewhere look similar but are not keys.
walk(`${root}src/client`);
const KEY = /['"`]((?:ui|title|worlds|create|mode|pause|credits|loading|error|command|palette|settings|action|input|hud|direction|notice|inventory|tooltip|recipebook|tag|tier)\.[a-z0-9_.]+)['"`]/g;
const dynamicPrefixes = new Set<string>();
for (const file of sourceFiles) {
  const text = readFileSync(file, 'utf8');
  for (const m of text.matchAll(KEY)) {
    // A key ending in "." is a prefix completed at runtime (e.g. `mode.${mode}`).
    if (m[1]!.endsWith('.')) dynamicPrefixes.add(m[1]!);
    else required.add(m[1]!);
  }
  for (const m of text.matchAll(/[`'"]((?:[a-z_]+\.)+)\$\{/g)) dynamicPrefixes.add(m[1]!);
}
for (const key of [...required].sort()) if (!(key in messages)) errors.push(`localization key "${key}" is used but missing from data/lang/en.json`);
for (const key of Object.keys(messages)) {
  if (required.has(key)) continue;
  if ([...dynamicPrefixes].some((p) => key.startsWith(p))) continue;
  warnings.push(`localization key "${key}" is not referenced anywhere`);
}
for (const [key, value] of Object.entries(messages)) {
  if (typeof value !== 'string' || value.trim() === '') errors.push(`localization key "${key}" is empty`);
  const open = (value.match(/\{/g) ?? []).length;
  const close = (value.match(/\}/g) ?? []).length;
  if (open !== close) errors.push(`localization key "${key}" has unbalanced braces`);
}

/* ---- report ---- */
const blocks = content.blocks.defs.size;
console.log(`content: ${blocks} blocks (${content.blocks.stateCount} states), ${content.items.defs.size} items, ${content.recipes.all.length} recipes, ${content.loot.ids().length} loot tables, ${content.biomes.defs.size} biomes, ${content.blocks.textureNames.length} textures, ${Object.keys(messages).length} messages`);
for (const w of warnings) console.log(`warning: ${w}`);
for (const e of errors) console.error(`error: ${e}`);
if (errors.length > 0) {
  console.error(`\nvalidation failed with ${errors.length} error(s)`);
  process.exit(1);
}
console.log(`validation passed${warnings.length ? ` with ${warnings.length} warning(s)` : ''}`);
