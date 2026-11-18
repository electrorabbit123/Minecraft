/**
 * Deterministic randomness. Nothing in the simulation may call Math.random().
 *
 * A world seed is expanded into independent named streams ("terrain", "ores", "vegetation", ...).
 * Changing how one stream is consumed can therefore never shift the values another stream produces.
 */

const imul = Math.imul;

/** Avalanche mix of a 32-bit integer (murmur3 finalizer). */
export const mix32 = (h: number): number => {
  h ^= h >>> 16;
  h = imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
};

/** FNV-1a hash of a string, mixed. */
export const hashString = (s: string): number => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = imul(h, 0x01000193);
  }
  return mix32(h);
};

/** Position hash: independent of evaluation order, so chunks can be generated in any order. */
export const hash2 = (seed: number, x: number, z: number): number =>
  mix32(imul(x | 0, 0x1f1f1f1f) ^ imul(z | 0, 0x3c6ef372) ^ imul(seed | 0, 0x9e3779b1) ^ 0x5bd1e995);

export const hash3 = (seed: number, x: number, y: number, z: number): number =>
  mix32(hash2(seed, x, z) ^ imul(y | 0, 0x27d4eb2f));

/** Uniform float in [0,1) from a hash value. */
export const hashToFloat = (h: number): number => (h >>> 0) / 4294967296;

export interface WorldSeed {
  /** What the player typed (or the generated number as text). Stored verbatim in world metadata. */
  readonly text: string;
  readonly lo: number;
  readonly hi: number;
}

/**
 * Converts user seed text to a 64-bit seed. Integer text is used numerically so that small
 * numeric seeds are distinct and memorable; any other text is hashed.
 */
export const parseSeed = (text: string): WorldSeed => {
  const trimmed = text.trim();
  if (/^-?\d{1,18}$/.test(trimmed)) {
    const n = BigInt(trimmed);
    const u = BigInt.asUintN(64, n);
    return { text: trimmed, lo: Number(u & 0xffffffffn), hi: Number(u >> 32n) };
  }
  return { text: trimmed, lo: hashString(trimmed), hi: hashString(`${trimmed}\u0001loam`) };
};

/** Derives the 32-bit seed for a named random stream. */
export const streamSeed = (seed: WorldSeed, stream: string): number =>
  mix32(seed.lo ^ imul(seed.hi, 0x9e3779b1) ^ hashString(stream));

/** sfc32 generator: fast, small state, good statistical quality for gameplay use. */
export class Random {
  private a: number;
  private b: number;
  private c: number;
  private d: number;

  constructor(seed: number) {
    this.a = mix32(seed ^ 0x9e3779b9);
    this.b = mix32(this.a + 0x7f4a7c15);
    this.c = mix32(this.b + 0x94d049bb);
    this.d = 1;
    for (let i = 0; i < 8; i++) this.nextU32();
  }

  /** Generator whose sequence depends only on (stream seed, position). */
  static at(seed: number, x: number, y: number, z: number): Random {
    return new Random(hash3(seed, x, y, z));
  }

  nextU32(): number {
    const t = (((this.a + this.b) | 0) + this.d) | 0;
    this.d = (this.d + 1) | 0;
    this.a = this.b ^ (this.b >>> 9);
    this.b = (this.c + (this.c << 3)) | 0;
    this.c = (this.c << 21) | (this.c >>> 11);
    this.c = (this.c + t) | 0;
    return t >>> 0;
  }

  /** Uniform float in [0,1). */
  float(): number {
    return this.nextU32() / 4294967296;
  }

  /** Uniform integer in [0,n). */
  int(n: number): number {
    return n <= 0 ? 0 : Math.floor(this.float() * n);
  }

  /** Uniform integer in [lo,hi] inclusive. */
  range(lo: number, hi: number): number {
    return lo + this.int(hi - lo + 1);
  }

  chance(p: number): boolean {
    return this.float() < p;
  }

  pick<T>(items: readonly T[]): T {
    return items[this.int(items.length)]!;
  }

  /** Triangular-ish distribution around 0 in (-1,1). */
  spread(): number {
    return this.float() - this.float();
  }

  /** Captures internal state so long-lived streams can be saved and resumed exactly. */
  getState(): [number, number, number, number] {
    return [this.a, this.b, this.c, this.d];
  }

  setState(s: readonly number[]): void {
    this.a = s[0]! | 0;
    this.b = s[1]! | 0;
    this.c = s[2]! | 0;
    this.d = s[3]! | 0;
  }
}
