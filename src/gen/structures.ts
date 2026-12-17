/**
 * Structures: hand-made templates placed during world generation (ruins, towers, wells, buried
 * caches) and procedural villages built from templates and roads.
 *
 * Placement keeps chunk generation a pure function of (seed, cx, cz):
 *  - The world is divided into regions of `spacing` chunks per structure set. Each region holds
 *    at most one start, at a hashed chunk at least `separation` chunks from the region's far edge,
 *    so starts of one set are never closer than `separation` chunks.
 *  - Whether a start succeeds (chance, biome, flat enough ground, no clash with a higher-priority
 *    structure's bounding box) depends only on the seed and terrain noise, never on other chunks.
 *  - Each chunk asks for every start whose bounding box can reach it and writes only its own part.
 *
 * Templates are layers of strings: one character per block (see data/structures.json). '.' is
 * air (clears what was there), ' ' leaves the ground untouched, other characters come from the
 * template's palette. Chests may name a loot table, rolled by the server when the chunk loads.
 */
import { hash2, hashString, hashToFloat, mix32, Random } from '../core/rng.ts';
import type { BlockRegistry } from '../blocks/registry.ts';
import type { BiomeDef } from './biomes.ts';
import type { BlockEntityRecord, EntityRecord } from '../world/chunk.ts';

export interface RawTemplate {
  /** Layers bottom to top; each is rows (z, from the front/north) of characters (x). */
  layers: string[][];
  palette: Record<string, string>;
  /** Chest characters and the loot table each one rolls. */
  loot?: Record<string, string>;
  /** How many layers sit below the ground surface. */
  sink?: number;
  /** Fill below the bottom layer down to the ground with this block (keeps buildings off the air). */
  foundation?: string;
  processors?: Processor[];
  /** Creatures to place, by character position: e.g. { "V": "lw:villager" }. */
  spawns?: Record<string, string>;
}

export type Processor =
  /** Each non-air block survives with this chance (ruins). Layers below `from` are kept. */
  | { type: 'integrity'; chance: number; from?: number }
  /** A share of one block becomes another (mossy stone, cracked bricks). */
  | { type: 'swap'; from: string; to: string; chance: number }
  /** Replace blocks by biome category (planks of the local wood, sandstone in deserts). */
  | { type: 'biome'; category: string[]; from: string; to: string };

export interface StructureSet {
  id: string;
  /** 'single' places one template; 'village' plans a settlement. */
  kind: 'single' | 'village';
  templates: { id: string; weight: number }[];
  biomes: string[];
  spacing: number;
  separation: number;
  chance: number;
  /** Higher-priority sets win where bounding boxes would overlap. */
  priority: number;
  /** Largest height difference allowed across the footprint (singles). */
  maxSlope?: number;
  /** Buried structures ignore water and slope. */
  buried?: boolean;
  /** Built at a height in this range whatever the ground does, carving its own space (cave realms). */
  fixedY?: [number, number];
  /** Stand on the ground at the centre only (small islands); the foundation fills any gap below. */
  footing?: 'centre';
}

export interface StructuresConfig {
  templates: Record<string, RawTemplate>;
  sets: StructureSet[];
}

/** A template resolved to runtime block states. */
export interface Template {
  id: string;
  w: number;
  h: number;
  d: number;
  /** -2 = leave, -1 = air marker resolved to air, otherwise a state; index (y*d + z)*w + x. */
  cells: Int32Array;
  loot: Map<number, string>;
  spawns: { x: number; y: number; z: number; creature: string }[];
  sink: number;
  foundation: number;
  processors: Processor[];
}

/** One placed template: world position of its (0,0,0) corner after rotation, and the rotation. */
export interface Piece {
  template: Template;
  x: number;
  y: number;
  z: number;
  /** Quarter turns clockwise seen from above. */
  rot: number;
  seed: number;
}

export interface Placement {
  set: string;
  id: string;
  /** Bounding box, inclusive (blocks). */
  x0: number;
  z0: number;
  x1: number;
  z1: number;
  y: number;
  pieces: Piece[];
  /** Road / path cells (villages): x, z, y triples. */
  paths: number[];
  /** Where the structure's centre is (for /structure locate). */
  cx: number;
  cz: number;
}

/** What the generator offers structures. */
export interface TerrainProbe {
  surfaceYAt(x: number, z: number): number;
  biomeAt(x: number, z: number): BiomeDef;
  readonly seaLevel: number;
}

const LEAVE = -2;

/** Sizes after rotation. */
export const rotatedSize = (t: Template, rot: number): { w: number; d: number } => (rot % 2 === 0 ? { w: t.w, d: t.d } : { w: t.d, d: t.w });

/** Template-local (x, z) to the rotated offset from the piece corner. */
export const rotateXZ = (t: Template, x: number, z: number, rot: number): [number, number] => {
  switch (rot & 3) {
    case 1:
      return [t.d - 1 - z, x];
    case 2:
      return [t.w - 1 - x, t.d - 1 - z];
    case 3:
      return [z, t.w - 1 - x];
    default:
      return [x, z];
  }
};

const TURN: Record<string, string> = { north: 'east', east: 'south', south: 'west', west: 'north' };

/** A block state turned with its structure: facing, attach, mount and axis properties follow. */
export const rotateState = (blocks: BlockRegistry, state: number, rot: number): number => {
  let s = state;
  for (let i = 0; i < (rot & 3); i++) {
    for (const prop of ['facing', 'attach']) {
      const v = blocks.getProperty(s, prop);
      if (v && TURN[v]) s = blocks.withProperty(s, prop, TURN[v]!);
    }
    const mount = blocks.getProperty(s, 'mount');
    if (mount) {
      const wall = mount.startsWith('wall_');
      const dir = wall ? mount.slice(5) : mount;
      if (TURN[dir]) s = blocks.withProperty(s, 'mount', `${wall ? 'wall_' : ''}${TURN[dir]}`);
    }
    const axis = blocks.getProperty(s, 'axis');
    if (axis === 'x' || axis === 'z') s = blocks.withProperty(s, 'axis', axis === 'x' ? 'z' : 'x');
    const shape = blocks.getProperty(s, 'shape');
    if (shape === 'north_south' || shape === 'east_west') s = blocks.withProperty(s, 'shape', shape === 'north_south' ? 'east_west' : 'north_south');
  }
  return s;
};

export const resolveTemplates = (cfg: StructuresConfig, blocks: BlockRegistry): Map<string, Template> => {
  const out = new Map<string, Template>();
  for (const [id, raw] of Object.entries(cfg.templates)) {
    const h = raw.layers.length;
    const d = Math.max(...raw.layers.map((l) => l.length));
    const w = Math.max(...raw.layers.flatMap((l) => l.map((r) => r.length)));
    const cells = new Int32Array(w * h * d).fill(LEAVE);
    const loot = new Map<number, string>();
    const spawns: Template['spawns'] = [];
    const states = new Map<string, number>();
    for (const [ch, text] of Object.entries(raw.palette)) {
      const s = blocks.parseState(text);
      if (s < 0) throw new Error(`structure template "${id}": unknown block "${text}" for "${ch}"`);
      states.set(ch, s);
    }
    raw.layers.forEach((layer, y) =>
      layer.forEach((row, z) => {
        for (let x = 0; x < row.length; x++) {
          const ch = row[x]!;
          const i = (y * d + z) * w + x;
          if (ch === ' ') continue;
          if (ch === '.') cells[i] = blocks.airState;
          else if (raw.spawns?.[ch]) {
            cells[i] = blocks.airState;
            spawns.push({ x, y, z, creature: raw.spawns[ch]! });
          } else {
            const s = states.get(ch);
            if (s === undefined) throw new Error(`structure template "${id}": character "${ch}" is not in the palette`);
            cells[i] = s;
            if (raw.loot?.[ch]) loot.set(i, raw.loot[ch]!);
          }
        }
      }),
    );
    const foundation = raw.foundation ? blocks.parseState(raw.foundation) : -1;
    out.set(id, { id, w, h, d, cells, loot, spawns, sink: raw.sink ?? 0, foundation, processors: raw.processors ?? [] });
  }
  return out;
};

const boxesOverlap = (a: Placement, b: Placement, pad = 2): boolean => a.x0 - pad <= b.x1 && b.x0 - pad <= a.x1 && a.z0 - pad <= b.z1 && b.z0 - pad <= a.z1;

/**
 * Finds structure placements deterministically and writes their blocks into chunks.
 */
export class StructureLayer {
  readonly templates: Map<string, Template>;
  private readonly sets: StructureSet[];
  private readonly blocks: BlockRegistry;
  private readonly terrain: TerrainProbe;
  private readonly seed: number;
  private readonly cache = new Map<string, Placement | null>();
  /** Furthest any structure reaches from its start chunk, in chunks. */
  private readonly reach = 6;
  /** Village planner (installed by the village module). */
  planVillage: ((startX: number, startZ: number, rng: Random, set: StructureSet) => Placement | null) | null = null;

  constructor(cfg: StructuresConfig, blocks: BlockRegistry, terrain: TerrainProbe, seed: number) {
    this.templates = resolveTemplates(cfg, blocks);
    this.sets = [...cfg.sets].sort((a, b) => b.priority - a.priority);
    this.blocks = blocks;
    this.terrain = terrain;
    this.seed = seed;
  }

  setById(id: string): StructureSet | undefined {
    return this.sets.find((s) => s.id === id);
  }

  /** The creatures a piece places: world position, creature id and (villagers) profession. */
  pieceSpawns(piece: Piece): { x: number; y: number; z: number; kind: string; profession?: string }[] {
    return piece.template.spawns.map((sp) => {
      const [ox, oz] = rotateXZ(piece.template, sp.x, sp.z, piece.rot);
      const parts = sp.creature.split(':');
      return { x: piece.x + ox + 0.5, y: piece.y + sp.y, z: piece.z + oz + 0.5, kind: parts.slice(0, 2).join(':'), profession: parts[2] };
    });
  }

  get setIds(): string[] {
    return this.sets.map((s) => s.id);
  }

  /** The start chunk of a set's region, or null if this region has none. */
  private regionStart(set: StructureSet, rx: number, rz: number): { cx: number; cz: number; h: number } | null {
    const salt = hashString(set.id);
    const h = hash2(this.seed ^ salt, rx, rz);
    if (hashToFloat(mix32(h ^ 0x6a09e667)) >= set.chance) return null;
    const span = Math.max(1, set.spacing - set.separation);
    return { cx: rx * set.spacing + (h % span), cz: rz * set.spacing + ((h >>> 12) % span), h };
  }

  /** The placement started in this region (computed once, cached). */
  placementIn(set: StructureSet, rx: number, rz: number): Placement | null {
    const key = `${set.id}:${rx}:${rz}`;
    if (this.cache.has(key)) return this.cache.get(key)!;
    if (this.cache.size > 4096) this.cache.clear();
    const start = this.regionStart(set, rx, rz);
    let p = start ? this.plan(set, start.cx, start.cz, start.h) : null;
    // Higher-priority structures win: drop this one if it would overlap one of theirs.
    if (p) {
      for (const other of this.sets) {
        if (other.priority <= set.priority) continue;
        if (this.nearby(other, p).some((q) => boxesOverlap(p!, q))) {
          p = null;
          break;
        }
      }
    }
    this.cache.set(key, p);
    return p;
  }

  /** Placements of a set whose regions could reach this box. */
  private nearby(set: StructureSet, box: { x0: number; z0: number; x1: number; z1: number }): Placement[] {
    const out: Placement[] = [];
    const r0x = Math.floor((Math.floor(box.x0 / 16) - this.reach) / set.spacing);
    const r1x = Math.floor((Math.floor(box.x1 / 16) + this.reach) / set.spacing);
    const r0z = Math.floor((Math.floor(box.z0 / 16) - this.reach) / set.spacing);
    const r1z = Math.floor((Math.floor(box.z1 / 16) + this.reach) / set.spacing);
    for (let rz = r0z; rz <= r1z; rz++) for (let rx = r0x; rx <= r1x; rx++) {
      const p = this.placementIn(set, rx, rz);
      if (p) out.push(p);
    }
    return out;
  }

  private biomeOk(set: StructureSet, x: number, z: number): boolean {
    const b = this.terrain.biomeAt(x, z);
    return set.biomes.includes(b.category) || set.biomes.includes(b.id);
  }

  private plan(set: StructureSet, cx: number, cz: number, h: number): Placement | null {
    const rng = new Random(mix32(h ^ 0x3c6ef372));
    const x = cx * 16 + 8, z = cz * 16 + 8;
    if (!this.biomeOk(set, x, z)) return null;
    if (set.kind === 'village') return this.planVillage?.(x, z, rng, set) ?? null;
    // Pick a template by weight.
    const total = set.templates.reduce((n, t) => n + t.weight, 0);
    let roll = rng.float() * total;
    const choice = set.templates.find((t) => (roll -= t.weight) < 0) ?? set.templates[0]!;
    const t = this.templates.get(choice.id);
    if (!t) return null;
    const rot = rng.int(4);
    const { w, d } = rotatedSize(t, rot);
    const x0 = x - (w >> 1), z0 = z - (d >> 1);
    // Ground: sample the corners and centre; reject steep or flooded sites (unless buried).
    const ys = [[x0, z0], [x0 + w - 1, z0], [x0, z0 + d - 1], [x0 + w - 1, z0 + d - 1], [x, z]].map(([px, pz]) => this.terrain.surfaceYAt(px!, pz!));
    const minY = Math.min(...ys), maxY = Math.max(...ys);
    let baseY: number;
    if (set.fixedY) baseY = set.fixedY[0] + rng.int(Math.max(1, set.fixedY[1] - set.fixedY[0] + 1));
    else if (set.footing === 'centre') {
      const y = this.terrain.surfaceYAt(x, z);
      if (y <= this.terrain.seaLevel) return null;
      baseY = y + 1 - t.sink;
    } else if (set.buried) baseY = minY - t.h - 2 - rng.int(6);
    else {
      if (maxY - minY > (set.maxSlope ?? 3)) return null;
      if (minY <= this.terrain.seaLevel) return null;
      baseY = Math.round((minY + maxY) / 2) + 1 - t.sink;
    }
    return { set: set.id, id: t.id, x0, z0, x1: x0 + w - 1, z1: z0 + d - 1, y: baseY, pieces: [{ template: t, x: x0, y: baseY, z: z0, rot, seed: mix32(h ^ 0x510e527f) }], paths: [], cx: x, cz: z };
  }

  /**
   * The blocks a piece puts down, in world coordinates, after rotation and processors (ruin
   * decay, weathering, local materials). The same for every caller: generation and /structure.
   */
  *pieceCells(piece: Piece, category: string): Generator<{ x: number; y: number; z: number; state: number; loot: string | undefined; bottom: boolean }> {
    const b = this.blocks;
    const t = piece.template;
    const swaps = t.processors.filter((q): q is Extract<Processor, { type: 'biome' }> => q.type === 'biome' && q.category.includes(category)).map((q) => [b.parseState(q.from), b.parseState(q.to)] as const);
    for (let ty = 0; ty < t.h; ty++) {
      for (let tz = 0; tz < t.d; tz++) {
        for (let tx = 0; tx < t.w; tx++) {
          const ci = (ty * t.d + tz) * t.w + tx;
          let s = t.cells[ci]!;
          if (s === LEAVE) continue;
          const [ox, oz] = rotateXZ(t, tx, tz, piece.rot);
          const x = piece.x + ox, y = piece.y + ty, z = piece.z + oz;
          // Per-block randomness, the same whichever chunk asks.
          const r = hashToFloat(hash2(piece.seed, x * 31 + y, z * 17 - y));
          if (s !== b.airState) {
            let dropped = false;
            for (const q of t.processors) {
              if (q.type === 'integrity' && ty >= (q.from ?? 0) && r >= q.chance) dropped = true;
              if (q.type === 'swap' && b.blockIndex[s] === b.blockIndex[b.parseState(q.from)] && hashToFloat(mix32(piece.seed ^ (x * 73856093) ^ (y * 19349663) ^ (z * 83492791))) < q.chance) s = b.parseState(q.to);
            }
            // A decayed block is a gap (not whatever grew there before).
            if (dropped) {
              yield { x, y, z, state: b.airState, loot: undefined, bottom: ty === 0 };
              continue;
            }
            for (const [from, to] of swaps) if (b.blockIndex[s] === b.blockIndex[from]) s = to;
            s = rotateState(b, s, piece.rot);
          }
          yield { x, y, z, state: s, loot: t.loot.get(ci), bottom: ty === 0 };
        }
      }
    }
  }

  /** Every placement that reaches this chunk. */
  placementsFor(cx: number, cz: number): Placement[] {
    const box = { x0: cx * 16, z0: cz * 16, x1: cx * 16 + 15, z1: cz * 16 + 15 };
    const out: Placement[] = [];
    for (const set of this.sets) for (const p of this.nearby(set, box)) if (p.x0 <= box.x1 && p.x1 >= box.x0 && p.z0 <= box.z1 && p.z1 >= box.z0) out.push(p);
    return out;
  }

  /** The nearest placement of a structure set (or template id) to a point, searching outward. */
  locate(what: string, x: number, z: number, maxRegions = 12): Placement | null {
    let best: Placement | null = null;
    let bestD = Infinity;
    for (const set of this.sets) {
      const rcx = Math.floor(Math.floor(x / 16) / set.spacing), rcz = Math.floor(Math.floor(z / 16) / set.spacing);
      for (let r = 0; r <= maxRegions; r++) {
        for (let dz = -r; dz <= r; dz++) for (let dx = -r; dx <= r; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
          const p = this.placementIn(set, rcx + dx, rcz + dz);
          if (!p || (p.set !== what && p.id !== what)) continue;
          const dd = Math.hypot(p.cx - x, p.cz - z);
          if (dd < bestD) [best, bestD] = [p, dd];
        }
        if (best) break;
      }
    }
    return best;
  }

  /**
   * Writes the parts of these placements inside the chunk into its block buffer, and collects the
   * chests (with loot tables) and creatures to restore with it.
   */
  apply(
    buf: Uint16Array,
    cx: number,
    cz: number,
    minY: number,
    height: number,
    placements: readonly Placement[],
    biomeAt: (x: number, z: number) => BiomeDef,
    out: { blockEntities: Map<number, BlockEntityRecord>; entities: EntityRecord[] },
  ): void {
    const b = this.blocks;
    const baseX = cx * 16, baseZ = cz * 16;
    const index = (x: number, y: number, z: number): number => {
      const lx = x - baseX, lz = z - baseZ, row = y - minY;
      if (lx < 0 || lx > 15 || lz < 0 || lz > 15 || row < 1 || row >= height) return -1;
      return (row << 8) | (lz << 4) | lx;
    };
    for (const p of placements) {
      // Roads first, so buildings sit on top of them.
      for (let i = 0; i + 2 < p.paths.length; i += 3) {
        const x = p.paths[i]!, z = p.paths[i + 1]!, y = p.paths[i + 2]!;
        const gi = index(x, y, z);
        if (gi < 0) continue;
        const cur = buf[gi]!;
        if (b.fluid[cur] === 1) buf[gi] = b.stateOf('lw:alder_planks');
        else buf[gi] = b.stateOf(this.terrain.biomeAt(x, z).category === 'dry' ? 'lw:sandstone' : 'lw:gravel');
        // Clear plants, snow and any bank of earth off the road, so it can be walked (into doors too).
        for (let dy = 1; dy <= 3; dy++) {
          const ai = index(x, y + dy, z);
          if (ai >= 0 && b.fluid[buf[ai]!] !== 1) buf[ai] = b.airState;
        }
      }
      for (const piece of p.pieces) this.applyPiece(buf, piece, index, biomeAt, out, baseX, baseZ, minY);
    }
  }

  private applyPiece(
    buf: Uint16Array,
    piece: Piece,
    index: (x: number, y: number, z: number) => number,
    biomeAt: (x: number, z: number) => BiomeDef,
    out: { blockEntities: Map<number, BlockEntityRecord>; entities: EntityRecord[] },
    baseX: number,
    baseZ: number,
    minY: number,
  ): void {
    const b = this.blocks;
    const t = piece.template;
    const { w, d } = rotatedSize(t, piece.rot);
    // Quick reject: the piece does not touch this chunk.
    if (piece.x > baseX + 15 || piece.x + w - 1 < baseX || piece.z > baseZ + 15 || piece.z + d - 1 < baseZ) return;
    const category = biomeAt(piece.x + (w >> 1), piece.z + (d >> 1)).category;
    const written = new Set<number>();
    for (const c of this.pieceCells(piece, category)) {
      const gi = index(c.x, c.y, c.z);
      if (gi < 0) continue;
      buf[gi] = c.state;
      written.add(gi);
      if (c.loot) {
        const local = ((c.y - minY) << 8) | ((c.z - baseZ) << 4) | (c.x - baseX);
        out.blockEntities.set(local, { type: 'chest', version: 1, data: { slots: [], loot: c.loot, lootSeed: hash2(piece.seed, c.x, c.z) } });
      }
      // Foundations: fill down from the bottom layer to solid ground.
      if (c.bottom && t.foundation >= 0 && c.state !== b.airState) {
        for (let fy = c.y - 1; fy > c.y - 12; fy--) {
          const fi = index(c.x, fy, c.z);
          if (fi < 0) break;
          const cur = buf[fi]!;
          if (b.solid[cur] === 1 && b.fluid[cur] !== 1 && b.replaceable[cur] !== 1) break;
          buf[fi] = t.foundation;
        }
      }
    }
    // Clear trees and plants from the footprint (and a little above the roof), so nothing that
    // generated first grows through the walls. Cells the template sets were written above; this
    // only removes leftover leaves, logs and plants.
    for (let tz = 0; tz < t.d; tz++) for (let tx = 0; tx < t.w; tx++) {
      const [ox, oz] = rotateXZ(t, tx, tz, piece.rot);
      for (let dy = t.sink; dy < t.h + 6; dy++) {
        const gi = index(piece.x + ox, piece.y + dy, piece.z + oz);
        if (gi < 0 || written.has(gi)) continue;
        const cur = buf[gi]!;
        if (b.hasTag(cur, 'leaves') || b.hasTag(cur, 'log') || b.hasTag(cur, 'plant')) buf[gi] = b.airState;
      }
    }
    for (const sp of t.spawns) {
      const [ox, oz] = rotateXZ(t, sp.x, sp.z, piece.rot);
      const x = piece.x + ox + 0.5, y = piece.y + sp.y, z = piece.z + oz + 0.5;
      if (Math.floor(x) < baseX || Math.floor(x) > baseX + 15 || Math.floor(z) < baseZ || Math.floor(z) > baseZ + 15) continue;
      // "lw:villager:farmer" = the creature, then its profession.
      const parts = sp.creature.split(':');
      const kind = parts.slice(0, 2).join(':');
      const profession = parts[2];
      out.entities.push({ type: 'lw:creature', version: 1, x, y, z, data: { kind, yaw: 0, home: [Math.floor(x), y, Math.floor(z)], ...(profession ? { profession } : {}) } });
    }
  }
}
