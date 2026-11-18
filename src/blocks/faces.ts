/**
 * Face geometry conventions shared by the mesher, block models, selection outlines and particles.
 *
 * For each face direction we fix a U axis and a V axis such that U x V equals the outward normal.
 * Quad corners are always emitted as:  p0 = origin, p1 = origin + U*w, p2 = p1 + V*h, p3 = origin + V*h
 * which is counter-clockwise when seen from outside the block.
 * Texture coordinates are  u = distance along U,  v = h - distance along V  (v = 0 is the top row).
 */
import { DIR_AXIS, DIR_X, DIR_Y, DIR_Z, type Direction } from '../core/coords.ts';

type V3 = readonly [number, number, number];

/** U axis per direction (Down, Up, North, South, West, East). */
export const FACE_U: readonly V3[] = [
  [1, 0, 0],
  [1, 0, 0],
  [-1, 0, 0],
  [1, 0, 0],
  [0, 0, 1],
  [0, 0, -1],
];

/** V axis per direction. */
export const FACE_V: readonly V3[] = [
  [0, 0, 1],
  [0, 0, -1],
  [0, 1, 0],
  [0, 1, 0],
  [0, 1, 0],
  [0, 1, 0],
];

/** Corner of the unit cube where a full face starts (p0), per direction. */
export const FACE_ORIGIN: readonly V3[] = FACE_U.map((u, d) => {
  const v = FACE_V[d]!;
  const n: V3 = [DIR_X[d]!, DIR_Y[d]!, DIR_Z[d]!];
  const o: [number, number, number] = [0, 0, 0];
  for (let a = 0; a < 3; a++) {
    // Start at the far side for negative axes so that U and V walk across the face.
    if (u[a]! < 0 || v[a]! < 0) o[a] = 1;
    if (n[a]! > 0) o[a] = 1;
  }
  return o;
});

export interface ModelQuad {
  /** 4 corners x (x,y,z) in block-local coordinates [0,1]. */
  readonly positions: readonly number[];
  /** 4 corners x (u,v) in tile units [0,1]. */
  readonly uvs: readonly number[];
  /** Index into the block registry's texture list. */
  readonly layer: number;
  /** Direction used for shading and for choosing which neighbour's light to sample. */
  readonly face: Direction;
  /** If >= 0 the quad is hidden when the neighbour in that direction occludes the whole face. */
  readonly cull: number;
  readonly tint: number;
  /** Plants sway in the wind: 0 none, 1 top vertices move. */
  readonly sway: number;
}

export interface Box {
  readonly x0: number;
  readonly y0: number;
  readonly z0: number;
  readonly x1: number;
  readonly y1: number;
  readonly z1: number;
}

const EPS = 1e-6;

/**
 * Builds the six quads of an axis-aligned box. UVs follow the block-local position so partial
 * boxes show the matching part of the tile (a slab shows half of the side texture).
 */
export const boxQuads = (box: Box, layers: readonly number[], tints: readonly number[]): ModelQuad[] => {
  const lo = [box.x0, box.y0, box.z0];
  const hi = [box.x1, box.y1, box.z1];
  const quads: ModelQuad[] = [];
  for (let d = 0; d < 6; d++) {
    const u = FACE_U[d]!;
    const v = FACE_V[d]!;
    const axis = DIR_AXIS[d]!;
    const positive = d === 1 || d === 3 || d === 5;
    const plane = positive ? hi[axis]! : lo[axis]!;
    const corners: number[] = [];
    const uvs: number[] = [];
    for (let c = 0; c < 4; c++) {
      const alongU = c === 1 || c === 2;
      const alongV = c === 2 || c === 3;
      const p = [0, 0, 0];
      for (let a = 0; a < 3; a++) {
        if (a === axis) p[a] = plane;
        else if (u[a] !== 0) p[a] = (u[a]! > 0) === alongU ? hi[a]! : lo[a]!;
        else p[a] = (v[a]! > 0) === alongV ? hi[a]! : lo[a]!;
      }
      corners.push(p[0]!, p[1]!, p[2]!);
      // Distance along U / V measured from the face origin of the unit cube.
      const o = FACE_ORIGIN[d]!;
      const du = (p[0]! - o[0]) * u[0] + (p[1]! - o[1]) * u[1] + (p[2]! - o[2]) * u[2];
      const dv = (p[0]! - o[0]) * v[0] + (p[1]! - o[1]) * v[1] + (p[2]! - o[2]) * v[2];
      uvs.push(du, 1 - dv);
    }
    const onBoundary = positive ? plane >= 1 - EPS : plane <= EPS;
    quads.push({
      positions: corners,
      uvs,
      layer: layers[d]!,
      face: d as Direction,
      cull: onBoundary ? d : -1,
      tint: tints[d]!,
      sway: 0,
    });
  }
  return quads;
};

/** Two crossed vertical planes, each visible from both sides (plants). */
export const crossQuads = (layer: number, tint: number, inset = 0.1): ModelQuad[] => {
  const a = inset;
  const b = 1 - inset;
  const mk = (x0: number, z0: number, x1: number, z1: number, face: Direction): ModelQuad => ({
    positions: [x0, 0, z0, x1, 0, z1, x1, 1, z1, x0, 1, z0],
    uvs: [0, 1, 1, 1, 1, 0, 0, 0],
    layer,
    face,
    cull: -1,
    tint,
    sway: 1,
  });
  // Each plane is emitted twice with opposite winding so back-face culling can stay enabled.
  return [mk(a, a, b, b, 1), mk(b, b, a, a, 1), mk(a, b, b, a, 1), mk(b, a, a, b, 1)];
};
