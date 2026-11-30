/**
 * Pixel-art HUD icons drawn at start-up from small character maps (original designs), exposed as
 * CSS custom properties holding data URLs so the stylesheet can use them as backgrounds.
 *
 * Map legend: "." transparent, "k" outline, and per-icon colour letters defined alongside.
 */

type Palette = Record<string, string>;

const ICONS: Record<string, { map: string[]; palette: Palette }> = {
  'heart-full': {
    map: [
      '.kk...kk.',
      'kRRk.kRRk',
      'kRWRkRRRk',
      'kRRRRRRDk',
      'kRRRRRRDk',
      '.kRRRRDk.',
      '..kRRDk..',
      '...kDk...',
      '....k....',
    ],
    palette: { k: '#1a0606', R: '#d8262e', W: '#ffd0d0', D: '#8e1218' },
  },
  'heart-half': {
    map: [
      '.kk...kk.',
      'kRRk.kEEk',
      'kRWRkEEEk',
      'kRRRREEEk',
      'kRRRREEEk',
      '.kRRREEk.',
      '..kRREk..',
      '...kEk...',
      '....k....',
    ],
    palette: { k: '#1a0606', R: '#d8262e', W: '#ffd0d0', E: '#3a1416' },
  },
  'heart-empty': {
    map: [
      '.kk...kk.',
      'kEEk.kEEk',
      'kEEEkEEEk',
      'kEEEEEEEk',
      'kEEEEEEEk',
      '.kEEEEEk.',
      '..kEEEk..',
      '...kEk...',
      '....k....',
    ],
    palette: { k: '#1a0606', E: '#3a1416' },
  },
  'food-full': {
    map: [
      '....kkk..',
      '...kOOOk.',
      '..kOOYOOk',
      '..kOOOOOk',
      '.kkOOOODk',
      'kBkkDDDk.',
      'kBBkkkk..',
      '.kBk.....',
      '..k......',
    ],
    palette: { k: '#1c0e04', O: '#c8742c', Y: '#f4c27a', D: '#7c4416', B: '#ece2cc' },
  },
  'food-half': {
    map: [
      '....kkk..',
      '...kEEEk.',
      '..kOOEEEk',
      '..kOOEEEk',
      '.kkOOEEEk',
      'kBkkEEEk.',
      'kBBkkkk..',
      '.kBk.....',
      '..k......',
    ],
    palette: { k: '#1c0e04', O: '#c8742c', E: '#3a2410', B: '#ece2cc' },
  },
  'food-empty': {
    map: [
      '....kkk..',
      '...kEEEk.',
      '..kEEEEEk',
      '..kEEEEEk',
      '.kkEEEEEk',
      'kEkkEEEk.',
      'kEEkkkk..',
      '.kEk.....',
      '..k......',
    ],
    palette: { k: '#1c0e04', E: '#3a2410' },
  },
  bubble: {
    map: [
      '..kkkkk..',
      '.kBBBBBk.',
      'kBWWBBBBk',
      'kBWBBBBBk',
      'kBBBBBBBk',
      'kBBBBBBDk',
      'kBBBBBDDk',
      '.kBDDDDk.',
      '..kkkkk..',
    ],
    palette: { k: '#0e2a44', B: '#6cc4f4', W: '#ffffff', D: '#3a8ac0' },
  },
  'armor-full': {
    map: [
      'kkkk.kkkk',
      'kSSkkkSSk',
      'kSWSSSSDk',
      'kSSSSSSDk',
      'kSSSSSSDk',
      '.kSSSSDk.',
      '.kSSSDDk.',
      '..kSDDk..',
      '...kkk...',
    ],
    palette: { k: '#14181c', S: '#c4ccd4', W: '#ffffff', D: '#7c8692' },
  },
  'armor-half': {
    map: [
      'kkkk.kkkk',
      'kSSkkkEEk',
      'kSWSSEEEk',
      'kSSSSEEEk',
      'kSSSSEEEk',
      '.kSSSEEk.',
      '.kSSSEEk.',
      '..kSSEk..',
      '...kkk...',
    ],
    palette: { k: '#14181c', S: '#c4ccd4', W: '#ffffff', E: '#2a3036' },
  },
  'armor-empty': {
    map: [
      'kkkk.kkkk',
      'kEEkkkEEk',
      'kEEEEEEEk',
      'kEEEEEEEk',
      'kEEEEEEEk',
      '.kEEEEEk.',
      '.kEEEEEk.',
      '..kEEEk..',
      '...kkk...',
    ],
    palette: { k: '#14181c', E: '#2a3036' },
  },
};

const draw = (map: string[], palette: Palette): string => {
  const h = map.length;
  const w = Math.max(...map.map((r) => r.length));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const ch = map[y]![x] ?? '.';
      const color = palette[ch];
      if (ch === '.' || !color) continue;
      ctx.fillStyle = color;
      ctx.fillRect(x, y, 1, 1);
    }
  }
  return canvas.toDataURL('image/png');
};

/** Draws every icon and publishes it as --px-<name> on the document root. */
export const installPixelIcons = (root: HTMLElement = document.documentElement): void => {
  for (const [name, icon] of Object.entries(ICONS)) {
    const url = draw(icon.map, icon.palette);
    if (url) root.style.setProperty(`--px-${name}`, `url("${url}")`);
  }
};

/** Names of the icons, for tests. */
export const PIXEL_ICON_NAMES = Object.keys(ICONS);

/** Checks every icon map: rectangular, and every letter used has a colour. Returns problems. */
export const validatePixelIcons = (): string[] => {
  const problems: string[] = [];
  for (const [name, { map, palette }] of Object.entries(ICONS)) {
    const w = map[0]?.length ?? 0;
    if (map.some((r) => r.length !== w)) problems.push(`${name}: rows differ in length`);
    for (const ch of new Set(map.join(''))) if (ch !== '.' && !palette[ch]) problems.push(`${name}: no colour for "${ch}"`);
  }
  return problems;
};
