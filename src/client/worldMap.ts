/**
 * The explored map and the player's waypoints for one world.
 *
 * Every chunk the client receives is painted, one pixel per block column, into 256 x 256 regions.
 * Regions and waypoints are kept in the save store under the world's own keys, so they are deleted
 * with it. Alpha 0 means "never seen".
 * shortcut: stored by this browser, not the server; move waypoints into the player record when
 * worlds can be joined from another device.
 */
import type { GameContent } from '../content/content.ts';
import { TintType } from '../blocks/registry.ts';
import { getLogger } from '../core/log.ts';
import type { KeyValueStore } from '../server/save/store.ts';
import type { World } from '../world/world.ts';
import { buildTintTables } from './mesh/meshInput.ts';

const log = getLogger('map');
export const REGION = 256;
export const MAX_WAYPOINTS = 50;
export const WAYPOINT_NAME_LENGTH = 24;

export interface Waypoint {
  name: string;
  dim: string;
  x: number;
  z: number;
}

export interface MapRegion {
  /** RGBA, or null while nothing here has been seen. */
  data: Uint8ClampedArray<ArrayBuffer> | null;
  /** Goes up with every change, for whoever draws it. */
  version: number;
  loaded: boolean;
  dirty: boolean;
}

const mod = (n: number): number => ((n % REGION) + REGION) % REGION;

export const sanitizeWaypoints = (raw: unknown): Waypoint[] =>
  (Array.isArray(raw) ? raw : [])
    .filter((w): w is Waypoint => typeof w === 'object' && w !== null && typeof w.name === 'string' && w.name.trim() !== '' && typeof w.dim === 'string' && Number.isFinite(w.x) && Number.isFinite(w.z))
    .slice(0, MAX_WAYPOINTS)
    .map((w) => ({ name: w.name.trim().slice(0, WAYPOINT_NAME_LENGTH), dim: w.dim, x: Math.floor(w.x), z: Math.floor(w.z) }));

/**
 * Where a place lies relative to where the player looks: radians, negative to the left, with
 * yaw 0 facing north (-z) and growing clockwise.
 */
export const relativeBearing = (yaw: number, dx: number, dz: number): number => {
  const a = Math.atan2(dx, -dz) - yaw;
  return Math.atan2(Math.sin(a), Math.cos(a));
};

export class WorldMap {
  waypoints: Waypoint[] = [];
  private readonly regions = new Map<string, MapRegion>();
  private readonly colours = new Map<number, { rgb: [number, number, number]; tint: number }>();
  private readonly tints;
  private readonly content: GameContent;
  private readonly tiles: readonly Uint8ClampedArray[];
  private readonly store: KeyValueStore;
  private readonly prefix: string;

  constructor(content: GameContent, tiles: readonly Uint8ClampedArray[], store: KeyValueStore, worldId: string) {
    this.content = content;
    this.tiles = tiles;
    this.store = store;
    this.prefix = `worlds/${worldId}/map/`;
    this.tints = buildTintTables(content.biomes);
  }

  async loadWaypoints(): Promise<void> {
    try {
      const bytes = await this.store.get(`${this.prefix}waypoints`);
      if (bytes) this.waypoints = sanitizeWaypoints(JSON.parse(new TextDecoder().decode(bytes)));
    } catch (e) {
      log.warn('Waypoints could not be read', { error: String(e) });
    }
  }

  setWaypoints(list: Waypoint[]): void {
    this.waypoints = sanitizeWaypoints(list);
    this.store.putMany([[`${this.prefix}waypoints`, new TextEncoder().encode(JSON.stringify(this.waypoints))]]).catch((e: unknown) => log.warn('Waypoints could not be saved', { error: String(e) }));
  }

  private key(dim: string, rx: number, rz: number): string {
    return `${this.prefix}${dim.replace(':', '.')}/${rx}.${rz}`;
  }

  /** The region with these region coordinates; reads it from the store the first time. */
  region(dim: string, rx: number, rz: number): MapRegion {
    const key = this.key(dim, rx, rz);
    let r = this.regions.get(key);
    if (r) return r;
    // shortcut: regions stay in memory (256 kB each, only where explored) until the world closes;
    // drop the farthest ones if very long journeys need it.
    r = { data: null, version: 0, loaded: false, dirty: false };
    this.regions.set(key, r);
    const region = r;
    this.store
      .get(key)
      .then((saved) => {
        if (saved?.length === REGION * REGION * 4) {
          const data = new Uint8ClampedArray(saved);
          // What was seen while this loaded is newer.
          const live = region.data;
          if (live) for (let i = 0; i < live.length; i += 4) if (live[i + 3]) data.set(live.subarray(i, i + 4), i);
          region.data = data;
          region.version++;
        }
        region.loaded = true;
      })
      // Left unloaded, so a map that could not be read is never overwritten.
      .catch((e: unknown) => log.warn('A map region could not be read', { key, error: String(e) }));
    return r;
  }

  /** Average colour of a block seen from above, or null for things that are looked through (plants, torches). */
  private colourOf(state: number): { rgb: [number, number, number]; tint: number } | null {
    const { blocks } = this.content;
    if (state === blocks.airState || (blocks.solid[state] !== 1 && blocks.fluid[state] !== 1)) return null;
    const known = this.colours.get(state);
    if (known) return known;
    const cube = blocks.cubeModel(state);
    const quad = blocks.quadModel(state)?.[0];
    const tile = this.tiles[cube?.layers[1] ?? quad?.layer ?? -1];
    const rgb: [number, number, number] = [0, 0, 0];
    const tint = cube?.tints[1] ?? quad?.tint ?? TintType.None;
    let n = 0;
    for (let i = 0; tile && i < tile.length; i += 4) {
      // In masked tiles alpha marks where the tint goes, not what is see-through.
      if (tile[i + 3]! < 100 && tint !== TintType.GrassMasked) continue;
      for (let c = 0; c < 3; c++) rgb[c]! += tile[i + c]!;
      n++;
    }
    const out = { rgb: rgb.map((v) => v / Math.max(1, n)) as [number, number, number], tint };
    this.colours.set(state, out);
    return out;
  }

  /**
   * Paints one loaded chunk. Under a roof (`below` given) the map shows the first floor under that
   * height instead of the roof. Slopes are shaded by comparing with the column to the north.
   */
  paint(dim: string, world: World, cx: number, cz: number, below?: number): void {
    const chunk = world.getChunk(cx, cz);
    if (!chunk) return;
    const { blocks } = this.content;
    const region = this.region(dim, Math.floor((cx * 16) / REGION), Math.floor((cz * 16) / REGION));
    region.data ??= new Uint8ClampedArray(REGION * REGION * 4);
    const top = (x: number, z: number): number => {
      const c = world.getChunk(Math.floor(x / 16), Math.floor(z / 16));
      if (!c) return NaN;
      let y = c.heightmap[((z & 15) << 4) | (x & 15)]!;
      if (below !== undefined && y > below) {
        y = below;
        while (y > c.minY && blocks.solid[c.getState(x & 15, y, z & 15)] === 1) y--;
      }
      while (y >= c.minY && !this.colourOf(c.getState(x & 15, y, z & 15))) y--;
      return y;
    };
    for (let lx = 0; lx < 16; lx++) {
      let north = top(cx * 16 + lx, cz * 16 - 1);
      for (let lz = 0; lz < 16; lz++) {
        const x = cx * 16 + lx;
        const z = cz * 16 + lz;
        const y = top(x, z);
        const i = (mod(z) * REGION + mod(x)) * 4;
        const shade = y > north ? 1.12 : y < north ? 0.86 : 1;
        north = y;
        // Bottomless columns (the Stillvoid) are seen, but dark.
        const colour = y >= chunk.minY ? this.colourOf(chunk.getState(lx, y, lz)) : null;
        const biome = chunk.biomes[(lz << 4) | lx]! * 3;
        const table = colour?.tint === TintType.Foliage ? this.tints.foliage : colour?.tint === TintType.Water ? this.tints.water : this.tints.grass;
        for (let c = 0; c < 3; c++) {
          const v = colour ? colour.rgb[c]! * shade : 14;
          region.data[i + c] = colour && colour.tint !== TintType.None ? (v * table[biome + c]!) / 255 : v;
        }
        region.data[i + 3] = 255;
      }
    }
    region.version++;
    region.dirty = true;
  }

  /** Writes changed regions. Failures are logged and tried again next time. */
  async save(): Promise<void> {
    const due = [...this.regions].filter(([, r]) => r.dirty && r.loaded && r.data);
    if (due.length === 0) return;
    for (const [, r] of due) r.dirty = false;
    try {
      await this.store.putMany(due.map(([key, r]) => [key, new Uint8Array(r.data!)]));
    } catch (e) {
      for (const [, r] of due) r.dirty = true;
      log.warn('The map could not be saved', { error: String(e) });
    }
  }
}
