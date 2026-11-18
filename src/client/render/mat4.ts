/** Minimal column-major 4x4 matrix helpers for the renderer. */
import { lookVector } from '../../core/coords.ts';

export type Mat4 = Float32Array;

export const perspective = (fovYRadians: number, aspect: number, near: number, far: number): Mat4 => {
  const f = 1 / Math.tan(fovYRadians / 2);
  const m = new Float32Array(16);
  m[0] = f / aspect;
  m[5] = f;
  m[10] = (far + near) / (near - far);
  m[11] = -1;
  m[14] = (2 * far * near) / (near - far);
  return m;
};

export interface CameraBasis {
  forward: [number, number, number];
  right: [number, number, number];
  up: [number, number, number];
}

/** Camera axes for the game's yaw/pitch convention (yaw 0 looks north, positive pitch looks up). */
export const cameraBasis = (yaw: number, pitch: number): CameraBasis => {
  const f = lookVector(yaw, pitch);
  const right: [number, number, number] = [Math.cos(yaw), 0, Math.sin(yaw)];
  const up: [number, number, number] = [right[1] * f.z - right[2] * f.y, right[2] * f.x - right[0] * f.z, right[0] * f.y - right[1] * f.x];
  return { forward: [f.x, f.y, f.z], right, up };
};

/** Rotation-only view matrix. The camera sits at the origin; geometry is offset instead (floating origin). */
export const viewRotation = (b: CameraBasis): Mat4 => {
  const m = new Float32Array(16);
  m[0] = b.right[0];
  m[1] = b.up[0];
  m[2] = -b.forward[0];
  m[4] = b.right[1];
  m[5] = b.up[1];
  m[6] = -b.forward[1];
  m[8] = b.right[2];
  m[9] = b.up[2];
  m[10] = -b.forward[2];
  m[15] = 1;
  return m;
};

export const multiply = (a: Mat4, b: Mat4): Mat4 => {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] = a[r]! * b[c * 4]! + a[4 + r]! * b[c * 4 + 1]! + a[8 + r]! * b[c * 4 + 2]! + a[12 + r]! * b[c * 4 + 3]!;
    }
  }
  return out;
};

/** Six frustum planes (a,b,c,d each) from a view-projection matrix, normalised. */
export const frustumPlanes = (m: Mat4): Float32Array => {
  const p = new Float32Array(24);
  const row = (i: number): [number, number, number, number] => [m[i]!, m[4 + i]!, m[8 + i]!, m[12 + i]!];
  const r0 = row(0), r1 = row(1), r2 = row(2), r3 = row(3);
  const set = (i: number, a: number[], b: number[], sign: number): void => {
    const x = a[0]! + sign * b[0]!, y = a[1]! + sign * b[1]!, z = a[2]! + sign * b[2]!, w = a[3]! + sign * b[3]!;
    const len = Math.hypot(x, y, z) || 1;
    p[i * 4] = x / len;
    p[i * 4 + 1] = y / len;
    p[i * 4 + 2] = z / len;
    p[i * 4 + 3] = w / len;
  };
  set(0, r3, r0, 1);
  set(1, r3, r0, -1);
  set(2, r3, r1, 1);
  set(3, r3, r1, -1);
  set(4, r3, r2, 1);
  set(5, r3, r2, -1);
  return p;
};

/** Conservative box-vs-frustum test: false only when the box is entirely outside one plane. */
export const boxInFrustum = (planes: Float32Array, minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): boolean => {
  for (let i = 0; i < 24; i += 4) {
    const a = planes[i]!, b = planes[i + 1]!, c = planes[i + 2]!;
    const x = a > 0 ? maxX : minX;
    const y = b > 0 ? maxY : minY;
    const z = c > 0 ? maxZ : minZ;
    if (a * x + b * y + c * z + planes[i + 3]! < 0) return false;
  }
  return true;
};
