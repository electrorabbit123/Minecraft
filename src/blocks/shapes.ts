/**
 * Geometry for the non-cube block shapes: stairs, fences, walls, panes, doors, trapdoors, ladders
 * and rails. Each shape is described facing north in block units and rotated to its facing; the
 * result is the quads to draw and the boxes used for collision and for the selection outline.
 *
 * Connection-based shapes (fences, walls, panes, rails) store their connections as properties and
 * are re-derived from their neighbours by `connectedState` whenever something next to them changes.
 */
import type { BlockProperty, BlockReader, BlockRegistry } from './registry.ts';
import { boxQuads, type Box, type ModelQuad } from './faces.ts';

const B = (v: string[]): readonly string[] => v;
const FACING: BlockProperty = { name: 'facing', values: B(['north', 'south', 'west', 'east']) };
const bool = (name: string): BlockProperty => ({ name, values: B(['false', 'true']) });

export const RAIL_SHAPES = ['north_south', 'east_west', 'ascending_north', 'ascending_south', 'ascending_west', 'ascending_east', 'south_east', 'south_west', 'north_west', 'north_east'] as const;

/** Property schemas of the shape models (order and value order are part of the state encoding). */
export const SHAPE_PROPERTIES: Record<string, readonly BlockProperty[]> = {
  stairs: [FACING, { name: 'half', values: B(['bottom', 'top']) }, { name: 'shape', values: B(['straight', 'inner_left', 'inner_right', 'outer_left', 'outer_right']) }],
  fence: [bool('north'), bool('south'), bool('west'), bool('east')],
  wall: [bool('north'), bool('south'), bool('west'), bool('east')],
  pane: [bool('north'), bool('south'), bool('west'), bool('east')],
  door: [FACING, { name: 'half', values: B(['lower', 'upper']) }, bool('open'), { name: 'hinge', values: B(['left', 'right']) }],
  trapdoor: [FACING, { name: 'half', values: B(['bottom', 'top']) }, bool('open')],
  ladder: [FACING],
  rail: [{ name: 'shape', values: RAIL_SHAPES }],
};

/** Texture keys each shape model needs in data/blocks.json. */
export const SHAPE_TEXTURES: Record<string, readonly string[]> = {
  stairs: ['texture'],
  fence: ['texture'],
  wall: ['texture'],
  pane: ['texture', 'edge'],
  door: ['lower', 'upper'],
  trapdoor: ['texture'],
  ladder: ['texture'],
  rail: ['straight', 'curve'],
};

const P = 1 / 16;
const box = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): Box => ({ x0, y0, z0, x1, y1, z1 });

/** Turns block-local x,z a quarter turn per step toward `facing` (seen from above). */
const turnXZ = (x: number, z: number, facing: string): [number, number] => {
  switch (facing) {
    case 'east':
      return [1 - z, x];
    case 'south':
      return [1 - x, 1 - z];
    case 'west':
      return [z, 1 - x];
    default:
      return [x, z];
  }
};

/** Rotates a north-facing box about the block centre to face `facing` (seen from above). */
const rotate = (b: Box, facing: string): Box => {
  const [ax, az] = turnXZ(b.x0, b.z0, facing);
  const [bx, bz] = turnXZ(b.x1, b.z1, facing);
  return box(Math.min(ax, bx), b.y0, Math.min(az, bz), Math.max(ax, bx), b.y1, Math.max(az, bz));
};

const flat = (boxes: readonly Box[]): number[] => boxes.flatMap((b) => [b.x0, b.y0, b.z0, b.x1, b.y1, b.z1]);

export interface ShapeGeometry {
  quads: ModelQuad[];
  /** Selection outline boxes (flattened 6-tuples). */
  selection: number[];
  /** Collision boxes (flattened); may be taller than the outline (fences) or empty (rails). */
  collision: number[];
}

/** Arms toward the connected sides, given a north-pointing arm box. */
const arms = (props: Record<string, string>, arm: (side: string) => Box[]): Box[] =>
  (['north', 'south', 'west', 'east'] as const).filter((d) => props[d] === 'true').flatMap((d) => arm(d).map((b) => rotate(b, d)));

/**
 * A rail surface: a flat (or, rising toward `high`, sloped) quad one pixel above the floor,
 * textured north-up and turned toward `turn`, plus its back side so it shows from below.
 */
const railQuads = (layer: number, turn: string, sloped: boolean): ModelQuad[] => {
  const pts: [number, number, number][] = sloped
    ? [[0, P, 1], [1, P, 1], [1, 1 + P, 0], [0, 1 + P, 0]]
    : [[0, P, 1], [1, P, 1], [1, P, 0], [0, P, 0]];
  const corners = pts.map(([x, y, z]) => {
    const [tx, tz] = turnXZ(x, z, turn);
    return [tx, y, tz];
  });
  const uvs = [0, 1, 1, 1, 1, 0, 0, 0];
  const top: ModelQuad = { positions: corners.flat(), uvs, layer, face: 1, cull: -1, tint: 0, sway: 0 };
  const back: ModelQuad = { positions: [corners[1]!, corners[0]!, corners[3]!, corners[2]!].flat(), uvs: [1, 1, 0, 1, 0, 0, 1, 0], layer, face: 0, cull: -1, tint: 0, sway: 0 };
  return [top, back];
};

/** Curve textures connect the south and east edges; these turns give the other three corners. */
const CURVE_TURN: Record<string, string> = { south_east: 'north', south_west: 'east', north_west: 'south', north_east: 'west' };

/** Builds the geometry of one state of a shape model. `layers` maps texture keys to layers. */
export const shapeGeometry = (type: string, props: Record<string, string>, layers: Record<string, number>): ShapeGeometry => {
  const tex = (k: string): number => layers[k] ?? layers.texture ?? 0;
  const all = (k: string): number[] => [tex(k), tex(k), tex(k), tex(k), tex(k), tex(k)];
  const none = [0, 0, 0, 0, 0, 0];
  const fromBoxes = (boxes: Box[], faces: number[], collision?: Box[]): ShapeGeometry => ({
    quads: boxes.flatMap((b) => boxQuads(b, faces, none)),
    selection: flat(boxes),
    collision: flat(collision ?? boxes),
  });
  const facing = props.facing ?? 'north';
  switch (type) {
    case 'stairs': {
      const top = props.half === 'top';
      const slab = top ? box(0, 0.5, 0, 1, 1, 1) : box(0, 0, 0, 1, 0.5, 1);
      // The step, facing north: the back half, a back corner only (outer) or the back half plus a
      // front corner (inner). Left is west when facing north.
      const y0 = top ? 0 : 0.5, y1 = top ? 0.5 : 1;
      const shape = props.shape ?? 'straight';
      const steps =
        shape === 'outer_left' ? [box(0, y0, 0, 0.5, y1, 0.5)]
        : shape === 'outer_right' ? [box(0.5, y0, 0, 1, y1, 0.5)]
        : shape === 'inner_left' ? [box(0, y0, 0, 1, y1, 0.5), box(0, y0, 0.5, 0.5, y1, 1)]
        : shape === 'inner_right' ? [box(0, y0, 0, 1, y1, 0.5), box(0.5, y0, 0.5, 1, y1, 1)]
        : [box(0, y0, 0, 1, y1, 0.5)];
      return fromBoxes([slab, ...steps.map((b) => rotate(b, facing))], all('texture'));
    }
    case 'fence': {
      const post = box(6 * P, 0, 6 * P, 10 * P, 1, 10 * P);
      const visual = [post, ...arms(props, () => [box(7 * P, 6 * P, 0, 9 * P, 9 * P, 6 * P), box(7 * P, 12 * P, 0, 9 * P, 15 * P, 6 * P)])];
      // Fences are taller to walk into than they look, so they cannot be jumped.
      const tall = [box(6 * P, 0, 6 * P, 10 * P, 1.5, 10 * P), ...arms(props, () => [box(6 * P, 0, 0, 10 * P, 1.5, 6 * P)])];
      return fromBoxes(visual, all('texture'), tall);
    }
    case 'wall': {
      const post = box(4 * P, 0, 4 * P, 12 * P, 1, 12 * P);
      const visual = [post, ...arms(props, () => [box(5 * P, 0, 0, 11 * P, 13 * P, 4 * P)])];
      const tall = [box(4 * P, 0, 4 * P, 12 * P, 1.5, 12 * P), ...arms(props, () => [box(5 * P, 0, 0, 11 * P, 1.5, 4 * P)])];
      return fromBoxes(visual, all('texture'), tall);
    }
    case 'pane': {
      const centre = box(7 * P, 0, 7 * P, 9 * P, 1, 9 * P);
      const boxes = [centre, ...arms(props, () => [box(7 * P, 0, 0, 9 * P, 1, 7 * P)])];
      // The glass faces show the pane texture; the thin edges show the frame.
      const faces = [tex('edge'), tex('edge'), tex('texture'), tex('texture'), tex('texture'), tex('texture')];
      return fromBoxes(boxes, faces);
    }
    case 'door': {
      const open = props.open === 'true';
      const right = props.hinge === 'right';
      // Closed: across the north edge. Open: swung against the hinge side.
      const local = !open ? box(0, 0, 0, 1, 1, 3 * P) : right ? box(13 * P, 0, 0, 1, 1, 1) : box(0, 0, 0, 3 * P, 1, 1);
      return fromBoxes([rotate(local, facing)], all(props.half === 'upper' ? 'upper' : 'lower'));
    }
    case 'trapdoor': {
      const open = props.open === 'true';
      const local = open ? box(0, 0, 13 * P, 1, 1, 1) : props.half === 'top' ? box(0, 13 * P, 0, 1, 1, 1) : box(0, 0, 0, 1, 3 * P, 1);
      return fromBoxes([rotate(local, facing)], all('texture'));
    }
    case 'ladder': {
      // Against the block behind it (the side opposite its facing).
      const b = rotate(box(0, 0, 14 * P, 1, 1, 1), facing);
      return fromBoxes([b], all('texture'));
    }
    case 'rail': {
      const shape = props.shape ?? 'north_south';
      if (shape.startsWith('ascending_')) {
        const high = shape.slice('ascending_'.length);
        return { quads: railQuads(tex('straight'), high, true), selection: [0, 0, 0, 1, 0.5, 1], collision: [] };
      }
      const curve = CURVE_TURN[shape];
      const quads = curve ? railQuads(tex('curve'), curve, false) : railQuads(tex('straight'), shape === 'east_west' ? 'east' : 'north', false);
      return { quads, selection: [0, 0, 0, 1, 2 * P, 1], collision: [] };
    }
    default:
      return { quads: [], selection: [], collision: [] };
  }
};

/* -------------------------------------------- connections -------------------------------------------- */

const SIDES = [['north', 0, -1], ['south', 0, 1], ['west', -1, 0], ['east', 1, 0]] as const;
export const CONNECTING = new Set(['fence', 'wall', 'pane']);

/** Does a fence / wall / pane of `type` reach toward this neighbour? */
const connectsTo = (blocks: BlockRegistry, type: string, neighbour: number): boolean => {
  const t = blocks.defOf(neighbour).modelType;
  if (t === type || (type === 'pane' && t === 'wall') || (type === 'wall' && t === 'pane')) return true;
  return blocks.opaque[neighbour] === 1;
};

/** The state a connecting block (fence, wall, pane, rail) should have given its neighbours. */
export const connectedState = (blocks: BlockRegistry, world: BlockReader, x: number, y: number, z: number, state: number): number => {
  const def = blocks.defOf(state);
  if (CONNECTING.has(def.modelType)) {
    let s = state;
    for (const [name, dx, dz] of SIDES) s = blocks.withProperty(s, name, String(connectsTo(blocks, def.modelType, world.getState(x + dx, y, z + dz))));
    return s;
  }
  if (def.modelType === 'stairs') return blocks.withProperty(state, 'shape', stairShape(blocks, world, x, y, z, state));
  if (def.modelType === 'rail') return blocks.withProperty(state, 'shape', railShape(blocks, world, x, y, z, blocks.getProperty(state, 'shape') ?? 'north_south'));
  return state;
};

/** Block types whose state is re-derived from their neighbours. */
export const isConnectingType = (type: string): boolean => CONNECTING.has(type) || type === 'rail' || type === 'stairs';

const STEP: Record<string, [number, number]> = { north: [0, -1], south: [0, 1], west: [-1, 0], east: [1, 0] };

/**
 * Corner stairs: a stair whose back meets the side of another stair (same half, at right angles)
 * becomes an outer corner; one whose front meets such a stair becomes an inner corner. The corner
 * turns toward whichever side the other stair faces.
 */
const stairShape = (blocks: BlockRegistry, world: BlockReader, x: number, y: number, z: number, state: number): string => {
  const facing = blocks.getProperty(state, 'facing') ?? 'north';
  const half = blocks.getProperty(state, 'half');
  const [fx, fz] = STEP[facing]!;
  const side = (s: number): string | null => {
    if (blocks.defOf(s).modelType !== 'stairs' || blocks.getProperty(s, 'half') !== half) return null;
    const [ox, oz] = STEP[blocks.getProperty(s, 'facing') ?? 'north']!;
    if (ox * fx + oz * fz !== 0) return null;
    // Left of (fx, fz) is (fz, -fx).
    return ox === fz && oz === -fx ? 'left' : 'right';
  };
  const behind = side(world.getState(x + fx, y, z + fz));
  if (behind) return `outer_${behind}`;
  const before = side(world.getState(x - fx, y, z - fz));
  if (before) return `inner_${before}`;
  return 'straight';
};

const isRail = (blocks: BlockRegistry, s: number): boolean => blocks.defOf(s).modelType === 'rail';

/**
 * Rail shape from the rails around it: straight toward one or two neighbours on the same axis,
 * curving when the two are at a right angle, and sloping up toward a rail one block higher.
 */
const railShape = (blocks: BlockRegistry, world: BlockReader, x: number, y: number, z: number, current: string): string => {
  const found: { dir: string; up: boolean }[] = [];
  for (const [dir, dx, dz] of SIDES) {
    if (isRail(blocks, world.getState(x + dx, y, z + dz)) || isRail(blocks, world.getState(x + dx, y - 1, z + dz))) found.push({ dir, up: false });
    else if (isRail(blocks, world.getState(x + dx, y + 1, z + dz))) found.push({ dir, up: true });
  }
  if (found.length === 0) return current.startsWith('ascending_') ? 'north_south' : current;
  const has = (d: string): boolean => found.some((f) => f.dir === d);
  const up = found.find((f) => f.up);
  if (up) return `ascending_${up.dir}`;
  const ns = has('north') || has('south');
  const ew = has('east') || has('west');
  if (ns && ew && found.length === 2) {
    const v = has('north') ? 'north' : 'south';
    const h = has('east') ? 'east' : 'west';
    return `${v}_${h}`;
  }
  return ns ? 'north_south' : 'east_west';
};

/** Unit direction along a rail for movement: [dx, dz] of its axis, and whether it slopes up toward +axis. */
export const railAxis = (shape: string): { dx: number; dz: number; slope: number } => {
  switch (shape) {
    case 'east_west':
      return { dx: 1, dz: 0, slope: 0 };
    case 'ascending_east':
      return { dx: 1, dz: 0, slope: 1 };
    case 'ascending_west':
      return { dx: 1, dz: 0, slope: -1 };
    case 'ascending_south':
      return { dx: 0, dz: 1, slope: 1 };
    case 'ascending_north':
      return { dx: 0, dz: 1, slope: -1 };
    default:
      return { dx: 0, dz: 1, slope: 0 };
  }
};
