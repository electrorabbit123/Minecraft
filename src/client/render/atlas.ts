/**
 * The texture array layout: block textures first (their layer numbers are baked into block
 * models and meshes), then item textures, then the breaking-crack stages.
 */
import type { GameContent } from '../../content/content.ts';
import { OUTFIT_TEXTURES } from '../../entities/outfit.ts';
import { bakeTextures, type TextureSet } from './textureGen.ts';

export const CRACK_STAGES = 10;

/** Textures used by client-side effects rather than blocks or items (weather particles). */
export const EFFECT_TEXTURES = ['weather_rain', 'weather_snow', 'weather_splash', 'projectile_thorn', 'projectile_arrow', 'projectile_bobber', 'particle_dot', 'shadow_blob'] as const;

export interface TextureLayers {
  tiles: Uint8ClampedArray[];
  layerOf: ReadonlyMap<string, number>;
  missing: string[];
}

export const buildTextureLayers = (content: GameContent, textures: TextureSet): TextureLayers => {
  const names = [...content.blocks.textureNames];
  for (const item of content.items.defs.values()) if (item.texture && !names.includes(item.texture)) names.push(item.texture);
  for (let i = 0; i < CRACK_STAGES; i++) names.push(`crack_${i}`);
  for (const n of [...EFFECT_TEXTURES, ...OUTFIT_TEXTURES]) names.push(n);
  for (const n of content.creatures.textureNames) if (!names.includes(n)) names.push(n);
  const baked = bakeTextures(textures, names);
  return { tiles: baked.tiles, layerOf: new Map(names.map((n, i) => [n, i])), missing: baked.missing };
};
