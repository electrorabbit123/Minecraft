/**
 * Particles: small camera-facing squares with simple physics, drawn with the same mesh, light and
 * fog as everything else. A fixed pool: when it is full the oldest gives way, so a busy scene costs
 * no more than the budget.
 */
import type { DynamicMeshBuilder } from './dynamicMesh.ts';

export interface ParticleInit {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  /** Seconds to live. */
  life: number;
  /** Half the width, in blocks. */
  size: number;
  layer: number;
  rgb: readonly number[];
  /** Blocks per second squared, downward; below zero rises. */
  gravity: number;
  /** Shines by itself. */
  glow?: boolean;
  /** Shows a quarter of the texture, picked at random: chips of a block. */
  chip?: boolean;
}

interface Particle extends ParticleInit {
  age: number;
  u: number;
  v: number;
}

export class Particles {
  private readonly pool: Particle[] = [];
  private next = 0;
  /** Most particles at once; 0 turns them off. */
  budget = 0;

  get count(): number {
    return this.pool.length;
  }

  add(p: ParticleInit): void {
    if (this.budget <= 0) return;
    const made: Particle = { ...p, age: 0, u: p.chip ? Math.floor(Math.random() * 13) / 16 : 0, v: p.chip ? Math.floor(Math.random() * 13) / 16 : 0 };
    if (this.pool.length < this.budget) this.pool.push(made);
    else {
      this.next = (this.next + 1) % this.pool.length;
      this.pool[this.next] = made;
    }
  }

  /** `count` particles thrown outward from within a box. */
  burst(count: number, box: { x: number; y: number; z: number; spread: number; speed: number }, p: Omit<ParticleInit, 'x' | 'y' | 'z' | 'vx' | 'vy' | 'vz'>): void {
    const r = (): number => Math.random() * 2 - 1;
    for (let i = 0; i < count; i++) {
      const dx = r(), dy = r(), dz = r();
      this.add({ ...p, x: box.x + dx * box.spread, y: box.y + dy * box.spread, z: box.z + dz * box.spread, vx: (dx + r() * 0.4) * box.speed, vy: (dy * 0.6 + 0.7) * box.speed, vz: (dz + r() * 0.4) * box.speed, life: p.life * (0.6 + Math.random() * 0.8), size: p.size * (0.7 + Math.random() * 0.6) });
    }
  }

  clear(): void {
    this.pool.length = 0;
  }

  update(dt: number, solid: (x: number, y: number, z: number) => boolean): void {
    if (this.pool.length > this.budget) this.pool.length = this.budget;
    for (let i = this.pool.length - 1; i >= 0; i--) {
      const p = this.pool[i]!;
      p.age += dt;
      if (p.age >= p.life) {
        this.pool[i] = this.pool[this.pool.length - 1]!;
        this.pool.pop();
        continue;
      }
      p.vy -= p.gravity * dt;
      const ny = p.y + p.vy * dt;
      if (solid(p.x, ny, p.z)) {
        // Comes to rest where it lands (or against a ceiling).
        p.vy = 0;
        p.vx *= 0.6;
        p.vz *= 0.6;
      } else p.y = ny;
      const nx = p.x + p.vx * dt, nz = p.z + p.vz * dt;
      if (solid(nx, p.y, nz)) p.vx = p.vz = 0;
      else {
        p.x = nx;
        p.z = nz;
      }
    }
  }

  build(m: DynamicMeshBuilder, right: readonly number[], up: readonly number[], light: (x: number, y: number, z: number) => number): void {
    for (const p of this.pool) {
      // Shrinks away at the end of its life.
      const s = p.size * Math.min(1, (1 - p.age / p.life) * 3);
      const rx = right[0]! * s, ry = right[1]! * s, rz = right[2]! * s;
      const ux = up[0]! * s, uy = up[1]! * s, uz = up[2]! * s;
      const l = p.glow ? 0xff : light(p.x, p.y, p.z);
      const w = p.chip ? 3 / 16 : 1;
      m.quad(
        [p.x - rx - ux, p.y - ry - uy, p.z - rz - uz, p.x + rx - ux, p.y + ry - uy, p.z + rz - uz, p.x + rx + ux, p.y + ry + uy, p.z + rz + uz, p.x - rx + ux, p.y - ry + uy, p.z - rz + uz],
        [p.u, p.v + w, p.u + w, p.v + w, p.u + w, p.v, p.u, p.v],
        p.layer,
        l >> 4,
        l & 15,
        1,
        p.rgb,
      );
    }
  }
}
