/**
 * Original procedural texture pipeline.
 *
 * Every tile is painted by code from a recipe in assets/textures.json: a generator name, a small
 * palette, and a few parameters. This is the game's actual art pipeline, not placeholder art:
 *
 * House style ("Loamwright look"):
 *   - 16x16 tiles, 3-5 tones per material, taken from the recipe palette (dark -> light).
 *   - Soft clustered mottling (value noise at two scales) instead of per-pixel static.
 *   - Crafted materials (planks, bricks) get a 1px lit top-left edge and shaded bottom-right edge.
 *   - Natural materials tile seamlessly: all noise wraps at the tile size.
 *   - Light is assumed to come from the upper left in every tile.
 *
 * The functions are pure (no DOM), so the asset validator and tests run them headlessly.
 */
import { mix32 } from '../../core/rng.ts';

export const TILE = 16;

export interface TextureRecipe {
  gen: string;
  /** Hex colours, dark to light unless the generator says otherwise. */
  colors: string[];
  seed?: number;
  /** Generator-specific options. */
  base?: string;
  scale?: number;
  density?: number;
  alpha?: number;
  /** Generator-specific decoration (see the 'framed' generator). */
  feature?: string;
  /** Marks a development-only texture (e.g. the missing-content marker). */
  dev?: boolean;
}

export type TextureSet = Record<string, TextureRecipe>;

type Rgb = [number, number, number];

const parseHex = (hex: string): Rgb => {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};

/** Wrapping value noise in [0,1): smooth blobs of the given cell size that tile at TILE. */
const valueNoise = (seed: number, x: number, y: number, cell: number): number => {
  const n = TILE / cell;
  const gx = x / cell;
  const gy = y / cell;
  const x0 = Math.floor(gx);
  const y0 = Math.floor(gy);
  const fx = gx - x0;
  const fy = gy - y0;
  const h = (ix: number, iy: number): number => mix32(seed ^ ((((ix % n) + n) % n) * 73856093) ^ ((((iy % n) + n) % n) * 19349663)) / 4294967296;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const a = h(x0, y0) + (h(x0 + 1, y0) - h(x0, y0)) * sx;
  const b = h(x0, y0 + 1) + (h(x0 + 1, y0 + 1) - h(x0, y0 + 1)) * sx;
  return a + (b - a) * sy;
};

const pixelHash = (seed: number, x: number, y: number): number => mix32(seed ^ (x * 374761393) ^ (y * 668265263)) / 4294967296;

class Tile {
  readonly data = new Uint8ClampedArray(TILE * TILE * 4);

  set(x: number, y: number, c: Rgb, a = 255): void {
    if (x < 0 || y < 0 || x >= TILE || y >= TILE) return;
    const i = (y * TILE + x) * 4;
    this.data[i] = c[0];
    this.data[i + 1] = c[1];
    this.data[i + 2] = c[2];
    this.data[i + 3] = a;
  }

  get(x: number, y: number): Rgb {
    const i = (((y % TILE) + TILE) % TILE * TILE + (((x % TILE) + TILE) % TILE)) * 4;
    return [this.data[i]!, this.data[i + 1]!, this.data[i + 2]!];
  }

  shade(x: number, y: number, factor: number): void {
    const c = this.get(x, y);
    const i = (y * TILE + x) * 4;
    this.data[i] = c[0] * factor;
    this.data[i + 1] = c[1] * factor;
    this.data[i + 2] = c[2] * factor;
  }
}

/** Picks a palette tone from a 0..1 value. */
const tone = (palette: Rgb[], v: number): Rgb => palette[Math.max(0, Math.min(palette.length - 1, Math.floor(v * palette.length)))]!;

/** Clustered mottling: the base of most natural materials. */
const mottle = (t: Tile, palette: Rgb[], seed: number, cell = 4, grain = 0.35): void => {
  for (let y = 0; y < TILE; y++) {
    for (let x = 0; x < TILE; x++) {
      const v = valueNoise(seed, x, y, cell) * (1 - grain) + valueNoise(seed + 7, x, y, 2) * grain * 0.6 + pixelHash(seed, x, y) * grain * 0.4;
      t.set(x, y, tone(palette, v));
    }
  }
};

type Generator = (t: Tile, palette: Rgb[], r: TextureRecipe, seed: number, lookup: (name: string) => Uint8ClampedArray) => void;

const GENERATORS: Record<string, Generator> = {
  /** Mottled natural surface: stone, dirt, sand, snow... */
  mottle: (t, p, r, seed) => mottle(t, p, seed, r.scale ?? 4, r.density ?? 0.35),

  /** Rounded cobbles separated by dark gaps. colors[0] is the gap colour. */
  cobble: (t, p, _r, seed) => {
    const gap = p[0]!;
    const stones = p.slice(1);
    for (let y = 0; y < TILE; y++) {
      for (let x = 0; x < TILE; x++) {
        // Nearest of a jittered 4x4 lattice of stone centres (wrapping).
        let best = 99, second = 99, id = 0;
        for (let gy = -1; gy <= 4; gy++) {
          for (let gx = -1; gx <= 4; gx++) {
            const wx = ((gx % 4) + 4) % 4, wy = ((gy % 4) + 4) % 4;
            const cx = gx * 4 + 1 + pixelHash(seed, wx, wy) * 2.5;
            const cy = gy * 4 + 1 + pixelHash(seed + 3, wx, wy) * 2.5;
            const d = Math.max(Math.abs(x - cx), Math.abs(y - cy)) + Math.hypot(x - cx, y - cy) * 0.5;
            if (d < best) {
              second = best;
              best = d;
              id = wy * 4 + wx;
            } else if (d < second) second = d;
          }
        }
        if (second - best < 0.9) t.set(x, y, gap);
        else t.set(x, y, tone(stones, pixelHash(seed + 11, id, 0) * 0.75 + pixelHash(seed, x, y) * 0.25));
      }
    }
  },

  /** Brick courses with mortar. colors[0] is mortar. */
  bricks: (t, p, _r, seed) => {
    const mortar = p[0]!;
    const body = p.slice(1);
    for (let y = 0; y < TILE; y++) {
      const course = Math.floor(y / 4);
      const offset = course % 2 === 0 ? 0 : 4;
      for (let x = 0; x < TILE; x++) {
        const bx = (x + offset) % 8;
        if (y % 4 === 3 || bx === 7) {
          t.set(x, y, mortar);
          continue;
        }
        const brick = Math.floor(((x + offset) % TILE) / 8) + course * 2;
        let v = pixelHash(seed, brick, 1) * 0.6 + pixelHash(seed, x, y) * 0.25;
        if (y % 4 === 0 || bx === 0) v += 0.25; // lit edge
        if (y % 4 === 2 || bx === 6) v -= 0.15; // shaded edge
        t.set(x, y, tone(body, v));
      }
    }
  },

  /** Horizontal boards with grain and seams. */
  planks: (t, p, _r, seed) => {
    for (let y = 0; y < TILE; y++) {
      const board = Math.floor(y / 4);
      const joint = Math.floor(pixelHash(seed, board, 5) * TILE);
      for (let x = 0; x < TILE; x++) {
        let v = 0.45 + (valueNoise(seed + board * 13, x, y * 4, 8) - 0.5) * 0.5 + (pixelHash(seed, x >> 1, y) - 0.5) * 0.2;
        if (y % 4 === 0) v += 0.2;
        if (y % 4 === 3) v = 0.02;
        if (x === joint && y % 4 !== 3) v = 0.08;
        t.set(x, y, tone(p, v));
      }
    }
  },

  /** Vertical bark ridges. */
  bark: (t, p, _r, seed) => {
    for (let x = 0; x < TILE; x++) {
      const ridge = pixelHash(seed, x, 0);
      for (let y = 0; y < TILE; y++) {
        const wobble = valueNoise(seed + 5, x * 2, y, 8);
        let v = ridge * 0.55 + wobble * 0.3 + pixelHash(seed, x, y >> 2) * 0.15;
        if (pixelHash(seed + 9, x, y >> 1) < 0.07) v = 0.02;
        t.set(x, y, tone(p, v));
      }
    }
  },

  /** Pale bark with dark horizontal dashes. colors: [dash, ...bark tones]. */
  bark_banded: (t, p, _r, seed) => {
    const dash = p[0]!;
    const body = p.slice(1);
    mottle(t, body, seed, 8, 0.25);
    for (let y = 1; y < TILE; y += 3) {
      for (let x = 0; x < TILE; x++) {
        const v = pixelHash(seed, x >> 1, y);
        if (v < 0.28) t.set(x, y + (v < 0.1 ? 1 : 0), dash);
      }
    }
  },

  /** Growth rings for log ends. colors: [bark, ...wood tones]. */
  rings: (t, p, _r, seed) => {
    const bark = p[0]!;
    const wood = p.slice(1);
    for (let y = 0; y < TILE; y++) {
      for (let x = 0; x < TILE; x++) {
        const d = Math.max(Math.abs(x - 7.5), Math.abs(y - 7.5));
        if (d > 6.6) t.set(x, y, bark);
        else t.set(x, y, tone(wood, (Math.floor(d) % 2 === 0 ? 0.3 : 0.7) + (pixelHash(seed, x, y) - 0.5) * 0.25));
      }
    }
  },

  /** Leaf clusters with see-through gaps. `density` is the covered fraction. */
  leaves: (t, p, r, seed) => {
    const cover = r.density ?? 0.72;
    for (let y = 0; y < TILE; y++) {
      for (let x = 0; x < TILE; x++) {
        const cluster = valueNoise(seed, x, y, 4) * 0.6 + pixelHash(seed, x, y) * 0.4;
        if (cluster > cover) t.set(x, y, p[0]!, 0);
        else t.set(x, y, tone(p, valueNoise(seed + 3, x, y, 2) * 0.7 + pixelHash(seed + 1, x, y) * 0.3));
      }
    }
  },

  /** Needle sprays: diagonal strokes, sparser than broad leaves. */
  needles: (t, p, r, seed) => {
    const cover = r.density ?? 0.66;
    for (let y = 0; y < TILE; y++) {
      for (let x = 0; x < TILE; x++) {
        const stroke = pixelHash(seed, (x + y) >> 1, (x - y + 32) >> 2);
        if (stroke > cover) t.set(x, y, p[0]!, 0);
        else t.set(x, y, tone(p, stroke / cover * 0.8 + pixelHash(seed + 2, x, y) * 0.2));
      }
    }
  },

  /** Ore nuggets over a base texture. */
  ore: (t, p, r, seed, lookup) => {
    t.data.set(lookup(r.base ?? 'stone'));
    const count = r.density ?? 6;
    for (let n = 0; n < count; n++) {
      const cx = 2 + Math.floor(pixelHash(seed, n, 1) * 12);
      const cy = 2 + Math.floor(pixelHash(seed, n, 2) * 12);
      const big = pixelHash(seed, n, 3) > 0.45;
      const cells: [number, number][] = big ? [[0, 0], [1, 0], [0, 1], [1, 1]] : [[0, 0], [1, 0]];
      for (const [dx, dy] of cells) {
        t.shade((cx + dx + 1) % TILE, (cy + dy + 1) % TILE, 0.7);
      }
      cells.forEach(([dx, dy], i) => t.set((cx + dx) % TILE, (cy + dy) % TILE, i === 0 ? p[p.length - 1]! : tone(p, pixelHash(seed, n * 7 + i, 4))));
    }
  },

  /** Horizontal strata (sandstone sides, baked clay). */
  strata: (t, p, _r, seed) => {
    for (let y = 0; y < TILE; y++) {
      const band = pixelHash(seed, 0, y >> 1);
      for (let x = 0; x < TILE; x++) {
        const wav = valueNoise(seed, x, y, 8) * 0.3;
        t.set(x, y, tone(p, band * 0.55 + wav + pixelHash(seed, x, y) * 0.15));
      }
    }
  },

  /** Greyscale grass blades for the top face (tinted by biome at draw time). */
  grass_top: (t, p, _r, seed) => {
    for (let y = 0; y < TILE; y++) {
      for (let x = 0; x < TILE; x++) {
        t.set(x, y, tone(p, valueNoise(seed, x, y, 4) * 0.5 + pixelHash(seed, x, y) * 0.5));
      }
    }
  },

  /**
   * Soil with a grass fringe. The alpha channel is a tint mask (255 = tinted grass, 0 = plain
   * soil); the block is drawn opaque, so alpha is free to carry it.
   */
  grass_side: (t, p, r, seed, lookup) => {
    t.data.set(lookup(r.base ?? 'dirt'));
    for (let i = 3; i < t.data.length; i += 4) t.data[i] = 0;
    for (let x = 0; x < TILE; x++) {
      const depth = 2 + Math.floor(pixelHash(seed, x, 0) * 3);
      for (let y = 0; y < depth; y++) t.set(x, y, tone(p, 0.35 + pixelHash(seed, x, y) * 0.6 - y * 0.08), 255);
    }
  },

  /** Tuft of blades growing from the bottom (cross-plant, cutout). */
  tuft: (t, p, r, seed) => {
    const blades = r.density ?? 9;
    for (let b = 0; b < blades; b++) {
      let x = 1 + Math.floor(pixelHash(seed, b, 0) * 14);
      const height = 5 + Math.floor(pixelHash(seed, b, 1) * 9);
      const lean = pixelHash(seed, b, 2) < 0.5 ? -1 : 1;
      for (let i = 0; i < height; i++) {
        t.set(x, TILE - 1 - i, tone(p, 0.25 + (i / height) * 0.7));
        if (i > 2 && pixelHash(seed, b, 10 + i) < 0.3) x += lean;
      }
    }
  },

  /** Fronds fanning out from a centre stem. */
  fern: (t, p, _r, seed) => {
    for (let side = -1; side <= 1; side += 2) {
      for (let f = 0; f < 4; f++) {
        const baseY = TILE - 2 - f * 3;
        for (let i = 0; i < 7 - f; i++) {
          const x = 8 + side * i - (side < 0 ? 1 : 0);
          const y = baseY - Math.floor(i * 0.6) + (pixelHash(seed, f, i) < 0.3 ? 1 : 0);
          t.set(x, y, tone(p, 0.3 + i * 0.1));
          if (i % 2 === 1) t.set(x, y - 1, tone(p, 0.8));
        }
      }
    }
    for (let y = 4; y < TILE; y++) t.set(7, y, tone(p, 0.2));
  },

  /** Stem with a flower head. colors: [stem dark, stem light, petal dark, petal light, centre]. */
  flower: (t, p, r, seed) => {
    const lean = pixelHash(seed, 1, 1) < 0.5 ? 0 : 1;
    for (let y = 7; y < TILE; y++) t.set(7 + (y > 11 ? lean : 0), y, y % 3 === 0 ? p[0]! : p[1]!);
    t.set(6, 11, p[1]!);
    t.set(5, 10, p[0]!);
    t.set(9, 12, p[1]!);
    const shape = r.scale ?? 0;
    if (shape === 1) {
      // Bell: a drooping cup.
      for (const [x, y, c] of [[6, 4, 2], [7, 3, 3], [8, 4, 2], [6, 5, 3], [7, 5, 3], [8, 5, 3], [5, 6, 2], [6, 6, 3], [8, 6, 3], [9, 6, 2], [7, 6, 4]] as const) t.set(x, y, p[c]!);
    } else {
      // Rosette: petals around a centre.
      for (const [x, y] of [[7, 3], [6, 4], [8, 4], [5, 5], [9, 5], [6, 6], [8, 6], [7, 7]] as const) t.set(x, y, pixelHash(seed, x, y) < 0.5 ? p[2]! : p[3]!);
      t.set(7, 4, p[3]!);
      t.set(6, 5, p[3]!);
      t.set(8, 5, p[3]!);
      t.set(7, 6, p[2]!);
      t.set(7, 5, p[4]!);
    }
  },

  /** Bare branching twigs. */
  shrub: (t, p, _r, seed) => {
    const branch = (x: number, y: number, dx: number, len: number, depth: number): void => {
      for (let i = 0; i < len; i++) {
        t.set(Math.round(x), y, tone(p, 0.3 + pixelHash(seed, Math.round(x), y) * 0.6));
        y--;
        x += dx * (0.4 + pixelHash(seed, i, depth) * 0.5);
        if (depth < 2 && i > 1 && pixelHash(seed, i + depth * 9, 7) < 0.45) branch(x, y, -dx, len - i, depth + 1);
      }
    };
    branch(7, TILE - 1, -1, 9, 0);
    branch(8, TILE - 1, 1, 8, 0);
  },

  /** Mushroom. colors: [stalk dark, stalk light, cap dark, cap light, spots]. */
  mushroom: (t, p, _r, seed) => {
    for (let y = 9; y < TILE; y++) {
      t.set(7, y, p[1]!);
      t.set(8, y, p[0]!);
    }
    for (let y = 4; y <= 8; y++) {
      const half = y === 4 ? 2 : y <= 6 ? 4 : y === 7 ? 5 : 4;
      for (let x = 8 - half; x < 8 + half; x++) t.set(x, y, y === 8 ? p[0]! : x < 8 ? p[3]! : p[2]!);
    }
    for (let n = 0; n < 4; n++) t.set(5 + Math.floor(pixelHash(seed, n, 0) * 6), 5 + Math.floor(pixelHash(seed, n, 1) * 2), p[4]!);
  },

  /** Frame with faint diagonal glints; the pane itself is fully transparent. */
  glass: (t, p, _r) => {
    for (let i = 0; i < TILE; i++) {
      for (const [x, y] of [[i, 0], [i, TILE - 1], [0, i], [TILE - 1, i]] as const) t.set(x, y, i % 5 === 2 ? p[1]! : p[0]!);
    }
    for (const [x, y] of [[3, 5], [4, 4], [5, 3], [10, 12], [11, 11], [4, 6], [5, 5]] as const) t.set(x, y, p[2]!, 150);
  },

  /** Translucent fluid surface with soft ripples. `alpha` sets opacity. */
  fluid: (t, p, r, seed) => {
    const a = Math.round((r.alpha ?? 0.7) * 255);
    for (let y = 0; y < TILE; y++) {
      for (let x = 0; x < TILE; x++) {
        const ripple = valueNoise(seed, x + Math.floor(valueNoise(seed + 4, x, y, 8) * 4), y * 2, 8);
        t.set(x, y, tone(p, ripple * 0.8 + pixelHash(seed, x, y) * 0.2), a);
      }
    }
  },

  /** Translucent solid with crack lines. */
  ice: (t, p, r, seed) => {
    const a = Math.round((r.alpha ?? 0.8) * 255);
    for (let y = 0; y < TILE; y++) {
      for (let x = 0; x < TILE; x++) t.set(x, y, tone(p, 0.35 + valueNoise(seed, x, y, 8) * 0.4), a);
    }
    let x = 2;
    for (let y = 0; y < TILE; y++) {
      t.set(x, y, p[p.length - 1]!, 255);
      if (pixelHash(seed, x, y) < 0.5) x = (x + 1) % TILE;
      if (y === 7) x = (x + 7) % TILE;
    }
  },

  /** Torch: a 2px shaft in the tile centre with a flame on top. colors: [wood dark, wood light, ember, flame, core]. */
  torch: (t, p) => {
    for (let y = 9; y < TILE; y++) {
      t.set(7, y, p[1]!);
      t.set(8, y, p[0]!);
    }
    t.set(7, 6, p[3]!);
    t.set(8, 6, p[4]!);
    t.set(7, 7, p[4]!);
    t.set(8, 7, p[3]!);
    t.set(7, 8, p[2]!);
    t.set(8, 8, p[2]!);
  },

  /**
   * A base texture inside a 1px frame, with an optional feature drawn on top:
   *   grid (crafting surface), latch (container clasp), mouth (furnace opening), tools (hanging tools).
   * colors[0] is the frame; the rest belong to the feature.
   */
  framed: (t, p, r, _seed, lookup) => {
    t.data.set(lookup(r.base ?? 'stone'));
    for (let i = 0; i < TILE; i++) {
      for (const [x, y] of [[i, 0], [i, TILE - 1], [0, i], [TILE - 1, i]] as const) t.set(x, y, p[0]!);
    }
    for (let i = 1; i < TILE - 1; i++) {
      t.shade(i, 1, 1.15);
      t.shade(1, i, 1.1);
      t.shade(i, TILE - 2, 0.8);
      t.shade(TILE - 2, i, 0.85);
    }
    switch (r.feature) {
      case 'grid':
        for (let i = 1; i < TILE - 1; i++) for (const k of [5, 10]) {
          t.set(i, k, p[1]!);
          t.set(k, i, p[1]!);
        }
        break;
      case 'latch':
        for (let y = 6; y <= 9; y++) for (let x = 7; x <= 8; x++) t.set(x, y, y === 6 ? p[1]! : p[2]!);
        for (let x = 1; x < TILE - 1; x++) t.set(x, 5, p[0]!);
        break;
      case 'mouth':
        for (let y = 8; y <= 12; y++) for (let x = 4; x <= 11; x++) t.set(x, y, p[1]!);
        for (let x = 5; x <= 10; x++) t.set(x, 12, x % 2 === 0 ? p[2]! : p[1]!);
        for (let x = 4; x <= 11; x++) t.set(x, 7, p[0]!);
        break;
      case 'hollow':
        // Looking down into a box: the floor in shadow, darker toward the walls.
        for (let y = 1; y < TILE - 1; y++) {
          for (let x = 1; x < TILE - 1; x++) {
            const edge = Math.min(x, y, TILE - 1 - x, TILE - 1 - y);
            t.shade(x, y, edge <= 1 ? 0.62 : edge === 2 ? 0.5 : 0.42);
          }
        }
        break;
      case 'mouth_lit':
        // The same opening with a fire inside: embers along the bottom, flame tongues above.
        for (let y = 8; y <= 12; y++) for (let x = 4; x <= 11; x++) t.set(x, y, p[1]!);
        for (let x = 4; x <= 11; x++) {
          const h = 1 + ((x * 7 + 3) % 4);
          for (let k = 0; k < h; k++) t.set(x, 12 - k, k === 0 ? p[4]! : k === h - 1 ? p[3]! : p[2]!);
        }
        for (let x = 4; x <= 11; x++) t.set(x, 7, p[0]!);
        // Warm glow on the frame around the opening.
        for (let x = 3; x <= 12; x++) t.shade(x, 13, 1.35);
        break;
      case 'eye':
        // A round dark opening (dispensers): a ring with a shadowed middle.
        for (let y = 3; y <= 12; y++) for (let x = 3; x <= 12; x++) {
          const r = Math.hypot(x - 7.5, y - 7.5);
          if (r < 4.6) t.set(x, y, r > 3.6 ? p[0]! : p[1]!);
        }
        if (p[2]) t.set(6, 6, p[2]);
        break;
      case 'slot':
        // A wide letterbox opening (droppers).
        for (let y = 6; y <= 9; y++) for (let x = 3; x <= 12; x++) t.set(x, y, y === 6 || x === 3 || x === 12 ? p[0]! : p[1]!);
        break;
      case 'tools':
        // A saw blade and a hammer head hanging on the side.
        for (let x = 3; x <= 7; x++) t.set(x, 5, p[1]!);
        for (let x = 3; x <= 7; x += 2) t.set(x, 6, p[2]!);
        for (let y = 4; y <= 10; y++) t.set(11, y, p[0]!);
        for (let x = 9; x <= 13; x++) t.set(x, 4, p[2]!);
        break;
      default:
        break;
    }
  },

  /** Young tree: a thin stem with a few leaf clusters. colors: [stem, ...leaf tones]. */
  sapling: (t, p, _r, seed) => {
    for (let y = 8; y < TILE; y++) t.set(7 + (y > 12 ? 0 : (y % 3 === 0 ? 1 : 0)), y, p[0]!);
    const leaves = p.slice(1);
    for (let n = 0; n < 26; n++) {
      const a = pixelHash(seed, n, 0) * Math.PI * 2;
      const d = pixelHash(seed, n, 1) * 4.5;
      const x = Math.round(7.5 + Math.cos(a) * d);
      const y = Math.round(6 + Math.sin(a) * d * 0.8);
      t.set(x, y, tone(leaves, pixelHash(seed, n, 2)));
    }
  },

  /* ------------------------------ item icons (transparent background) ------------------------------ */

  /** A diagonal stick. colors: [dark, mid, light]. */
  stick: (t, p) => {
    for (let i = 2; i <= 13; i++) {
      t.set(i, 15 - i, p[1]!);
      t.set(i + 1, 15 - i, p[0]!);
      t.set(i - 1, 15 - i, i % 3 === 0 ? p[2]! : p[1]!);
    }
  },

  /** A rounded lump (raw ore, coal, clay). colors dark -> light. */
  lump: (t, p, _r, seed) => {
    for (let y = 0; y < TILE; y++) {
      for (let x = 0; x < TILE; x++) {
        const dx = (x - 7.5) / 5.6, dy = (y - 8.5) / 4.8;
        const wobble = (valueNoise(seed, x, y, 4) - 0.5) * 0.5;
        if (dx * dx + dy * dy > 1 + wobble) continue;
        // Lit from the upper left: brighter toward that side, darker at the lower right rim.
        const light = 0.55 - dx * 0.25 - dy * 0.3 + (pixelHash(seed, x, y) - 0.5) * 0.35;
        t.set(x, y, tone(p, light));
      }
    }
  },

  /**
   * Bedding. feature "foot": a quilted blanket; "head": blanket with a pale pillow in the middle;
   * "side": blanket over a wooden frame. colors: [dark, mid, light, pillow/frame].
   */
  blanket: (t, p, r, seed) => {
    const cloth = p.slice(0, 3);
    for (let y = 0; y < TILE; y++) {
      for (let x = 0; x < TILE; x++) {
        // Quilting: a diamond stitch pattern with a little weave noise.
        const stitch = (x + y) % 6 === 0 || (x - y + 64) % 6 === 0;
        t.set(x, y, tone(cloth, stitch ? 0.1 : 0.55 + (pixelHash(seed, x, y) - 0.5) * 0.35));
      }
    }
    if (r.feature === 'head') {
      for (let y = 3; y <= 12; y++) {
        for (let x = 3; x <= 12; x++) {
          const edge = x === 3 || x === 12 || y === 3 || y === 12;
          const c = p[3]!;
          t.set(x, y, edge ? [c[0] * 0.8, c[1] * 0.8, c[2] * 0.8] : c);
        }
      }
    } else if (r.feature === 'side') {
      // The lower part of the side is the frame.
      for (let y = 10; y < TILE; y++) for (let x = 0; x < TILE; x++) t.set(x, y, y === 10 ? [p[3]![0] * 0.7, p[3]![1] * 0.7, p[3]![2] * 0.7] : p[3]!);
    }
  },

  /** Falling rain: thin streaks that fade out behind the drop. colors: [streak]. */
  rain: (t, p, _r, seed) => {
    for (let i = 0; i < TILE * TILE; i++) t.set(i % TILE, Math.floor(i / TILE), p[0]!, 0);
    for (let k = 0; k < 5; k++) {
      const x = (k * 3 + Math.floor(pixelHash(seed, k, 0) * 3)) % TILE;
      const y0 = Math.floor(pixelHash(seed, k, 1) * TILE);
      const len = 5 + Math.floor(pixelHash(seed, k, 2) * 6);
      // Clear at the tail, brightest at the drop.
      for (let j = 0; j < len; j++) t.set(x, (y0 + j) % TILE, p[0]!, Math.round(20 + (130 * (j + 1)) / len));
    }
  },

  /** The ring a raindrop leaves where it lands. colors: [ring]. */
  ripple: (t, p) => {
    for (let y = 0; y < TILE; y++) for (let x = 0; x < TILE; x++) t.set(x, y, p[0]!, Math.round(150 * Math.max(0, 1 - Math.abs(Math.hypot(x - 7.5, y - 7.5) - 6.2))));
  },

  /** Falling snow: soft white flakes on transparent. */
  snow_flakes: (t, p, _r, seed) => {
    for (let i = 0; i < TILE * TILE; i++) t.set(i % TILE, Math.floor(i / TILE), p[0]!, 0);
    for (let k = 0; k < 7; k++) {
      const x = Math.floor(pixelHash(seed, k, 0) * (TILE - 1));
      const y = Math.floor(pixelHash(seed, k, 1) * (TILE - 1));
      t.set(x, y, p[0]!, 255);
      if (k % 2 === 0) t.set(x + 1, y, p[0]!, 255);
    }
  },

  /** A cut of meat with a bone end. colors: [dark, mid, light, fat/highlight]. */
  meat: (t, p, _r, seed) => {
    for (let y = 0; y < TILE; y++) {
      for (let x = 0; x < TILE; x++) {
        const dx = (x - 7) / 5.8, dy = (y - 8.5) / 4.2;
        if (dx * dx + dy * dy > 1 + (valueNoise(seed, x, y, 4) - 0.5) * 0.3) continue;
        const marbled = pixelHash(seed, x, y) > 0.86;
        t.set(x, y, marbled ? p[3]! : tone(p.slice(0, 3), 0.6 - dx * 0.25 - dy * 0.3));
      }
    }
    // Bone sticking out to the lower right.
    for (let i = 0; i < 3; i++) t.set(12 + i, 11 + i, [235, 228, 210]);
    t.set(15, 13, [250, 245, 232]);
    t.set(14, 15, [250, 245, 232]);
  },

  /** A single feather on a diagonal quill. colors: [shade, mid, light, quill]. */
  feather: (t, p) => {
    for (let i = 2; i <= 13; i++) {
      t.set(i, 15 - i, p[3]!);
      const w = i < 5 ? 1 : i > 11 ? 1 : 2;
      for (let k = 1; k <= w + 1; k++) {
        t.set(i - k, 15 - i - k + 1, tone(p.slice(0, 3), 0.8));
        t.set(i + k - 1, 15 - i + k, tone(p.slice(0, 3), 0.35));
      }
    }
  },

  /**
   * A creature's face over its hide: two eyes plus a feature ("muzzle", "snout", "tusks", "bird").
   * colors: [pupil, eye white, feature]. The whole tile is the front of the head.
   */
  creature_face: (t, p, r, _seed, lookup) => {
    t.data.set(lookup(r.base ?? 'stone'));
    const eye = (x: number, y: number): void => {
      t.set(x, y, p[1]!);
      t.set(x + 1, y, p[0]!);
      t.set(x, y + 1, p[0]!);
      t.set(x + 1, y + 1, p[0]!);
    };
    if (r.feature === 'snout') {
      for (let y = 3; y <= 12; y++) for (let x = 2; x <= 13; x++) t.set(x, y, y === 3 || y === 12 || x === 2 || x === 13 ? p[1]! : p[2]!);
      for (const x of [5, 9]) for (let y = 6; y <= 9; y++) t.set(x, y, p[0]!), t.set(x + 1, y, p[0]!);
      return;
    }
    eye(3, 5);
    eye(11, 5);
    if (r.feature === 'muzzle') {
      for (let y = 10; y <= 15; y++) for (let x = 4; x <= 11; x++) t.set(x, y, y === 10 ? t.get(x, y) : p[2]!);
      t.set(5, 12, p[0]!);
      t.set(10, 12, p[0]!);
    } else if (r.feature === 'tusks') {
      for (const x of [3, 12]) for (let y = 11; y <= 14; y++) t.set(x, y, p[1]!);
    } else if (r.feature === 'glare') {
      // Narrow glowing eyes and a dark mouth line.
      for (const x of [3, 11]) for (let k = 0; k < 3; k++) t.set(x + k, 6, k === 1 ? p[1]! : p[0]!);
      for (let x = 5; x <= 10; x++) t.set(x, 11, p[2]!);
    } else if (r.feature === 'many_eyes') {
      for (const [x, y] of [[3, 4], [6, 3], [9, 3], [12, 4], [4, 7], [11, 7]] as const) {
        t.set(x, y, p[0]!);
        t.set(x, y + 1, p[1]!);
      }
    } else if (r.feature === 'kind') {
      // Brows, a broad nose and a little smile (villagers).
      for (const x of [3, 11]) for (let k = 0; k < 2; k++) t.set(x + k, 4, p[2]!);
      for (let y = 7; y <= 10; y++) for (let x = 7; x <= 8; x++) t.set(x, y, tone([p[2]!, p[1]!], y === 7 ? 0.9 : 0.2));
      for (let x = 6; x <= 9; x++) t.set(x, 12, p[0]!);
      t.set(5, 11, p[0]!);
      t.set(10, 11, p[0]!);
    } else if (r.feature === 'bird') {
      for (let x = 6; x <= 9; x++) t.set(x, 11, p[2]!);
    }
  },

  /** A wooden shield with an iron rim and boss. colors: [dark, wood, light wood, iron]. */
  shield: (t, p) => {
    for (let y = 1; y <= 14; y++) {
      const half = y <= 8 ? 6 : 6 - Math.floor((y - 8) * 0.95);
      for (let x = 8 - half; x < 8 + half; x++) {
        const rim = y === 1 || x === 8 - half || x === 7 + half || y === 14;
        const boss = Math.hypot(x - 7.5, y - 6.5) < 2.3;
        t.set(x, y, rim ? p[3]! : boss ? p[3]! : (x & 3) === 0 ? p[0]! : p[(x >> 2) & 1 ? 2 : 1]!);
      }
    }
  },

  /** A short bow with its string. colors: [dark wood, wood, light wood, string]. */
  bow: (t, p) => {
    for (let i = 0; i < 12; i++) {
      // An arc from lower left to upper right, bowed toward the upper left.
      const x = 2 + i;
      const y = 13 - i;
      const bulge = Math.round(Math.sin((i / 11) * Math.PI) * 2.2);
      t.set(x - bulge, y - bulge, tone(p.slice(0, 3), 0.7));
      t.set(x - bulge + 1, y - bulge, tone(p.slice(0, 3), 0.3));
    }
    for (let i = 0; i <= 11; i++) t.set(3 + i, 14 - i, p[3]!);
  },

  /** An arrow on the diagonal. colors: [shaft dark, shaft light, head, fletching]. */
  arrow: (t, p) => {
    for (let i = 3; i <= 12; i++) {
      t.set(i, 15 - i, p[1]!);
      t.set(i + 1, 15 - i, p[0]!);
    }
    for (const [x, y] of [[12, 3], [13, 2], [13, 3], [12, 2], [11, 2], [13, 4]] as const) t.set(x, y, p[2]!);
    for (const [x, y] of [[2, 12], [3, 13], [2, 13], [1, 12], [3, 14], [1, 13]] as const) t.set(x, y, p[3]!);
  },

  /** Flames licking upward on transparent. colors: dark red -> pale yellow. */
  flames: (t, p, _r, seed) => {
    for (let i = 0; i < TILE * TILE; i++) t.set(i % TILE, Math.floor(i / TILE), p[0]!, 0);
    for (let x = 0; x < TILE; x++) {
      const h = 6 + Math.floor(valueNoise(seed, x, 0, 3) * 9);
      for (let k = 0; k < h; k++) {
        const y = TILE - 1 - k;
        const v = 1 - k / h;
        // Hotter (paler) at the core of each tongue.
        const core = Math.abs(((x + seed) % 5) - 2) < 1 ? 0.25 : 0;
        t.set(x, y, tone(p, Math.min(0.99, v * 0.85 + core)));
      }
    }
  },

  /** A keg: wooden staves with dark hoops and a warning band. colors: [wood dark, wood, wood light, hoop, band]. */
  keg: (t, p) => {
    for (let y = 0; y < TILE; y++) for (let x = 0; x < TILE; x++) t.set(x, y, tone(p.slice(0, 3), x % 4 === 0 ? 0.1 : 0.5 + (x % 4) * 0.12));
    for (const y of [2, 13]) for (let x = 0; x < TILE; x++) t.set(x, y, p[3]!);
    for (let y = 6; y <= 9; y++) for (let x = 0; x < TILE; x++) t.set(x, y, y === 6 || y === 9 ? p[3]! : p[4]!);
  },

  /** The keg's lid: rings of wood with a fuse in the middle. colors: [wood dark, wood, wood light, hoop, fuse]. */
  keg_top: (t, p) => {
    for (let y = 0; y < TILE; y++) for (let x = 0; x < TILE; x++) {
      const r = Math.hypot(x - 7.5, y - 7.5);
      t.set(x, y, r > 7 ? p[3]! : tone(p.slice(0, 3), (Math.floor(r) % 3) / 3 + 0.2));
    }
    for (let y = 5; y <= 8; y++) t.set(8, y, p[4]!);
    t.set(8, 4, [255, 160, 40]);
  },

  /** A steel striker with a flint chip. colors: [dark, steel, light, flint]. */
  striker: (t, p) => {
    for (let x = 3; x <= 12; x++) for (let y = 9; y <= 11; y++) t.set(x, y, tone(p.slice(0, 3), y === 9 ? 0.9 : y === 11 ? 0.1 : 0.5));
    for (let y = 5; y <= 8; y++) for (let x = 3; x <= 4; x++) t.set(x, y, p[1]!);
    for (const [x, y] of [[8, 5], [9, 5], [8, 6], [9, 6], [10, 6], [9, 7]] as const) t.set(x, y, p[3]!);
  },

  /** Tilled soil: dark furrow lines across mottled earth. colors: dark -> light. */
  furrows: (t, p, _r, seed) => {
    mottle(t, p, seed, 3, 0.4);
    for (let y = 0; y < TILE; y++) if (y % 4 === 1) for (let x = 0; x < TILE; x++) t.set(x, y, p[0]!);
    for (let y = 0; y < TILE; y++) if (y % 4 === 2) for (let x = 0; x < TILE; x++) t.shade(x, y, 0.8);
  },

  /** Cereal stalks; `scale` 0..3 is the growth stage (taller, ears at the top when ripe). */
  stalks: (t, p, r, seed) => {
    const stage = r.scale ?? 3;
    const top = 13 - stage * 3;
    for (const x0 of [2, 5, 8, 11, 14]) {
      const x = x0 + Math.floor(pixelHash(seed, x0, 0) * 2) - 1;
      for (let y = TILE - 1; y >= top; y--) t.set(x, y, y > 12 ? p[2]! : p[0]!);
      if (stage >= 2) for (let y = top; y < top + 3; y++) t.set(x + 1, y, p[1]!);
    }
  },

  /** Leafy root crop tops; `scale` 0..3 is the stage, showing the root at the base when grown. */
  leafy: (t, p, r, seed) => {
    const stage = r.scale ?? 3;
    const h = 4 + stage * 3;
    for (let n = 0; n < 10 + stage * 6; n++) {
      const x = Math.floor(pixelHash(seed, n, 0) * 12) + 2;
      const y = TILE - 1 - Math.floor(pixelHash(seed, n, 1) * h);
      t.set(x, y, pixelHash(seed, n, 2) > 0.5 ? p[0]! : p[1]!);
      t.set(x, Math.min(TILE - 1, y + 1), p[0]!);
    }
    if (stage === 3) for (const x of [5, 6, 9, 10]) t.set(x, TILE - 1, p[2]!);
  },

  /** A small heap of seeds. colors: dark -> light. */
  seeds: (t, p, _r, seed) => {
    for (let n = 0; n < 9; n++) {
      const x = 4 + Math.floor(pixelHash(seed, n, 0) * 8);
      const y = 6 + Math.floor(pixelHash(seed, n, 1) * 6);
      t.set(x, y, p[2]!);
      t.set(x + 1, y, p[1]!);
      t.set(x, y + 1, p[0]!);
    }
  },

  /** A loaf of bread. colors: dark crust -> light crumb. */
  loaf: (t, p) => {
    for (let y = 5; y <= 12; y++) {
      const half = Math.round(Math.sqrt(Math.max(0, 1 - ((y - 8.5) / 4) ** 2)) * 6.5);
      for (let x = 8 - half; x < 8 + half; x++) t.set(x, y, tone(p, y <= 6 ? 0.9 : y >= 11 ? 0.1 : 0.55));
    }
    for (const x of [5, 8, 11]) t.set(x, 6, p[1]!);
  },

  /** A tapering root with leaves. colors: [dark, mid, light, leaf]. */
  root: (t, p) => {
    for (let i = 0; i < 10; i++) {
      const w = Math.max(0, 3 - Math.floor(i / 3));
      for (let k = -w; k <= w; k++) t.set(6 + i + k, 5 + i - k, tone(p.slice(0, 3), 0.5 - k * 0.15));
    }
    for (const [x, y] of [[4, 4], [3, 3], [5, 2], [4, 1], [6, 3], [2, 5]] as const) t.set(x, y, p[3]!);
  },

  /** A round compass. colors: [rim dark, rim light, face, needle, needle tail]. */
  compass: (t, p) => {
    for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
      const d = Math.hypot(x - 7.5, y - 7.5);
      if (d < 7) t.set(x, y, d > 6 ? p[0]! : d > 5 ? p[1]! : p[2]!);
    }
    for (let i = 0; i < 4; i++) { t.set(8 + i, 7 - i, p[3]!); t.set(7 - i, 8 + i, p[4]!); }
    t.set(8, 6, p[3]!); t.set(7, 9, p[4]!);
  },

  /** A stoppered flask. colors: [glass edge, glass shine, cork, contents, contents light]. */
  flask: (t, p) => {
    for (let x = 6; x <= 9; x++) { t.set(x, 1, p[2]!); t.set(x, 2, p[2]!); }
    for (let y = 3; y <= 14; y++) {
      const half = y < 6 ? 2 : y === 6 ? 3 : y === 7 || y === 14 ? 4 : 5;
      for (let x = 8 - half; x < 8 + half; x++) {
        const edge = x === 8 - half || x === 7 + half || y === 14;
        t.set(x, y, edge ? p[0]! : y >= 8 ? (y === 8 || (x + y * 3) % 7 === 0 ? p[4]! : p[3]!) : p[1]!);
      }
    }
    t.set(5, 9, p[1]!); t.set(5, 10, p[1]!);
  },

  /** A pail, optionally full. colors: [dark metal, metal, light metal, contents]. */
  bucket: (t, p) => {
    for (let y = 5; y <= 13; y++) {
      const inset = Math.floor((y - 5) / 3);
      for (let x = 3 + inset; x <= 12 - inset; x++) t.set(x, y, tone(p.slice(0, 3), x === 3 + inset ? 0.9 : x === 12 - inset || y === 13 ? 0.1 : 0.55));
    }
    for (let x = 4; x <= 11; x++) t.set(x, 5, p[3]!);
    for (let x = 3; x <= 12; x++) t.set(x, 4, p[0]!);
    for (let i = 0; i < 7; i++) t.set(4 + i, 2 + Math.round(Math.abs(i - 3) * 0.5), p[1]!);
  },

  /** A small raft seen from above at an angle. colors: wood dark -> light. */
  raft_icon: (t, p) => {
    for (let y = 5; y <= 12; y++) {
      for (let x = 2; x <= 13; x++) {
        const plank = Math.floor((x - 2) / 3);
        t.set(x, y, tone(p, y === 12 ? 0.05 : x % 3 === 1 ? 0.3 : 0.55 + (plank % 2) * 0.25));
      }
    }
    for (let x = 2; x <= 13; x++) t.set(x, 4, p[0]!);
  },

  /** A fishing pole with line and float. colors: [rod dark, rod light, line, float]. */
  pole: (t, p) => {
    for (let i = 1; i <= 13; i++) {
      t.set(i, 15 - i, p[1]!);
      t.set(i + 1, 15 - i, p[0]!);
    }
    for (let y = 2; y <= 11; y++) t.set(14, y, p[2]!);
    t.set(14, 12, p[3]!);
    t.set(13, 12, p[3]!);
    t.set(14, 13, p[3]!);
  },

  /** A fish facing left. colors: dark -> light (belly). */
  fish: (t, p) => {
    for (let y = 4; y <= 11; y++) {
      const half = Math.round(Math.sqrt(Math.max(0, 1 - ((y - 7.5) / 4) ** 2)) * 5.5);
      for (let x = 7 - half; x <= 7 + half; x++) t.set(x, y, tone(p, y >= 9 ? 0.9 : y <= 5 ? 0.15 : 0.5));
    }
    for (let y = 4; y <= 11; y++) for (let x = 13; x <= 14; x++) if (Math.abs(y - 7.5) > (14 - x) * 1.2) t.set(x, y, p[1]!);
    t.set(3, 6, [16, 16, 16]);
  },

  /** A round fruit with a stem and a leaf. colors: [skin dark, mid, light, highlight, stem, leaf]. */
  fruit: (t, p, _r, seed) => {
    const skin = p.slice(0, 4);
    for (let y = 0; y < TILE; y++) {
      for (let x = 0; x < TILE; x++) {
        const dx = (x - 7.5) / 5.5, dy = (y - 9) / 5.2;
        // A slight dent at the top where the stem goes in.
        const dent = y < 6 && Math.abs(x - 7.5) < 1.5 ? 0.25 : 0;
        if (dx * dx + dy * dy > 1 - dent) continue;
        const light = 0.62 - dx * 0.3 - dy * 0.32 + (pixelHash(seed, x, y) - 0.5) * 0.12;
        t.set(x, y, tone(skin, light));
      }
    }
    t.set(5, 6, p[3]!);
    t.set(5, 7, p[3]!);
    for (let y = 1; y <= 4; y++) t.set(8 - (y > 2 ? 0 : 1) + 1, y, p[4]!);
    for (const [x, y] of [[10, 2], [11, 2], [11, 3], [12, 3], [10, 3]] as const) t.set(x, y, p[5]!);
  },

  /** A mushroom cap seen from the side with a short stalk, browned. colors: cap dark -> light, then stalk. */
  cap: (t, p, _r, seed) => {
    const cap = p.slice(0, 4);
    for (let y = 3; y <= 9; y++) {
      const half = Math.round(Math.sqrt(Math.max(0, 1 - ((9 - y) / 6.5) ** 2)) * 6.5);
      for (let x = 8 - half; x < 8 + half; x++) {
        const v = 0.7 - ((x - 8) / 7) * 0.3 - (y - 6) * 0.06 + (pixelHash(seed, x, y) - 0.5) * 0.25;
        t.set(x, y, tone(cap, y === 9 ? 0.05 : v));
      }
    }
    for (let y = 10; y <= 13; y++) for (let x = 6; x <= 9; x++) t.set(x, y, x === 9 || y === 13 ? cap[1]! : p[4]!);
  },

  /** A bar with a bevelled top. colors dark -> light. */
  ingot: (t, p) => {
    for (let y = 5; y <= 11; y++) {
      const inset = y <= 6 ? 2 : 0;
      for (let x = 2 + inset; x <= 13 - inset + (y > 6 ? 0 : 1); x++) {
        let v = 0.5;
        if (y <= 6) v = 0.95;
        else if (y === 11 || x === 13) v = 0.05;
        else if (x === 2 || y === 7) v = 0.75;
        t.set(x, y, tone(p, v));
      }
    }
  },

  /** A faceted gem. colors dark -> light. */
  gem: (t, p) => {
    for (let y = 3; y <= 13; y++) {
      const half = y <= 6 ? (y - 3) * 2 + 2 : 13 - y + 1;
      for (let x = 8 - half; x < 8 + half; x++) {
        const facet = y <= 6 ? (x < 8 ? 0.95 : 0.7) : x < 8 ? 0.45 : 0.15;
        t.set(x, y, tone(p, facet));
      }
    }
    t.set(6, 5, p[p.length - 1]!);
  },

  /** A jagged sliver. colors dark -> light. */
  shard: (t, p, _r, seed) => {
    for (let y = 2; y <= 14; y++) {
      const w = Math.max(1, Math.round(3.5 - Math.abs(y - 8) * 0.35 + pixelHash(seed, 0, y) * 1.5));
      const cx = 5 + Math.round((y - 2) * 0.45);
      for (let x = cx - w; x <= cx + w; x++) t.set(x, y, tone(p, x < cx ? 0.85 : x === cx ? 0.6 : 0.25));
    }
  },

  /**
   * A hand tool: diagonal handle plus a head chosen by `feature`.
   * colors: [head dark, head mid, head light, head highlight, handle dark, handle light].
   */
  tool: (t, p, r) => {
    const head = p.slice(0, 4);
    const handleDark = p[4]!;
    const handleLight = p[5]!;
    const kind = r.feature ?? 'pickaxe';
    const handleTop = kind === 'sword' ? 4 : kind === 'shears' ? 0 : 6;
    if (kind !== 'shears') {
      for (let i = 1; i <= 15 - handleTop - 1; i++) {
        t.set(i, 15 - i, handleLight);
        t.set(i + 1, 15 - i, handleDark);
      }
    }
    const px = (x: number, y: number, v: number): void => t.set(x, y, tone(head, v));
    switch (kind) {
      case 'pickaxe':
        for (let i = 0; i < 11; i++) {
          // An arc from upper left to lower right, crossing the handle top.
          const x = 3 + i;
          const y = Math.round(2 + Math.abs(i - 5) * 0.55 + (i > 5 ? (i - 5) * 0.55 : 0));
          px(x, y, 0.85);
          px(x, y + 1, i < 2 || i > 8 ? 0.3 : 0.55);
        }
        break;
      case 'axe':
        for (let y = 2; y <= 8; y++) for (let x = 8; x <= 12 - Math.abs(y - 5) * 0.5; x++) px(x, y, x === 8 ? 0.95 : y > 6 ? 0.3 : 0.6);
        break;
      case 'shovel':
        for (let y = 2; y <= 7; y++) for (let x = 9; x <= 13; x++) if (!(y === 2 && (x === 9 || x === 13))) px(x, y, x === 9 ? 0.9 : y === 7 ? 0.3 : 0.6);
        break;
      case 'hoe':
        for (let x = 7; x <= 12; x++) px(x, 4, 0.8);
        for (let x = 7; x <= 9; x++) px(x, 5, 0.4);
        break;
      case 'sword':
        for (let i = 0; i < 10; i++) {
          px(5 + i, 10 - i, 0.95);
          px(6 + i, 10 - i, 0.55);
          px(6 + i, 11 - i, 0.25);
        }
        // Cross guard.
        for (let i = -2; i <= 2; i++) t.set(4 + i, 9 + i, handleLight);
        break;
      case 'shears':
        for (let i = 0; i < 7; i++) {
          px(3 + i, 3 + i, 0.9);
          px(12 - i, 3 + i, 0.6);
        }
        for (const [x, y] of [[9, 10], [10, 11], [11, 12], [6, 10], [5, 11], [4, 12], [10, 12], [5, 12]] as const) t.set(x, y, handleLight);
        break;
    }
  },

  /**
   * Worn armor piece, by `feature` (head, chest, legs, feet). Shaded from the upper left with a
   * dark outline so each piece reads at icon size. colors: dark -> light (4 tones).
   */
  armor: (t, p, r) => {
    const rows: Record<string, string[]> = {
      head: [
        '................',
        '................',
        '................',
        '....########....',
        '...#ooooooOO#...',
        '..#oOOOOOOooo#..',
        '..#oO######oo#..',
        '..#o#......#o#..',
        '..#o#......#o#..',
        '..#o#......#o#..',
        '..###......###..',
      ],
      chest: [
        '................',
        '..###......###..',
        '.#oO#......#oo#.',
        '.#oOO######ooo#.',
        '.#oOOOOooooooo#.',
        '.##oOOooooooo##.',
        '..#oOooooooox#..',
        '..#oOooooooox#..',
        '..#oOoo##ooox#..',
        '..#oOooooooox#..',
        '..#oooooooooo#..',
        '..#xxxxxxxxxx#..',
        '..############..',
      ],
      legs: [
        '................',
        '................',
        '...##########...',
        '...#OOOOOOOOx#..',
        '...#oOooooooo#..',
        '...#oOo##oOoo#..',
        '...#oOo##oOoo#..',
        '...#oOo##oOoo#..',
        '...#oOo##oOoo#..',
        '...#oOo##oOoo#..',
        '...#oox##ooox#..',
        '...####..#####..',
      ],
      feet: [
        '................',
        '................',
        '................',
        '................',
        '................',
        '...###....###...',
        '...#O#....#O#...',
        '...#o#....#o#...',
        '...#o#....#o#...',
        '..##o#...##o#...',
        '.#oOo#..#oOo#...',
        '.#ooox#.#ooox#..',
        '.######.######..',
      ],
    };
    const art = rows[r.feature ?? 'chest'] ?? rows.chest!;
    const v: Record<string, number> = { '#': 0, x: 0.3, o: 0.55, O: 0.95 };
    for (let y = 0; y < art.length; y++) {
      for (let x = 0; x < TILE; x++) {
        const ch = art[y]![x] ?? '.';
        if (ch !== '.') t.set(x, y + 2, tone(p, v[ch]!));
      }
    }
  },

  /**
   * Breaking cracks, one texture per stage (`scale` = stage 0..9). Branching dark lines that grow
   * from the centre; drawn as a translucent overlay on the block being mined.
   */
  cracks: (t, p, r, seed) => {
    const stage = r.scale ?? 0;
    for (let i = 0; i < TILE * TILE; i++) t.set(i % TILE, Math.floor(i / TILE), p[0]!, 0);
    const branches = 2 + stage;
    const length = 3 + stage * 0.9;
    for (let b = 0; b < branches; b++) {
      let x = 7.5 + (pixelHash(seed, b, 9) - 0.5) * 3;
      let y = 7.5 + (pixelHash(seed, b, 8) - 0.5) * 3;
      let a = pixelHash(seed, b, 0) * Math.PI * 2;
      for (let k = 0; k < length; k++) {
        const ix = Math.round(x), iy = Math.round(y);
        if (ix >= 0 && iy >= 0 && ix < TILE && iy < TILE) t.set(ix, iy, k % 3 === 0 ? p[1]! : p[0]!, 200);
        a += (pixelHash(seed, b * 31 + k, 1) - 0.5) * 1.2;
        x += Math.cos(a);
        y += Math.sin(a);
      }
    }
  },

  /**
   * A plank door half, cross-braced. `feature`: lower (brace and handle), upper (a four-pane
   * window, see-through), or item (the whole door shrunk to an inventory icon).
   * colors: [frame dark, wood dark, wood, wood light, handle].
   */
  door: (t, p, r, seed) => {
    const wood = p.slice(1, 4);
    const panel = (x0: number, x1: number, y0: number, y1: number): void => {
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const edge = x === x0 || x === x1 || y === y0 || y === y1;
          const v = 0.35 + (valueNoise(seed, x * 4, y, 8) - 0.5) * 0.4 + (x % 4 === 0 ? -0.25 : 0);
          t.set(x, y, edge ? p[0]! : tone(wood, v));
        }
      }
    };
    if (r.feature === 'item') {
      panel(4, 11, 1, 14);
      for (const [x, y] of [[6, 3], [9, 3], [6, 5], [9, 5]] as const) t.set(x, y, p[0]!, 0);
      t.set(10, 9, p[4]!);
      return;
    }
    panel(0, 15, 0, 15);
    if (r.feature === 'upper') {
      for (let y = 3; y <= 12; y++) for (let x = 3; x <= 12; x++) t.set(x, y, p[0]!, x === 7 || x === 8 || y === 7 || y === 8 ? 255 : 0);
    } else {
      for (let i = 2; i <= 13; i++) t.set(i, 15 - i, p[3]!);
      t.set(12, 5, p[4]!);
      t.set(12, 6, p[4]!);
    }
  },

  /** A hatch: framed boards with two see-through slots. colors: [frame, wood dark, wood, wood light]. */
  hatch: (t, p, _r, seed) => {
    for (let y = 0; y < TILE; y++) {
      for (let x = 0; x < TILE; x++) {
        const edge = x <= 1 || x >= 14 || y <= 1 || y >= 14;
        t.set(x, y, edge ? p[0]! : tone(p.slice(1), 0.3 + valueNoise(seed, x, y * 4, 8) * 0.5 - (y % 4 === 0 ? 0.3 : 0)));
      }
    }
    for (const y0 of [4, 9]) for (let y = y0; y < y0 + 2; y++) for (let x = 4; x <= 11; x++) t.set(x, y, p[0]!, 0);
  },

  /** Two side rails with rungs, on transparent. colors: [dark, wood, light]. */
  ladder: (t, p) => {
    for (let y = 0; y < TILE; y++) {
      t.set(2, y, p[2]!);
      t.set(3, y, p[0]!);
      t.set(12, y, p[2]!);
      t.set(13, y, p[0]!);
      if (y % 4 === 1) for (let x = 4; x <= 11; x++) t.set(x, y, p[1]!);
      if (y % 4 === 2) for (let x = 4; x <= 11; x++) t.set(x, y, p[0]!);
    }
  },

  /**
   * Track on transparent: wooden ties under two metal rails. `feature`: straight (north-south)
   * or curve (joining the south and east edges). colors: [tie dark, tie, rail dark, rail light].
   */
  track: (t, p, r) => {
    const curve = r.feature === 'curve';
    const rail = (x: number, y: number): void => {
      t.set(x, y, p[3]!);
      t.set(x + 1, y, p[2]!);
    };
    if (!curve) {
      for (let y = 1; y < TILE; y += 4) for (let x = 1; x <= 14; x++) for (let k = 0; k < 2; k++) t.set(x, y + k, k === 1 ? p[0]! : p[1]!);
      for (let y = 0; y < TILE; y++) {
        rail(3, y);
        rail(11, y);
        // Boost, detector and trip rails carry a coloured strip down the middle.
        if (p[4]) {
          t.set(7, y, p[4]);
          t.set(8, y, p[5] ?? p[4]);
        }
      }
      return;
    }
    // Quarter circles centred on the south-east corner (16, 16).
    for (let y = 0; y < TILE; y++) {
      for (let x = 0; x < TILE; x++) {
        const d = Math.hypot(16 - x - 0.5, 16 - y - 0.5);
        const a = Math.atan2(16 - y - 0.5, 16 - x - 0.5);
        const tie = Math.abs(((a / (Math.PI / 2)) * 4) % 1 - 0.5) < 0.18;
        if (d >= 2 && d <= 15 && tie) t.set(x, y, p[1]!);
        if (Math.abs(d - 4.5) < 0.7) t.set(x, y, p[2]!);
        if (Math.abs(d - 12.5) < 0.7) t.set(x, y, p[3]!);
      }
    }
  },

  /** A mine cart icon: an open tub on two wheels. colors: [dark, metal, light, wheel]. */
  cart_icon: (t, p, r) => {
    if (r.feature === 'chest') {
      // A little wooden chest riding in the tub.
      for (let y = 1; y <= 6; y++) for (let x = 4; x <= 11; x++) t.set(x, y, y === 1 || x === 4 || x === 11 ? [70, 48, 24] : y === 3 ? [60, 40, 20] : [150, 105, 55]);
      t.set(7, 3, [200, 200, 210]);
      t.set(8, 3, [200, 200, 210]);
    }
    for (let y = 5; y <= 11; y++) {
      const inset = y >= 10 ? 1 : 0;
      for (let x = 2 + inset; x <= 13 - inset; x++) t.set(x, y, tone(p.slice(0, 3), y === 5 ? 0.9 : x === 2 + inset || x === 13 - inset ? 0.1 : 0.5));
    }
    for (let x = 3; x <= 12; x++) t.set(x, 6, p[0]!);
    for (const cx of [5, 10]) for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]] as const) t.set(cx + dx, 12 + dy, p[3]!);
  },

  /**
   * Copper wire on transparent. `feature`: line (running north-south) or dot (the junction blob).
   * colors: [edge, core] for this brightness; brighter variants get a pale glint.
   */
  wire: (t, p, r) => {
    const glow = (r.scale ?? 0) >= 2;
    if (r.feature === 'dot') {
      for (let y = 5; y <= 10; y++) for (let x = 5; x <= 10; x++) {
        const edge = x === 5 || x === 10 || y === 5 || y === 10;
        if ((x === 5 || x === 10) && (y === 5 || y === 10)) continue;
        t.set(x, y, edge ? p[0]! : p[1]!);
      }
      if (glow) t.set(7, 7, p[2] ?? p[1]!);
      return;
    }
    for (let y = 0; y < TILE; y++) {
      t.set(6, y, p[0]!);
      t.set(7, y, p[1]!);
      t.set(8, y, p[1]!);
      t.set(9, y, p[0]!);
      if (glow && y % 5 === 2) t.set(7, y, p[2] ?? p[1]!);
    }
  },

  /**
   * Engraved circuit surfaces on smooth stone (or copper for the signal block). `feature`:
   * block, relay, comparator, latch, timer, sensor, sensor_inverted.
   * colors: [dark, base, light, trace].
   */
  circuit: (t, p, r, seed) => {
    for (let y = 0; y < TILE; y++) for (let x = 0; x < TILE; x++) t.set(x, y, tone(p.slice(0, 3), 0.35 + valueNoise(seed, x, y, 8) * 0.3 + (x === 0 || y === 0 ? 0.3 : x === 15 || y === 15 ? -0.3 : 0)));
    const tr = p[3]!;
    const line = (x0: number, y0: number, x1: number, y1: number): void => {
      const n = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
      for (let i = 0; i <= n; i++) t.set(Math.round(x0 + ((x1 - x0) * i) / (n || 1)), Math.round(y0 + ((y1 - y0) * i) / (n || 1)), tr);
    };
    switch (r.feature) {
      case 'block':
        for (const k of [3, 8, 12]) {
          line(k, 1, k, 14);
          line(1, k + 1, 14, k + 1);
        }
        for (const [x, y] of [[3, 4], [8, 9], [12, 13], [3, 13], [12, 4]] as const) t.set(x, y, p[2]!);
        break;
      case 'relay':
        // An arrow pointing to the top of the tile (the output side).
        line(8, 2, 8, 14);
        line(8, 2, 4, 6);
        line(8, 2, 12, 6);
        break;
      case 'comparator':
        line(8, 2, 8, 9);
        line(4, 13, 8, 9);
        line(12, 13, 8, 9);
        line(5, 4, 11, 4);
        break;
      case 'latch':
        line(8, 2, 8, 14);
        for (let i = 0; i < 4; i++) t.set(6 + i, 8 + (i % 2), tr);
        line(5, 5, 11, 5);
        break;
      case 'timer':
        for (let a = 0; a < 24; a++) {
          const ang = (a / 24) * Math.PI * 2;
          t.set(Math.round(8 + Math.cos(ang) * 5), Math.round(8 + Math.sin(ang) * 5), tr);
        }
        line(8, 8, 8, 4);
        line(8, 8, 11, 8);
        break;
      case 'sensor':
      case 'sensor_inverted': {
        const dark = r.feature === 'sensor_inverted';
        for (let y = 1; y < 15; y++) for (let x = 1; x < 15; x++) {
          const pane = x % 5 !== 0 && y % 5 !== 0;
          if (pane) t.set(x, y, dark ? [40, 50, 80] : [230, 220, 170]);
          else t.set(x, y, p[0]!);
        }
        break;
      }
      default:
        break;
    }
  },

  /** A lamp: a framed lattice of glass panes over a glowing (or dull) core. colors: [frame, core dark, core, core light]. */
  lamp: (t, p, _r, seed) => {
    for (let y = 0; y < TILE; y++) {
      for (let x = 0; x < TILE; x++) {
        const frame = x === 0 || y === 0 || x === 15 || y === 15 || x === 5 || x === 10 || y === 5 || y === 10;
        t.set(x, y, frame ? p[0]! : tone(p.slice(1), 0.3 + valueNoise(seed, x, y, 4) * 0.6));
      }
    }
  },

  /**
   * Piston faces. `feature`: front (plank pad with an iron cross), front_sticky (the pad coated
   * with pale silk), back (stone with an iron boss), side (a plank band over stone), inner (the
   * stone mouth the arm comes out of), arm (plank rod).
   * colors: [stone dark, stone, stone light, wood dark, wood, wood light, iron, silk].
   */
  piston: (t, p, r, seed) => {
    const stone = p.slice(0, 3), wood = p.slice(3, 6);
    const iron = p[6]!, silk = p[7] ?? p[5]!;
    const fill = (pal: Rgb[], x0: number, y0: number, x1: number, y1: number): void => {
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) t.set(x, y, tone(pal, 0.3 + valueNoise(seed, x, y, 4) * 0.5 - (y % 4 === 3 && pal === wood ? 0.25 : 0)));
    };
    switch (r.feature) {
      case 'front':
      case 'front_sticky':
        fill(wood, 0, 0, 15, 15);
        for (let i = 0; i < TILE; i++) {
          t.set(i, 0, p[3]!);
          t.set(i, 15, p[3]!);
          t.set(0, i, p[3]!);
          t.set(15, i, p[3]!);
        }
        for (let i = 3; i <= 12; i++) {
          t.set(i, 7, iron);
          t.set(7, i, iron);
        }
        if (r.feature === 'front_sticky') for (let y = 1; y < 15; y++) for (let x = 1; x < 15; x++) if (valueNoise(seed + 9, x, y, 4) > 0.35) t.set(x, y, silk, 255);
        break;
      case 'back':
        fill(stone, 0, 0, 15, 15);
        for (let y = 5; y <= 10; y++) for (let x = 5; x <= 10; x++) t.set(x, y, x === 5 || y === 5 ? p[2]! : iron);
        break;
      case 'side':
        fill(stone, 0, 4, 15, 15);
        fill(wood, 0, 0, 15, 3);
        for (let x = 0; x < TILE; x++) t.set(x, 4, p[0]!);
        break;
      case 'inner':
        fill(stone, 0, 0, 15, 15);
        for (let y = 5; y <= 10; y++) for (let x = 5; x <= 10; x++) t.set(x, y, p[0]!);
        break;
      default:
        fill(wood, 0, 0, 15, 15);
        break;
    }
  },

  /**
   * Observer faces. `feature`: front (a grim stone face with two slit eyes), back / back_on (a
   * port, glowing when it pulses), side (an arrow from the face to the back).
   * colors: [dark, stone, light, eye, glow].
   */
  observer: (t, p, r, seed) => {
    for (let y = 0; y < TILE; y++) for (let x = 0; x < TILE; x++) t.set(x, y, tone(p.slice(0, 3), 0.25 + valueNoise(seed, x, y, 4) * 0.5));
    for (let i = 0; i < TILE; i++) {
      t.set(i, 0, p[0]!);
      t.set(0, i, p[0]!);
    }
    switch (r.feature) {
      case 'front':
        for (const x0 of [3, 9]) for (let x = x0; x < x0 + 4; x++) {
          t.set(x, 6, p[0]!);
          t.set(x, 7, p[3]!);
        }
        for (let x = 5; x <= 10; x++) t.set(x, 11, p[0]!);
        break;
      case 'back':
      case 'back_on':
        for (let y = 6; y <= 9; y++) for (let x = 6; x <= 9; x++) t.set(x, y, r.feature === 'back_on' ? p[4]! : p[0]!);
        break;
      default:
        for (let y = 3; y <= 12; y++) t.set(7, y, p[0]!);
        for (let k = 0; k < 3; k++) {
          t.set(7 - k, 12 - k, p[0]!);
          t.set(7 + k, 12 - k, p[0]!);
        }
        break;
    }
  },

  /** A funnel icon (hoppers, filters) or a pipe (`feature: pipe`). colors: [dark, mid, light, accent]. */
  funnel: (t, p, r) => {
    if (r.feature === 'pipe') {
      for (let y = 1; y <= 14; y++) for (let x = 5; x <= 10; x++) t.set(x, y, tone(p.slice(0, 3), x === 5 ? 0.9 : x === 10 ? 0.1 : 0.5));
      for (let x = 4; x <= 11; x++) {
        t.set(x, 1, p[0]!);
        t.set(x, 14, p[0]!);
      }
      return;
    }
    for (let y = 2; y <= 6; y++) for (let x = 1; x <= 14; x++) t.set(x, y, tone(p.slice(0, 3), y === 2 ? 0.9 : x === 1 || x === 14 ? 0.1 : 0.5));
    for (let x = 3; x <= 12; x++) t.set(x, 3, p[0]!);
    for (let y = 7; y <= 10; y++) for (let x = 4; x <= 11; x++) t.set(x, y, tone(p.slice(0, 3), x === 4 ? 0.8 : x === 11 ? 0.1 : 0.45));
    for (let y = 11; y <= 14; y++) for (let x = 6; x <= 9; x++) t.set(x, y, tone(p.slice(0, 3), x === 6 ? 0.8 : 0.3));
    if (p[3]) for (let x = 5; x <= 10; x++) t.set(x, 8, p[3]);
  },

  /** A little pot of dye. colors: [pot dark, pot light, dye]. */
  dye_pot: (t, p) => {
    for (let y = 6; y <= 13; y++) for (let x = 4; x <= 11; x++) t.set(x, y, x === 4 || y === 13 ? p[0]! : x === 11 ? p[0]! : p[1]!);
    for (let x = 5; x <= 10; x++) for (let y = 6; y <= 8; y++) t.set(x, y, p[2]!);
    for (let x = 5; x <= 10; x++) t.set(x, 5, p[0]!);
    t.set(6, 7, [255, 255, 255]);
  },

  /** A book: `feature` notebook (with a quill) or signed (with a gold title band). colors: [cover dark, cover, pages, accent]. */
  book: (t, p, r) => {
    for (let y = 3; y <= 13; y++) for (let x = 3; x <= 12; x++) t.set(x, y, x === 3 ? p[0]! : x >= 11 ? p[2]! : p[1]!);
    for (let y = 3; y <= 13; y++) t.set(12, y, p[0]!);
    if (r.feature === 'signed') for (let x = 5; x <= 9; x++) t.set(x, 6, p[3]!);
    else for (let i = 0; i < 7; i++) t.set(8 + Math.floor(i / 2), 9 - i, i < 2 ? p[3]! : [240, 240, 240]);
  },

  /** A small rolled banner on a pole. colors: [pole, cloth dark, cloth]. */
  banner_icon: (t, p) => {
    for (let y = 1; y <= 15; y++) t.set(3, y, p[0]!);
    for (let x = 2; x <= 13; x++) t.set(x, 2, p[0]!);
    for (let y = 3; y <= 13; y++) for (let x = 4; x <= 12; x++) t.set(x, y, x === 12 || y === 13 ? p[1]! : p[2]!);
  },

  /** A wooden sign on a post. colors: [dark, wood, light]. */
  sign_icon: (t, p) => {
    for (let y = 2; y <= 9; y++) for (let x = 1; x <= 14; x++) t.set(x, y, y === 2 ? p[2]! : y === 9 || x === 1 || x === 14 ? p[0]! : p[1]!);
    for (const y of [4, 6]) for (let x = 3; x <= 12; x++) t.set(x, y, p[0]!);
    for (let y = 10; y <= 15; y++) {
      t.set(7, y, p[1]!);
      t.set(8, y, p[0]!);
    }
  },

  /** A flat even colour with a faint lighter top row (pane edges, trims). */
  plain: (t, p) => {
    for (let y = 0; y < TILE; y++) for (let x = 0; x < TILE; x++) t.set(x, y, y === 0 && p[1] ? p[1] : p[0]!);
  },

  /** A round shadow: dark in the middle, fading out. */
  blob: (t, p) => {
    for (let y = 0; y < TILE; y++) for (let x = 0; x < TILE; x++) t.set(x, y, p[0]!, Math.round(130 * Math.max(0, 1 - (Math.hypot(x - 7.5, y - 7.5) / 8) ** 2)));
  },

  /** Development marker for content that could not be resolved. Deliberately loud. */
  checker: (t, p) => {
    for (let y = 0; y < TILE; y++) for (let x = 0; x < TILE; x++) t.set(x, y, ((x >> 3) + (y >> 3)) % 2 === 0 ? p[0]! : p[1]!);
  },
};

export const GENERATOR_NAMES = Object.keys(GENERATORS);

/** Problems in a texture set: unknown generators, bad colours, bad or cyclic base references. */
export const validateTextureSet = (set: TextureSet): string[] => {
  const problems: string[] = [];
  for (const [name, r] of Object.entries(set)) {
    if (!/^[a-z0-9_]+$/.test(name)) problems.push(`texture "${name}": names use lowercase letters, digits and underscores`);
    if (!GENERATORS[r.gen]) problems.push(`texture "${name}": unknown generator "${r.gen}"`);
    if (!Array.isArray(r.colors) || r.colors.length === 0) problems.push(`texture "${name}": needs at least one colour`);
    for (const c of r.colors ?? []) if (!/^#[0-9a-f]{6}$/i.test(c)) problems.push(`texture "${name}": invalid colour "${c}"`);
    if (r.base !== undefined) {
      const seen = new Set([name]);
      let cur: string | undefined = r.base;
      while (cur !== undefined) {
        if (!set[cur]) {
          problems.push(`texture "${name}": base "${cur}" does not exist`);
          break;
        }
        if (seen.has(cur)) {
          problems.push(`texture "${name}": cyclic base reference through "${cur}"`);
          break;
        }
        seen.add(cur);
        cur = set[cur]!.base;
      }
    }
  }
  return problems;
};

/**
 * Bakes the named textures. Returns one RGBA tile per requested name, in order.
 * A name with no recipe is an error: the caller decides whether that is fatal.
 */
export const bakeTextures = (set: TextureSet, names: readonly string[]): { tiles: Uint8ClampedArray[]; missing: string[] } => {
  const cache = new Map<string, Uint8ClampedArray>();
  const missing: string[] = [];
  const bake = (name: string, depth = 0): Uint8ClampedArray => {
    const cached = cache.get(name);
    if (cached) return cached;
    const recipe = set[name];
    const gen = recipe ? GENERATORS[recipe.gen] : undefined;
    const tile = new Tile();
    if (!recipe || !gen || depth > 8) {
      if (!missing.includes(name)) missing.push(name);
      GENERATORS.checker!(tile, [[255, 0, 220], [20, 20, 20]], { gen: 'checker', colors: [] }, 0, () => tile.data);
    } else {
      const seed = mix32((recipe.seed ?? 1) * 2654435761 + name.length * 97 + name.charCodeAt(0));
      gen(tile, recipe.colors.map(parseHex), recipe, seed, (base) => bake(base, depth + 1));
    }
    cache.set(name, tile.data);
    return tile.data;
  };
  return { tiles: names.map((n) => bake(n)), missing };
};
