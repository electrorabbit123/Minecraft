/**
 * Draws a player on a small 2D canvas, for the inventory and the skins screen. A plain software
 * drawing: it needs no graphics context of its own, so it also works before any world is open.
 */
import type { CreatureDef } from '../../entities/creatures.ts';
import type { ItemRegistry } from '../../items/items.ts';
import type { BlockRegistry } from '../../blocks/registry.ts';
import { addCreature, type CreaturePose } from './creatureModel.ts';
import { addItemEntity, type QuadSink } from './dynamicMesh.ts';
import { TILE } from './textureGen.ts';

/** How bright each side is (down, up, north, south, west, east). */
const SHADE = [0.5, 1, 0.88, 0.88, 0.68, 0.76];

/** Quads seen from the front (looking along -z), nearest on top, in `width` x `height` pixels. */
export class FigurePainter implements QuadSink {
  readonly pixels: Uint8ClampedArray;
  private readonly depth: Float32Array;
  private readonly tiles: readonly Uint8ClampedArray[];
  private readonly width: number;
  private readonly height: number;

  constructor(width: number, height: number, tiles: readonly Uint8ClampedArray[]) {
    this.width = width;
    this.height = height;
    this.tiles = tiles;
    this.pixels = new Uint8ClampedArray(width * height * 4);
    this.depth = new Float32Array(width * height).fill(-Infinity);
  }

  /** Corners in pixels: x right, y up from the bottom edge, z toward the viewer. */
  quad(c: readonly number[], uvs: readonly number[], layer: number, _sky: number, _block: number, face: number, rgb: readonly number[]): boolean {
    const tile = this.tiles[layer];
    if (!tile) return false;
    // Every quad is a parallelogram: corner 0 plus a part of each of its two edges.
    const ux = c[3]! - c[0]!, uy = c[4]! - c[1]!, vx = c[9]! - c[0]!, vy = c[10]! - c[1]!;
    const area = ux * vy - uy * vx;
    if (Math.abs(area) < 1e-6) return false;
    const xs = [c[0]!, c[3]!, c[6]!, c[9]!], ys = [c[1]!, c[4]!, c[7]!, c[10]!];
    const shade = SHADE[face & 7]!;
    for (let y = Math.max(0, Math.floor(Math.min(...ys))); y <= Math.min(this.height - 1, Math.ceil(Math.max(...ys))); y++) {
      for (let x = Math.max(0, Math.floor(Math.min(...xs))); x <= Math.min(this.width - 1, Math.ceil(Math.max(...xs))); x++) {
        const px = x + 0.5 - c[0]!, py = y + 0.5 - c[1]!;
        const s = (px * vy - py * vx) / area, t = (ux * py - uy * px) / area;
        if (s < 0 || s >= 1 || t < 0 || t >= 1) continue;
        const z = c[2]! + s * (c[5]! - c[2]!) + t * (c[11]! - c[2]!);
        const at = (this.height - 1 - y) * this.width + x;
        if (z <= this.depth[at]!) continue;
        const tex = (k: number): number => Math.min(TILE - 1, Math.max(0, Math.floor((uvs[k]! + s * (uvs[2 + k]! - uvs[k]!) + t * (uvs[6 + k]! - uvs[k]!)) * TILE)));
        const o = (tex(1) * TILE + tex(0)) * 4;
        if (tile[o + 3]! < 100) continue;
        this.depth[at] = z;
        for (let i = 0; i < 3; i++) this.pixels[at * 4 + i] = (tile[o + i]! * rgb[i]! * shade) / 255;
        this.pixels[at * 4 + 3] = 255;
      }
    }
    return true;
  }
}

export interface FigureParts {
  blocks: BlockRegistry;
  items: ItemRegistry;
  tiles: readonly Uint8ClampedArray[];
  layerOf: ReadonlyMap<string, number>;
  def: CreatureDef;
}

/** Fills a canvas with the figure, turned by `yaw` (0 faces the viewer). */
export const drawFigure = (canvas: HTMLCanvasElement, parts: FigureParts, yaw: number, time: number, outfit: NonNullable<CreaturePose['outfit']>, held: string | null, offhand: string | null): void => {
  const { width, height } = canvas;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const painter = new FigurePainter(width, height, parts.tiles);
  const unit = height / 2.05;
  // The world's forward is -z, away from the viewer: half a turn brings the face around.
  const sink: QuadSink = { quad: (c, ...rest) => painter.quad(c.map((v, i) => (i % 3 === 0 ? width / 2 + v * unit : i % 3 === 1 ? height * 0.03 + v * unit : v * unit)), ...rest) };
  const facing = Math.PI + yaw;
  addCreature(sink, parts.def, parts.layerOf, { x: 0, y: 0, z: 0, yaw: facing, walkPhase: 0, walk: 0, time, hurt: false, dying: 0, airborne: false, outfit }, 15, 15);
  addHeld(sink, parts, held, offhand, 0, 0, 0, facing, 0, [1, 0, 0], 15, 15);
  ctx.putImageData(new ImageData(painter.pixels as Uint8ClampedArray<ArrayBuffer>, width, height), 0, 0);
};

/** What a player holds: to the right and, unless it is the shield on the arm, to the left. */
export const addHeld = (m: QuadSink, parts: Pick<FigureParts, 'blocks' | 'items' | 'layerOf'>, held: string | null, offhand: string | null, x: number, y: number, z: number, yaw: number, swing: number, right: readonly number[], sky: number, block: number): void => {
  const cos = Math.cos(yaw), sin = Math.sin(yaw);
  for (const [item, hx, reach] of [[held, 0.36, swing], [offhand, -0.36, 0]] as const) {
    if (!item || (hx < 0 && parts.items.get(item)?.tags.has('shield'))) continue;
    const hz = -0.3 - reach * 0.25;
    addItemEntity(m, parts.blocks, parts.items, parts.layerOf, item, 1, x + hx * cos - hz * sin, y + 0.55 + reach * 0.35, z + hx * sin + hz * cos, 0, 0, right, sky, block);
  }
};
