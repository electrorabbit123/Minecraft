/**
 * Decals: the text on signs and the cloth of banners. Each one is painted into its own slot of a
 * large texture (by the 2D canvas API) and drawn as a quad over its block. Slots are reused for
 * the nearest decals when there are more than fit, and repainted only when their content changes.
 */
import { decalFrame } from '../../blocks/shapes.ts';
import { DYE_COLOURS, bannerColourAt, type BannerDesign } from '../../items/decor.ts';

export const DECAL_TEXTURE = 2048;
export const SLOT_W = 256;
export const SLOT_H = 128;
const COLS = DECAL_TEXTURE / SLOT_W;
export const DECAL_SLOTS = COLS * (DECAL_TEXTURE / SLOT_H);
/** Floats per vertex: x, y, z, u, v, sky, block. */
export const DECAL_FLOATS = 7;
/** Decals are only drawn this close to the camera. */
const DECAL_RANGE = 48;

export interface DecorInfo {
  x: number;
  y: number;
  z: number;
  lines?: string[];
  color?: string;
  banner?: BannerDesign;
}

export interface DecalUpload {
  slot: number;
  image: ImageData;
}

export interface DecalFrame {
  data: Float32Array;
  quads: number;
}

export class DecalAtlas {
  private readonly slotOf = new Map<string, { slot: number; used: number }>();
  private readonly free: number[] = Array.from({ length: DECAL_SLOTS }, (_, i) => DECAL_SLOTS - 1 - i);
  private readonly stale = new Set<string>();
  readonly uploads: DecalUpload[] = [];
  private frame = 0;
  private scratch: CanvasRenderingContext2D | null = null;

  invalidate(key: string): void {
    this.stale.add(key);
  }

  private ctx(): CanvasRenderingContext2D | null {
    if (this.scratch) return this.scratch;
    if (typeof document === 'undefined') return null;
    const c = document.createElement('canvas');
    c.width = SLOT_W;
    c.height = SLOT_H;
    this.scratch = c.getContext('2d', { willReadFrequently: true });
    return this.scratch;
  }

  /** Paints a decal's image (sign text or banner) into the scratch canvas. */
  private paint(d: DecorInfo): ImageData | null {
    const ctx = this.ctx();
    if (!ctx) return null;
    ctx.clearRect(0, 0, SLOT_W, SLOT_H);
    if (d.lines) {
      // Plain ink is a deep brown-black; dyed text takes the dye's colour.
      const c = d.color && d.color !== 'black' ? DYE_COLOURS[d.color] : undefined;
      ctx.fillStyle = c ? `rgb(${c[0]},${c[1]},${c[2]})` : '#1e140a';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = 'bold 24px ui-monospace, "Cascadia Mono", Menlo, Consolas, monospace';
      d.lines.forEach((line, i) => ctx.fillText(line, SLOT_W / 2, 18 + i * 30, SLOT_W - 8));
    } else if (d.banner) {
      // Square cloth in the left half of the slot, at 16 x 16 cloth pixels.
      const n = 16, px = SLOT_H / n;
      for (let y = 0; y < n; y++) {
        for (let x = 0; x < n; x++) {
          const [r, g, b] = bannerColourAt(d.banner, (x + 0.5) / n, (y + 0.5) / n);
          // A little weave: alternate cells slightly darker.
          const k = (x + y) % 2 === 0 ? 1 : 0.93;
          ctx.fillStyle = `rgb(${Math.round(r * k)},${Math.round(g * k)},${Math.round(b * k)})`;
          ctx.fillRect(x * px, y * px, px, px);
        }
      }
    }
    return ctx.getImageData(0, 0, SLOT_W, SLOT_H);
  }

  /** The slot for a decal, painting it if new or changed. Null when nothing can be painted. */
  private slotFor(key: string, d: DecorInfo, priority: number): number | null {
    let entry = this.slotOf.get(key);
    if (!entry) {
      let slot = this.free.pop();
      if (slot === undefined) {
        // Evict the least recently drawn decal (not one drawn this frame).
        let oldestKey = '';
        let oldest = Infinity;
        for (const [k, e] of this.slotOf) if (e.used < oldest && e.used < this.frame) [oldest, oldestKey] = [e.used, k];
        if (!oldestKey || priority < 0) return null;
        slot = this.slotOf.get(oldestKey)!.slot;
        this.slotOf.delete(oldestKey);
      }
      entry = { slot, used: this.frame };
      this.slotOf.set(key, entry);
      this.stale.add(key);
    }
    entry.used = this.frame;
    if (this.stale.has(key)) {
      this.stale.delete(key);
      const image = this.paint(d);
      if (!image) return null;
      this.uploads.push({ slot: entry.slot, image });
    }
    return entry.slot;
  }

  /** Forgets decals that are gone (their slots become free). */
  prune(present: ReadonlyMap<string, DecorInfo>): void {
    for (const [k, e] of this.slotOf) {
      if (present.has(k)) continue;
      this.slotOf.delete(k);
      this.free.push(e.slot);
    }
  }

  /**
   * Builds this frame's decal quads (positions relative to the camera). `stateAt` gives the block
   * state's model type and mount; `light` the packed light at a cell.
   */
  build(
    decor: ReadonlyMap<string, DecorInfo>,
    camX: number,
    camY: number,
    camZ: number,
    shape: (x: number, y: number, z: number) => { type: string; mount: string } | null,
    light: (x: number, y: number, z: number) => [number, number],
  ): DecalFrame {
    this.frame++;
    const near = [...decor.entries()]
      .map(([k, d]) => ({ k, d, dist: Math.hypot(d.x + 0.5 - camX, d.y + 0.5 - camY, d.z + 0.5 - camZ) }))
      .filter((e) => e.dist < DECAL_RANGE)
      .sort((a, b) => a.dist - b.dist)
      .slice(0, DECAL_SLOTS);
    const data = new Float32Array(near.length * 2 * 4 * DECAL_FLOATS);
    let q = 0;
    for (const { k, d } of near) {
      const s = shape(d.x, d.y, d.z);
      if (!s) continue;
      const frame = decalFrame(s.type, s.mount);
      if (!frame) continue;
      const slot = this.slotFor(k, d, 0);
      if (slot === null) continue;
      const u0 = ((slot % COLS) * SLOT_W) / DECAL_TEXTURE;
      const v0 = (Math.floor(slot / COLS) * SLOT_H) / DECAL_TEXTURE;
      // Signs use the whole slot; banners the square on its left.
      const u1 = u0 + (s.type === 'banner' ? SLOT_H : SLOT_W) / DECAL_TEXTURE;
      const v1 = v0 + SLOT_H / DECAL_TEXTURE;
      const [sky, block] = light(d.x, d.y, d.z);
      const uvs = [u0, v0, u1, v0, u1, v1, u0, v1];
      const emit = (order: number[]): void => {
        for (const i of order) {
          const c = frame[i]!;
          const o = (q * 4 + order.indexOf(i)) * DECAL_FLOATS;
          data[o] = d.x + c[0] - camX;
          data[o + 1] = d.y + c[1] - camY;
          data[o + 2] = d.z + c[2] - camZ;
          data[o + 3] = uvs[i * 2]!;
          data[o + 4] = uvs[i * 2 + 1]!;
          data[o + 5] = sky;
          data[o + 6] = block;
        }
        q++;
      };
      // Front face; banners also show their back (mirrored, as cloth does).
      emit([3, 2, 1, 0]);
      if (s.type === 'banner') emit([0, 1, 2, 3]);
    }
    return { data, quads: q };
  }
}
