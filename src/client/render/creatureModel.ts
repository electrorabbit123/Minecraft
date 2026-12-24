/**
 * Draws creatures from their box models (data/creatures.json) into the per-frame mesh, with
 * procedural animation: legs swing with walking speed, wings flap, the head bobs, a hurt creature
 * flashes red, and a dying one tips over.
 */
import { FACE_U, FACE_V } from '../../blocks/faces.ts';
import type { CreatureDef, ModelPart } from '../../entities/creatures.ts';
import { dress, type Outfit } from '../../entities/outfit.ts';
import type { DynamicMeshBuilder, QuadSink } from './dynamicMesh.ts';

const NORMALS = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]] as const;
const WHITE = [255, 255, 255];
const HURT = [255, 110, 110];
const LOVE = [255, 170, 220];

export interface CreaturePose {
  x: number;
  y: number;
  z: number;
  yaw: number;
  /** Walk cycle phase (radians) and how much of a full stride to show (0 standing .. 1 walking). */
  walkPhase: number;
  walk: number;
  /** Seconds since the world started, for idle motion. */
  time: number;
  /** Showing the hurt flash. */
  hurt: boolean;
  /** 0 alive .. 1 fully tipped over. */
  dying: number;
  /** Lying down asleep: tipped onto its side like a dying creature, but not tinted. */
  lying?: boolean;
  /** In the air (wings flap). */
  airborne: boolean;
  /** 0..1..0 over an attack: arms and head lunge. */
  swing?: number;
  /** Model scale (babies are smaller). */
  scale?: number;
  /** Fed or tamed just now: a pink glow. */
  love?: boolean;
  /** Players: their colours and what they wear. */
  outfit?: Outfit;
}

type Vec = [number, number, number];

/** Adds one box with every face showing its whole texture, placed through `transform`. */
const addBox = (m: QuadSink, lo: readonly number[], hi: readonly number[], transform: (p: readonly number[]) => Vec, layer: number, front: number, sky: number, block: number, rgb: readonly number[]): void => {
  for (let d = 0; d < 6; d++) {
    const u = FACE_U[d]!;
    const v = FACE_V[d]!;
    const n = NORMALS[d]!;
    const pts: number[] = [];
    for (let k = 0; k < 4; k++) {
      const au = k === 1 || k === 2;
      const av = k >= 2;
      const p = [0, 1, 2].map((a) => {
        if (n[a] !== 0) return n[a]! > 0 ? hi[a]! : lo[a]!;
        if (u[a] !== 0) return u[a]! > 0 === au ? hi[a]! : lo[a]!;
        return v[a]! > 0 === av ? hi[a]! : lo[a]!;
      });
      pts.push(...transform(p));
    }
    // Shade by where the face points after the transform.
    const c = [(lo[0]! + hi[0]!) / 2, (lo[1]! + hi[1]!) / 2, (lo[2]! + hi[2]!) / 2];
    const a = transform(c);
    const b = transform([c[0]! + n[0], c[1]! + n[1], c[2]! + n[2]]);
    const w = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const ax = Math.abs(w[1]!) >= Math.abs(w[0]!) && Math.abs(w[1]!) >= Math.abs(w[2]!) ? 1 : Math.abs(w[0]!) >= Math.abs(w[2]!) ? 0 : 2;
    const face = ax === 1 ? (w[1]! < 0 ? 0 : 1) : ax === 2 ? (w[2]! < 0 ? 2 : 3) : w[0]! < 0 ? 4 : 5;
    m.quad(pts, [0, 1, 1, 1, 1, 0, 0, 0], d === 2 ? front : layer, sky, block, face, rgb);
  }
};

/** Rotation of a part about its pivot for the current pose. */
const partAngles = (part: ModelPart, pose: CreaturePose): { pitch: number; roll: number } => {
  const swing = Math.sin(pose.walkPhase) * 0.75 * pose.walk;
  switch (part.role) {
    case 'leg_fl':
    case 'leg_br':
      return { pitch: swing, roll: 0 };
    case 'leg_fr':
    case 'leg_bl':
      return { pitch: -swing, roll: 0 };
    case 'arm_r':
      return { pitch: swing - (pose.swing ?? 0) * 1.6, roll: 0 };
    case 'arm_l':
      // The arm reaches out to the shield in front.
      if (pose.outfit?.shield === 'raised') return { pitch: -1.1, roll: 0 };
      return { pitch: -swing - (pose.outfit ? 0 : (pose.swing ?? 0) * 1.6), roll: 0 };
    case 'head':
      return { pitch: Math.sin(pose.time * 1.3) * 0.05 + Math.sin(pose.walkPhase * 2) * 0.04 * pose.walk + (pose.swing ?? 0) * 0.3, roll: 0 };
    case 'wing_l':
    case 'wing_r': {
      const flap = pose.airborne ? Math.abs(Math.sin(pose.time * 22)) * 1.1 : Math.abs(Math.sin(pose.walkPhase)) * 0.25 * pose.walk;
      return { pitch: 0, roll: part.role === 'wing_l' ? -flap : flap };
    }
    case 'tail':
      return { pitch: 0, roll: Math.sin(pose.time * 6) * 0.25 + Math.sin(pose.walkPhase) * 0.2 * pose.walk };
    default:
      return { pitch: 0, roll: 0 };
  }
};

export const addCreature = (m: QuadSink, def: CreatureDef, layerOf: ReadonlyMap<string, number>, pose: CreaturePose, sky: number, block: number): void => {
  const cos = Math.cos(pose.yaw);
  const sin = Math.sin(pose.yaw);
  const tip = (pose.lying ? 1 : pose.dying) * (Math.PI / 2);
  const tc = Math.cos(tip);
  const ts = Math.sin(tip);
  const rgb = pose.hurt || pose.dying > 0 ? HURT : pose.love ? LOVE : WHITE;
  const scale = (pose.scale ?? 1) / 16;
  for (const part of def.model) {
    const layer = layerOf.get(part.tex);
    if (layer === undefined) continue;
    const front = part.front !== undefined ? (layerOf.get(part.front) ?? layer) : layer;
    const pivot = part.pivot ?? [(part.from[0] + part.to[0]) / 2, (part.from[1] + part.to[1]) / 2, (part.from[2] + part.to[2]) / 2];
    const anim = partAngles(part, pose);
    const pitch = anim.pitch + ((part.rest?.[0] ?? 0) * Math.PI) / 180;
    const roll = anim.roll + ((part.rest?.[1] ?? 0) * Math.PI) / 180;
    const pc = Math.cos(pitch), ps = Math.sin(pitch), rc = Math.cos(roll), rs = Math.sin(roll);
    const transform = (p: readonly number[]): Vec => {
      // Part rotation about its pivot (pixels).
      let x = p[0]! - pivot[0];
      let y = p[1]! - pivot[1];
      let z = p[2]! - pivot[2];
      const y1 = y * pc - z * ps;
      const z1 = y * ps + z * pc;
      y = y1;
      z = z1;
      const x2 = x * rc - y * rs;
      const y2 = x * rs + y * rc;
      x = x2 + pivot[0];
      y = y2 + pivot[1];
      z = z + pivot[2];
      // Dying: tip over sideways about the feet.
      const xd = x * tc - y * ts;
      const yd = x * ts + y * tc;
      // Pixels to blocks, then face the creature's heading and place it.
      const lx = xd * scale;
      const ly = yd * scale;
      const lz = z * scale;
      return [pose.x + lx * cos - lz * sin, pose.y + ly, pose.z + lx * sin + lz * cos];
    };
    const worn = pose.outfit ? dress(part, pose.outfit) : null;
    addBox(m, part.from, part.to, transform, layer, front, sky, block, worn && rgb === WHITE ? worn.rgb : rgb);
    for (const o of worn?.over ?? []) {
      const l = layerOf.get(o.tex);
      if (l !== undefined) addBox(m, o.from, o.to, transform, l, l, sky, block, rgb === WHITE ? o.rgb : rgb);
    }
  }
};

/**
 * Distance along a ray to a creature's box, or Infinity if the ray misses it within `max`.
 * The box is the creature's collision box (feet-centred, width x height).
 */
export const rayHitsBox = (ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, x: number, y: number, z: number, w: number, h: number, max: number): number => {
  const lo = [x - w / 2, y, z - w / 2];
  const hi = [x + w / 2, y + h, z + w / 2];
  const o = [ox, oy, oz];
  const d = [dx, dy, dz];
  let tmin = 0;
  let tmax = max;
  for (let a = 0; a < 3; a++) {
    if (Math.abs(d[a]!) < 1e-9) {
      if (o[a]! < lo[a]! || o[a]! > hi[a]!) return Infinity;
      continue;
    }
    let t1 = (lo[a]! - o[a]!) / d[a]!;
    let t2 = (hi[a]! - o[a]!) / d[a]!;
    if (t1 > t2) [t1, t2] = [t2, t1];
    tmin = Math.max(tmin, t1);
    tmax = Math.min(tmax, t2);
    if (tmin > tmax) return Infinity;
  }
  return tmin;
};

/** A projectile as a thin box (1/16 wide, 10/16 long) pointing along its velocity. */
export const addProjectile = (m: DynamicMeshBuilder, x: number, y: number, z: number, vx: number, vy: number, vz: number, layer: number, sky: number, block: number): void => {
  const len = Math.hypot(vx, vy, vz);
  // Stuck projectiles keep the last direction they had; default to pointing down.
  const dx = len > 1e-6 ? vx / len : 0;
  const dy = len > 1e-6 ? vy / len : -1;
  const dz = len > 1e-6 ? vz / len : 0;
  const yaw = Math.atan2(dx, -dz);
  const pitch = Math.asin(Math.max(-1, Math.min(1, dy)));
  const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
  const transform = (p: readonly number[]): Vec => {
    // Local: shaft along -Z (forward), centred on the projectile; pixels to blocks.
    const lx = p[0]! / 16, ly = p[1]! / 16, lz = p[2]! / 16;
    const y1 = ly * cp - lz * sp;
    const z1 = ly * sp + lz * cp;
    return [x + lx * cy - z1 * sy, y + y1, z + lx * sy + z1 * cy];
  };
  addBox(m, [-0.5, -0.5, -5], [0.5, 0.5, 5], transform, layer, layer, sky, block, WHITE);
};

/** A fishing float: a small two-tone box. */
export const addBobber = (m: DynamicMeshBuilder, x: number, y: number, z: number, layer: number, sky: number, block: number): void => {
  const t = (p: readonly number[]): Vec => [x + p[0]! / 16, y + p[1]! / 16, z + p[2]! / 16];
  addBox(m, [-1.5, 0, -1.5], [1.5, 3, 1.5], t, layer, layer, sky, block, WHITE);
};

/** A thin straight line (the fishing line) between two points. */
export const addLine = (m: DynamicMeshBuilder, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, layer: number, sky: number, block: number): void => {
  const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0;
  const len = Math.hypot(dx, dy, dz);
  if (len < 0.05 || len > 40) return;
  const mx = (x0 + x1) / 2, my = (y0 + y1) / 2, mz = (z0 + z1) / 2;
  const yaw = Math.atan2(dx / len, -dz / len);
  const pitch = Math.asin(Math.max(-1, Math.min(1, dy / len)));
  const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
  const half = (len / 2) * 16;
  const transform = (p: readonly number[]): Vec => {
    const lx = p[0]! / 16, ly = p[1]! / 16, lz = p[2]! / 16;
    const y1r = ly * cp - lz * sp;
    const z1r = ly * sp + lz * cp;
    return [mx + lx * cy - z1r * sy, my + y1r, mz + lx * sy + z1r * cy];
  };
  addBox(m, [-0.15, -0.15, -half], [0.15, 0.15, half], transform, layer, layer, sky, block, WHITE);
};
