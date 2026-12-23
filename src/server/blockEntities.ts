/**
 * Block entities: persistent per-block state beyond the block state (chest contents, furnace
 * progress). Created when their block is placed, removed (spilling contents) when it is broken.
 *
 * Ticking is scheduled, not universal: only machines with work are in the active set, and a
 * machine leaves the set as soon as it reports it can sleep. Changing a machine's slots wakes it.
 *
 * Serialization: each type writes `{ type, version, data }` and validates on the way back in.
 * Unknown types or records that no longer match their block are skipped with a warning.
 */
import { isFurnace, type FurnaceKind } from '../items/windows.ts';
import { DYE_COLOURS, sanitizeBanner, sanitizeSignLines, type BannerDesign } from '../items/decor.ts';
import { blockToChunk } from '../core/coords.ts';
import { getLogger } from '../core/log.ts';
import type { BlockRegistry } from '../blocks/registry.ts';
import type { RecipeBook } from '../crafting/recipes.ts';
import { Container } from '../items/inventory.ts';
import type { ItemRegistry, ItemStack } from '../items/items.ts';
import { MACHINES, createMachineContainer, newMachineState, stepMachine, type MachineState } from '../machines/processing.ts';
import { localIndex, localIndexX, localIndexY, localIndexZ, type BlockEntityRecord, type Chunk } from '../world/chunk.ts';
import type { World } from '../world/world.ts';

const log = getLogger('block-entities');
export const BLOCK_ENTITY_VERSION = 1;
export const CHEST_SIZE = 27;

export interface ChestEntity {
  type: 'chest';
  x: number;
  y: number;
  z: number;
  container: Container;
}

export interface MachineEntity {
  type: FurnaceKind | 'kettle';
  x: number;
  y: number;
  z: number;
  container: Container;
  state: MachineState;
  lit: boolean;
}

/** Plain storage that machines work on: dispensers and droppers (9 slots), hoppers (5 slots). */
export interface StoreEntity {
  type: 'dispenser' | 'dropper' | 'hopper' | 'filter' | 'chute';
  x: number;
  y: number;
  z: number;
  container: Container;
  /** Hoppers: ticks until the next transfer. */
  cooldown: number;
}

export const STORE_SIZES = { dispenser: 9, dropper: 9, hopper: 5, filter: 5, chute: 1 } as const;

/** Signs (four lines of text) and banners (a design). They store no items. */
export interface DecorEntity {
  type: 'sign' | 'banner';
  x: number;
  y: number;
  z: number;
  container: Container;
  lines: string[];
  /** Sign text colour (a dye name; 'black' is the plain dark ink). */
  color: string;
  design: BannerDesign;
}

export type BlockEntity = ChestEntity | MachineEntity | StoreEntity | DecorEntity;

export const isMachine = (be: BlockEntity | null | undefined): be is MachineEntity => be !== null && be !== undefined && be.type in MACHINES;

const posKey = (x: number, y: number, z: number): string => `${x},${y},${z}`;

export class BlockEntities {
  private readonly world: World;
  private readonly blocks: BlockRegistry;
  private readonly items: ItemRegistry;
  private readonly recipes: RecipeBook;
  private readonly live = new Map<string, BlockEntity>();
  private readonly active = new Set<string>();
  /** Called when a block entity's contents or gauges change (to refresh open windows). */
  onChanged: ((be: BlockEntity) => void) | null = null;
  /** Called when a machine starts or stops burning (to switch its block to the lit / unlit state). */
  onLitChanged: ((be: MachineEntity) => void) | null = null;
  /** Rolls a loot table (structure chests) deterministically from a seed. */
  rollLoot: ((table: string, seed: number) => ItemStack[]) | null = null;
  /** Called when a block entity is removed (to close windows showing it). */
  onRemoved: ((be: BlockEntity) => void) | null = null;

  constructor(world: World, blocks: BlockRegistry, items: ItemRegistry, recipes: RecipeBook) {
    this.world = world;
    this.blocks = blocks;
    this.items = items;
    this.recipes = recipes;
  }

  get count(): number {
    return this.live.size;
  }

  get activeCount(): number {
    return this.active.size;
  }

  get(x: number, y: number, z: number): BlockEntity | undefined {
    return this.live.get(posKey(x, y, z));
  }

  private create(type: string, x: number, y: number, z: number): BlockEntity | null {
    let be: BlockEntity;
    if (type === 'chest') be = { type: 'chest', x, y, z, container: new Container(CHEST_SIZE) };
    else if (isFurnace(type) || type === 'kettle') be = { type, x, y, z, container: createMachineContainer(type), state: newMachineState(), lit: false };
    else if (type === 'sign' || type === 'banner') be = { type, x, y, z, container: new Container(0), lines: sanitizeSignLines([]), color: 'black', design: { base: 'white', layers: [] } };
    else if (type === 'dispenser' || type === 'dropper' || type === 'hopper' || type === 'filter' || type === 'chute') be = { type, x, y, z, container: new Container(STORE_SIZES[type]), cooldown: 0 };
    else {
      log.warn('Unknown block entity type', { type, x, y, z });
      return null;
    }
    const key = posKey(x, y, z);
    be.container.onChange = () => {
      this.markDirty(be);
      if (isMachine(be)) this.active.add(key);
      this.onChanged?.(be);
    };
    this.live.set(key, be);
    return be;
  }

  private markDirty(be: BlockEntity): void {
    const chunk = this.world.getChunk(blockToChunk(be.x), blockToChunk(be.z));
    if (chunk) chunk.needsSave = true;
  }

  /**
   * Keeps block entities in step with blocks. Returns stacks spilled from a removed container,
   * for the caller to drop into the world.
   */
  onBlockChanged(x: number, y: number, z: number, oldState: number, newState: number): ItemStack[] {
    const oldType = this.blocks.defOf(oldState).blockEntity;
    const newType = this.blocks.defOf(newState).blockEntity;
    if (oldType === newType) return [];
    const spilled: ItemStack[] = [];
    if (oldType) {
      const key = posKey(x, y, z);
      const be = this.live.get(key);
      if (be) {
        spilled.push(...be.container.contents());
        // A broken banner drops itself with its design (its loot table is empty).
        if (be.type === 'banner') spilled.push({ item: 'lw:banner', count: 1, ...(be.design.base !== 'white' || be.design.layers.length > 0 ? { data: { banner: be.design } } : {}) });
        this.live.delete(key);
        this.active.delete(key);
        this.onRemoved?.(be);
      }
    }
    if (newType) this.create(newType, x, y, z);
    return spilled;
  }

  /** Advances active machines. Machines that report nothing to do go back to sleep. */
  tick(): void {
    for (const key of [...this.active]) {
      const be = this.live.get(key);
      if (!isMachine(be)) {
        this.active.delete(key);
        continue;
      }
      if (!this.world.isLoaded(be.x, be.z)) continue;
      const r = stepMachine(this.items, this.recipes, MACHINES[be.type]!, be.container, be.state);
      if (r.changed) {
        this.markDirty(be);
        this.onChanged?.(be);
      }
      if (be.lit !== r.lit) {
        be.lit = r.lit;
        this.onLitChanged?.(be);
      }
      if (!r.active) this.active.delete(key);
    }
  }

  /* --------------------------------------- persistence --------------------------------------- */

  private serialize(be: BlockEntity): BlockEntityRecord {
    const slots = be.container.slots.map((s) => s ?? null);
    if (be.type === 'chest') return { type: 'chest', version: BLOCK_ENTITY_VERSION, data: { slots } };
    if (be.type === 'sign' || be.type === 'banner') return be.type === 'sign' ? { type: 'sign', version: BLOCK_ENTITY_VERSION, data: { lines: [...be.lines], color: be.color } } : { type: 'banner', version: BLOCK_ENTITY_VERSION, data: { design: be.design } };
    if (isMachine(be)) return { type: be.type, version: BLOCK_ENTITY_VERSION, data: { slots, state: { ...be.state } } };
    return { type: be.type, version: BLOCK_ENTITY_VERSION, data: { slots, cooldown: 'cooldown' in be ? be.cooldown : 0 } };
  }

  private inChunk(be: BlockEntity, chunk: Chunk): boolean {
    return blockToChunk(be.x) === chunk.cx && blockToChunk(be.z) === chunk.cz;
  }

  has(chunk: Chunk): boolean {
    for (const be of this.live.values()) if (this.inChunk(be, chunk)) return true;
    return false;
  }

  snapshot(chunk: Chunk): void {
    for (const be of this.live.values()) {
      if (this.inChunk(be, chunk)) chunk.blockEntities.set(localIndex(be.x & 15, be.y, be.z & 15, chunk.minY), this.serialize(be));
    }
  }

  detach(chunk: Chunk): void {
    this.snapshot(chunk);
    for (const [key, be] of [...this.live]) {
      if (!this.inChunk(be, chunk)) continue;
      this.live.delete(key);
      this.active.delete(key);
      this.onRemoved?.(be);
    }
  }

  /** Recreates block entities from chunk records, validating each against its block. */
  restore(chunk: Chunk): void {
    for (const [index, rec] of chunk.blockEntities) {
      const x = chunk.cx * 16 + localIndexX(index);
      const z = chunk.cz * 16 + localIndexZ(index);
      const y = localIndexY(index, chunk.minY);
      const expected = this.blocks.defOf(chunk.getState(x & 15, y, z & 15)).blockEntity;
      if (rec.type !== expected || rec.version > BLOCK_ENTITY_VERSION) {
        log.warn('Skipping a block entity that does not match its block', { x, y, z, type: rec.type, expected });
        continue;
      }
      const be = this.create(rec.type, x, y, z);
      if (be) this.load(be, rec, chunk.getState(x & 15, y, z & 15));
    }
    chunk.blockEntities.clear();
  }

  /** What is stored at a block, in the form chunks save it. */
  read(x: number, y: number, z: number): BlockEntityRecord | null {
    const be = this.get(x, y, z);
    return be ? this.serialize(be) : null;
  }

  /** Forgets what is stored at a block without spilling it. */
  drop(x: number, y: number, z: number): void {
    const key = posKey(x, y, z);
    const be = this.live.get(key);
    if (!be) return;
    this.live.delete(key);
    this.active.delete(key);
    this.onRemoved?.(be);
  }

  /** Puts stored contents back into the block that is there now. Ignored if they do not belong to it. */
  write(x: number, y: number, z: number, rec: BlockEntityRecord): BlockEntity | null {
    const be = this.ensureFor(x, y, z);
    if (!be || be.type !== rec.type) return null;
    this.load(be, rec, this.world.getState(x, y, z));
    this.markDirty(be);
    this.onChanged?.(be);
    return be;
  }

  private load(be: BlockEntity, rec: BlockEntityRecord, state: number): void {
    const { x, y, z } = be;
    const slots = Array.isArray(rec.data.slots) ? rec.data.slots : [];
    for (let i = 0; i < be.container.size; i++) be.container.slots[i] = slots[i] == null ? null : this.items.sanitize(slots[i]);
    // Structure chests arrive with a loot table instead of contents: roll it once, scattered
    // over the slots, and from then on they are ordinary chests.
    if (typeof rec.data.loot === 'string' && !be.container.slots.some(Boolean) && this.rollLoot) {
      const seed = typeof rec.data.lootSeed === 'number' ? rec.data.lootSeed : x * 31 + z;
      const stacks = this.rollLoot(rec.data.loot, seed);
      const free: number[] = be.container.slots.map((_, i) => i);
      let r = seed >>> 0;
      for (const st of stacks) {
        if (free.length === 0) break;
        r = (Math.imul(r, 1103515245) + 12345) >>> 0;
        const i = free.splice(r % free.length, 1)[0]!;
        be.container.slots[i] = st;
      }
      this.markDirty(be);
    }
    if (be.type === 'sign') {
      be.lines = sanitizeSignLines(rec.data.lines);
      be.color = typeof rec.data.color === 'string' && rec.data.color in DYE_COLOURS ? rec.data.color : 'black';
    }
    if (be.type === 'banner') be.design = sanitizeBanner(rec.data.design);
    if ('cooldown' in be) be.cooldown = typeof rec.data.cooldown === 'number' && rec.data.cooldown >= 0 ? Math.min(8, Math.floor(rec.data.cooldown)) : 0;
    if (isMachine(be)) {
      const st = rec.data.state as Partial<MachineState> | undefined;
      const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
      be.lit = this.blocks.getProperty(state, 'lit') === 'true';
      if (st) be.state = { burnLeft: n(st.burnLeft), burnTotal: n(st.burnTotal), progress: n(st.progress), progressTotal: n(st.progressTotal), storedXp: n(st.storedXp) };
      // Resume work after a restart.
      this.active.add(posKey(x, y, z));
    }
  }

  /** Every live block entity (for systems that sweep their own kind, like hoppers). */
  all(): IterableIterator<BlockEntity> {
    return this.live.values();
  }

  /** Ensures every block that needs a block entity has one (e.g. after generation placed one). */
  ensureFor(x: number, y: number, z: number): BlockEntity | null {
    const existing = this.get(x, y, z);
    if (existing) return existing;
    const type = this.blocks.defOf(this.world.getState(x, y, z)).blockEntity;
    return type ? this.create(type, x, y, z) : null;
  }

  /** Experience stored in a furnace, paid out (and reset) when its output is taken. */
  takeXp(be: BlockEntity): number {
    if (!isMachine(be)) return 0;
    const whole = Math.floor(be.state.storedXp);
    be.state.storedXp -= whole;
    return whole;
  }
}
