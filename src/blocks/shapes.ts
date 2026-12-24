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
const WIRE_SIDE = (name: string): BlockProperty => ({ name, values: B(['none', 'side', 'up']) });
const LEVEL = (name: string): BlockProperty => ({ name, values: B(Array.from({ length: 16 }, (_, i) => String(i))) });
/** Six-way facing, in face-direction order (down, up, north, south, west, east). */
export const FACING6: BlockProperty = { name: 'facing', values: B(['down', 'up', 'north', 'south', 'west', 'east']) };
/** On unless locked by a signal (true first, so placed blocks start working). */
const ENABLED: BlockProperty = { name: 'enabled', values: B(['true', 'false']) };
const MOUNT: BlockProperty = { name: 'mount', values: B(['north', 'south', 'west', 'east', 'wall_north', 'wall_south', 'wall_west', 'wall_east']) };
const ATTACH: BlockProperty = { name: 'attach', values: B(['down', 'up', 'north', 'south', 'west', 'east']) };

export const RAIL_SHAPES = ['north_south', 'east_west', 'ascending_north', 'ascending_south', 'ascending_west', 'ascending_east', 'south_east', 'south_west', 'north_west', 'north_east'] as const;

/**
 * A torch standing on the ground, or leaning out from the wall it is fixed to. It is built over the
 * middle of the tile, where its texture is drawn, and only then moved into place.
 */
export const torchShape = (layer: number, attach: string): { quads: ModelQuad[]; selection: number[] } => {
  const upright = boxQuads({ x0: 7 / 16, y0: 0, z0: 7 / 16, x1: 9 / 16, y1: 10 / 16, z1: 9 / 16 }, new Array<number>(6).fill(layer), new Array<number>(6).fill(0));
  if (attach === 'down') return { quads: upright, selection: [6 / 16, 0, 6 / 16, 10 / 16, 11 / 16, 10 / 16] };
  const LEAN = 0.4;
  const cos = Math.cos(LEAN), sin = Math.sin(LEAN);
  // Away from the wall.
  const [ox, oz] = ({ north: [0, 1], south: [0, -1], west: [1, 0], east: [-1, 0] } as Record<string, [number, number]>)[attach]!;
  const quads = upright.map((q) => {
    const positions: number[] = [];
    for (let k = 0; k < 4; k++) {
      const x = q.positions[k * 3]! - 0.5, y = q.positions[k * 3 + 1]!, z = q.positions[k * 3 + 2]! - 0.5;
      const out = x * ox + z * oz;
      const across = x * oz - z * ox;
      const u = out * cos + y * sin - 7 / 16;
      positions.push(0.5 + u * ox + across * oz, 3.5 / 16 + y * cos - out * sin, 0.5 + u * oz - across * ox);
    }
    return { ...q, cull: -1, positions };
  });
  const lo = (o: number): number => (o > 0 ? 0 : o < 0 ? 10 / 16 : 6 / 16);
  return { quads, selection: [lo(ox), 3 / 16, lo(oz), lo(ox) + (ox ? 6 / 16 : 4 / 16), 14 / 16, lo(oz) + (oz ? 6 / 16 : 4 / 16)] };
};

/** Property schemas of the shape models (order and value order are part of the state encoding). */
export const SHAPE_PROPERTIES: Record<string, readonly BlockProperty[]> = {
  stairs: [FACING, { name: 'half', values: B(['bottom', 'top']) }, { name: 'shape', values: B(['straight', 'inner_left', 'inner_right', 'outer_left', 'outer_right']) }],
  fence: [bool('north'), bool('south'), bool('west'), bool('east')],
  wall: [bool('north'), bool('south'), bool('west'), bool('east')],
  pane: [bool('north'), bool('south'), bool('west'), bool('east')],
  door: [FACING, { name: 'half', values: B(['lower', 'upper']) }, bool('open'), { name: 'hinge', values: B(['left', 'right']) }, bool('powered')],
  trapdoor: [FACING, { name: 'half', values: B(['bottom', 'top']) }, bool('open'), bool('powered')],
  ladder: [FACING],
  rail: [{ name: 'shape', values: RAIL_SHAPES }],
  /** Straight-only rails that can be switched by a signal (boost, detector and trip rails). */
  rail_powered: [{ name: 'shape', values: RAIL_SHAPES.slice(0, 6) }, bool('powered')],
  /* ---- signal components (M6) ---- */
  /** Copper wire on the floor: each side runs nowhere, to the side, or up the face of a block. */
  wire: [WIRE_SIDE('north'), WIRE_SIDE('south'), WIRE_SIDE('west'), WIRE_SIDE('east'), LEVEL('power')],
  /** `attach` is the direction from the component to the block it is fixed to. */
  lever: [ATTACH, bool('powered')],
  button: [ATTACH, bool('powered')],
  plate: [bool('powered')],
  signal_torch: [{ name: 'attach', values: B(['down', 'north', 'south', 'west', 'east']) }, bool('lit')],
  /** Relays and their kin output toward `facing` and take their input from behind. */
  relay: [FACING, { name: 'delay', values: B(['1', '2', '3', '4']) }, bool('powered'), bool('locked')],
  comparator: [FACING, { name: 'mode', values: B(['compare', 'subtract']) }, LEVEL('output')],
  latch: [FACING, bool('powered'), bool('input')],
  timer: [{ name: 'period', values: B(['1', '2', '3', '4', '5', '6', '7', '8']) }, bool('powered')],
  sensor: [bool('inverted'), LEVEL('power')],
  /** The pushing plate and arm of an extended piston (no item; part of the piston). */
  piston_head: [FACING6, bool('sticky')],
  /** A funnel that pulls items in from above and passes them out of its spout; a signal stops it. */
  hopper: [{ name: 'facing', values: B(['down', 'north', 'south', 'west', 'east']) }, ENABLED],
  /** A short straight pipe that drops items straight through, fast. */
  chute: [ENABLED],
  /** Standing (facing the way its front shows) or fixed to a wall (wall_<facing>). */
  sign: [MOUNT],
  banner: [MOUNT],
  /** A portal's surface: a thin plane across x or z (standing gateways) or flat (y, floor gates). */
  portal: [{ name: 'axis', values: B(['x', 'z', 'y']) }],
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
  portal: ['texture'],
  rail: ['straight', 'curve'],
  rail_powered: ['off', 'on'],
  /** Wire textures come in four brightnesses: `<name>_0` (dead) .. `<name>_3` (full). */
  wire: ['line', 'dot'],
  lever: ['base', 'stick'],
  button: ['texture'],
  plate: ['texture'],
  signal_torch: ['on', 'off'],
  relay: ['top', 'side', 'torch_on', 'torch_off'],
  comparator: ['top', 'side', 'torch_on', 'torch_off'],
  latch: ['top', 'side', 'torch_on', 'torch_off'],
  timer: ['top', 'side', 'torch_on', 'torch_off'],
  sensor: ['top', 'top_inverted', 'side'],
  piston_head: ['front', 'front_sticky', 'side'],
  hopper: ['outside', 'inside', 'top'],
  chute: ['outside', 'inside'],
  sign: ['texture'],
  banner: ['pole'],
};

/** Texture keys that stand for four brightness variants (see SHAPE_TEXTURES.wire). */
export const WIRE_BRIGHTNESS = 4;
export const wireBrightness = (power: number): number => (power <= 0 ? 0 : power <= 5 ? 1 : power <= 10 ? 2 : 3);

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

/**
 * Maps a box built as if fixed to the floor (support below) onto the face it is attached to:
 * up (ceiling) or a wall in that direction. Floor height becomes distance from the wall.
 */
const attachBox = (b: Box, attach: string): Box => {
  const map = (x: number, y: number, z: number): [number, number, number] => {
    switch (attach) {
      case 'up':
        return [x, 1 - y, z];
      case 'north':
        return [x, 1 - z, y];
      case 'south':
        return [1 - x, 1 - z, 1 - y];
      case 'west':
        return [y, 1 - z, 1 - x];
      case 'east':
        return [1 - y, 1 - z, x];
      default:
        return [x, y, z];
    }
  };
  const a = map(b.x0, b.y0, b.z0);
  const c = map(b.x1, b.y1, b.z1);
  return box(Math.min(a[0], c[0]), Math.min(a[1], c[1]), Math.min(a[2], c[2]), Math.max(a[0], c[0]), Math.max(a[1], c[1]), Math.max(a[2], c[2]));
};

/** A flat quad lying on the floor over [x0,x1]x[z0,z1], textured from the same part of the tile (both sides). */
const floorQuad = (layer: number, x0: number, z0: number, x1: number, z1: number, y = P / 4): ModelQuad[] => {
  const pos = [x0, y, z1, x1, y, z1, x1, y, z0, x0, y, z0];
  const uvs = [x0, z1, x1, z1, x1, z0, x0, z0];
  return [
    { positions: pos, uvs, layer, face: 1, cull: -1, tint: 0, sway: 0 },
    { positions: [x1, y, z1, x0, y, z1, x0, y, z0, x1, y, z0], uvs: [x1, z1, x0, z1, x0, z0, x1, z0], layer, face: 0, cull: -1, tint: 0, sway: 0 },
  ];
};

/** A wire line climbing the inside of the north face of a cell, turned to `side` (both sides). */
const wallLine = (layer: number, side: string): ModelQuad[] => {
  const d = P / 4;
  const corners = [[0, 0, d], [1, 0, d], [1, 1, d], [0, 1, d]].map(([x, y, z]) => {
    const [tx, tz] = turnXZ(x!, z!, side);
    return [tx, y!, tz];
  });
  const uvs = [0, 1, 1, 1, 1, 0, 0, 0];
  return [
    { positions: corners.flat(), uvs, layer, face: 3, cull: -1, tint: 0, sway: 0 },
    { positions: [corners[1]!, corners[0]!, corners[3]!, corners[2]!].flat(), uvs: [1, 1, 0, 1, 0, 0, 1, 0], layer, face: 3, cull: -1, tint: 0, sway: 0 },
  ];
};

/** Turns a north-facing box to any of six facings (up and down tip the north face skyward or to the ground). */
export const rotate6 = (b: Box, facing: string): Box => {
  if (facing !== 'up' && facing !== 'down') return rotate(b, facing);
  const map = (x: number, y: number, z: number): [number, number, number] => (facing === 'up' ? [x, 1 - z, y] : [x, z, 1 - y]);
  const a = map(b.x0, b.y0, b.z0);
  const c = map(b.x1, b.y1, b.z1);
  return box(Math.min(a[0], c[0]), Math.min(a[1], c[1]), Math.min(a[2], c[2]), Math.max(a[0], c[0]), Math.max(a[1], c[1]), Math.max(a[2], c[2]));
};

const FACE_INDEX: Record<string, number> = { down: 0, up: 1, north: 2, south: 3, west: 4, east: 5 };
const OPP_INDEX = [1, 0, 3, 2, 5, 4];

/** Per-face layers for a part with a front: front on the facing side, back opposite, the rest side. */
export const frontFaces = (facing: string, front: number, back: number, side: number): number[] => {
  const f = FACE_INDEX[facing] ?? 2;
  return [0, 1, 2, 3, 4, 5].map((d) => (d === f ? front : d === OPP_INDEX[f] ? back : side));
};

/** An extended piston's base: the back three quarters of the cell, showing its inner face at the front. */
export const pistonBaseGeometry = (facing: string, inner: number, back: number, side: number): ShapeGeometry => {
  const b = rotate6(box(0, 0, 4 * P, 1, 1, 1), facing);
  return { quads: boxQuads(b, frontFaces(facing, inner, back, side), [0, 0, 0, 0, 0, 0]), selection: flat([b]), collision: flat([b]) };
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
    case 'portal': {
      // Nothing to bump into: bodies pass through and the server notices them inside.
      const axis = props.axis ?? 'x';
      const b = axis === 'x' ? box(0, 0, 6 * P, 1, 1, 10 * P) : axis === 'z' ? box(6 * P, 0, 0, 10 * P, 1, 1) : box(0, 11 * P, 0, 1, 13 * P, 1);
      return fromBoxes([b], all('texture'), []);
    }
    case 'ladder': {
      // Against the block behind it (the side opposite its facing).
      const b = rotate(box(0, 0, 14 * P, 1, 1, 1), facing);
      return fromBoxes([b], all('texture'));
    }
    case 'rail_powered': {
      const shape = props.shape ?? 'north_south';
      const l = tex(props.powered === 'true' ? 'on' : 'off');
      if (shape.startsWith('ascending_')) return { quads: railQuads(l, shape.slice('ascending_'.length), true), selection: [0, 0, 0, 1, 0.5, 1], collision: [] };
      return { quads: railQuads(l, shape === 'east_west' ? 'east' : 'north', false), selection: [0, 0, 0, 1, 2 * P, 1], collision: [] };
    }
    case 'wire': {
      const b = wireBrightness(Number(props.power ?? 0));
      const line = tex(`line_${b}`), dot = tex(`dot_${b}`);
      const sides = (['north', 'south', 'west', 'east'] as const).filter((d) => props[d] !== 'none');
      const quads: ModelQuad[] = [];
      const ns = sides.filter((d) => d === 'north' || d === 'south').length;
      const ew = sides.length - ns;
      // A lone line runs straight through its cell; otherwise each connected side gets a half line.
      if (sides.length > 0 && ew === 0) quads.push(...floorQuad(line, 0, 0, 1, 1));
      else if (sides.length > 0 && ns === 0) {
        // The line texture runs north-south; turn the quad for east-west.
        const q = floorQuad(line, 0, 0, 1, 1);
        quads.push(...q.map((m) => ({ ...m, uvs: [m.uvs[2]!, m.uvs[3]!, m.uvs[4]!, m.uvs[5]!, m.uvs[6]!, m.uvs[7]!, m.uvs[0]!, m.uvs[1]!] })));
      } else {
        quads.push(...floorQuad(dot, 0, 0, 1, 1));
        for (const d of sides) {
          const half = d === 'north' ? floorQuad(line, 0, 0, 1, 0.5) : d === 'south' ? floorQuad(line, 0, 0.5, 1, 1) : null;
          if (half) quads.push(...half);
          else {
            const q = d === 'west' ? floorQuad(line, 0, 0, 0.5, 1) : floorQuad(line, 0.5, 0, 1, 1);
            // East-west halves take the north-south texture turned a quarter.
            quads.push(...q.map((m) => ({ ...m, uvs: [m.uvs[1]!, 1 - m.uvs[0]!, m.uvs[3]!, 1 - m.uvs[2]!, m.uvs[5]!, 1 - m.uvs[4]!, m.uvs[7]!, 1 - m.uvs[6]!] })));
          }
        }
      }
      for (const d of sides) if (props[d] === 'up') quads.push(...wallLine(line, d));
      return { quads, selection: [0, 0, 0, 1, P, 1], collision: [] };
    }
    case 'lever': {
      const attach = props.attach ?? 'down';
      const on = props.powered === 'true';
      const base = attachBox(box(5 * P, 0, 4 * P, 11 * P, 3 * P, 12 * P), attach);
      // The handle leans toward one end of the base when thrown.
      const stick = attachBox(on ? box(7 * P, 3 * P, 3 * P, 9 * P, 10 * P, 5 * P) : box(7 * P, 3 * P, 11 * P, 9 * P, 10 * P, 13 * P), attach);
      const st = tex('stick'), bs = tex('base');
      return {
        quads: [...boxQuads(base, [bs, bs, bs, bs, bs, bs], none), ...boxQuads(stick, [st, st, st, st, st, st], none)],
        selection: flat([attachBox(box(4 * P, 0, 3 * P, 12 * P, 10 * P, 13 * P), attach)]),
        collision: [],
      };
    }
    case 'button': {
      const b = attachBox(box(5 * P, 0, 6 * P, 11 * P, props.powered === 'true' ? P : 2 * P, 10 * P), props.attach ?? 'down');
      return { quads: boxQuads(b, all('texture'), none), selection: flat([b]), collision: [] };
    }
    case 'plate': {
      const b = box(P, 0, P, 15 * P, props.powered === 'true' ? P / 2 : P, 15 * P);
      return { quads: boxQuads(b, all('texture'), none), selection: flat([b]), collision: [] };
    }
    case 'signal_torch': {
      const attach = props.attach ?? 'down';
      return { ...torchShape(tex(props.lit === 'true' ? 'on' : 'off'), attach), collision: [] };
    }
    case 'relay':
    case 'comparator':
    case 'latch':
    case 'timer': {
      const top = tex('top'), side = tex('side');
      const slab = box(0, 0, 0, 1, 2 * P, 1);
      const quads = boxQuads(slab, [side, top, side, side, side, side], none);
      // Torch pins are built over the middle of the tile (where the torch texture is drawn) and
      // then slid into place, so their faces show the torch rather than empty texture.
      const pin = (x: number, z: number, lit: boolean, h = 7 * P): void => {
        const l = tex(lit ? 'torch_on' : 'torch_off');
        const [cx, cz] = turnXZ(x, z, facing);
        const q = boxQuads(box(7 * P, 2 * P, 7 * P, 9 * P, h, 9 * P), [l, l, l, l, l, l], none);
        const dx = cx - 0.5, dz = cz - 0.5;
        quads.push(...q.map((m) => ({ ...m, cull: -1, positions: m.positions.map((v, i) => (i % 3 === 0 ? v + dx : i % 3 === 2 ? v + dz : v)) })));
      };
      if (type === 'relay') {
        const on = props.powered === 'true';
        pin(0.5, 3 * P, on);
        pin(0.5, (5 + 2 * Number(props.delay ?? 1)) * P, on);
        if (props.locked === 'true') {
          const s2 = tex('side');
          quads.push(...boxQuads(rotate(box(2 * P, 2 * P, 9 * P, 14 * P, 4 * P, 11 * P), facing), [s2, s2, s2, s2, s2, s2], none));
        }
      } else if (type === 'comparator') {
        const out = Number(props.output ?? 0) > 0;
        pin(4 * P, 12 * P, out, 6 * P);
        pin(12 * P, 12 * P, out, 6 * P);
        pin(0.5, 3 * P, props.mode === 'subtract', 5 * P);
      } else if (type === 'latch') {
        pin(0.5, 0.5, props.powered === 'true');
      } else {
        pin(0.5, 0.5, props.powered === 'true', 5 * P);
      }
      return { quads, selection: flat([slab]), collision: flat([slab]) };
    }
    case 'piston_head': {
      const plate = rotate6(box(0, 0, 0, 1, 1, 4 * P), facing);
      const rod = rotate6(box(6 * P, 6 * P, 4 * P, 10 * P, 10 * P, 1), facing);
      const front = tex(props.sticky === 'true' ? 'front_sticky' : 'front'), side = tex('side');
      return {
        quads: [...boxQuads(plate, frontFaces(facing, front, front, side), none), ...boxQuads(rod, [side, side, side, side, side, side], none)],
        selection: flat([plate, rod]),
        collision: flat([plate, rod]),
      };
    }
    case 'hopper': {
      const out = tex('outside'), inn = tex('inside'), top = tex('top');
      const bowl = [
        box(0, 10 * P, 0, 1, 11 * P, 1), // floor of the bowl
        box(0, 11 * P, 0, 2 * P, 1, 1),
        box(14 * P, 11 * P, 0, 1, 1, 1),
        box(2 * P, 11 * P, 0, 14 * P, 1, 2 * P),
        box(2 * P, 11 * P, 14 * P, 14 * P, 1, 1),
      ];
      const quads: ModelQuad[] = [];
      for (const b of bowl) quads.push(...boxQuads(b, [out, top, out, out, out, out], none));
      // The inside of the bowl floor shows the darker inside texture.
      quads.push(...boxQuads(box(2 * P, 10.9 * P, 2 * P, 14 * P, 11 * P, 14 * P), [inn, inn, inn, inn, inn, inn], none).filter((q) => q.face === 1));
      const middle = box(4 * P, 4 * P, 4 * P, 12 * P, 10 * P, 12 * P);
      quads.push(...boxQuads(middle, [out, out, out, out, out, out], none));
      const spout = facing === 'down' ? box(6 * P, 0, 6 * P, 10 * P, 4 * P, 10 * P) : rotate(box(6 * P, 4 * P, 0, 10 * P, 8 * P, 4 * P), facing);
      quads.push(...boxQuads(spout, [out, out, out, out, out, out], none));
      const outline = [box(0, 10 * P, 0, 1, 1, 1), middle, spout];
      return { quads, selection: flat(outline), collision: flat([box(0, 10 * P, 0, 1, 1, 1), middle, spout]) };
    }
    case 'chute': {
      const out = tex('outside'), inn = tex('inside');
      const walls = [box(3 * P, 0, 3 * P, 4 * P, 1, 13 * P), box(12 * P, 0, 3 * P, 13 * P, 1, 13 * P), box(4 * P, 0, 3 * P, 12 * P, 1, 4 * P), box(4 * P, 0, 12 * P, 12 * P, 1, 13 * P)];
      const quads: ModelQuad[] = [];
      for (const b of walls) quads.push(...boxQuads(b, [inn, inn, out, out, out, out], none));
      const outer = box(3 * P, 0, 3 * P, 13 * P, 1, 13 * P);
      return { quads, selection: flat([outer]), collision: flat(walls) };
    }
    case 'sign': {
      const mount = props.mount ?? 'north';
      const wall = mount.startsWith('wall_');
      const f = wall ? mount.slice(5) : mount;
      const parts = wall ? [box(0, 4 * P, 14 * P, 1, 12 * P, 1)] : [box(0, 7 * P, 7 * P, 1, 15 * P, 9 * P), box(7 * P, 0, 7 * P, 9 * P, 7 * P, 9 * P)];
      const boxes = parts.map((b) => rotate(b, f));
      return { quads: boxes.flatMap((b) => boxQuads(b, all('texture'), none)), selection: flat(boxes), collision: [] };
    }
    case 'banner': {
      const mount = props.mount ?? 'north';
      const wall = mount.startsWith('wall_');
      const f = wall ? mount.slice(5) : mount;
      // The cloth is drawn by the client from the banner's design; this is the pole and crossbar.
      const parts = wall ? [box(P, 14 * P, 14 * P, 15 * P, 15 * P, 1)] : [box(7 * P, 0, 9 * P, 9 * P, 1, 11 * P), box(P, 14 * P, 8.5 * P, 15 * P, 15 * P, 9.5 * P)];
      const boxes = parts.map((b) => rotate(b, f));
      const outline = rotate(wall ? box(P, 0, 14 * P, 15 * P, 15 * P, 1) : box(P, 0, 7 * P, 15 * P, 1, 11 * P), f);
      return { quads: boxes.flatMap((b) => boxQuads(b, all('pole'), none)), selection: flat([outline]), collision: [] };
    }
    case 'sensor': {
      const b = box(0, 0, 0, 1, 6 * P, 1);
      const top = tex(props.inverted === 'true' ? 'top_inverted' : 'top'), side = tex('side');
      return { quads: boxQuads(b, [side, top, side, side, side, side], none), selection: flat([b]), collision: flat([b]) };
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

/**
 * Where a sign's text or a banner's cloth goes, as four corners in block coordinates (top-left,
 * top-right, bottom-right, bottom-left as seen from the front), or null for other blocks.
 */
export const decalFrame = (type: string, mount: string): [number, number, number][] | null => {
  const wall = mount.startsWith('wall_');
  const f = wall ? mount.slice(5) : mount;
  let x0: number, x1: number, y0: number, y1: number, z: number;
  if (type === 'sign') {
    [x0, x1] = [P, 15 * P];
    [y0, y1] = wall ? [4.5 * P, 11.5 * P] : [7.5 * P, 14.5 * P];
    z = (wall ? 14 * P : 7 * P) - 0.002;
  } else if (type === 'banner') {
    [x0, x1] = [2 * P, 14 * P];
    [y0, y1] = wall ? [0.5 * P, 14 * P] : [1 * P, 14 * P];
    z = wall ? 14.6 * P : 8 * P;
  } else return null;
  // Facing north the front looks toward -z. Someone reading it stands at -z looking toward +z,
  // so their right hand points to -x and the top-left corner is (x1, y1).
  const corners: [number, number, number][] = [
    [x1, y1, z],
    [x0, y1, z],
    [x0, y0, z],
    [x1, y0, z],
  ];
  return corners.map(([x, y, cz]) => {
    const [tx, tz] = turnXZ(x, cz, f);
    return [tx, y, tz];
  });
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
  if (def.modelType === 'rail' || def.modelType === 'rail_powered') {
    const shape = railShape(blocks, world, x, y, z, blocks.getProperty(state, 'shape') ?? 'north_south', def.modelType === 'rail');
    return blocks.withProperty(state, 'shape', shape);
  }
  if (def.modelType === 'wire') {
    let s = state;
    for (const [name, dx, dz] of SIDES) s = blocks.withProperty(s, name, wireSide(blocks, world, x, y, z, dx, dz));
    return s;
  }
  return state;
};

/** Block types whose state is re-derived from their neighbours. */
export const isConnectingType = (type: string): boolean => CONNECTING.has(type) || type === 'rail' || type === 'rail_powered' || type === 'stairs' || type === 'wire';

/** Signal parts that wire runs to (as well as other wire). Relays only connect end-on. */
const WIRE_TARGETS = new Set(['lever', 'button', 'plate', 'signal_torch', 'comparator', 'latch', 'timer', 'sensor', 'observer']);

/**
 * How a wire reaches toward one side: to wire beside it (or one block lower, over an edge), to a
 * signal part, or up the face of a block to wire on top of it (when nothing above blocks the way).
 */
const wireSide = (blocks: BlockRegistry, world: BlockReader, x: number, y: number, z: number, dx: number, dz: number): string => {
  const n = world.getState(x + dx, y, z + dz);
  const t = blocks.defOf(n).modelType;
  if (t === 'wire' || WIRE_TARGETS.has(t) || blocks.hasTag(n, 'signal_source')) return 'side';
  if (t === 'relay' || t === 'latch') {
    const f = blocks.getProperty(n, 'facing') ?? 'north';
    const [fx, fz] = STEP[f]!;
    if (fx === dx && fz === dz) return 'side';
    if (fx === -dx && fz === -dz) return 'side';
    return 'none';
  }
  const aboveOpen = blocks.opaque[world.getState(x, y + 1, z)] !== 1;
  if (aboveOpen && blocks.opaque[n] === 1 && blocks.defOf(world.getState(x + dx, y + 1, z + dz)).modelType === 'wire') return 'up';
  if (blocks.opaque[n] !== 1 && blocks.defOf(world.getState(x + dx, y - 1, z + dz)).modelType === 'wire') return 'side';
  return 'none';
};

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

const isRail = (blocks: BlockRegistry, s: number): boolean => {
  const t = blocks.defOf(s).modelType;
  return t === 'rail' || t === 'rail_powered';
};

/**
 * Rail shape from the rails around it: straight toward one or two neighbours on the same axis,
 * curving when the two are at a right angle, and sloping up toward a rail one block higher.
 */
const railShape = (blocks: BlockRegistry, world: BlockReader, x: number, y: number, z: number, current: string, curves = true): string => {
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
  if (curves && ns && ew && found.length === 2) {
    const v = has('north') ? 'north' : 'south';
    const h = has('east') ? 'east' : 'west';
    return `${v}_${h}`;
  }
  return ns ? 'north_south' : 'east_west';
};
