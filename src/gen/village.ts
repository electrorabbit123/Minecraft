/**
 * Village planning: a plaza with a well and the village bell, roads running out from it in up to
 * four directions over the terrain, and houses (one per profession, chosen at random), farms and
 * lamp posts along the roads, each turned to face the road. Everything is decided from the
 * village's start and the terrain noise, so every chunk agrees on the same plan.
 *
 * Houses that would sit in water, on a steep slope, or on top of another piece are skipped, and
 * roads stop at water or cliffs. A village with too few houses is dropped altogether.
 */
import type { Random } from '../core/rng.ts';
import { mix32 } from '../core/rng.ts';
import { rotatedSize, type Piece, type Placement, type StructureLayer, type StructureSet, type TerrainProbe } from './structures.ts';

const HOUSES = ['house_farmer', 'house_smith', 'house_scribe', 'house_fletcher'];
const DIRS: readonly [number, number][] = [[0, -1], [1, 0], [0, 1], [-1, 0]];
/** Rotation that turns a template's front (north) toward each road direction. */
const FACE: Record<string, number> = { '0,-1': 0, '1,0': 1, '0,1': 2, '-1,0': 3 };

interface Rect {
  x0: number;
  z0: number;
  x1: number;
  z1: number;
}
const overlaps = (a: Rect, b: Rect, pad = 1): boolean => a.x0 - pad <= b.x1 && b.x0 - pad <= a.x1 && a.z0 - pad <= b.z1 && b.z0 - pad <= a.z1;

export const installVillages = (layer: StructureLayer, terrain: TerrainProbe): void => {
  layer.planVillage = (cx: number, cz: number, rng: Random, set: StructureSet): Placement | null => {
    const plaza = layer.templates.get('plaza');
    if (!plaza) return null;
    const y0 = terrain.surfaceYAt(cx, cz);
    if (y0 <= terrain.seaLevel + 1) return null;
    // The plaza needs fairly flat ground.
    const corners = [[-4, -4], [4, -4], [-4, 4], [4, 4]].map(([dx, dz]) => terrain.surfaceYAt(cx + dx!, cz + dz!));
    if (Math.max(...corners, y0) - Math.min(...corners, y0) > (set.maxSlope ?? 4)) return null;
    const pieces: Piece[] = [];
    const taken: Rect[] = [];
    const paths: number[] = [];
    const seed = (n: number): number => mix32(rng.nextU32() ^ n);
    const plazaRect = { x0: cx - 4, z0: cz - 4, x1: cx + 4, z1: cz + 4 };
    pieces.push({ template: plaza, x: plazaRect.x0, y: y0 + 1 - plaza.sink, z: plazaRect.z0, rot: 0, seed: seed(1) });
    taken.push(plazaRect);

    let houses = 0;
    for (const [dx, dz] of DIRS) {
      if (rng.float() < 0.2) continue;
      const length = 18 + rng.int(18);
      let lastY = y0;
      let nextHouse = 7 + rng.int(3);
      let side = rng.float() < 0.5 ? 1 : -1;
      for (let s = 5; s <= length; s++) {
        const rx = cx + dx * s, rz = cz + dz * s;
        const ry = terrain.surfaceYAt(rx, rz);
        // Roads stop at water and cliffs.
        if (ry <= terrain.seaLevel || Math.abs(ry - lastY) > 1) break;
        lastY = ry;
        // Three blocks wide.
        for (let w = -1; w <= 1; w++) paths.push(rx + dz * w, rz + dx * w, ry);
        if (s < nextHouse) continue;
        nextHouse = s + 9 + rng.int(4);
        // A piece beside the road: mostly houses, sometimes a farm, now and then a lamp post.
        const roll = rng.float();
        const id = roll < 0.62 ? HOUSES[rng.int(HOUSES.length)]! : roll < 0.9 ? 'farm_plot' : 'lamp_post';
        const t = layer.templates.get(id);
        if (!t) continue;
        side = -side;
        // The side of the road: perpendicular to it. The piece faces back toward the road.
        const nx = -dz * side, nz = dx * side;
        const rot = FACE[`${-nx},${-nz}`] ?? 0;
        const { w, d } = rotatedSize(t, rot);
        const off = 2 + Math.ceil((nx !== 0 ? w : d) / 2);
        const pcx = rx + nx * off, pcz = rz + nz * off;
        const rect = { x0: pcx - (w >> 1), z0: pcz - (d >> 1), x1: pcx - (w >> 1) + w - 1, z1: pcz - (d >> 1) + d - 1 };
        // A house keeps its front yard (door to road) clear of other pieces.
        const k1 = off - Math.floor((nx !== 0 ? w : d) / 2);
        const fx0 = rx + nx * 1, fz0 = rz + nz * 1, fx1 = rx + nx * k1, fz1 = rz + nz * k1;
        const front = nx !== 0
          ? { x0: Math.min(fx0, fx1), x1: Math.max(fx0, fx1), z0: rect.z0, z1: rect.z1 }
          : { x0: rect.x0, x1: rect.x1, z0: Math.min(fz0, fz1), z1: Math.max(fz0, fz1) };
        if (taken.some((r) => overlaps(r, rect) || (id.startsWith('house_') && overlaps(r, front)))) continue;
        const ys = [[rect.x0, rect.z0], [rect.x1, rect.z0], [rect.x0, rect.z1], [rect.x1, rect.z1], [pcx, pcz]].map(([x, z]) => terrain.surfaceYAt(x!, z!));
        if (Math.min(...ys) <= terrain.seaLevel || Math.max(...ys) - Math.min(...ys) > 4) continue;
        // Floors sit level with the road beside them (foundations fill any gap below).
        const base = id === 'lamp_post' ? ry + 1 : ry + 1 - t.sink;
        pieces.push({ template: t, x: rect.x0, y: base, z: rect.z0, rot, seed: seed(pieces.length + 7) });
        taken.push(rect);
        if (id.startsWith('house_')) {
          taken.push(front);
          houses++;
          // A short path from the road to the door.
          for (let k = 1; k < off - Math.floor((nx !== 0 ? w : d) / 2); k++) paths.push(rx + nx * k, rz + nz * k, ry);
        }
      }
    }
    if (houses < 2) return null;
    const all = [...taken];
    for (let i = 0; i + 2 < paths.length; i += 3) all.push({ x0: paths[i]!, z0: paths[i + 1]!, x1: paths[i]!, z1: paths[i + 1]! });
    const x0 = Math.min(...all.map((r) => r.x0)), z0 = Math.min(...all.map((r) => r.z0));
    const x1 = Math.max(...all.map((r) => r.x1)), z1 = Math.max(...all.map((r) => r.z1));
    return { set: set.id, id: 'village', x0, z0, x1, z1, y: y0, pieces, paths, cx, cz };
  };
};
