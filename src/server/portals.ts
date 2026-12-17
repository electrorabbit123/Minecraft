/**
 * Portal frames, rifts and gates: the geometry, independent of the server.
 *
 * A portal is an upright rectangle of frame blocks (scorchstone) around an open space at least
 * 2 wide and 3 tall (at most 21 by 21; the corners do not matter). Lighting the space fills it
 * with rift blocks facing along the frame. A rift only lasts while its frame does: when a frame
 * block or a rift block goes, every rift block joined to it goes too.
 *
 * A gate is a flat ring of 12 gate frames around an open 3 by 3 space (the corners empty); a
 * Void Key wakes it, filling the space with a flat rift.
 */
import type { BlockReader, BlockRegistry } from '../blocks/registry.ts';

export interface PortalFrame {
  axis: 'x' | 'z';
  /** Lowest corner of the open space and its size. */
  x: number;
  y: number;
  z: number;
  width: number;
  height: number;
}

export const PORTAL_MIN = { width: 2, height: 3 };
export const PORTAL_MAX = 21;

/** Cells of a frame's open space. */
export const frameCells = (f: PortalFrame): [number, number, number][] => {
  const out: [number, number, number][] = [];
  for (let h = 0; h < f.height; h++) for (let w = 0; w < f.width; w++) out.push(f.axis === 'x' ? [f.x + w, f.y + h, f.z] : [f.x, f.y + h, f.z + w]);
  return out;
};

/**
 * The portal frame whose open space contains (x, y, z), if there is a complete one. Open cells
 * may hold air or fire (from lighting it); `frame` is the frame block's id.
 */
export const findFrame = (world: BlockReader, blocks: BlockRegistry, x: number, y: number, z: number, frame: string): PortalFrame | null => {
  const frameIndex = blocks.defs.indexOf(frame);
  const isFrame = (s: number): boolean => blocks.blockIndex[s] === frameIndex;
  const isOpen = (s: number): boolean => s === blocks.airState || blocks.hasTag(s, 'fire');
  for (const axis of ['x', 'z'] as const) {
    const at = (w: number, h: number): number => world.getState(axis === 'x' ? x + w : x, y + h, axis === 'x' ? z : z + w);
    if (!isOpen(at(0, 0))) return null;
    // Down to the bottom of the opening, then out to both sides, then up.
    let down = 0;
    while (down < PORTAL_MAX && isOpen(at(0, -down - 1))) down++;
    if (!isFrame(at(0, -down - 1))) continue;
    let left = 0;
    while (left < PORTAL_MAX && isOpen(at(-left - 1, -down))) left++;
    let right = 0;
    while (right < PORTAL_MAX && isOpen(at(right + 1, -down))) right++;
    if (!isFrame(at(-left - 1, -down)) || !isFrame(at(right + 1, -down))) continue;
    const width = left + right + 1;
    let height = 0;
    while (height < PORTAL_MAX && isOpen(at(-left, -down + height))) height++;
    if (width < PORTAL_MIN.width || height < PORTAL_MIN.height || width > PORTAL_MAX || height > PORTAL_MAX) continue;
    // Every open cell open, the full rim (bar corners) of frame blocks.
    let ok = true;
    for (let h = 0; h < height && ok; h++) {
      for (let w = -left; w <= right && ok; w++) if (!isOpen(at(w, -down + h))) ok = false;
      if (!isFrame(at(-left - 1, -down + h)) || !isFrame(at(right + 1, -down + h))) ok = false;
    }
    for (let w = -left; w <= right && ok; w++) if (!isFrame(at(w, -down - 1)) || !isFrame(at(w, -down + height))) ok = false;
    if (!ok) continue;
    return axis === 'x' ? { axis, x: x - left, y: y - down, z, width, height } : { axis, x, y: y - down, z: z - left, width, height };
  }
  return null;
};

/** Every rift block joined to (x, y, z) (face neighbours, any axis), up to a sane limit. */
export const connectedRift = (world: BlockReader, blocks: BlockRegistry, x: number, y: number, z: number, limit = 512): [number, number, number][] => {
  const out: [number, number, number][] = [];
  const seen = new Set<string>();
  const stack: [number, number, number][] = [[x, y, z]];
  while (stack.length > 0 && out.length < limit) {
    const [cx, cy, cz] = stack.pop()!;
    const k = `${cx},${cy},${cz}`;
    if (seen.has(k)) continue;
    seen.add(k);
    if (!blocks.hasTag(world.getState(cx, cy, cz), 'portal')) continue;
    out.push([cx, cy, cz]);
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const) stack.push([cx + dx, cy + dy, cz + dz]);
  }
  return out;
};

/** The ring positions of a gate around its centre (the 3x3 space is centre +-1). */
export const GATE_RING: readonly [number, number][] = [
  [-1, -2], [0, -2], [1, -2],
  [-1, 2], [0, 2], [1, 2],
  [-2, -1], [-2, 0], [-2, 1],
  [2, -1], [2, 0], [2, 1],
];

/** The centre of a complete gate ring that the gate frame at (x, y, z) belongs to, if any. */
export const findGate = (world: BlockReader, blocks: BlockRegistry, x: number, y: number, z: number): { x: number; y: number; z: number } | null => {
  const isFrame = (s: number): boolean => blocks.hasTag(s, 'gate_frame');
  for (const [ox, oz] of GATE_RING) {
    const cx = x - ox, cz = z - oz;
    if (!GATE_RING.every(([rx, rz]) => isFrame(world.getState(cx + rx, y, cz + rz)))) continue;
    let open = true;
    for (let dz = -1; dz <= 1 && open; dz++) for (let dx = -1; dx <= 1 && open; dx++) {
      const s = world.getState(cx + dx, y, cz + dz);
      if (s !== blocks.airState && !blocks.hasTag(s, 'portal')) open = false;
    }
    if (open) return { x: cx, y, z: cz };
  }
  return null;
};

/** Whether a body's box overlaps a rift block; returns the first such cell. */
export const riftAt = (world: BlockReader, blocks: BlockRegistry, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): [number, number, number] | null => {
  for (let y = Math.floor(y0); y <= Math.floor(y1); y++) {
    for (let z = Math.floor(z0); z <= Math.floor(z1); z++) {
      for (let x = Math.floor(x0); x <= Math.floor(x1); x++) if (blocks.hasTag(world.getState(x, y, z), 'portal')) return [x, y, z];
    }
  }
  return null;
};
