/**
 * Building tools for operators: a selection between two corners, filling and replacing, copy and
 * paste, and undo. Anything run through `change` can be undone, whoever wrote it: the server calls
 * `touch` before each block it sets, and what was there (with chest contents and sign texts) is kept.
 */
import type { BlockRegistry } from '../blocks/registry.ts';
import { rotateState, type RawTemplate } from '../gen/structures.ts';
import type { BlockEntityRecord } from '../world/chunk.ts';

export interface Cell {
  x: number;
  y: number;
  z: number;
  state: number;
  /** Contents, for chests, signs and machines. */
  data: BlockEntityRecord | null;
}

export interface Corner {
  x: number;
  y: number;
  z: number;
}

interface Change {
  dim: string;
  cells: Cell[];
}

export interface Box {
  x0: number;
  y0: number;
  z0: number;
  x1: number;
  y1: number;
  z1: number;
}

/** Steps kept per player, and blocks over all of a player's steps together. */
const MAX_STEPS = 30;
const MAX_CELLS = 400_000;

export const boxOf = (a: Corner, b: Corner): Box => ({ x0: Math.min(a.x, b.x), y0: Math.min(a.y, b.y), z0: Math.min(a.z, b.z), x1: Math.max(a.x, b.x), y1: Math.max(a.y, b.y), z1: Math.max(a.z, b.z) });
export const volumeOf = (b: Box): number => (b.x1 - b.x0 + 1) * (b.y1 - b.y0 + 1) * (b.z1 - b.z0 + 1);

export class EditSession {
  dim = '';
  a: Corner | null = null;
  b: Corner | null = null;
  /** Copied blocks, relative to where the player stood. */
  clipboard: Cell[] | null = null;
  readonly undo: Change[] = [];
  readonly redo: Change[] = [];

  /** The selected box in this dimension, once both corners are set. */
  box(dim: string): Box | null {
    return this.a && this.b && this.dim === dim ? boxOf(this.a, this.b) : null;
  }

  /** Keeps a finished change; doing something new forgets what was undone. */
  push(change: Change): void {
    if (change.cells.length === 0) return;
    this.redo.length = 0;
    this.undo.push(change);
    let cells = this.undo.reduce((n, c) => n + c.cells.length, 0);
    while (this.undo.length > MAX_STEPS || (cells > MAX_CELLS && this.undo.length > 1)) cells -= this.undo.shift()!.cells.length;
  }
}

/** What the editor needs from the world of the current dimension. */
export interface EditWorld {
  dim: string;
  read(x: number, y: number, z: number): Cell;
  write(cell: Cell): void;
}

export class WorldEditor {
  private readonly sessions = new Map<string, EditSession>();
  private recording: Map<string, Cell> | null = null;

  session(playerId: string): EditSession {
    let s = this.sessions.get(playerId);
    if (!s) this.sessions.set(playerId, (s = new EditSession()));
    return s;
  }

  forget(playerId: string): void {
    this.sessions.delete(playerId);
  }

  get active(): boolean {
    return this.recording !== null;
  }

  /** Called before a block is set. The first look at each block is what undo brings back. */
  touch(world: EditWorld, x: number, y: number, z: number): void {
    const key = `${x},${y},${z}`;
    if (this.recording && !this.recording.has(key)) this.recording.set(key, world.read(x, y, z));
  }

  /** Runs an edit, keeping what it replaces. Returns how many blocks it touched. */
  change(session: EditSession, world: EditWorld, edit: () => void): number {
    const cells = this.record(edit);
    session.push({ dim: world.dim, cells });
    return cells.length;
  }

  private record(edit: () => void): Cell[] {
    const before = new Map<string, Cell>();
    this.recording = before;
    try {
      edit();
    } finally {
      this.recording = null;
    }
    return [...before.values()];
  }

  /** Undoes (or redoes) the last step; null when there is none, or it was made in another dimension. */
  step(session: EditSession, world: EditWorld, which: 'undo' | 'redo'): number | null {
    const from = session[which];
    const last = from[from.length - 1];
    if (!last || last.dim !== world.dim) return null;
    from.pop();
    const reverse = this.record(() => {
      for (const c of last.cells) world.write(c);
      // Doors and beds take their other half with them; put back what that removed.
      for (const c of last.cells) if (world.read(c.x, c.y, c.z).state !== c.state) world.write(c);
    });
    session[which === 'undo' ? 'redo' : 'undo'].push({ dim: world.dim, cells: reverse });
    return last.cells.length;
  }
}

/** Turns copied blocks a quarter turn clockwise around where the player stood. */
export const turnCells = (blocks: BlockRegistry, cells: readonly Cell[]): Cell[] => cells.map((c) => ({ ...c, x: -c.z, z: c.x, state: rotateState(blocks, c.state, 1) }));

/** A selection as a structure template (see data/structures.json for the format). Air is kept as air. */
export const templateOf = (blocks: BlockRegistry, box: Box, stateAt: (x: number, y: number, z: number) => number): RawTemplate => {
  const palette: Record<string, string> = {};
  const letters = new Map<number, string>();
  let code = 0x21;
  const letter = (state: number): string => {
    if (state === blocks.airState) return '.';
    let ch = letters.get(state);
    if (!ch) {
      // "." and " " mean air and "leave alone".
      if (code === 0x2e) code++;
      if (code === 0x7f) code = 0x100;
      ch = String.fromCharCode(code++);
      letters.set(state, ch);
      palette[ch] = blocks.stateToString(state);
    }
    return ch;
  };
  const layers: string[][] = [];
  for (let y = box.y0; y <= box.y1; y++) {
    const rows: string[] = [];
    for (let z = box.z0; z <= box.z1; z++) {
      let row = '';
      for (let x = box.x0; x <= box.x1; x++) row += letter(stateAt(x, y, z));
      rows.push(row);
    }
    layers.push(rows);
  }
  return { layers, palette };
};
