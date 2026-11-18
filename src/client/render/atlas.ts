/**
 * The texture array layout: block textures first (their layer numbers are baked into block
 * models and meshes), then item textures, then the breaking-crack stages.
 */
import type { GameContent } from '../../content/content.ts';
import { bakeTextures, type TextureSet } from './textureGen.ts';

export const CRACK_STAGES = 10;

export interface TextureLayers {
  tiles: Uint8ClampedArray[];
  layerOf: ReadonlyMap<string, number>;
  missing: string[];
}

export const buildTextureLayers = (content: GameContent, textures: TextureSet): TextureLayers => {
  const names = [...content.blocks.textureNames];
  for (const item of content.items.defs.values()) if (item.texture && !names.includes(item.texture)) names.push(item.texture);
  for (let i = 0; i < CRACK_STAGES; i++) names.push(`crack_${i}`);
  const baked = bakeTextures(textures, names);
  return { tiles: baked.tiles, layerOf: new Map(names.map((n, i) => [n, i])), missing: baked.missing };
};
