/**
 * Signs, books and banners: player-written text and player-designed cloth, shared by the server
 * (which validates and stores them) and the client (which edits and draws them).
 *
 * Everything a player writes is treated as plain text: control characters are stripped, lengths
 * are bounded, and nothing is ever interpreted as markup.
 */

export const SIGN_LINES = 4;
export const SIGN_LINE_LENGTH = 18;
export const BOOK_PAGES = 50;
export const BOOK_PAGE_LENGTH = 320;
export const BOOK_TITLE_LENGTH = 32;
export const BANNER_LAYERS = 6;

const clean = (text: unknown, max: number): string => (typeof text === 'string' ? text.replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, '').slice(0, max) : '');
const oneLine = (text: unknown, max: number): string => clean(text, max * 2).replace(/\n/g, ' ').slice(0, max);

export const sanitizeSignLines = (raw: unknown): string[] => {
  const lines = Array.isArray(raw) ? raw : [];
  return Array.from({ length: SIGN_LINES }, (_, i) => oneLine(lines[i], SIGN_LINE_LENGTH));
};

export interface BookData {
  pages: string[];
  /** Set once the book is signed; a signed book can only be read. */
  title?: string;
  author?: string;
}

export const sanitizeBook = (raw: unknown): BookData | null => {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const pages = (Array.isArray(r.pages) ? r.pages : []).slice(0, BOOK_PAGES).map((p) => clean(p, BOOK_PAGE_LENGTH));
  const out: BookData = { pages: pages.length > 0 ? pages : [''] };
  const title = oneLine(r.title, BOOK_TITLE_LENGTH).trim();
  if (title) {
    out.title = title;
    out.author = oneLine(r.author, 24).trim() || '?';
  }
  return out;
};

/* ------------------------------------------- colours ------------------------------------------- */

/** Dye colours (also banner colours), with the RGB they paint. */
export const DYE_COLOURS: Record<string, readonly [number, number, number]> = {
  white: [236, 234, 226],
  grey: [128, 128, 132],
  black: [32, 30, 34],
  brown: [118, 78, 46],
  red: [172, 46, 38],
  orange: [222, 120, 36],
  yellow: [232, 196, 52],
  green: [86, 128, 44],
  cyan: [40, 140, 150],
  blue: [52, 74, 164],
  purple: [120, 56, 160],
  pink: [222, 132, 168],
};
export const DYE_NAMES = Object.keys(DYE_COLOURS);

/* ------------------------------------------- banners ------------------------------------------- */

/**
 * Banner patterns: the 3x3 crafting mask (row-major cells where the dye goes; the banner sits in
 * any other cell) and the shape it paints on the cloth, as a test on (u, v) in [0,1) with v = 0 at
 * the top.
 */
export const BANNER_PATTERNS: Record<string, { mask: readonly number[]; covers: (u: number, v: number) => boolean }> = {
  stripe_top: { mask: [0, 1, 2], covers: (_u, v) => v < 1 / 3 },
  stripe_bottom: { mask: [6, 7, 8], covers: (_u, v) => v >= 2 / 3 },
  stripe_left: { mask: [0, 3, 6], covers: (u) => u < 1 / 3 },
  stripe_right: { mask: [2, 5, 8], covers: (u) => u >= 2 / 3 },
  stripe_center: { mask: [1, 4, 7], covers: (u) => u >= 3 / 8 && u < 5 / 8 },
  stripe_middle: { mask: [3, 4, 5], covers: (_u, v) => v >= 3 / 8 && v < 5 / 8 },
  diagonal_down: { mask: [0, 4, 8], covers: (u, v) => Math.abs(u - v) < 0.12 },
  diagonal_up: { mask: [2, 4, 6], covers: (u, v) => Math.abs(u + v - 1) < 0.12 },
  cross: { mask: [0, 2, 4, 6, 8], covers: (u, v) => Math.abs(u - v) < 0.12 || Math.abs(u + v - 1) < 0.12 },
  plus: { mask: [1, 3, 4, 5, 7], covers: (u, v) => (u >= 3 / 8 && u < 5 / 8) || (v >= 3 / 8 && v < 5 / 8) },
  half_top: { mask: [0, 1, 2, 3, 4, 5], covers: (_u, v) => v < 0.5 },
  half_bottom: { mask: [3, 4, 5, 6, 7, 8], covers: (_u, v) => v >= 0.5 },
  half_left: { mask: [0, 1, 3, 4, 6, 7], covers: (u) => u < 0.5 },
  half_right: { mask: [1, 2, 4, 5, 7, 8], covers: (u) => u >= 0.5 },
  border: { mask: [0, 1, 2, 3, 5, 6, 7, 8], covers: (u, v) => u < 0.12 || u >= 0.88 || v < 0.12 || v >= 0.88 },
  chevron: { mask: [4, 6, 8], covers: (u, v) => v >= 0.5 + Math.abs(u - 0.5) },
  triangle_top: { mask: [0, 2, 4], covers: (u, v) => v < 0.5 - Math.abs(u - 0.5) },
  corners: { mask: [0, 2, 6, 8], covers: (u, v) => (u < 0.3 || u >= 0.7) && (v < 0.3 || v >= 0.7) },
  circle: { mask: [4], covers: (u, v) => Math.hypot(u - 0.5, v - 0.5) < 0.22 },
};
export const PATTERN_NAMES = Object.keys(BANNER_PATTERNS);

export interface BannerDesign {
  base: string;
  layers: { pattern: string; color: string }[];
}

export const sanitizeBanner = (raw: unknown): BannerDesign => {
  const r = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const base = typeof r.base === 'string' && r.base in DYE_COLOURS ? r.base : 'white';
  const layers = (Array.isArray(r.layers) ? r.layers : [])
    .filter((l): l is { pattern: string; color: string } => typeof l === 'object' && l !== null && typeof (l as Record<string, unknown>).pattern === 'string' && (l as Record<string, unknown>).pattern as string in BANNER_PATTERNS && typeof (l as Record<string, unknown>).color === 'string' && (l as Record<string, unknown>).color as string in DYE_COLOURS)
    .slice(0, BANNER_LAYERS)
    .map((l) => ({ pattern: l.pattern, color: l.color }));
  return { base, layers };
};

/** Colour of one point of a banner (u, v in [0,1), v down). */
export const bannerColourAt = (d: BannerDesign, u: number, v: number): readonly [number, number, number] => {
  let c = DYE_COLOURS[d.base] ?? DYE_COLOURS.white!;
  for (const l of d.layers) if (BANNER_PATTERNS[l.pattern]?.covers(u, v)) c = DYE_COLOURS[l.color] ?? c;
  return c;
};

/**
 * Banner crafting on a 3x3 grid (row-major item ids, with the banner's design): one banner plus
 * dyes of one colour. A lone dye with a plain banner sets its base colour; otherwise the dye
 * positions must match a pattern mask exactly, which adds that layer.
 */
export const craftBanner = (cells: readonly (string | null)[], banner: BannerDesign | null, dyeColour: (item: string) => string | null): BannerDesign | null => {
  const bannerAt = cells.findIndex((c) => c === 'lw:banner');
  if (bannerAt < 0 || cells.filter((c) => c === 'lw:banner').length !== 1) return null;
  const design = banner ?? { base: 'white', layers: [] };
  const dyes = cells.map((c, i) => (c && c !== 'lw:banner' ? i : -1)).filter((i) => i >= 0);
  if (dyes.length === 0) return null;
  const colours = new Set(dyes.map((i) => dyeColour(cells[i]!)));
  if (colours.size !== 1 || colours.has(null)) return null;
  const color = [...colours][0]!;
  if (dyes.length === 1 && design.layers.length === 0 && cells.length === 4) return { base: color, layers: [] };
  if (cells.length !== 9) return dyes.length === 1 && design.layers.length === 0 ? { base: color, layers: [] } : null;
  if (design.layers.length >= BANNER_LAYERS) return null;
  for (const [name, p] of Object.entries(BANNER_PATTERNS)) {
    if (p.mask.length !== dyes.length || p.mask.includes(bannerAt)) continue;
    if (p.mask.every((m) => dyes.includes(m))) return { base: design.base, layers: [...design.layers, { pattern: name, color }] };
  }
  // One dye that matches no pattern position on a plain banner: dye the whole banner.
  if (dyes.length === 1 && design.layers.length === 0) return { base: color, layers: [] };
  return null;
};
