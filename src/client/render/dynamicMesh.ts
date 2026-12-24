/**
 * Per-frame geometry that is not part of chunk meshes: dropped items and the breaking-crack
 * overlay. Uses the chunk vertex format so it renders through the same shader, lighting and fog.
 * Positions are stored relative to an origin near the camera (floating origin).
 */
import { FACE_U, FACE_V } from '../../blocks/faces.ts';
import { TintType, type BlockRegistry } from '../../blocks/registry.ts';
import type { ItemRegistry } from '../../items/items.ts';
import { POS_SCALE, VERTEX_BYTES, VertexFlag } from '../mesh/mesher.ts';

/** The origin sits this far below the camera cell on every axis, keeping positions positive. */
export const DYNAMIC_ORIGIN_OFFSET = 128;
const MAX_QUADS = 8000;

/** Anything that takes quads: 4 corners (x,y,z) with uvs, a texture layer, light, face and tint. */
export interface QuadSink {
  quad(corners: readonly number[], uvs: readonly number[], layer: number, sky: number, block: number, face: number, rgb: readonly number[]): boolean;
}

export class DynamicMeshBuilder implements QuadSink {
  private readonly buf = new ArrayBuffer(MAX_QUADS * 4 * VERTEX_BYTES);
  private readonly u16 = new Uint16Array(this.buf);
  private readonly u8 = new Uint8Array(this.buf);
  private verts = 0;
  originX = 0;
  originY = 0;
  originZ = 0;

  reset(camX: number, camY: number, camZ: number): void {
    this.verts = 0;
    this.originX = Math.floor(camX) - DYNAMIC_ORIGIN_OFFSET;
    this.originY = Math.floor(camY) - DYNAMIC_ORIGIN_OFFSET;
    this.originZ = Math.floor(camZ) - DYNAMIC_ORIGIN_OFFSET;
  }

  get quads(): number {
    return this.verts / 4;
  }

  get data(): ArrayBuffer {
    return this.buf;
  }

  /** Adds one quad: 4 world-space corners (x,y,z) with uvs, a texture layer and light. */
  quad(corners: readonly number[], uvs: readonly number[], layer: number, sky: number, block: number, face: number, rgb: readonly number[]): boolean {
    if (this.verts / 4 >= MAX_QUADS) return false;
    for (let k = 0; k < 4; k++) {
      const x = corners[k * 3]! - this.originX;
      const y = corners[k * 3 + 1]! - this.originY;
      const z = corners[k * 3 + 2]! - this.originZ;
      if (x < 0 || y < 0 || z < 0 || x >= 255 || y >= 255 || z >= 255) return false;
      const o = this.verts * (VERTEX_BYTES / 2);
      this.u16[o] = x * POS_SCALE;
      this.u16[o + 1] = y * POS_SCALE;
      this.u16[o + 2] = z * POS_SCALE;
      this.u16[o + 3] = layer;
      this.u16[o + 4] = uvs[k * 2]! * POS_SCALE;
      this.u16[o + 5] = uvs[k * 2 + 1]! * POS_SCALE;
      const b = this.verts * VERTEX_BYTES + 12;
      this.u8[b] = sky * 17;
      this.u8[b + 1] = block * 17;
      this.u8[b + 2] = 255;
      this.u8[b + 3] = face;
      this.u8[b + 4] = rgb[0]!;
      this.u8[b + 5] = rgb[1]!;
      this.u8[b + 6] = rgb[2]!;
      this.u8[b + 7] = 0;
      this.verts++;
    }
    return true;
  }
}

const WHITE = [255, 255, 255];
const GRASS_TINT = [131, 196, 90];
const FOLIAGE_TINT = [98, 173, 56];

/** The colour a tinted face gets where no biome is known. */
export const tintRgb = (tint: number): readonly number[] => (tint === TintType.Grass || tint === TintType.GrassMasked ? GRASS_TINT : tint === TintType.Foliage ? FOLIAGE_TINT : WHITE);

/** How an item is drawn: as its block's cube, or as a flat picture. */
export const itemLook = (blocks: BlockRegistry, items: ItemRegistry, layerOf: ReadonlyMap<string, number>, id: string): { cube: { layers: readonly number[]; tints: readonly number[] }; layer?: undefined } | { cube?: undefined; layer: number } | null => {
  const def = items.get(id);
  if (!def) return null;
  const blockDef = def.block && !def.texture ? blocks.defs.get(def.block) : undefined;
  const cube = blockDef ? blocks.cubeModel(blockDef.defaultState) : undefined;
  if (cube && blockDef!.modelType !== 'cross' && blockDef!.modelType !== 'torch') return { cube };
  const layer = def.texture ? layerOf.get(def.texture) : blockDef ? (blocks.iconLayers[blockDef.defaultState] ?? blocks.quadModel(blockDef.defaultState)?.[0]?.layer) : undefined;
  return layer === undefined ? null : { layer };
};

/** A box's six faces with one texture layer per face, optionally rotated about its vertical axis. */
export const addBox = (
  m: QuadSink,
  cx: number,
  cy: number,
  cz: number,
  half: number,
  height: number,
  yaw: number,
  layers: readonly number[],
  tints: readonly number[],
  sky: number,
  block: number,
): void => {
  const cos = Math.cos(yaw);
  const sin = Math.sin(yaw);
  const corner = (lx: number, ly: number, lz: number): [number, number, number] => {
    const x = (lx - 0.5) * 2 * half;
    const z = (lz - 0.5) * 2 * half;
    return [cx + x * cos - z * sin, cy + ly * height, cz + x * sin + z * cos];
  };
  for (let d = 0; d < 6; d++) {
    const u = FACE_U[d]!;
    const v = FACE_V[d]!;
    const n = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]][d]!;
    const pts: number[] = [];
    for (let k = 0; k < 4; k++) {
      const au = k === 1 || k === 2 ? 1 : 0;
      const av = k >= 2 ? 1 : 0;
      const local = [0, 0, 0].map((_, a) => {
        if (n[a] !== 0) return n[a]! > 0 ? 1 : 0;
        if (u[a] !== 0) return u[a]! > 0 ? au : 1 - au;
        return v[a]! > 0 ? av : 1 - av;
      });
      pts.push(...corner(local[0]!, local[1]!, local[2]!));
    }
    const rgb = tintRgb(tints[d]!);
    // On a grass block's side only the masked part is tinted; the rest is plain dirt.
    const face = tints[d] === TintType.GrassMasked ? d | VertexFlag.MaskedTint : d;
    m.quad(pts, [0, 1, 1, 1, 1, 0, 0, 0], layers[d]!, sky, block, face, rgb);
  }
};

/** Adds a dropped item: a small spinning cube for full-block items, a camera-facing sprite otherwise. */
export const addItemEntity = (
  m: QuadSink,
  blocks: BlockRegistry,
  items: ItemRegistry,
  layerOf: ReadonlyMap<string, number>,
  itemId: string,
  count: number,
  x: number,
  y: number,
  z: number,
  timeSec: number,
  seed: number,
  right: readonly number[],
  sky: number,
  block: number,
): void => {
  const look = itemLook(blocks, items, layerOf, itemId);
  if (!look) return;
  const spin = timeSec * 1.2 + seed * 1.7;
  const bob = Math.sin(timeSec * 2 + seed) * 0.05 + 0.08;
  // Bigger piles show more copies, so a stack reads differently from a single item.
  const copies = count >= 32 ? 3 : count >= 8 ? 2 : 1;
  for (let c = 0; c < copies; c++) {
    const ox = c === 0 ? 0 : (c === 1 ? 0.08 : -0.06);
    const oz = c === 0 ? 0 : (c === 1 ? -0.05 : 0.07);
    const oy = c * 0.06;
    if (look.cube) {
      addBox(m, x + ox, y + bob + oy, z + oz, 0.125, 0.25, spin, look.cube.layers, look.cube.tints, sky, block);
    } else {
      // Sprite: a quad facing the camera horizontally, using the item (or plant) texture.
      const layer = look.layer;
      const s = 0.2;
      const cx = x + ox;
      const cz = z + oz;
      const cy = y + bob + oy;
      const rx = right[0]! * s;
      const rz = right[2]! * s;
      const pts = [cx - rx, cy, cz - rz, cx + rx, cy, cz + rz, cx + rx, cy + s * 2, cz + rz, cx - rx, cy + s * 2, cz - rz];
      m.quad(pts, [0, 1, 1, 1, 1, 0, 0, 0], layer, sky, block, 1, WHITE);
      // Back side, so the sprite is visible from behind as well.
      m.quad([pts[3]!, pts[4]!, pts[5]!, pts[0]!, pts[1]!, pts[2]!, pts[9]!, pts[10]!, pts[11]!, pts[6]!, pts[7]!, pts[8]!], [1, 1, 0, 1, 0, 0, 1, 0], layer, sky, block, 1, WHITE);
    }
  }
};

/** Crack overlay on the selection boxes of a block being mined. */
export const addCracks = (m: DynamicMeshBuilder, boxes: readonly number[], bx: number, by: number, bz: number, layer: number, sky: number, block: number): void => {
  const e = 0.002;
  for (let i = 0; i < boxes.length; i += 6) {
    const x0 = bx + boxes[i]! - e, y0 = by + boxes[i + 1]! - e, z0 = bz + boxes[i + 2]! - e;
    const x1 = bx + boxes[i + 3]! + e, y1 = by + boxes[i + 4]! + e, z1 = bz + boxes[i + 5]! + e;
    const faces: number[][] = [
      [x0, y0, z1, x1, y0, z1, x1, y0, z0, x0, y0, z0],
      [x0, y1, z0, x1, y1, z0, x1, y1, z1, x0, y1, z1],
      [x1, y0, z0, x0, y0, z0, x0, y1, z0, x1, y1, z0],
      [x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1],
      [x0, y0, z0, x0, y0, z1, x0, y1, z1, x0, y1, z0],
      [x1, y0, z1, x1, y0, z0, x1, y1, z0, x1, y1, z1],
    ];
    faces.forEach((pts, d) => m.quad(pts, [0, 1, 1, 1, 1, 0, 0, 0], layer, sky, block, d, WHITE));
  }
};
