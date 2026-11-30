/**
 * Signals: power that runs through copper wire from switches and sensors to lamps, doors and
 * machines.
 *
 * Model
 *  - Power is a level 0..15. Sources (levers, buttons, plates, signal torches, signal blocks,
 *    timers, sensors, detector rails) give 15 (sensors less) to every cell beside them.
 *  - Wire carries power, losing one level per cell. A network of connected wire takes its levels
 *    from the strongest inputs touching it and nothing else, so wire can never feed itself.
 *  - Solid blocks pass power on. A block is "strongly" powered by a part fixed to it (a lever on
 *    it, a torch under it, a plate on it, a relay pointing into it): that powers wire beside it.
 *    A block wire points into is only "weakly" powered: it works lamps and doors beside it, but
 *    not more wire (otherwise every wall would short its circuit back into itself).
 *  - Signal torches invert: lit unless the block they hang on is powered. Relays repeat a signal
 *    at full strength after 1-4 steps, only forward, and can be locked from the side. Comparators
 *    compare or subtract their side input from their rear input, and read how full a container
 *    behind them is. Latches flip their output on each new input pulse.
 *
 * Work is event-driven: a change marks the parts near it, each marked part is re-evaluated once,
 * and parts with a delay schedule their own change. Everything runs under a per-tick budget, so a
 * runaway circuit slows down instead of stalling the server, and signal torches that flicker too
 * fast burn out for a while.
 */
import type { BlockRegistry } from '../blocks/registry.ts';
import type { Chunk } from '../world/chunk.ts';
import type { World } from '../world/world.ts';

export interface SignalHooks {
  setBlock(x: number, y: number, z: number, state: number): void;
  sound(name: string, x: number, y: number, z: number): void;
  /** Something standing on this plate, or a cart on this detector rail. */
  occupied(x: number, y: number, z: number, kind: 'plate' | 'detector'): boolean;
  /** How full the container at this cell is (0..15), or -1 when there is none. */
  containerSignal(x: number, y: number, z: number): number;
  /** Daylight reaching this cell now, 0..15. */
  daylight(x: number, y: number, z: number): number;
  /** A powered explosive block. */
  prime(x: number, y: number, z: number): void;
  /** Power reaching a machine this system does not drive itself (pistons, dispensers, hoppers). */
  machine?(x: number, y: number, z: number, state: number, power: number): void;
}

type V = readonly [number, number, number];
const DIRS: readonly V[] = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
const VEC: Record<string, V> = { east: [1, 0, 0], west: [-1, 0, 0], up: [0, 1, 0], down: [0, -1, 0], south: [0, 0, 1], north: [0, 0, -1] };
const HORIZ: readonly [string, number, number][] = [['north', 0, -1], ['south', 0, 1], ['west', -1, 0], ['east', 1, 0]];
const OPPOSITE: Record<string, string> = { east: 'west', west: 'east', up: 'down', down: 'up', south: 'north', north: 'south' };
const same = (a: V, b: readonly number[]): boolean => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
const key = (x: number, y: number, z: number): string => `${x},${y},${z}`;

/** Ticks before each delayed part reacts (one relay step is two ticks). */
const TORCH_DELAY = 2;
const COMPARATOR_DELAY = 2;
const LAMP_OFF_DELAY = 4;
const STONE_BUTTON_TICKS = 20;
const WOOD_BUTTON_TICKS = 30;
const PLATE_CHECK_TICKS = 20;
const SENSOR_TICKS = 20;
/** Torches toggled more than this many times within the window burn out for a while. */
const BURNOUT_TOGGLES = 8;
const BURNOUT_WINDOW = 60;
const BURNOUT_TICKS = 160;
const MAX_NETWORK = 4096;
/** Boost rails pass power along up to this many rails from a powered one. */
const RAIL_REACH = 8;

/** Model types this system re-evaluates when something near them changes. */
const REACTIVE = new Set(['wire', 'signal_torch', 'relay', 'comparator', 'latch', 'lamp', 'door', 'trapdoor', 'rail_powered']);

export class SignalSystem {
  private readonly world: World;
  private readonly blocks: BlockRegistry;
  readonly hooks: SignalHooks;
  private readonly due = new Map<string, { x: number; y: number; z: number; at: number }>();
  private readonly dirty = new Map<string, V>();
  private readonly toggles = new Map<string, number[]>();
  private readonly burnedUntil = new Map<string, number>();
  /** Model types driven through hooks.machine (registered by the systems that own them). */
  readonly machineTypes = new Set<string>();
  private applying = false;
  private tickCount = 0;
  budget = 4000;
  /** Updates done last tick, and whether the budget ran out (for the circuit overlay / debug). */
  lastWork = 0;
  overBudget = false;

  constructor(world: World, blocks: BlockRegistry, hooks: SignalHooks) {
    this.world = world;
    this.blocks = blocks;
    this.hooks = hooks;
  }

  get pending(): number {
    return this.due.size + this.dirty.size;
  }

  /* ------------------------------------------- reading ------------------------------------------- */

  private st(x: number, y: number, z: number): number {
    return this.world.getState(x, y, z);
  }

  private type(s: number): string {
    return this.blocks.defOf(s).modelType;
  }

  private prop(s: number, name: string): string {
    return this.blocks.getProperty(s, name) ?? '';
  }

  private opaque(s: number): boolean {
    return this.blocks.opaque[s] === 1;
  }

  /** Power a block gives to the cell one step along d from it (not counting wire). */
  emits(s: number, d: V): number {
    const b = this.blocks;
    switch (this.type(s)) {
      case 'lever':
      case 'button':
      case 'plate':
        return this.prop(s, 'powered') === 'true' ? 15 : 0;
      case 'rail_powered':
        return b.hasTag(s, 'detector') && this.prop(s, 'powered') === 'true' ? 15 : 0;
      case 'signal_torch':
        return this.prop(s, 'lit') === 'true' && !same(VEC[this.prop(s, 'attach')]!, d) ? 15 : 0;
      case 'relay':
      case 'latch':
        return this.prop(s, 'powered') === 'true' && same(VEC[this.prop(s, 'facing')]!, d) ? 15 : 0;
      case 'comparator':
        return same(VEC[this.prop(s, 'facing')]!, d) ? Number(this.prop(s, 'output')) : 0;
      case 'timer':
        return this.prop(s, 'powered') === 'true' ? 15 : 0;
      case 'sensor':
        return Number(this.prop(s, 'power'));
      case 'observer':
        return this.prop(s, 'powered') === 'true' && same(VEC[OPPOSITE[this.prop(s, 'facing')]!]!, d) ? 15 : 0;
      default:
        return b.hasTag(s, 'signal_source') ? 15 : 0;
    }
  }

  /** Power a part strongly gives to the block one step along d from it (the one it is fixed to). */
  private strongInto(s: number, d: V): number {
    switch (this.type(s)) {
      case 'lever':
      case 'button':
        return this.prop(s, 'powered') === 'true' && same(VEC[this.prop(s, 'attach')]!, d) ? 15 : 0;
      case 'signal_torch':
        return this.prop(s, 'lit') === 'true' && same(VEC.up!, d) ? 15 : 0;
      case 'plate':
        return this.prop(s, 'powered') === 'true' && same(VEC.down!, d) ? 15 : 0;
      case 'rail_powered':
        return this.blocks.hasTag(s, 'detector') && this.prop(s, 'powered') === 'true' && same(VEC.down!, d) ? 15 : 0;
      case 'relay':
      case 'latch':
      case 'comparator':
      case 'observer':
        return this.emits(s, d);
      default:
        return 0;
    }
  }

  /** Strong power of a solid block: what the parts fixed to it give it. */
  strongPower(x: number, y: number, z: number): number {
    if (!this.opaque(this.st(x, y, z))) return 0;
    let p = 0;
    for (const d of DIRS) {
      const n = this.st(x + d[0], y + d[1], z + d[2]);
      p = Math.max(p, this.strongInto(n, [-d[0], -d[1], -d[2]]));
      if (p === 15) break;
    }
    return p;
  }

  /** Does the wire at w power the cell one step along d from it? */
  private wirePoints(ws: number, d: V): boolean {
    if (d[1] === -1) return true;
    if (d[1] === 1) return false;
    const sides = HORIZ.filter(([n]) => this.prop(ws, n) !== 'none');
    if (sides.length === 0) return true;
    const ns = sides.filter(([, dx]) => dx === 0).length;
    if (ns === sides.length) return d[0] === 0;
    if (ns === 0) return d[2] === 0;
    return sides.some(([, dx, dz]) => dx === d[0] && dz === d[2]);
  }

  /** Power of a solid block for the parts beside it: strong, or from wire pointing into it. */
  weakPower(x: number, y: number, z: number): number {
    if (!this.opaque(this.st(x, y, z))) return 0;
    let p = this.strongPower(x, y, z);
    for (const d of DIRS) {
      const n = this.st(x + d[0], y + d[1], z + d[2]);
      if (this.type(n) === 'wire' && this.wirePoints(n, [-d[0], -d[1], -d[2]])) p = Math.max(p, Number(this.prop(n, 'power')));
    }
    return p;
  }

  /** The strongest power reaching a cell from all six sides. */
  inputAt(x: number, y: number, z: number, wire = true): number {
    let p = 0;
    for (const d of DIRS) {
      const nx = x + d[0], ny = y + d[1], nz = z + d[2];
      const n = this.st(nx, ny, nz);
      const back: V = [-d[0], -d[1], -d[2]];
      p = Math.max(p, this.emits(n, back));
      if (this.type(n) === 'wire') {
        if (wire && this.wirePoints(n, back)) p = Math.max(p, Number(this.prop(n, 'power')));
      } else if (this.opaque(n)) p = Math.max(p, wire ? this.weakPower(nx, ny, nz) : this.strongPower(nx, ny, nz));
      if (p === 15) break;
    }
    return p;
  }

  /** Power arriving at a directional part from the cell behind it (relays, latches, comparators). */
  private rearInput(x: number, y: number, z: number, facing: string): number {
    const f = VEC[facing]!;
    const bx = x - f[0], by = y - f[1], bz = z - f[2];
    const b = this.st(bx, by, bz);
    let p = this.emits(b, f);
    if (this.type(b) === 'wire') p = Math.max(p, Number(this.prop(b, 'power')));
    else if (this.opaque(b)) p = Math.max(p, this.weakPower(bx, by, bz));
    return p;
  }

  /** Side input of a relay or comparator: only from wire, relays, comparators and signal blocks. */
  private sideInput(x: number, y: number, z: number, facing: string, onlyDiodes: boolean): number {
    const f = VEC[facing]!;
    let p = 0;
    for (const side of [[f[2], 0, -f[0]], [-f[2], 0, f[0]]] as const) {
      const n = this.st(x + side[0], y, z + side[2]);
      const t = this.type(n);
      const toward: V = [-side[0], 0, -side[2]];
      if (t === 'relay' || t === 'comparator') p = Math.max(p, this.emits(n, toward));
      else if (!onlyDiodes && t === 'wire') p = Math.max(p, Number(this.prop(n, 'power')));
      else if (!onlyDiodes && this.blocks.hasTag(n, 'signal_source')) p = 15;
    }
    return p;
  }

  /* ------------------------------------------- marking ------------------------------------------- */

  private mark(x: number, y: number, z: number): void {
    if (!this.world.inYRange(y)) return;
    const s = this.st(x, y, z);
    const t = this.type(s);
    if (!REACTIVE.has(t) && !this.machineTypes.has(t) && !this.blocks.hasTag(s, 'explosive')) return;
    if (this.applying && t === 'wire') return;
    this.dirty.set(key(x, y, z), [x, y, z]);
  }

  /** Marks the cells beside a change, and those beside any solid block next to it (power passes through blocks). */
  onBlockChange(x: number, y: number, z: number, oldState: number, newState: number): void {
    // Observers looking at this cell give a pulse.
    for (const d of DIRS) {
      const o = this.st(x + d[0], y + d[1], z + d[2]);
      if (this.type(o) === 'observer' && same(VEC[this.prop(o, 'facing')]!, [-d[0], -d[1], -d[2]])) this.schedule(x + d[0], y + d[1], z + d[2], 2);
    }
    this.mark(x, y, z);
    for (const d of DIRS) {
      const nx = x + d[0], ny = y + d[1], nz = z + d[2];
      this.mark(nx, ny, nz);
      if (this.opaque(this.st(nx, ny, nz))) for (const e of DIRS) this.mark(nx + e[0], ny + e[1], nz + e[2]);
    }
    // Wire one step up or down a block edge is connected too.
    if (this.type(newState) === 'wire' || this.type(oldState) === 'wire') {
      for (const [, dx, dz] of HORIZ) {
        this.mark(x + dx, y + 1, z + dz);
        this.mark(x + dx, y - 1, z + dz);
      }
    }
    // Clocks and sensors start ticking when placed.
    const t = this.type(newState);
    if ((t === 'timer' || t === 'sensor') && this.type(oldState) !== t) this.schedule(x, y, z, t === 'timer' ? 2 : 1);
  }

  /** A container's contents changed: comparators reading it (directly or through a block) look again. */
  containerChanged(x: number, y: number, z: number): void {
    for (const d of DIRS) {
      this.mark(x + d[0], y + d[1], z + d[2]);
      for (const e of DIRS) this.mark(x + d[0] + e[0], y + d[1] + e[1], z + d[2] + e[2]);
    }
  }

  private schedule(x: number, y: number, z: number, delay: number): void {
    const k = key(x, y, z);
    const at = this.tickCount + Math.max(1, delay);
    const cur = this.due.get(k);
    if (!cur || cur.at > at) this.due.set(k, { x, y, z, at });
  }

  /** Restarts clocks, sensors and pressed parts in a chunk that just became active. */
  chunkReady(chunk: Chunk): void {
    const b = this.blocks;
    const wanted = (s: number): boolean => {
      const t = this.type(s);
      if (t === 'timer' || t === 'sensor') return true;
      if ((t === 'button' || t === 'plate') && this.prop(s, 'powered') === 'true') return true;
      return t === 'rail_powered' && b.hasTag(s, 'detector') && this.prop(s, 'powered') === 'true';
    };
    for (let sy = 0; sy < chunk.sections.length; sy++) {
      const sec = chunk.sections[sy]!;
      if (!sec.blocks.palette.some(wanted)) continue;
      for (let i = 0; i < 4096; i++) {
        const s = sec.blocks.get(i);
        if (!wanted(s)) continue;
        // Section index order: x fastest, then z, then y (see chunk.ts sectionIndex).
        const lx = i & 15, lz = (i >> 4) & 15, ly = i >> 8;
        this.schedule(chunk.cx * 16 + lx, chunk.minY + sy * 16 + ly, chunk.cz * 16 + lz, 1 + (i % 20));
      }
    }
  }

  /* ------------------------------------------- players ------------------------------------------- */

  /** Right click on a signal part. Returns false if this block has no signal use. */
  use(x: number, y: number, z: number): boolean {
    const b = this.blocks;
    const s = this.st(x, y, z);
    const set = (v: number): void => this.hooks.setBlock(x, y, z, v);
    switch (this.type(s)) {
      case 'lever': {
        const on = this.prop(s, 'powered') !== 'true';
        set(b.withProperty(s, 'powered', String(on)));
        this.hooks.sound('click', x + 0.5, y + 0.5, z + 0.5);
        return true;
      }
      case 'button':
        if (this.prop(s, 'powered') === 'true') return true;
        set(b.withProperty(s, 'powered', 'true'));
        this.hooks.sound('click', x + 0.5, y + 0.5, z + 0.5);
        this.schedule(x, y, z, b.hasTag(s, 'wooden') ? WOOD_BUTTON_TICKS : STONE_BUTTON_TICKS);
        return true;
      case 'relay': {
        const next = String((Number(this.prop(s, 'delay')) % 4) + 1);
        set(b.withProperty(s, 'delay', next));
        this.hooks.sound('click', x + 0.5, y + 0.2, z + 0.5);
        return true;
      }
      case 'comparator':
        set(b.withProperty(s, 'mode', this.prop(s, 'mode') === 'compare' ? 'subtract' : 'compare'));
        this.hooks.sound('click', x + 0.5, y + 0.2, z + 0.5);
        return true;
      case 'timer':
        set(b.withProperty(s, 'period', String((Number(this.prop(s, 'period')) % 8) + 1)));
        this.hooks.sound('click', x + 0.5, y + 0.2, z + 0.5);
        return true;
      case 'sensor':
        set(b.withProperty(s, 'inverted', String(this.prop(s, 'inverted') !== 'true')));
        this.schedule(x, y, z, 1);
        return true;
      default:
        return false;
    }
  }

  /** Something stood on this cell (a body on a plate, a cart on a detector rail). */
  stepOn(x: number, y: number, z: number): void {
    const s = this.st(x, y, z);
    const t = this.type(s);
    const detector = t === 'rail_powered' && this.blocks.hasTag(s, 'detector');
    if (t !== 'plate' && !detector) return;
    if (this.prop(s, 'powered') !== 'true') {
      this.hooks.setBlock(x, y, z, this.blocks.withProperty(s, 'powered', 'true'));
      if (t === 'plate') this.hooks.sound('click', x + 0.5, y, z + 0.5);
    }
    this.schedule(x, y, z, PLATE_CHECK_TICKS);
  }

  /* ------------------------------------------- ticking ------------------------------------------- */

  tick(): void {
    this.tickCount++;
    let work = 0;
    this.overBudget = false;
    for (const [k, d] of [...this.due]) {
      if (d.at > this.tickCount) continue;
      if (work >= this.budget) {
        this.overBudget = true;
        break;
      }
      this.due.delete(k);
      work++;
      if (this.world.isLoaded(d.x, d.z)) this.fire(d.x, d.y, d.z);
    }
    const solved = new Set<string>();
    while (this.dirty.size > 0 && work < this.budget) {
      const [k, p] = this.dirty.entries().next().value as [string, V];
      this.dirty.delete(k);
      if (solved.has(k) || !this.world.isLoaded(p[0], p[2])) continue;
      work += this.evaluate(p[0], p[1], p[2], solved);
    }
    if (this.dirty.size > 0) this.overBudget = true;
    this.lastWork = work;
  }

  /** Re-checks one marked part; returns the work it took. */
  private evaluate(x: number, y: number, z: number, solved: Set<string>): number {
    const b = this.blocks;
    const s = this.st(x, y, z);
    const t = this.type(s);
    switch (t) {
      case 'wire':
        return this.solveNetwork(x, y, z, solved);
      case 'signal_torch': {
        if (this.torchWants(x, y, z, s) !== (this.prop(s, 'lit') === 'true')) this.schedule(x, y, z, TORCH_DELAY);
        return 1;
      }
      case 'relay': {
        const facing = this.prop(s, 'facing');
        const locked = this.sideInput(x, y, z, facing, true) > 0;
        if (locked !== (this.prop(s, 'locked') === 'true')) {
          this.hooks.setBlock(x, y, z, b.withProperty(s, 'locked', String(locked)));
          return 1;
        }
        if (locked) return 1;
        if (this.rearInput(x, y, z, facing) > 0 !== (this.prop(s, 'powered') === 'true')) this.schedule(x, y, z, Number(this.prop(s, 'delay')) * 2);
        return 1;
      }
      case 'comparator':
        if (this.comparatorOutput(x, y, z, s) !== Number(this.prop(s, 'output'))) this.schedule(x, y, z, COMPARATOR_DELAY);
        return 1;
      case 'latch':
        if (this.rearInput(x, y, z, this.prop(s, 'facing')) > 0 !== (this.prop(s, 'input') === 'true')) this.schedule(x, y, z, 2);
        return 1;
      case 'lamp': {
        const want = this.inputAt(x, y, z) > 0;
        const lit = this.prop(s, 'lit') === 'true';
        if (want && !lit) this.hooks.setBlock(x, y, z, b.withProperty(s, 'lit', 'true'));
        else if (!want && lit) this.schedule(x, y, z, LAMP_OFF_DELAY);
        return 1;
      }
      case 'door':
      case 'trapdoor':
        this.openings(x, y, z, s);
        return 1;
      case 'rail_powered': {
        if (b.hasTag(s, 'detector')) return 1;
        const want = this.railPowered(x, y, z, s);
        if (want !== (this.prop(s, 'powered') === 'true')) this.hooks.setBlock(x, y, z, b.withProperty(s, 'powered', String(want)));
        return 1;
      }
      default:
        if (b.hasTag(s, 'explosive')) {
          if (this.inputAt(x, y, z) > 0) this.hooks.prime(x, y, z);
        } else if (this.machineTypes.has(t)) this.hooks.machine?.(x, y, z, s, this.inputAt(x, y, z));
        return 1;
    }
  }

  /** A scheduled moment for a delayed part, a released button or plate, a clock or a sensor. */
  private fire(x: number, y: number, z: number): void {
    const b = this.blocks;
    const s = this.st(x, y, z);
    const set = (v: number): void => {
      if (v !== s) this.hooks.setBlock(x, y, z, v);
    };
    switch (this.type(s)) {
      case 'signal_torch': {
        const want = this.torchWants(x, y, z, s);
        if (want === (this.prop(s, 'lit') === 'true')) return;
        const k = key(x, y, z);
        const times = (this.toggles.get(k) ?? []).filter((t) => t > this.tickCount - BURNOUT_WINDOW);
        times.push(this.tickCount);
        this.toggles.set(k, times);
        if (times.length > BURNOUT_TOGGLES) {
          // Flickering too fast: it burns out and stays dark for a while.
          this.burnedUntil.set(k, this.tickCount + BURNOUT_TICKS);
          this.toggles.delete(k);
          set(b.withProperty(s, 'lit', 'false'));
          this.hooks.sound('click', x + 0.5, y + 0.5, z + 0.5);
          this.schedule(x, y, z, BURNOUT_TICKS + 1);
          return;
        }
        set(b.withProperty(s, 'lit', String(want)));
        return;
      }
      case 'relay': {
        if (this.prop(s, 'locked') === 'true') return;
        set(b.withProperty(s, 'powered', String(this.rearInput(x, y, z, this.prop(s, 'facing')) > 0)));
        return;
      }
      case 'comparator':
        set(b.withProperty(s, 'output', String(this.comparatorOutput(x, y, z, s))));
        return;
      case 'latch': {
        const inp = this.rearInput(x, y, z, this.prop(s, 'facing')) > 0;
        const was = this.prop(s, 'input') === 'true';
        if (inp && !was) set(b.withProps(s, { input: 'true', powered: String(this.prop(s, 'powered') !== 'true') }));
        else if (!inp && was) set(b.withProperty(s, 'input', 'false'));
        return;
      }
      case 'lamp':
        if (this.inputAt(x, y, z) === 0) set(b.withProperty(s, 'lit', 'false'));
        return;
      case 'button':
        if (this.prop(s, 'powered') === 'true') {
          set(b.withProperty(s, 'powered', 'false'));
          this.hooks.sound('click', x + 0.5, y + 0.5, z + 0.5);
        }
        return;
      case 'plate':
      case 'rail_powered': {
        if (this.prop(s, 'powered') !== 'true') return;
        const kind = this.type(s) === 'plate' ? 'plate' : 'detector';
        if (kind === 'detector' && !b.hasTag(s, 'detector')) return;
        if (this.hooks.occupied(x, y, z, kind)) this.schedule(x, y, z, PLATE_CHECK_TICKS);
        else {
          set(b.withProperty(s, 'powered', 'false'));
          if (kind === 'plate') this.hooks.sound('click', x + 0.5, y, z + 0.5);
        }
        return;
      }
      case 'timer': {
        const period = Number(this.prop(s, 'period')) * 10;
        if (this.prop(s, 'powered') === 'true') {
          set(b.withProperty(s, 'powered', 'false'));
          this.schedule(x, y, z, period - 2);
        } else {
          // A powered timer is paused (switches, plates, relays or powered blocks; not wire, which it feeds).
          if (this.inputAt(x, y, z, false) === 0) set(b.withProperty(s, 'powered', 'true'));
          this.schedule(x, y, z, this.prop(s, 'powered') === 'true' ? period : 2);
        }
        return;
      }
      case 'observer':
        // A two-tick pulse.
        if (this.prop(s, 'powered') === 'true') set(b.withProperty(s, 'powered', 'false'));
        else {
          set(b.withProperty(s, 'powered', 'true'));
          this.schedule(x, y, z, 2);
        }
        return;
      case 'sensor': {
        const light = this.hooks.daylight(x, y, z);
        const power = this.prop(s, 'inverted') === 'true' ? 15 - light : light;
        set(b.withProperty(s, 'power', String(Math.max(0, Math.min(15, power)))));
        this.schedule(x, y, z, SENSOR_TICKS);
        return;
      }
      default:
        return;
    }
  }

  private torchWants(x: number, y: number, z: number, s: number): boolean {
    if ((this.burnedUntil.get(key(x, y, z)) ?? 0) > this.tickCount) return false;
    const a = VEC[this.prop(s, 'attach')]!;
    return this.weakPower(x + a[0], y + a[1], z + a[2]) === 0;
  }

  private comparatorOutput(x: number, y: number, z: number, s: number): number {
    const facing = this.prop(s, 'facing');
    const f = VEC[facing]!;
    const bx = x - f[0], bz = z - f[2];
    // A container behind (or behind a solid block behind) is read by how full it is.
    let rear = this.hooks.containerSignal(bx, y, bz);
    if (rear < 0 && this.opaque(this.st(bx, y, bz))) {
      const beyond = this.hooks.containerSignal(bx - f[0], y, bz - f[2]);
      if (beyond >= 0) rear = Math.max(beyond, this.rearInput(x, y, z, facing));
    }
    if (rear < 0) rear = this.rearInput(x, y, z, facing);
    const side = this.sideInput(x, y, z, facing, false);
    return this.prop(s, 'mode') === 'subtract' ? Math.max(0, rear - side) : rear >= side ? rear : 0;
  }

  /** Powered doors and trapdoors open; unpowered ones close (both halves of a door act together). */
  private openings(x: number, y: number, z: number, s: number): void {
    const b = this.blocks;
    const door = this.type(s) === 'door';
    const otherY = door ? (this.prop(s, 'half') === 'upper' ? y - 1 : y + 1) : y;
    const other = door ? this.st(x, otherY, z) : s;
    const pair = door && b.blockIndex[other] === b.blockIndex[s];
    const powered = this.inputAt(x, y, z) > 0 || (pair && this.inputAt(x, otherY, z) > 0);
    if (powered === (this.prop(s, 'powered') === 'true')) return;
    const props = { powered: String(powered), open: String(powered) };
    const opened = this.prop(s, 'open') !== String(powered);
    this.hooks.setBlock(x, y, z, b.withProps(s, props));
    if (pair) this.hooks.setBlock(x, otherY, z, b.withProps(other, props));
    if (opened) this.hooks.sound(`${door ? 'door' : 'trapdoor'}_${powered ? 'open' : 'close'}`, x + 0.5, y + 0.5, z + 0.5);
  }

  /** A boost or trip rail is on when powered directly or through a line of its kind from one that is. */
  private railPowered(x: number, y: number, z: number, s: number): boolean {
    if (this.inputAt(x, y, z) > 0) return true;
    const b = this.blocks;
    const shape = this.prop(s, 'shape');
    const along: V = shape === 'east_west' || shape === 'ascending_east' || shape === 'ascending_west' ? [1, 0, 0] : [0, 0, 1];
    for (const sign of [1, -1]) {
      let cx = x, cy = y, cz = z;
      for (let i = 0; i < RAIL_REACH; i++) {
        cx += along[0] * sign;
        cz += along[2] * sign;
        let n = this.st(cx, cy, cz);
        if (b.blockIndex[n] !== b.blockIndex[s]) {
          // Slopes: the next rail may be one up or one down.
          if (b.blockIndex[this.st(cx, cy + 1, cz)] === b.blockIndex[s]) cy++;
          else if (b.blockIndex[this.st(cx, cy - 1, cz)] === b.blockIndex[s]) cy--;
          else break;
          n = this.st(cx, cy, cz);
        }
        if (this.inputAt(cx, cy, cz) > 0) return true;
      }
    }
    return false;
  }

  /* -------------------------------------------- wire -------------------------------------------- */

  /** Connected wire cells of this one: beside it, and one up or down over block edges. */
  private wireNeighbours(x: number, y: number, z: number, out: V[]): void {
    out.length = 0;
    const aboveOpen = !this.opaque(this.st(x, y + 1, z));
    for (const [, dx, dz] of HORIZ) {
      const nx = x + dx, nz = z + dz;
      const side = this.st(nx, y, nz);
      if (this.type(side) === 'wire') out.push([nx, y, nz]);
      else {
        if (aboveOpen && this.type(this.st(nx, y + 1, nz)) === 'wire') out.push([nx, y + 1, nz]);
        if (!this.opaque(side) && this.type(this.st(nx, y - 1, nz)) === 'wire') out.push([nx, y - 1, nz]);
      }
    }
  }

  /**
   * Gives every cell of the network around (x, y, z) its level: the strongest input touching it,
   * less one per cell of wire between. Inputs never include wire, so this has a single answer.
   */
  private solveNetwork(x: number, y: number, z: number, solved: Set<string>): number {
    const b = this.blocks;
    const cells: V[] = [];
    const index = new Map<string, number>();
    const add = (c: V): void => {
      const k = key(c[0], c[1], c[2]);
      if (index.has(k) || cells.length >= MAX_NETWORK) return;
      index.set(k, cells.length);
      cells.push(c);
    };
    add([x, y, z]);
    const nb: V[] = [];
    const links: number[][] = [];
    for (let i = 0; i < cells.length; i++) {
      const c = cells[i]!;
      this.wireNeighbours(c[0], c[1], c[2], nb);
      for (const n of nb) add(n);
      links.push(nb.map((n) => index.get(key(n[0], n[1], n[2]))!).filter((j) => j !== undefined));
    }
    // External inputs.
    const level = new Int8Array(cells.length);
    const buckets: number[][] = Array.from({ length: 16 }, () => []);
    for (let i = 0; i < cells.length; i++) {
      const [cx, cy, cz] = cells[i]!;
      let p = 0;
      for (const d of DIRS) {
        const nx = cx + d[0], ny = cy + d[1], nz = cz + d[2];
        const n = this.st(nx, ny, nz);
        if (this.type(n) === 'wire') continue;
        p = Math.max(p, this.emits(n, [-d[0], -d[1], -d[2]]));
        if (this.opaque(n)) p = Math.max(p, this.strongPower(nx, ny, nz));
        if (p === 15) break;
      }
      level[i] = p;
      if (p > 0) buckets[p]!.push(i);
    }
    // Spread, strongest first: each step loses one level.
    for (let l = 15; l >= 2; l--) {
      for (const i of buckets[l]!) {
        if (level[i] !== l) continue;
        // Links were recorded against each cell's own neighbour list; re-link both ways.
        for (const j of links[i]!) {
          if (level[j]! < l - 1) {
            level[j] = l - 1;
            buckets[l - 1]!.push(j);
          }
        }
      }
    }
    // Apply. Changes here mark the parts around the network, but not the network itself.
    this.applying = true;
    try {
      for (let i = 0; i < cells.length; i++) {
        const [cx, cy, cz] = cells[i]!;
        const k = key(cx, cy, cz);
        solved.add(k);
        this.dirty.delete(k);
        const s = this.st(cx, cy, cz);
        if (Number(this.prop(s, 'power')) !== level[i]) this.hooks.setBlock(cx, cy, cz, b.withProperty(s, 'power', String(level[i])));
      }
    } finally {
      this.applying = false;
    }
    return cells.length;
  }
}
