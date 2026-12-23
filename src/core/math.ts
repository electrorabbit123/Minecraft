/** Small allocation-conscious math helpers shared by simulation and presentation. */

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export const vec3 = (x = 0, y = 0, z = 0): Vec3 => ({ x, y, z });

export const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
export const smoothstep = (t: number): number => t * t * (3 - 2 * t);
/** Maps v from [a,b] to [0,1], clamped. */
export const invLerp = (a: number, b: number, v: number): number => clamp((v - a) / (b - a), 0, 1);
/** Always-positive modulo. */
export const mod = (a: number, b: number): number => ((a % b) + b) % b;

/** Axis-aligned bounding box in continuous world coordinates. Mutable for hot paths. */
export class AABB {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;

  constructor(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number) {
    this.minX = minX;
    this.minY = minY;
    this.minZ = minZ;
    this.maxX = maxX;
    this.maxY = maxY;
    this.maxZ = maxZ;
  }

  /** Box for an entity whose position is the centre of its feet. */
  static fromFeet(x: number, y: number, z: number, width: number, height: number): AABB {
    const h = width / 2;
    return new AABB(x - h, y, z - h, x + h, y + height, z + h);
  }

  clone(): AABB {
    return new AABB(this.minX, this.minY, this.minZ, this.maxX, this.maxY, this.maxZ);
  }

  translate(dx: number, dy: number, dz: number): this {
    this.minX += dx;
    this.maxX += dx;
    this.minY += dy;
    this.maxY += dy;
    this.minZ += dz;
    this.maxZ += dz;
    return this;
  }

  /** Returns a new box grown in the direction of travel (swept volume). */
  expandedBy(dx: number, dy: number, dz: number): AABB {
    return new AABB(
      dx < 0 ? this.minX + dx : this.minX,
      dy < 0 ? this.minY + dy : this.minY,
      dz < 0 ? this.minZ + dz : this.minZ,
      dx > 0 ? this.maxX + dx : this.maxX,
      dy > 0 ? this.maxY + dy : this.maxY,
      dz > 0 ? this.maxZ + dz : this.maxZ,
    );
  }

  intersects(o: AABB): boolean {
    return (
      this.maxX > o.minX && this.minX < o.maxX && this.maxY > o.minY && this.minY < o.maxY && this.maxZ > o.minZ && this.minZ < o.maxZ
    );
  }

  intersectsBox(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): boolean {
    return this.maxX > minX && this.minX < maxX && this.maxY > minY && this.minY < maxY && this.maxZ > minZ && this.minZ < maxZ;
  }

  containsPoint(x: number, y: number, z: number): boolean {
    return x >= this.minX && x <= this.maxX && y >= this.minY && y <= this.maxY && z >= this.minZ && z <= this.maxZ;
  }
}
