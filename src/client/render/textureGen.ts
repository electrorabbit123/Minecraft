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
