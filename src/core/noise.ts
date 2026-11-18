/**
 * Seeded gradient noise. Simplex noise after Ken Perlin / Stefan Gustavson's public-domain
 * reference formulation, implemented from the published algorithm.
 */
import { Random } from './rng.ts';

const F2 = 0.5 * (Math.sqrt(3) - 1);
const G2 = (3 - Math.sqrt(3)) / 6;
const F3 = 1 / 3;
const G3 = 1 / 6;

const GRAD3 = new Float32Array([
  1, 1, 0, -1, 1, 0, 1, -1, 0, -1, -1, 0, 1, 0, 1, -1, 0, 1, 1, 0, -1, -1, 0, -1, 0, 1, 1, 0, -1, 1, 0, 1, -1, 0, -1, -1,
]);

export class SimplexNoise {
  private readonly perm = new Uint8Array(512);
  private readonly perm12 = new Uint8Array(512);

  constructor(seed: number) {
    const rng = new Random(seed);
    const p = new Uint8Array(256);
    for (let i = 0; i < 256; i++) p[i] = i;
    for (let i = 255; i > 0; i--) {
      const j = rng.int(i + 1);
      const t = p[i]!;
      p[i] = p[j]!;
      p[j] = t;
    }
    for (let i = 0; i < 512; i++) {
      this.perm[i] = p[i & 255]!;
      this.perm12[i] = this.perm[i]! % 12;
    }
  }

  /** 2D simplex noise in approximately [-1,1]. */
  noise2(xin: number, yin: number): number {
    const perm = this.perm;
    const perm12 = this.perm12;
    const s = (xin + yin) * F2;
    const i = Math.floor(xin + s);
    const j = Math.floor(yin + s);
    const t = (i + j) * G2;
    const x0 = xin - (i - t);
    const y0 = yin - (j - t);
    const i1 = x0 > y0 ? 1 : 0;
    const j1 = 1 - i1;
    const x1 = x0 - i1 + G2;
    const y1 = y0 - j1 + G2;
    const x2 = x0 - 1 + 2 * G2;
    const y2 = y0 - 1 + 2 * G2;
    const ii = i & 255;
    const jj = j & 255;
    let n = 0;
    let t0 = 0.5 - x0 * x0 - y0 * y0;
    if (t0 > 0) {
      const g = perm12[ii + perm[jj]!]! * 3;
      t0 *= t0;
      n += t0 * t0 * (GRAD3[g]! * x0 + GRAD3[g + 1]! * y0);
    }
    let t1 = 0.5 - x1 * x1 - y1 * y1;
    if (t1 > 0) {
      const g = perm12[ii + i1 + perm[jj + j1]!]! * 3;
      t1 *= t1;
      n += t1 * t1 * (GRAD3[g]! * x1 + GRAD3[g + 1]! * y1);
    }
    let t2 = 0.5 - x2 * x2 - y2 * y2;
    if (t2 > 0) {
      const g = perm12[ii + 1 + perm[jj + 1]!]! * 3;
      t2 *= t2;
      n += t2 * t2 * (GRAD3[g]! * x2 + GRAD3[g + 1]! * y2);
    }
    return 70 * n;
  }

  /** 3D simplex noise in approximately [-1,1]. */
  noise3(xin: number, yin: number, zin: number): number {
    const perm = this.perm;
    const perm12 = this.perm12;
    const s = (xin + yin + zin) * F3;
    const i = Math.floor(xin + s);
    const j = Math.floor(yin + s);
    const k = Math.floor(zin + s);
    const t = (i + j + k) * G3;
    const x0 = xin - (i - t);
    const y0 = yin - (j - t);
    const z0 = zin - (k - t);
    let i1: number, j1: number, k1: number, i2: number, j2: number, k2: number;
    if (x0 >= y0) {
      if (y0 >= z0) {
        i1 = 1; j1 = 0; k1 = 0; i2 = 1; j2 = 1; k2 = 0;
      } else if (x0 >= z0) {
        i1 = 1; j1 = 0; k1 = 0; i2 = 1; j2 = 0; k2 = 1;
      } else {
        i1 = 0; j1 = 0; k1 = 1; i2 = 1; j2 = 0; k2 = 1;
      }
    } else if (y0 < z0) {
      i1 = 0; j1 = 0; k1 = 1; i2 = 0; j2 = 1; k2 = 1;
    } else if (x0 < z0) {
      i1 = 0; j1 = 1; k1 = 0; i2 = 0; j2 = 1; k2 = 1;
    } else {
      i1 = 0; j1 = 1; k1 = 0; i2 = 1; j2 = 1; k2 = 0;
    }
    const x1 = x0 - i1 + G3, y1 = y0 - j1 + G3, z1 = z0 - k1 + G3;
    const x2 = x0 - i2 + 2 * G3, y2 = y0 - j2 + 2 * G3, z2 = z0 - k2 + 2 * G3;
    const x3 = x0 - 1 + 3 * G3, y3 = y0 - 1 + 3 * G3, z3 = z0 - 1 + 3 * G3;
    const ii = i & 255, jj = j & 255, kk = k & 255;
    let n = 0;
    let t0 = 0.6 - x0 * x0 - y0 * y0 - z0 * z0;
    if (t0 > 0) {
      const g = perm12[ii + perm[jj + perm[kk]!]!]! * 3;
      t0 *= t0;
      n += t0 * t0 * (GRAD3[g]! * x0 + GRAD3[g + 1]! * y0 + GRAD3[g + 2]! * z0);
    }
    let t1 = 0.6 - x1 * x1 - y1 * y1 - z1 * z1;
    if (t1 > 0) {
      const g = perm12[ii + i1 + perm[jj + j1 + perm[kk + k1]!]!]! * 3;
      t1 *= t1;
      n += t1 * t1 * (GRAD3[g]! * x1 + GRAD3[g + 1]! * y1 + GRAD3[g + 2]! * z1);
    }
    let t2 = 0.6 - x2 * x2 - y2 * y2 - z2 * z2;
    if (t2 > 0) {
      const g = perm12[ii + i2 + perm[jj + j2 + perm[kk + k2]!]!]! * 3;
      t2 *= t2;
      n += t2 * t2 * (GRAD3[g]! * x2 + GRAD3[g + 1]! * y2 + GRAD3[g + 2]! * z2);
    }
    let t3 = 0.6 - x3 * x3 - y3 * y3 - z3 * z3;
    if (t3 > 0) {
      const g = perm12[ii + 1 + perm[jj + 1 + perm[kk + 1]!]!]! * 3;
      t3 *= t3;
      n += t3 * t3 * (GRAD3[g]! * x3 + GRAD3[g + 1]! * y3 + GRAD3[g + 2]! * z3);
    }
    return 32 * n;
  }
}

export interface NoiseParams {
  /** World units per feature at the first octave. */
  readonly scale: number;
  readonly octaves: number;
  /** Amplitude multiplier per octave (default 0.5). */
  readonly gain?: number;
  /** Frequency multiplier per octave (default 2). */
  readonly lacunarity?: number;
  /** Vertical stretch for 3D sampling: values > 1 flatten features (default 1). */
  readonly yScale?: number;
}

/** Fractal (fBm) noise normalised to roughly [-1,1]. Each octave has its own permutation. */
export class FractalNoise {
  private readonly layers: SimplexNoise[] = [];
  private readonly freq: number;
  private readonly gain: number;
  private readonly lacunarity: number;
  private readonly yFreq: number;
  private readonly norm: number;

  constructor(seed: number, params: NoiseParams) {
    this.freq = 1 / params.scale;
    this.gain = params.gain ?? 0.5;
    this.lacunarity = params.lacunarity ?? 2;
    this.yFreq = this.freq / (params.yScale ?? 1);
    let amp = 1;
    let total = 0;
    for (let i = 0; i < params.octaves; i++) {
      this.layers.push(new SimplexNoise(seed + i * 1013));
      total += amp;
      amp *= this.gain;
    }
    this.norm = 1 / total;
  }

  sample2(x: number, z: number): number {
    let f = this.freq;
    let amp = 1;
    let sum = 0;
    for (let i = 0; i < this.layers.length; i++) {
      sum += this.layers[i]!.noise2(x * f, z * f) * amp;
      f *= this.lacunarity;
      amp *= this.gain;
    }
    return sum * this.norm;
  }

  sample3(x: number, y: number, z: number): number {
    let f = this.freq;
    let fy = this.yFreq;
    let amp = 1;
    let sum = 0;
    for (let i = 0; i < this.layers.length; i++) {
      sum += this.layers[i]!.noise3(x * f, y * fy, z * f) * amp;
      f *= this.lacunarity;
      fy *= this.lacunarity;
      amp *= this.gain;
    }
    return sum * this.norm;
  }
}

/**
 * Piecewise-linear curve defined by sorted [input, output] control points.
 * Terrain shaping uses these explicit curves instead of burying constants in formulas.
 */
export class Curve {
  private readonly xs: Float64Array;
  private readonly ys: Float64Array;

  constructor(points: readonly (readonly [number, number])[]) {
    if (points.length === 0) throw new Error('Curve needs at least one control point');
    this.xs = new Float64Array(points.length);
    this.ys = new Float64Array(points.length);
    for (let i = 0; i < points.length; i++) {
      this.xs[i] = points[i]![0];
      this.ys[i] = points[i]![1];
      if (i > 0 && this.xs[i]! <= this.xs[i - 1]!) throw new Error('Curve control points must be strictly increasing');
    }
  }

  eval(x: number): number {
    const xs = this.xs;
    const ys = this.ys;
    const n = xs.length;
    if (x <= xs[0]!) return ys[0]!;
    if (x >= xs[n - 1]!) return ys[n - 1]!;
    let i = 1;
    while (xs[i]! < x) i++;
    const t = (x - xs[i - 1]!) / (xs[i]! - xs[i - 1]!);
    return ys[i - 1]! + (ys[i]! - ys[i - 1]!) * t;
  }
}
