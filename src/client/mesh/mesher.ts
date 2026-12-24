/**
 * Section mesher: turns one 16^3 section (plus a one-cell border of neighbours) into vertex data.
 *
 * - Only faces next to a non-occluding neighbour are emitted.
 * - Full cubes are greedy-meshed: coplanar faces with the same texture, tint, ambient occlusion
 *   and light are merged into one quad. Textures repeat across merged quads (array texture).
 * - Geometry is split by render layer: opaque, cutout (alpha-tested), translucent (blended).
 * - Pure function of its input, so it runs in workers and in headless tests.
 *
 * Vertex layout (20 bytes, little endian):
 *    0  u16 x, y, z     position in 1/256 block, relative to the section origin
 *    6  u16 layer       texture array layer
 *    8  u16 u, v        texture coordinate in 1/256 tile (repeats)
 *   12  u8  sky         sky light 0..255
 *   13  u8  block       block light 0..255
 *   14  u8  ao          ambient occlusion 0..255 (255 = unoccluded)
 *   15  u8  flags       bits 0-2 face direction, 3 masked tint, 4 sway, 5 fluid surface
 *   16  u8  r, g, b     tint colour
 *   19  u8  corner of a merged quad (1..4), which the shader pushes out a hair; 0 otherwise
 */
import { DIR_AXIS, DIR_X, DIR_Y, DIR_Z } from '../../core/coords.ts';
import { FACE_U, FACE_V } from '../../blocks/faces.ts';
import { ModelKind, RenderLayer, TintType, type BlockRegistry } from '../../blocks/registry.ts';

export const VERTEX_BYTES = 20;
export const POS_SCALE = 256;
export const PAD = 18;
export const PAD_VOLUME = PAD * PAD * PAD;
export const PAD_AREA = PAD * PAD;

export const VertexFlag = { MaskedTint: 8, Sway: 16, Fluid: 32 } as const;

export interface MeshInput {
  /** Block states for the section and a one-cell border: index ((y+1)*18 + (z+1))*18 + (x+1). */
  states: Uint16Array;
  /** Packed light (sky << 4 | block), same indexing. */
  light: Uint8Array;
  /** Biome index per column including the border: index (z+1)*18 + (x+1). */
  biomes: Uint8Array;
}

export interface LayerMesh {
  data: ArrayBuffer;
  quads: number;
}

export interface MeshOutput {
  opaque: LayerMesh;
  cutout: LayerMesh;
  translucent: LayerMesh;
}

/** Per-biome tint colours, three bytes per biome index. */
export interface TintTables {
  grass: Uint8Array;
  foliage: Uint8Array;
  water: Uint8Array;
}

class QuadBuffer {
  private buf = new ArrayBuffer(VERTEX_BYTES * 4 * 256);
  private u16 = new Uint16Array(this.buf);
  private u8 = new Uint8Array(this.buf);
  private verts = 0;

  private grow(): void {
    const next = new ArrayBuffer(this.buf.byteLength * 2);
    new Uint8Array(next).set(this.u8);
    this.buf = next;
    this.u16 = new Uint16Array(next);
    this.u8 = new Uint8Array(next);
  }

  vertex(x: number, y: number, z: number, layer: number, u: number, v: number, sky: number, block: number, ao: number, flags: number, r: number, g: number, b: number, corner = 0): void {
    if ((this.verts + 1) * VERTEX_BYTES > this.buf.byteLength) this.grow();
    const o = this.verts * (VERTEX_BYTES / 2);
    const u16 = this.u16;
    u16[o] = x * POS_SCALE;
    u16[o + 1] = y * POS_SCALE;
    u16[o + 2] = z * POS_SCALE;
    u16[o + 3] = layer;
    u16[o + 4] = u * POS_SCALE;
    u16[o + 5] = v * POS_SCALE;
    const b8 = this.verts * VERTEX_BYTES + 12;
    const u8 = this.u8;
    u8[b8] = sky * 17;
    u8[b8 + 1] = block * 17;
    u8[b8 + 2] = ao * 85;
    u8[b8 + 3] = flags;
    u8[b8 + 4] = r;
    u8[b8 + 5] = g;
    u8[b8 + 6] = b;
    u8[b8 + 7] = corner;
    this.verts++;
  }

  finish(): LayerMesh {
    return { data: this.buf.slice(0, this.verts * VERTEX_BYTES), quads: this.verts / 4 };
  }
}

const STRIDE = [1, PAD_AREA, PAD] as const; // index step along x, y, z
const axisOf = (v: readonly number[]): number => (v[0] !== 0 ? 0 : v[1] !== 0 ? 1 : 2);

interface FaceBasis {
  axis: number;
  positive: boolean;
  uAxis: number;
  vAxis: number;
  uSign: number;
  vSign: number;
  nOff: number;
  uOff: number;
  vOff: number;
}

const BASIS: FaceBasis[] = [0, 1, 2, 3, 4, 5].map((d) => {
  const u = FACE_U[d]!;
  const v = FACE_V[d]!;
  const uAxis = axisOf(u);
  const vAxis = axisOf(v);
  return {
    axis: DIR_AXIS[d]!,
    positive: d === 1 || d === 3 || d === 5,
    uAxis,
    vAxis,
    uSign: u[uAxis]!,
    vSign: v[vAxis]!,
    nOff: DIR_X[d]! * STRIDE[0] + DIR_Y[d]! * STRIDE[1] + DIR_Z[d]! * STRIDE[2],
    uOff: u[uAxis]! * STRIDE[uAxis]!,
    vOff: v[vAxis]! * STRIDE[vAxis]!,
  };
});

const padIndex = (x: number, y: number, z: number): number => ((y + 1) * PAD + (z + 1)) * PAD + (x + 1);

export const meshSection = (input: MeshInput, blocks: BlockRegistry, tints: TintTables): MeshOutput => {
  const S = input.states;
  const L = input.light;
  const B = input.biomes;
  const { opaque, modelKind, renderLayer, cullSame, emission } = blocks;
  const out = [new QuadBuffer(), new QuadBuffer(), new QuadBuffer()];
  const bufferFor = (state: number): QuadBuffer => out[renderLayer[state]! === RenderLayer.Translucent ? 2 : renderLayer[state]! === RenderLayer.Cutout ? 1 : 0]!;

  /* Quick exit: nothing but air in the section itself. */
  let any = false;
  for (let y = 0; y < 16 && !any; y++) {
    for (let z = 0; z < 16 && !any; z++) {
      const row = padIndex(0, y, z);
      for (let x = 0; x < 16; x++) {
        if (S[row + x] !== 0) {
          any = true;
          break;
        }
      }
    }
  }
  if (!any) return { opaque: out[0]!.finish(), cutout: out[1]!.finish(), translucent: out[2]!.finish() };

  /* Biome tint helpers. */
  const biomeAt = (x: number, z: number): number => B[(z + 1) * PAD + (x + 1)]!;
  const tintTable = (type: number): Uint8Array => (type === TintType.Foliage ? tints.foliage : type === TintType.Water ? tints.water : tints.grass);
  const rgb = [255, 255, 255];
  /** Colour at a block corner: the mean of the four columns that meet there. */
  const cornerTint = (type: number, vx: number, vz: number): void => {
    const t = tintTable(type);
    let r = 0, g = 0, b = 0;
    for (let dz = -1; dz <= 0; dz++) {
      for (let dx = -1; dx <= 0; dx++) {
        const i = biomeAt(vx + dx, vz + dz) * 3;
        r += t[i]!;
        g += t[i + 1]!;
        b += t[i + 2]!;
      }
    }
    rgb[0] = r >> 2;
    rgb[1] = g >> 2;
    rgb[2] = b >> 2;
  };
  /** Colour for a whole cell: the mean of its 3x3 column neighbourhood. */
  const cellTint = (type: number, x: number, z: number): void => {
    const t = tintTable(type);
    let r = 0, g = 0, b = 0;
    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        const i = biomeAt(x + dx, z + dz) * 3;
        r += t[i]!;
        g += t[i + 1]!;
        b += t[i + 2]!;
      }
    }
    rgb[0] = Math.round(r / 9);
    rgb[1] = Math.round(g / 9);
    rgb[2] = Math.round(b / 9);
  };
  /** Biome index if the 3x3 neighbourhood of a column is one biome, else -1. */
  const uniformBiome = new Int16Array(256);
  for (let z = 0; z < 16; z++) {
    for (let x = 0; x < 16; x++) {
      const b = biomeAt(x, z);
      let same = true;
      for (let dz = -1; dz <= 1 && same; dz++) for (let dx = -1; dx <= 1; dx++) if (biomeAt(x + dx, z + dz) !== b) same = false;
      uniformBiome[(z << 4) | x] = same ? b : -1;
    }
  }

  /* ------------------------------ full cubes: greedy meshing ------------------------------ */
  const keyA = new Int32Array(256);
  const keyB = new Int32Array(256);
  const keyC = new Int32Array(256);
  const cell = [0, 0, 0];
  const pos = [0, 0, 0];

  for (let d = 0; d < 6; d++) {
    const basis = BASIS[d]!;
    const { axis, uAxis, vAxis, uSign, vSign, nOff, uOff, vOff } = basis;
    for (let s = 0; s < 16; s++) {
      let filled = 0;
      for (let j = 0; j < 16; j++) {
        for (let i = 0; i < 16; i++) {
          const m = (j << 4) | i;
          keyA[m] = 0;
          cell[axis] = s;
          cell[uAxis] = i;
          cell[vAxis] = j;
          const ci = padIndex(cell[0]!, cell[1]!, cell[2]!);
          const state = S[ci]!;
          if (state === 0 || modelKind[state] !== ModelKind.Cube) continue;
          const fi = ci + nOff;
          const n = S[fi]!;
          if (opaque[n] === 1 || (n === state && cullSame[state] === 1)) continue;

          const model = blocks.cubeModel(state)!;
          let ao4 = 0;
          let light4 = 0;
          const emit = emission[state]!;
          for (let k = 0; k < 4; k++) {
            const su = k === 1 || k === 2 ? uOff : -uOff;
            const sv = k >= 2 ? vOff : -vOff;
            const o1 = opaque[S[fi + su]!]!;
            const o2 = opaque[S[fi + sv]!]!;
            const oc = opaque[S[fi + su + sv]!]!;
            const ao = o1 === 1 && o2 === 1 ? 0 : 3 - o1 - o2 - oc;
            // Smooth light: mean of the cells around the corner that light can actually reach.
            let l = L[fi]!;
            let sky = l >> 4;
            let blk = l & 15;
            let count = 1;
            if (o1 === 0) {
              l = L[fi + su]!;
              sky += l >> 4;
              blk += l & 15;
              count++;
            }
            if (o2 === 0) {
              l = L[fi + sv]!;
              sky += l >> 4;
              blk += l & 15;
              count++;
            }
            if (oc === 0 && !(o1 === 1 && o2 === 1)) {
              l = L[fi + su + sv]!;
              sky += l >> 4;
              blk += l & 15;
              count++;
            }
            sky = Math.round(sky / count);
            blk = Math.round(blk / count);
            if (emit > blk) blk = emit;
            ao4 |= ao << (k * 2);
            light4 |= ((sky << 4) | blk) << (k * 8);
          }
          const tint = model.tints[d]!;
          keyA[m] = (1 << 30) | (model.layers[d]! & 0xfff) | (model.rot[d]! << 12) | (ao4 << 13) | (renderLayer[state]! << 21) | (tint << 23);
          keyB[m] = light4;
          if (tint === TintType.None) keyC[m] = 0;
          else {
            const ub = uniformBiome[(cell[2]! << 4) | cell[0]!]!;
            // Cells in a biome transition get a unique key so they are never merged; their corners blend individually.
            keyC[m] = ub >= 0 ? ub + 1 : 0x10000 | m;
          }
          filled++;
        }
      }
      if (filled === 0) continue;

      for (let j = 0; j < 16; j++) {
        for (let i = 0; i < 16; ) {
          const m = (j << 4) | i;
          const a = keyA[m]!;
          if (a === 0) {
            i++;
            continue;
          }
          const b = keyB[m]!;
          const c = keyC[m]!;
          let w = 1;
          while (i + w < 16 && keyA[m + w] === a && keyB[m + w] === b && keyC[m + w] === c) w++;
          let h = 1;
          outer: while (j + h < 16) {
            const row = ((j + h) << 4) | i;
            for (let k = 0; k < w; k++) if (keyA[row + k] !== a || keyB[row + k] !== b || keyC[row + k] !== c) break outer;
            h++;
          }
          for (let dj = 0; dj < h; dj++) for (let di = 0; di < w; di++) keyA[((j + dj) << 4) | (i + di)] = 0;

          const layer = a & 0xfff;
          const rot = (a >> 12) & 1;
          const ao4 = (a >> 13) & 0xff;
          const layerKind = (a >> 21) & 3;
          const tint = (a >> 23) & 7;
          const buf = out[layerKind === RenderLayer.Translucent ? 2 : layerKind === RenderLayer.Cutout ? 1 : 0]!;
          const flags = d | (tint === TintType.GrassMasked ? VertexFlag.MaskedTint : 0);
          const plane = s + (basis.positive ? 1 : 0);
          const originU = uSign > 0 ? i : i + w;
          const originV = vSign > 0 ? j : j + h;
          // Flip the diagonal so interpolation follows the brighter pair of corners.
          const ao0 = ao4 & 3, ao1 = (ao4 >> 2) & 3, ao2 = (ao4 >> 4) & 3, ao3 = (ao4 >> 6) & 3;
          const flip = ao0 + ao2 < ao1 + ao3;
          for (let n = 0; n < 4; n++) {
            const k = flip ? (n + 1) & 3 : n;
            const alongU = k === 1 || k === 2;
            const alongV = k >= 2;
            pos[axis] = plane;
            pos[uAxis] = originU + (alongU ? uSign * w : 0);
            pos[vAxis] = originV + (alongV ? vSign * h : 0);
            let tu = alongU ? w : 0;
            let tv = alongV ? 0 : h;
            if (rot === 1) {
              const tmp = tu;
              tu = alongV ? h : 0;
              tv = tmp;
            }
            if (tint === TintType.None) {
              rgb[0] = rgb[1] = rgb[2] = 255;
            } else if (c < 0x10000) {
              const t = tintTable(tint === TintType.GrassMasked ? TintType.Grass : tint);
              const bi = (c - 1) * 3;
              rgb[0] = t[bi]!;
              rgb[1] = t[bi + 1]!;
              rgb[2] = t[bi + 2]!;
            } else {
              cornerTint(tint === TintType.GrassMasked ? TintType.Grass : tint, pos[0]!, pos[2]!);
            }
            const lk = (b >>> (k * 8)) & 0xff;
            buf.vertex(pos[0]!, pos[1]!, pos[2]!, layer, tu, tv, lk >> 4, lk & 15, (ao4 >> (k * 2)) & 3, flags, rgb[0]!, rgb[1]!, rgb[2]!, layerKind === RenderLayer.Translucent ? 0 : k + 1);
          }
          i += w;
        }
      }
    }
  }

  /* ------------------------------ models and fluids: per cell ------------------------------ */
  for (let y = 0; y < 16; y++) {
    for (let z = 0; z < 16; z++) {
      for (let x = 0; x < 16; x++) {
        const ci = padIndex(x, y, z);
        const state = S[ci]!;
        if (state === 0) continue;
        const kind = modelKind[state]!;
        if (kind === ModelKind.Quads) {
          const quads = blocks.quadModel(state)!;
          const buf = bufferFor(state);
          const own = L[ci]!;
          const emit = emission[state]!;
          for (const q of quads) {
            let l = own;
            if (q.cull >= 0) {
              const ni = ci + BASIS[q.cull]!.nOff;
              if (opaque[S[ni]!] === 1) continue;
              const nl = L[ni]!;
              l = (Math.max(own >> 4, nl >> 4) << 4) | Math.max(own & 15, nl & 15);
            }
            const sky = l >> 4;
            const blk = Math.max(l & 15, emit);
            if (q.tint === TintType.None) rgb[0] = rgb[1] = rgb[2] = 255;
            else cellTint(q.tint === TintType.GrassMasked ? TintType.Grass : q.tint, x, z);
            const p = q.positions;
            const uv = q.uvs;
            for (let k = 0; k < 4; k++) {
              const ly = p[k * 3 + 1]!;
              const flags = q.face | (q.sway === 1 && ly > 0.5 ? VertexFlag.Sway : 0) | (q.tint === TintType.GrassMasked ? VertexFlag.MaskedTint : 0);
              buf.vertex(x + p[k * 3]!, y + ly, z + p[k * 3 + 2]!, q.layer, uv[k * 2]!, uv[k * 2 + 1]!, sky, blk, 3, flags, rgb[0]!, rgb[1]!, rgb[2]!);
            }
          }
        } else if (kind === ModelKind.Fluid) {
          const model = blocks.cubeModel(state)!;
          const buf = bufferFor(state);
          const sameFluid = (other: number): boolean => other !== 0 && blocks.blockIndex[other] === blocks.blockIndex[state];
          const above = S[ci + STRIDE[1]]!;
          const level = Number(blocks.getProperty(state, 'level') ?? 0);
          const top = sameFluid(above) ? 1 : (8 - level) / 9;
          const heightOf = (i: number): number => (sameFluid(S[i + STRIDE[1]]!) ? 1 : (8 - Number(blocks.getProperty(S[i]!, 'level') ?? 0)) / 9);
          // Each top corner averages the surface of the up-to-four cells that share it, so flowing
          // fluid slopes smoothly down toward its edges; full columns keep a flat top.
          const corner = (cx: number, cz: number): number => {
            if (top === 1) return 1;
            let sum = 0;
            let n = 0;
            for (let dz = cz - 1; dz <= cz; dz++) {
              for (let dx = cx - 1; dx <= cx; dx++) {
                const i = ci + dx * STRIDE[0] + dz * STRIDE[2];
                if (sameFluid(S[i + STRIDE[1]]!)) return 1;
                const st = S[i]!;
                if (sameFluid(st)) {
                  // A source next to the corner holds it close to full.
                  const h = heightOf(i);
                  sum += h * (h >= 8 / 9 ? 10 : 1);
                  n += h >= 8 / 9 ? 10 : 1;
                } else if (opaque[st] !== 1) n++;
              }
            }
            return n > 0 ? sum / n : top;
          };
          const cornerH = [corner(0, 0), corner(1, 0), corner(0, 1), corner(1, 1)];
          const layer = model.layers[0]!;
          const tint = model.tints[0]!;
          if (tint === TintType.None) rgb[0] = rgb[1] = rgb[2] = 255;
          else cellTint(tint, x, z);
          const own = L[ci]!;
          const emit = emission[state]!;
          const translucent = renderLayer[state] === RenderLayer.Translucent;
          for (let d = 0; d < 6; d++) {
            const basis = BASIS[d]!;
            const ni = ci + basis.nOff;
            const n = S[ni]!;
            if (sameFluid(n)) continue;
            if (opaque[n] === 1 && !(d === 1 && top < 1)) continue;
            const nl = L[ni]!;
            const sky = Math.max(own >> 4, opaque[n] === 1 ? 0 : nl >> 4);
            const blk = Math.max(own & 15, opaque[n] === 1 ? 0 : nl & 15, emit);
            const flags = d | (d === 1 ? VertexFlag.Fluid : 0);
            const emitQuad = (reverse: boolean): void => {
              for (let n4 = 0; n4 < 4; n4++) {
                const k = reverse ? 3 - n4 : n4;
                const alongU = k === 1 || k === 2;
                const alongV = k >= 2;
                pos[0] = x;
                pos[1] = y;
                pos[2] = z;
                // Corner of the unit cube for this face, then clamp the top to the fluid height.
                let px = 0, py = 0, pz = 0;
                const comp = (a: number): number => {
                  if (a === basis.axis) return basis.positive ? 1 : 0;
                  if (a === basis.uAxis) return (basis.uSign > 0) === alongU ? 1 : 0;
                  return (basis.vSign > 0) === alongV ? 1 : 0;
                };
                px = comp(0);
                py = comp(1);
                pz = comp(2);
                const fy = py === 1 ? cornerH[px + pz * 2]! : 0;
                const tu = alongU ? 1 : 0;
                const tv = d < 2 ? (alongV ? 0 : 1) : 1 - fy;
                buf.vertex(x + px, y + fy, z + pz, layer, tu, tv, sky, blk, 3, flags, rgb[0]!, rgb[1]!, rgb[2]!);
              }
            };
            emitQuad(false);
            // The surface is also visible from below when the camera is submerged.
            if (d === 1 && translucent) emitQuad(true);
          }
        }
      }
    }
  }

  return { opaque: out[0]!.finish(), cutout: out[1]!.finish(), translucent: out[2]!.finish() };
};
