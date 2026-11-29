/**
 * Chests are drawn as small animated models instead of chunk-mesh cubes: a body, and a lid with a
 * latch that swings up on a hinge at the back while anyone has the chest open.
 *
 * The tracker keeps the set of chest positions the client can see (found by scanning arriving
 * chunks, then following block changes), the open/closed state the server reports, and each
 * lid's current angle, which eases toward its target every frame.
 */
import { FACE_U, FACE_V } from '../../blocks/faces.ts';
import type { BlockRegistry } from '../../blocks/registry.ts';
import { SECTION_VOLUME } from '../../core/coords.ts';
import type { Chunk } from '../../world/chunk.ts';
import type { DynamicMeshBuilder } from './dynamicMesh.ts';

/** Seconds for the lid to swing fully open or shut. */
export const LID_SECONDS = 0.3;
/** Fully open lid angle (radians). */
export const LID_MAX_ANGLE = 1.4;

const P = 1 / 16;
/** Local boxes for a chest whose front faces north (-Z). The lid hinges at its back top edge. */
const BODY = [1 * P, 0, 1 * P, 15 * P, 10 * P, 15 * P] as const;
const LID = [1 * P, 10 * P, 1 * P, 15 * P, 14 * P, 15 * P] as const;
const LATCH = [7 * P, 8 * P, 0, 9 * P, 11 * P, 1 * P] as const;
const HINGE_Y = 10 * P;
const HINGE_Z = 15 * P;

const NORMALS = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]] as const;
const WHITE = [255, 255, 255];

export interface TrackedChest {
  x: number;
  y: number;
  z: number;
  state: number;
  open: boolean;
  /** 0 closed .. 1 open, eased toward `open`. */
  progress: number;
}

/** Lid angle for an animation progress: quick to start, gentle to settle. */
export const lidAngle = (progress: number): number => {
  const p = Math.max(0, Math.min(1, progress));
  return (1 - (1 - p) ** 3) * LID_MAX_ANGLE;
};

/** Rotates a centred (x, z) offset so a north-facing model faces `facing`. */
const turn = (facing: string, u: number, v: number): [number, number] => {
  switch (facing) {
    case 'south':
      return [-u, -v];
    case 'west':
      return [v, -u];
    case 'east':
      return [-v, u];
    default:
      return [u, v];
  }
};

/**
 * Adds one box given in block-local coordinates, placed through `transform` (local -> world).
 * Texture coordinates come from the local position, so part-size boxes show the matching part
 * of the block texture, exactly as the chunk mesher maps full cubes.
 */
export const addLocalBox = (
  m: DynamicMeshBuilder,
  box: readonly number[],
  transform: (p: readonly number[]) => [number, number, number],
  layers: readonly number[],
  sky: number,
  block: number,
): void => {
  const lo = [box[0]!, box[1]!, box[2]!];
  const hi = [box[3]!, box[4]!, box[5]!];
  for (let d = 0; d < 6; d++) {
    const u = FACE_U[d]!;
    const v = FACE_V[d]!;
    const n = NORMALS[d]!;
    const pts: number[] = [];
    const uvs: number[] = [];
    for (let k = 0; k < 4; k++) {
      const au = k === 1 || k === 2;
      const av = k >= 2;
      const p = [0, 1, 2].map((a) => {
        if (n[a] !== 0) return n[a]! > 0 ? hi[a]! : lo[a]!;
        if (u[a] !== 0) return u[a]! > 0 === au ? hi[a]! : lo[a]!;
        return v[a]! > 0 === av ? hi[a]! : lo[a]!;
      });
      let uu = 0;
      let vv = 0;
      for (let a = 0; a < 3; a++) {
        if (u[a] !== 0) uu = u[a]! > 0 ? p[a]! : 1 - p[a]!;
        if (v[a] !== 0) vv = v[a]! > 0 ? p[a]! : 1 - p[a]!;
      }
      pts.push(...transform(p));
      uvs.push(uu, 1 - vv);
    }
    // Shade by the direction the face points after the transform (the lid tilts as it opens).
    const c = transform([(lo[0]! + hi[0]!) / 2, (lo[1]! + hi[1]!) / 2, (lo[2]! + hi[2]!) / 2]);
    const f = transform([(lo[0]! + hi[0]!) / 2 + n[0], (lo[1]! + hi[1]!) / 2 + n[1], (lo[2]! + hi[2]!) / 2 + n[2]]);
    const w = [f[0] - c[0], f[1] - c[1], f[2] - c[2]];
    const axis = Math.abs(w[1]!) >= Math.abs(w[0]!) && Math.abs(w[1]!) >= Math.abs(w[2]!) ? 1 : Math.abs(w[0]!) >= Math.abs(w[2]!) ? 0 : 2;
    const face = axis === 1 ? (w[1]! < 0 ? 0 : 1) : axis === 2 ? (w[2]! < 0 ? 2 : 3) : w[0]! < 0 ? 4 : 5;
    m.quad(pts, uvs, layers[d]!, sky, block, face, WHITE);
  }
};

export class ChestTracker {
  private readonly blocks: BlockRegistry;
  private readonly isChest: Uint8Array;
  private readonly chestStates: number[] = [];
  readonly chests = new Map<string, TrackedChest>();
  private readonly scratch = new Uint16Array(SECTION_VOLUME);

  constructor(blocks: BlockRegistry) {
    this.blocks = blocks;
    this.isChest = new Uint8Array(blocks.stateCount);
    for (let s = 0; s < blocks.stateCount; s++) {
      if (blocks.defOf(s).modelType === 'chest') {
        this.isChest[s] = 1;
        this.chestStates.push(s);
      }
    }
  }

  private static key(x: number, y: number, z: number): string {
    return `${x},${y},${z}`;
  }

  /** Finds every chest in a newly arrived chunk. Sections whose palette has no chest are skipped. */
  addChunk(chunk: Chunk): void {
    this.removeChunk(chunk.cx, chunk.cz);
    if (this.chestStates.length === 0) return;
    for (let sy = 0; sy < chunk.sections.length; sy++) {
      const storage = chunk.sections[sy]!.blocks;
      if (!this.chestStates.some((s) => storage.mayContain(s))) continue;
      storage.unpack(this.scratch);
      for (let i = 0; i < SECTION_VOLUME; i++) {
        const state = this.scratch[i]!;
        if (this.isChest[state] !== 1) continue;
        this.set(chunk.cx * 16 + (i & 15), chunk.minY + sy * 16 + (i >> 8), chunk.cz * 16 + ((i >> 4) & 15), state);
      }
    }
  }

  removeChunk(cx: number, cz: number): void {
    for (const [k, c] of this.chests) if (Math.floor(c.x / 16) === cx && Math.floor(c.z / 16) === cz) this.chests.delete(k);
  }

  /** Follows a block change in the client world. */
  onBlockChange(x: number, y: number, z: number, state: number): void {
    if (this.isChest[state] === 1) this.set(x, y, z, state);
    else this.chests.delete(ChestTracker.key(x, y, z));
  }

  private set(x: number, y: number, z: number, state: number): void {
    const k = ChestTracker.key(x, y, z);
    const existing = this.chests.get(k);
    if (existing) existing.state = state;
    else this.chests.set(k, { x, y, z, state, open: false, progress: 0 });
  }

  /** The server reports a lid opening or closing. Unknown positions are ignored. */
  setOpen(x: number, y: number, z: number, open: boolean): void {
    const c = this.chests.get(ChestTracker.key(x, y, z));
    if (c) c.open = open;
  }

  /** Advances lid animations. With reduced motion lids snap to their final position. */
  update(dtSeconds: number, reducedMotion: boolean): void {
    const step = reducedMotion ? 1 : dtSeconds / LID_SECONDS;
    for (const c of this.chests.values()) {
      if (c.open && c.progress < 1) c.progress = Math.min(1, c.progress + step);
      else if (!c.open && c.progress > 0) c.progress = Math.max(0, c.progress - step);
    }
  }

  /** Adds every chest near the camera to the per-frame mesh. */
  build(m: DynamicMeshBuilder, camX: number, camY: number, camZ: number, maxDistance: number, lightAt: (x: number, y: number, z: number) => number): void {
    for (const c of this.chests.values()) {
      if (Math.abs(c.x - camX) > maxDistance || Math.abs(c.z - camZ) > maxDistance || Math.abs(c.y - camY) > maxDistance) continue;
      const cube = this.blocks.cubeModel(c.state);
      if (!cube) continue;
      // The model is built facing north, so its layers are [bottom, top, front, side, side, side].
      const facing = this.blocks.getProperty(c.state, 'facing') ?? 'north';
      const frontIndex = ['north', 'south', 'west', 'east'].indexOf(facing) + 2;
      const side = cube.layers[frontIndex === 2 ? 3 : 2]!;
      const layers = [cube.layers[0]!, cube.layers[1]!, cube.layers[frontIndex]!, side, side, side];
      const angle = lidAngle(c.progress);
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const place = (lx: number, ly: number, lz: number): [number, number, number] => {
        const [u, v] = turn(facing, lx - 0.5, lz - 0.5);
        return [c.x + 0.5 + u, c.y + ly, c.z + 0.5 + v];
      };
      const body = (p: readonly number[]): [number, number, number] => place(p[0]!, p[1]!, p[2]!);
      const lid = (p: readonly number[]): [number, number, number] => {
        const dy = p[1]! - HINGE_Y;
        const dz = p[2]! - HINGE_Z;
        return place(p[0]!, HINGE_Y + dy * cos - dz * sin, HINGE_Z + dy * sin + dz * cos);
      };
      // Light from the cell itself, or the one above if the chest cell is still unlit.
      const own = lightAt(c.x, c.y, c.z);
      const above = lightAt(c.x, c.y + 1, c.z);
      const light = (own >> 4) + (own & 15) >= (above >> 4) + (above & 15) ? own : above;
      // With the lid up, the top of the body is the inside of the box.
      const inside = this.blocks.chestInsideLayer[c.state] ?? layers[1]!;
      addLocalBox(m, BODY, body, [layers[0]!, c.progress > 0 ? inside : layers[1]!, layers[2]!, layers[3]!, layers[4]!, layers[5]!], light >> 4, light & 15);
      addLocalBox(m, LID, lid, layers, light >> 4, light & 15);
      addLocalBox(m, LATCH, lid, [layers[2]!, layers[2]!, layers[2]!, layers[2]!, layers[2]!, layers[2]!], light >> 4, light & 15);
    }
  }
}
