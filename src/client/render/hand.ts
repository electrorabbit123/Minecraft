/**
 * The held item (or the bare arm) in first person. Built in view space (x right, y up, -z forward)
 * so it stays steady on screen whatever the camera does.
 */
import type { BlockRegistry } from '../../blocks/registry.ts';
import type { ItemRegistry } from '../../items/items.ts';
import { skinRgb } from '../../entities/outfit.ts';
import { DYNAMIC_ORIGIN_OFFSET, addBox, itemLook, type DynamicMeshBuilder } from './dynamicMesh.ts';

const WHITE = [255, 255, 255];

/** A square beam from one point to another, with its faces textured alike. */
const addBeam = (m: DynamicMeshBuilder, a: readonly number[], b: readonly number[], half: number, layer: number, sky: number, block: number, rgb: readonly number[]): void => {
  const d = [b[0]! - a[0]!, b[1]! - a[1]!, b[2]! - a[2]!];
  const len = Math.hypot(d[0]!, d[1]!, d[2]!);
  const f = d.map((v) => v / len);
  // Two axes across the beam.
  const s = Math.hypot(f[2]!, f[0]!);
  const r = [f[2]! / s, 0, -f[0]! / s];
  const u = [f[1]! * r[2]!, f[2]! * r[0]! - f[0]! * r[2]!, -f[1]! * r[0]!];
  const at = (p: readonly number[], i: number, j: number): number[] => [0, 1, 2].map((k) => p[k]! + r[k]! * i * half + u[k]! * j * half);
  const uv = [0, len, 1, len, 1, 0, 0, 0];
  for (const [i0, j0, i1, j1, face] of [[-1, 1, 1, 1, 1], [1, -1, -1, -1, 0], [1, 1, 1, -1, 5], [-1, -1, -1, 1, 4]] as const) m.quad([...at(a, i0, j0), ...at(a, i1, j1), ...at(b, i1, j1), ...at(b, i0, j0)], uv, layer, sky, block, face, rgb);
  for (const [p, face] of [[a, 3], [b, 2]] as const) m.quad([...at(p, -1, -1), ...at(p, 1, -1), ...at(p, 1, 1), ...at(p, -1, 1)], [0, 1, 1, 1, 1, 0, 0, 0], layer, sky, block, face, rgb);
};

export interface HandPose {
  item: string | null;
  /** 0..1 through a swing (0 at rest). */
  swing: number;
  /** 0 fully raised .. 1 out of sight, while changing items. */
  lowered: number;
  /** Sideways and vertical sway from walking. */
  swayX: number;
  swayY: number;
  /** The left hand. */
  left?: boolean;
  /** Colours of the player's skin, for the bare arm. */
  skin: string;
}

/** `m` must have been reset around the origin: view space has the eye at (0, 0, 0). */
export const buildHand = (m: DynamicMeshBuilder, blocks: BlockRegistry, items: ItemRegistry, layerOf: ReadonlyMap<string, number>, pose: HandPose, light: number): void => {
  const arc = Math.sin(pose.swing * Math.PI);
  const side = pose.left ? -1 : 1;
  const dx = pose.swayX - arc * 0.28;
  const dy = pose.swayY - pose.lowered * 0.6 + arc * 0.12;
  const dz = -arc * 0.3;
  const sky = light >> 4, block = light & 15;
  const look = pose.item ? itemLook(blocks, items, layerOf, pose.item) : null;
  if (!look) {
    const sleeve = layerOf.get('player_sleeve'), skin = layerOf.get('player_skin');
    if (sleeve === undefined || skin === undefined) return;
    const a = [0.75 + dx, -0.85 + dy, -0.5 + dz], b = [0.6 + dx, -0.56 + dy, -0.95 + dz], c = [0.53 + dx, -0.43 + dy, -1.15 + dz];
    addBeam(m, a, b, 0.11, sleeve, sky, block, skinRgb(pose.skin, 'sleeves'));
    addBeam(m, b, c, 0.105, skin, sky, block, skinRgb(pose.skin, 'skin'));
    return;
  }
  if (look.cube) return addBox(m, 0.62 * side + dx, -0.7 + dy, -1.05 + dz, 0.2, 0.4, 0.75 + arc * 0.5, look.cube.layers, look.cube.tints, sky, block);
  // A flat picture, turned a little and a few layers thick.
  const turn = (0.55 + arc * 0.7) * side;
  const cos = Math.cos(turn), sin = Math.sin(turn);
  const s = 0.27;
  const cx = 0.6 * side + dx, cy = -0.36 + dy, cz = -1 + dz;
  const lean = 0.12 + arc * 0.3;
  for (let i = 0; i < 4; i++) {
    const ox = i * 0.012 * sin, oz = i * 0.012 * cos;
    const p = (u: number, v: number): number[] => [cx + ox + u * s * cos - v * s * lean, cy + v * s, cz + oz - u * s * sin - v * s * lean];
    m.quad([...p(-1, -1), ...p(1, -1), ...p(1, 1), ...p(-1, 1)], [0, 1, 1, 1, 1, 0, 0, 0], look.layer, sky, block, i === 3 ? 1 : 4, WHITE);
  }
};

/** Resets a builder for view space. */
export const resetHand = (m: DynamicMeshBuilder): void => m.reset(0, 0, 0);
export const HAND_ORIGIN = -DYNAMIC_ORIGIN_OFFSET;
