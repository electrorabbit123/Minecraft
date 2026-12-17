/**
 * Dropped items as entities (server-authoritative).
 *
 * Lifecycle: spawned by block drops, player throws and container spills; fall and slide with
 * simple physics; merge with identical nearby stacks; are picked up by players after a short
 * delay; despawn after five minutes. An item whose chunk unloads is serialized into that chunk's
 * saved data and restored when the chunk loads again, so nothing is lost or duplicated by
 * unloading. Items are only simulated in loaded chunks.
 */
import { blockToChunk, chunkKey } from '../core/coords.ts';
import { AABB } from '../core/math.ts';
import type { Random } from '../core/rng.ts';
import type { BlockRegistry } from '../blocks/registry.ts';
import { canMerge, type ItemRegistry, type ItemStack } from '../items/items.ts';
import { moveWithCollisions } from '../physics/collision.ts';
import { currentStrength, flowForBox } from '../physics/fluidFlow.ts';
import type { EntityRecord } from '../world/chunk.ts';
import type { World } from '../world/world.ts';

export const ITEM_ENTITY_VERSION = 1;
const SIZE = 0.25;
const GRAVITY = 0.04;
const DRAG = 0.98;
const GROUND_FRICTION = 0.6;
const DESPAWN_TICKS = 6000;
const MERGE_RADIUS = 0.75;
/** Upper bound on simultaneous dropped items in one world; the oldest are removed beyond it. */
export const MAX_ITEM_ENTITIES = 2000;

export interface ItemEntity {
  id: number;
  stack: ItemStack;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  onGround: boolean;
  age: number;
  /** Ticks before anyone may pick it up. */
  pickupDelay: number;
  /** Player who threw it: they cannot pick it back up until the delay passes. */
  thrower: string;
  /** Position last sent to clients, for change detection. */
  sentX: number;
  sentY: number;
  sentZ: number;
}

export class ItemEntities {
  /** The dimension's gravity relative to the overworld. */
  gravityScale = 1;
  private readonly world: World;
  private readonly blocks: BlockRegistry;
  private readonly items: ItemRegistry;
  readonly all = new Map<number, ItemEntity>();
  private nextId = 1;
  /** Ids spawned / removed since the last flush, for replication. */
  readonly spawned: ItemEntity[] = [];
  readonly removed: { id: number; collectedBy?: string }[] = [];

  constructor(world: World, blocks: BlockRegistry, items: ItemRegistry) {
    this.world = world;
    this.blocks = blocks;
    this.items = items;
  }

  get count(): number {
    return this.all.size;
  }

  spawn(stack: ItemStack, x: number, y: number, z: number, vx: number, vy: number, vz: number, pickupDelay = 10, thrower = ''): ItemEntity | null {
    if (stack.count < 1 || !this.items.get(stack.item)) return null;
    if (this.all.size >= MAX_ITEM_ENTITIES) {
      // Budget exceeded: drop the oldest rather than letting entity counts grow without bound.
      let oldest: ItemEntity | null = null;
      for (const e of this.all.values()) if (!oldest || e.age > oldest.age) oldest = e;
      if (oldest) this.remove(oldest.id);
    }
    const e: ItemEntity = { id: this.nextId++, stack: { ...stack }, x, y, z, vx, vy, vz, onGround: false, age: 0, pickupDelay, thrower, sentX: x, sentY: y, sentZ: z };
    this.all.set(e.id, e);
    this.spawned.push(e);
    return e;
  }

  /** Scatters drops from a block position with a small random pop, like spilling. */
  spawnAtBlock(stack: ItemStack, bx: number, by: number, bz: number, rng: Random): void {
    this.spawn(stack, bx + 0.25 + rng.float() * 0.5, by + 0.25 + rng.float() * 0.5, bz + 0.25 + rng.float() * 0.5, rng.spread() * 0.1, 0.2, rng.spread() * 0.1);
  }

  remove(id: number, collectedBy?: string): void {
    if (this.all.delete(id)) this.removed.push({ id, collectedBy });
  }

  /**
   * One simulation tick. `tryPickup` is asked for each item that touches a player and returns
   * how many it took (0..count); items in unloaded chunks are left untouched.
   */
  tick(players: readonly { id: string; x: number; y: number; z: number; alive: boolean }[], tryPickup: (playerId: string, stack: ItemStack) => number): void {
    const box = new AABB(0, 0, 0, 0, 0, 0);
    for (const e of this.all.values()) {
      if (!this.world.isLoaded(Math.floor(e.x), Math.floor(e.z))) continue;
      e.age++;
      if (e.pickupDelay > 0) e.pickupDelay--;
      if (e.age >= DESPAWN_TICKS) {
        this.remove(e.id);
        continue;
      }
      // Physics: gravity, collision, drag. Items resting on the ground skip the work.
      if (!(e.onGround && Math.abs(e.vx) < 1e-3 && Math.abs(e.vz) < 1e-3 && e.age % 10 !== 0)) {
        box.minX = e.x - SIZE / 2;
        box.maxX = e.x + SIZE / 2;
        box.minY = e.y;
        box.maxY = e.y + SIZE;
        box.minZ = e.z - SIZE / 2;
        box.maxZ = e.z + SIZE / 2;
        // In fluid: float up gently and drift with the current; otherwise fall.
        const cell = this.world.getState(Math.floor(e.x), Math.floor(e.y + SIZE / 2), Math.floor(e.z));
        if (this.blocks.fluid[cell] === 1) {
          const flow = flowForBox(this.world, this.blocks, box);
          const k = currentStrength(this.blocks, cell);
          e.vx += flow.x * k;
          e.vz += flow.z * k;
          e.vy += flow.y * k + 0.01;
          e.vy *= 0.8;
          e.onGround = false;
        } else e.vy -= GRAVITY * this.gravityScale;
        box.minX = e.x - SIZE / 2;
        box.maxX = e.x + SIZE / 2;
        box.minY = e.y;
        box.maxY = e.y + SIZE;
        box.minZ = e.z - SIZE / 2;
        box.maxZ = e.z + SIZE / 2;
        // An item stuck inside a block (a block was placed on it) is pushed up out of it.
        const inside = this.blocks.solid[this.world.getState(Math.floor(e.x), Math.floor(e.y + SIZE / 2), Math.floor(e.z))] === 1;
        if (inside) {
          e.y = Math.floor(e.y + SIZE / 2) + 1.001;
          e.vy = 0;
        } else {
          const r = moveWithCollisions(this.world, this.blocks, box, e.vx, e.vy, e.vz, 0, e.onGround);
          e.x += r.dx;
          e.y += r.dy;
          e.z += r.dz;
          if (r.collidedX) e.vx = 0;
          if (r.collidedZ) e.vz = 0;
          if (r.collidedY) e.vy = 0;
          e.onGround = r.onGround;
        }
        e.vx *= e.onGround ? GROUND_FRICTION : DRAG;
        e.vz *= e.onGround ? GROUND_FRICTION : DRAG;
        e.vy *= DRAG;
        if (e.y < this.world.dim.minY - 64) {
          this.remove(e.id);
          continue;
        }
      }
      // Pickup.
      if (e.pickupDelay === 0) {
        for (const p of players) {
          if (!p.alive) continue;
          // The player's box grown by 1 sideways and 0.5 vertically, against the item's own box.
          if (Math.abs(p.x - e.x) > 1 + SIZE / 2 || Math.abs(p.z - e.z) > 1 + SIZE / 2 || e.y + SIZE < p.y - 0.5 || e.y > p.y + 2.3) continue;
          const taken = tryPickup(p.id, { ...e.stack });
          if (taken > 0) {
            e.stack.count -= taken;
            if (e.stack.count <= 0) {
              this.remove(e.id, p.id);
              break;
            }
          }
        }
      }
    }
    // Merging: cheap pass every 10 ticks over items that are settled.
    if (this.all.size > 1) this.merge();
  }

  private mergeTick = 0;
  private merge(): void {
    if (++this.mergeTick % 10 !== 0) return;
    const byCell = new Map<number, ItemEntity[]>();
    for (const e of this.all.values()) {
      const key = chunkKey(Math.floor(e.x), Math.floor(e.z)) * 4096 + ((Math.floor(e.y) + 2048) & 4095);
      const list = byCell.get(key);
      if (list) list.push(e);
      else byCell.set(key, [e]);
    }
    for (const list of byCell.values()) {
      if (list.length < 2) continue;
      for (let i = 0; i < list.length; i++) {
        const a = list[i]!;
        if (!this.all.has(a.id)) continue;
        for (let j = i + 1; j < list.length; j++) {
          const b = list[j]!;
          if (!this.all.has(b.id) || !canMerge(a.stack, b.stack)) continue;
          if (Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) > MERGE_RADIUS) continue;
          const max = this.items.maxStack(a.stack.item);
          const move = Math.min(b.stack.count, max - a.stack.count);
          if (move <= 0) continue;
          a.stack.count += move;
          b.stack.count -= move;
          a.age = Math.min(a.age, b.age);
          if (b.stack.count <= 0) this.remove(b.id);
        }
      }
    }
  }

  /**
   * Removes and serializes every item inside a chunk that is about to unload. They are not
   * reported as removed to clients: the chunk unload already takes them out of view.
   */
  captureChunk(cx: number, cz: number): EntityRecord[] {
    const out = this.snapshotChunk(cx, cz);
    for (const e of [...this.all.values()]) {
      if (blockToChunk(Math.floor(e.x)) === cx && blockToChunk(Math.floor(e.z)) === cz) this.all.delete(e.id);
    }
    return out;
  }

  /** Snapshot of the items in a chunk without removing them (for saving a chunk that stays loaded). */
  snapshotChunk(cx: number, cz: number): EntityRecord[] {
    const out: EntityRecord[] = [];
    for (const e of this.all.values()) {
      if (blockToChunk(Math.floor(e.x)) !== cx || blockToChunk(Math.floor(e.z)) !== cz) continue;
      out.push({ type: 'lw:item', version: ITEM_ENTITY_VERSION, x: e.x, y: e.y, z: e.z, data: { stack: e.stack, age: e.age, pickupDelay: e.pickupDelay } });
    }
    return out;
  }

  /**
   * Restores serialized items. Unknown entity types and invalid stacks are skipped (reported
   * through the returned count) rather than crashing the load.
   */
  restore(records: readonly EntityRecord[]): { restored: number; skipped: number } {
    let restored = 0;
    let skipped = 0;
    for (const r of records) {
      if (r.type !== 'lw:item' || r.version > ITEM_ENTITY_VERSION) {
        skipped++;
        continue;
      }
      const stack = this.items.sanitize(r.data.stack);
      if (!stack) {
        skipped++;
        continue;
      }
      const e = this.spawn(stack, r.x, r.y, r.z, 0, 0, 0, typeof r.data.pickupDelay === 'number' ? r.data.pickupDelay : 0);
      if (e && typeof r.data.age === 'number') e.age = Math.max(0, Math.min(DESPAWN_TICKS - 1, r.data.age));
      restored++;
    }
    return { restored, skipped };
  }
}
