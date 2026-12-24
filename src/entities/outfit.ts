/** What a player looks like: the colours of their skin, the armor they wear and the shield on their arm. */
import type { ModelPart } from './creatures.ts';

/** The parts of a skin that have a colour of their own, in the order they are stored. */
export const SKIN_PARTS = ['skin', 'hair', 'shirt', 'sleeves', 'pants', 'shoes'] as const;
/** A skin is six colours written one after the other as rrggbb. */
export const isSkin = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{36}$/.test(v);

/** Ready-made skins. The first is what everyone starts with. */
export const SKINS = {
  wanderer: 'b07c564a2e1a994a32d2be963b4a5a3a2a20',
  miner: 'd9a07a2a2420c98a2b5a5a624a4038241e1c',
  ranger: '8a5a3c1e16124c7a3a6b4a2c5a4630332418',
  frost: 'ecc8b0e8e4d86fa8d8f0f4fa3d5a86dfe6ee',
  ember: 'c98c62b8401cc8321e2c2426352a2ee0862c',
  shade: '6b46321212184a3570262230201c2a8a6ad0',
  bloom: 'f0c4a4d8709ae890b8fff0f46a9a5cb85a80',
  moss: '7a4e348ca04c3e5c305a7a3e6e5a3ca4b464',
} as const;
export const DEFAULT_SKIN: string = SKINS.wanderer;

export const skinColour = (skin: string, part: (typeof SKIN_PARTS)[number]): string => skin.slice(SKIN_PARTS.indexOf(part) * 6).slice(0, 6);

export interface Outfit {
  skin: string;
  /** Item ids worn on head, chest, legs and feet. */
  armor: readonly (string | null)[];
  /** Carried on the left arm, or raised in front of the chest. */
  shield: 'none' | 'carried' | 'raised';
}

/** Textures the outfit needs besides those of the player model. */
export const OUTFIT_TEXTURES = ['player_hair', 'worn_copper', 'worn_iron', 'worn_azurite', 'worn_glimmer', 'worn_shield'] as const;

export interface OutfitBox {
  from: readonly number[];
  to: readonly number[];
  tex: string;
  rgb: readonly number[];
}

const WHITE = [255, 255, 255];
/** One colour of a skin as [r, g, b]. */
export const skinRgb = (skin: string, part: (typeof SKIN_PARTS)[number]): number[] => [0, 2, 4].map((i) => parseInt(skinColour(skin, part).slice(i, i + 2), 16));

/** The colour of a part of the player model and the boxes worn over it. They move with the part. */
export const dress = (part: ModelPart, outfit: Outfit): { rgb: readonly number[]; over: OutfitBox[] } => {
  const { skin, armor } = outfit;
  const over: OutfitBox[] = [];
  const [x0, , z0] = part.from, [x1, , z1] = part.to;
  /** A box around the part from one height to another, a little bigger than it. */
  const wrap = (y0: number, y1: number, grow: number, tex: string, rgb: readonly number[], zFrom = z0): void => {
    over.push({ from: [x0 - grow, y0, zFrom - (zFrom === z0 ? grow : 0)], to: [x1 + grow, y1, z1 + grow], tex, rgb });
  };
  /** Armor is named after its material: lw:iron_helm is made of worn_iron. */
  const plate = (slot: number, y0: number, y1: number, grow: number, zFrom?: number): void => {
    const id = armor[slot];
    if (id) wrap(y0, y1, grow, `worn_${id.slice(id.indexOf(':') + 1).split('_')[0]}`, WHITE, zFrom);
  };
  switch (part.role) {
    case 'head':
      if (armor[0]) {
        plate(0, 26.6, 29.8, 0.7);
        plate(0, 21.9, 26.6, 0.7, -0.5);
      } else {
        wrap(27.4, 29.5, 0.4, 'player_hair', skinRgb(skin, 'hair'));
        wrap(23, 27.4, 0.4, 'player_hair', skinRgb(skin, 'hair'), 0.8);
      }
      return { rgb: skinRgb(skin, 'skin'), over };
    case 'arm_l':
    case 'arm_r':
      wrap(10.9, 14, 0.05, 'player_skin', skinRgb(skin, 'skin'));
      plate(1, 16.5, 22.6, 0.6);
      if (part.role === 'arm_l' && outfit.shield === 'carried') over.push({ from: [x0 - 2, 8.5, -4], to: [x1 + 1, 19, -3], tex: 'worn_shield', rgb: WHITE });
      return { rgb: skinRgb(skin, 'sleeves'), over };
    case 'leg_fl':
    case 'leg_fr':
      if (!armor[3]) wrap(-0.05, 2.5, 0.15, 'player_leg', skinRgb(skin, 'shoes'));
      plate(2, 4, 11, 0.3);
      plate(3, -0.05, 4.5, 0.6);
      return { rgb: skinRgb(skin, 'pants'), over };
    default:
      if (outfit.shield === 'raised') over.push({ from: [-6.5, 10, -7], to: [2.5, 22.5, -6], tex: 'worn_shield', rgb: WHITE });
      plate(1, 11.8, 22.3, 0.6);
      return { rgb: skinRgb(skin, 'shirt'), over };
  }
};
