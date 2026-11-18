/**
 * Palette-compressed storage for one 16x16x16 section (4096 cells).
 *
 * Cells store an index into a small per-section palette of block states. Indices are bit-packed
 * into 32-bit words using 0, 1, 2, 4, 8 or 16 bits per cell; power-of-two widths mean a cell never
 * straddles two words. A section holding a single state uses 0 bits and no data array at all.
 */
import { SECTION_VOLUME } from '../core/coords.ts';
import { GameError } from '../core/errors.ts';

const WIDTHS = [0, 1, 2, 4, 8, 16] as const;

const widthFor = (paletteSize: number): number => {
  for (const w of WIDTHS) if (paletteSize <= 1 << w) return w;
  return 16;
};

export class PalettedStorage {
  /** Palette index -> block state. */
  palette: number[];
  /** Bits per cell. */
  bits: number;
  /** Packed indices; empty when bits === 0. */
  data: Uint32Array;
  private lookup: Map<number, number> | null = null;

  constructor(fillState = 0) {
    this.palette = [fillState];
    this.bits = 0;
    this.data = new Uint32Array(0);
  }

  /** Rebuilds storage from decoded parts, validating everything that came from outside. */
  static fromParts(palette: number[], bits: number, data: Uint32Array): PalettedStorage {
    if (!(WIDTHS as readonly number[]).includes(bits)) {
      throw new GameError(`Invalid palette bit width ${bits}`, { subsystem: 'world', code: 'palette.bad_bits' });
    }
    const expectedWords = bits === 0 ? 0 : (SECTION_VOLUME * bits) >>> 5;
    if (data.length !== expectedWords) {
      throw new GameError(`Palette data length ${data.length} does not match bit width ${bits}`, {
        subsystem: 'world',
        code: 'palette.bad_length',
      });
    }
    if (palette.length === 0 || palette.length > 1 << Math.max(bits, 0) || palette.length > SECTION_VOLUME) {
      if (!(bits === 0 && palette.length === 1)) {
        throw new GameError(`Palette size ${palette.length} is invalid for bit width ${bits}`, {
          subsystem: 'world',
          code: 'palette.bad_size',
        });
      }
    }
    const s = new PalettedStorage(palette[0]);
    s.palette = palette;
    s.bits = bits;
    s.data = data;
    // Indices beyond the palette would read undefined; clamp them to entry 0 defensively.
    if (bits > 0 && palette.length < 1 << bits) {
      for (let i = 0; i < SECTION_VOLUME; i++) {
        if (s.rawGet(i) >= palette.length) s.rawSet(i, 0);
      }
    }
    return s;
  }

  private rawGet(i: number): number {
    const bits = this.bits;
    const bitIndex = i * bits;
    return (this.data[bitIndex >>> 5]! >>> (bitIndex & 31)) & ((1 << bits) - 1);
  }

  private rawSet(i: number, v: number): void {
    const bits = this.bits;
    const bitIndex = i * bits;
    const word = bitIndex >>> 5;
    const shift = bitIndex & 31;
    const mask = bits === 32 ? 0xffffffff : ((1 << bits) - 1) << shift;
    this.data[word] = (this.data[word]! & ~mask) | ((v << shift) & mask);
  }

  get(i: number): number {
    if (this.bits === 0) return this.palette[0]!;
    return this.palette[this.rawGet(i)]!;
  }

  /** Sets a cell and returns the previous state. */
  set(i: number, state: number): number {
    const prev = this.get(i);
    if (prev === state) return prev;
    let index = this.indexOf(state);
    if (index < 0) {
      index = this.palette.length;
      if (index >= 1 << this.bits) this.grow(widthFor(index + 1));
      this.palette.push(state);
      this.lookup?.set(state, index);
    }
    this.rawSet(i, index);
    return prev;
  }

  private indexOf(state: number): number {
    const p = this.palette;
    if (p.length <= 8) {
      for (let i = 0; i < p.length; i++) if (p[i] === state) return i;
      return -1;
    }
    if (!this.lookup) {
      this.lookup = new Map();
      for (let i = 0; i < p.length; i++) this.lookup.set(p[i]!, i);
    }
    return this.lookup.get(state) ?? -1;
  }

  private grow(newBits: number): void {
    const oldBits = this.bits;
    const oldData = this.data;
    const next = new Uint32Array((SECTION_VOLUME * newBits) >>> 5);
    if (oldBits > 0) {
      const oldMask = (1 << oldBits) - 1;
      for (let i = 0; i < SECTION_VOLUME; i++) {
        const ob = i * oldBits;
        const v = (oldData[ob >>> 5]! >>> (ob & 31)) & oldMask;
        if (v !== 0) {
          const nb = i * newBits;
          next[nb >>> 5]! |= v << (nb & 31);
        }
      }
    }
    this.bits = newBits;
    this.data = next;
  }

  /** True when every cell holds the same state. */
  isUniform(): boolean {
    return this.bits === 0;
  }

  /** Whether `state` might be present (palette membership; may include stale entries). */
  mayContain(state: number): boolean {
    return this.indexOf(state) >= 0;
  }

  /** Expands all 4096 cells into `out`. */
  unpack(out: Uint16Array, offset = 0): void {
    if (this.bits === 0) {
      out.fill(this.palette[0]!, offset, offset + SECTION_VOLUME);
      return;
    }
    const bits = this.bits;
    const mask = (1 << bits) - 1;
    const perWord = 32 / bits;
    const data = this.data;
    const palette = this.palette;
    let i = offset;
    for (let w = 0; w < data.length; w++) {
      let word = data[w]!;
      for (let k = 0; k < perWord; k++) {
        out[i++] = palette[word & mask]!;
        word >>>= bits;
      }
    }
  }

  /** Replaces all contents from a flat array of 4096 states, building a minimal palette. */
  pack(states: Uint16Array): void {
    const map = new Map<number, number>();
    const palette: number[] = [];
    for (let i = 0; i < SECTION_VOLUME; i++) {
      const s = states[i]!;
      if (!map.has(s)) {
        map.set(s, palette.length);
        palette.push(s);
      }
    }
    const bits = widthFor(palette.length);
    this.palette = palette;
    this.bits = bits;
    this.lookup = palette.length > 8 ? map : null;
    if (bits === 0) {
      this.data = new Uint32Array(0);
      return;
    }
    const data = new Uint32Array((SECTION_VOLUME * bits) >>> 5);
    for (let i = 0; i < SECTION_VOLUME; i++) {
      const v = map.get(states[i]!)!;
      if (v !== 0) {
        const b = i * bits;
        data[b >>> 5]! |= v << (b & 31);
      }
    }
    this.data = data;
  }

  /** Drops palette entries no cell uses any more and shrinks the bit width when possible. */
  compact(): void {
    if (this.bits === 0) return;
    const scratch = new Uint16Array(SECTION_VOLUME);
    this.unpack(scratch);
    this.pack(scratch);
  }

  /** Approximate heap footprint in bytes, for memory budgets. */
  byteSize(): number {
    return this.data.byteLength + this.palette.length * 8 + 32;
  }
}
