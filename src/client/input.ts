/**
 * Action-based input layer.
 *
 * Gameplay asks about actions ("jump", "attack"), never about keys or buttons. Devices (keyboard,
 * mouse, and later controller/touch) feed the same action state, so adding a device or rebinding
 * a key never touches gameplay code.
 */

export const ACTIONS = [
  'move_forward',
  'move_back',
  'move_left',
  'move_right',
  'jump',
  'crouch',
  'sprint',
  'attack',
  'use',
  'pick_block',
  'drop',
  'swap_hands',
  'inventory',
  'map',
  'pause',
  'debug_overlay',
  'circuit_overlay',
  'profiler',
  'command',
  'toggle_hud',
  'camera',
  'smooth_camera',
  'hotbar_prev',
  'hotbar_next',
  'hotbar_1',
  'hotbar_2',
  'hotbar_3',
  'hotbar_4',
  'hotbar_5',
  'hotbar_6',
  'hotbar_7',
  'hotbar_8',
  'hotbar_9',
] as const;
export type Action = (typeof ACTIONS)[number];

/** The input code an on-screen touch button uses for an action (never rebindable). */
export const touchCode = (action: Action): string => `Touch_${action}`;

/** A binding is a KeyboardEvent.code, "Mouse0".."Mouse4", or "Pad0".."Pad15" on a controller. */
export type Bindings = Record<Action, string[]>;

export const DEFAULT_BINDINGS: Bindings = {
  move_forward: ['KeyW', 'ArrowUp'],
  move_back: ['KeyS', 'ArrowDown'],
  move_left: ['KeyA', 'ArrowLeft'],
  move_right: ['KeyD', 'ArrowRight'],
  jump: ['Space', 'Pad0'],
  crouch: ['ShiftLeft', 'Pad1'],
  sprint: ['ControlLeft', 'Pad10'],
  attack: ['Mouse0', 'Pad7'],
  use: ['Mouse2', 'Pad6'],
  pick_block: ['Mouse1', 'Pad2'],
  drop: ['KeyQ', 'Pad13'],
  swap_hands: ['KeyF'],
  inventory: ['KeyE', 'Pad3'],
  map: ['KeyM', 'Pad8'],
  pause: ['Escape', 'Pad9'],
  debug_overlay: ['F3'],
  circuit_overlay: ['F6'],
  profiler: ['F4'],
  command: ['Slash', 'KeyT'],
  toggle_hud: ['F1'],
  camera: ['F5', 'KeyV', 'Pad12'],
  smooth_camera: ['F8'],
  hotbar_prev: ['Pad4'],
  hotbar_next: ['Pad5'],
  hotbar_1: ['Digit1'],
  hotbar_2: ['Digit2'],
  hotbar_3: ['Digit3'],
  hotbar_4: ['Digit4'],
  hotbar_5: ['Digit5'],
  hotbar_6: ['Digit6'],
  hotbar_7: ['Digit7'],
  hotbar_8: ['Digit8'],
  hotbar_9: ['Digit9'],
};

export const isPad = (code: string): boolean => code.startsWith('Pad');

/** The bindings of an action after giving it a new one: it replaces those of the same device only. */
export const rebound = (codes: readonly string[], code: string): string[] => [...codes.filter((c) => isPad(c) !== isPad(code)), code];

/** Actions that may share a binding without it being a conflict (none by default). */
const isAction = (v: unknown): v is Action => typeof v === 'string' && (ACTIONS as readonly string[]).includes(v);

/** Merges stored bindings over the defaults, dropping anything malformed. `version` is that of the settings they were stored with; what later versions added is filled in. */
export const sanitizeBindings = (stored: unknown, version = 3): Bindings => {
  const out = structuredClone(DEFAULT_BINDINGS);
  if (typeof stored !== 'object' || stored === null) return out;
  for (const [action, codes] of Object.entries(stored as Record<string, unknown>)) {
    if (!isAction(action) || !Array.isArray(codes)) continue;
    const clean = codes.filter((c): c is string => typeof c === 'string' && /^[A-Za-z0-9]{1,24}$/.test(c)).slice(0, 4);
    out[action] = version === 1 ? [...clean, ...DEFAULT_BINDINGS[action].filter(isPad)] : clean;
  }
  // Version 3 added F5 for the camera.
  if (version < 3 && !Object.values(out).some((codes) => codes.includes('F5'))) out.camera = ['F5', ...out.camera].slice(0, 4);
  return out;
};

/** Pairs of actions bound to the same input, for the duplicate-binding warning in settings. */
export const findConflicts = (bindings: Bindings): { code: string; actions: Action[] }[] => {
  const byCode = new Map<string, Action[]>();
  for (const action of ACTIONS) for (const code of bindings[action]) byCode.set(code, [...(byCode.get(code) ?? []), action]);
  return [...byCode.entries()].filter(([, a]) => a.length > 1).map(([code, actions]) => ({ code, actions }));
};

export interface InputOptions {
  /** When true, crouch and sprint latch on press instead of needing to be held. */
  toggleCrouch: boolean;
  toggleSprint: boolean;
  /** Same for digging and attacking. */
  toggleAttack: boolean;
  /** Milliseconds a press stays "fresh" so slightly early presses still register. */
  bufferMs: number;
  /** Two presses of the same action within this many milliseconds count as a double tap. */
  doubleTapMs: number;
}

export class Input {
  private bindings: Bindings;
  private byCode = new Map<string, Action[]>();
  private readonly held = new Set<Action>();
  private readonly latched = new Set<Action>();
  /** Unconsumed presses per action: how many, and when the latest happened. */
  private readonly presses = new Map<Action, { count: number; at: number }>();
  private readonly lastDownAt = new Map<Action, number>();
  private readonly doubleTaps = new Set<Action>();
  private readonly heldCodes = new Set<string>();
  options: InputOptions = { toggleCrouch: false, toggleSprint: false, toggleAttack: false, bufferMs: 150, doubleTapMs: 350 };
  /**
   * Duration of the last rendered frame. Presses are sampled once per frame, so the freshness
   * window stretches with it; otherwise slow frames would swallow clicks.
   */
  frameMs = 16;
  /** Accumulated pointer movement since the last read, in pixels. */
  private lookX = 0;
  private lookY = 0;
  private wheel = 0;
  /** Controller stick: right and forward, each -1..1. */
  private stickX = 0;
  private stickY = 0;
  /** While false (menus open), gameplay actions are not produced. */
  enabled = false;
  /** Fires once per action press, including while disabled (so "pause" can close menus). */
  onPress: ((action: Action) => void) | null = null;
  /** The key behind the latest press. */
  lastCode = '';

  constructor(bindings: Bindings) {
    this.bindings = bindings;
    this.setBindings(bindings);
  }

  setBindings(bindings: Bindings): void {
    this.bindings = bindings;
    this.byCode = new Map();
    for (const action of ACTIONS) for (const code of bindings[action]) this.byCode.set(code, [...(this.byCode.get(code) ?? []), action]);
    // On-screen touch controls press actions directly through these fixed codes.
    for (const action of ACTIONS) this.byCode.set(touchCode(action), [action]);
  }

  getBindings(): Bindings {
    return this.bindings;
  }

  /** Device adapters call these two; they are also the entry point for tests and future devices. */
  codeDown(code: string, now: number): boolean {
    const actions = this.byCode.get(code);
    if (!actions) return false;
    if (this.heldCodes.has(code)) return true;
    this.heldCodes.add(code);
    for (const action of actions) {
      const toggle = (action === 'crouch' && this.options.toggleCrouch) || (action === 'sprint' && this.options.toggleSprint) || (action === 'attack' && this.options.toggleAttack);
      if (toggle) {
        if (this.latched.has(action)) this.latched.delete(action);
        else this.latched.add(action);
      }
      this.held.add(action);
      // Presses made while gameplay input is off (menus) still reach onPress, but are never
      // stored for later, so closing a menu cannot replay them into the game.
      if (!this.enabled) {
        this.onPress?.(action);
        continue;
      }
      const pending = this.presses.get(action);
      if (pending) {
        pending.count = Math.min(pending.count + 1, 4);
        pending.at = now;
      } else this.presses.set(action, { count: 1, at: now });
      // Double taps are detected from event times, so they do not depend on frame or tick rate.
      const previous = this.lastDownAt.get(action);
      if (previous !== undefined && now - previous <= this.options.doubleTapMs) {
        this.doubleTaps.add(action);
        this.lastDownAt.delete(action);
      } else this.lastDownAt.set(action, now);
      this.onPress?.(action);
    }
    return true;
  }

  codeUp(code: string): void {
    if (!this.heldCodes.delete(code)) return;
    const actions = this.byCode.get(code);
    if (!actions) return;
    for (const action of actions) {
      // Stay held if another key bound to the same action is still down.
      const stillHeld = this.bindings[action].some((c) => this.heldCodes.has(c));
      if (!stillHeld) this.held.delete(action);
    }
  }

  /** Whether an action is currently active. */
  isDown(action: Action): boolean {
    if (!this.enabled) return false;
    return this.held.has(action) || this.latched.has(action);
  }

  /**
   * True once per press. A press made up to `bufferMs` before the call still counts, which makes
   * jump and use feel responsive without changing when the simulation applies them.
   */
  consumePress(action: Action, now: number): boolean {
    const pending = this.presses.get(action);
    if (!pending) return false;
    if (!this.enabled || now - pending.at > this.options.bufferMs + this.frameMs * 2.5) {
      // Stale (made in a menu, or long ago): discard rather than act on it late.
      this.presses.delete(action);
      return false;
    }
    if (--pending.count <= 0) this.presses.delete(action);
    return true;
  }

  /** True once after the action was pressed twice in quick succession. */
  consumeDoubleTap(action: Action): boolean {
    return this.doubleTaps.delete(action) && this.enabled;
  }

  setStick(right: number, forward: number): void {
    this.stickX = right;
    this.stickY = forward;
  }

  /** Movement asked for by keys and stick together: right and forward, each -1..1. */
  move(): { right: number; forward: number } {
    const d = (a: Action, b: Action): number => (this.isDown(a) ? 1 : 0) - (this.isDown(b) ? 1 : 0);
    const on = this.enabled ? 1 : 0;
    const clip = (v: number): number => Math.max(-1, Math.min(1, v));
    return { right: clip(d('move_right', 'move_left') + this.stickX * on), forward: clip(d('move_forward', 'move_back') + this.stickY * on) };
  }

  actionsOf(code: string): readonly Action[] {
    return this.byCode.get(code) ?? [];
  }

  addLook(dx: number, dy: number): void {
    if (!this.enabled) return;
    this.lookX += dx;
    this.lookY += dy;
  }

  takeLook(): { x: number; y: number } {
    const out = { x: this.lookX, y: this.lookY };
    this.lookX = 0;
    this.lookY = 0;
    return out;
  }

  addWheel(delta: number): void {
    if (this.enabled) this.wheel += delta;
  }

  takeWheel(): number {
    const w = this.wheel;
    this.wheel = 0;
    return w;
  }

  /** Releases everything (focus lost, menu opened) so no action stays stuck down. */
  releaseAll(): void {
    this.held.clear();
    this.heldCodes.clear();
    this.latched.clear();
    this.presses.clear();
    this.lastDownAt.clear();
    this.doubleTaps.clear();
    this.lookX = 0;
    this.lookY = 0;
    this.wheel = 0;
  }

  /** Connects keyboard and mouse. Returns a function that disconnects them. */
  attach(target: HTMLElement): () => void {
    const onKeyDown = (e: KeyboardEvent): void => {
      // Never steal keys from text fields.
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) {
        if (e.code === 'Escape') this.onPress?.('pause');
        return;
      }
      this.lastCode = e.code;
      if (e.repeat) {
        if (this.byCode.has(e.code)) e.preventDefault();
        return;
      }
      // Event timestamps (not handler time) keep double-tap and buffering correct when frames are slow.
      // Asked first: a key that opens a text field turns gameplay input off, and must not be typed into it.
      const enabled = this.enabled;
      if (this.codeDown(e.code, e.timeStamp) && (enabled || e.code.startsWith('F'))) e.preventDefault();
    };
    const onKeyUp = (e: KeyboardEvent): void => this.codeUp(e.code);
    const onMouseDown = (e: MouseEvent): void => {
      if (!this.enabled) return;
      this.codeDown(`Mouse${e.button}`, e.timeStamp);
      e.preventDefault();
    };
    const onMouseUp = (e: MouseEvent): void => this.codeUp(`Mouse${e.button}`);
    // Browsers can report one large bogus movement right after the pointer is captured, and
    // occasional spikes afterwards. Neither should swing the camera.
    let skipMoves = 0;
    const onLockChange = (): void => {
      if (document.pointerLockElement === target) skipMoves = 2;
    };
    document.addEventListener('pointerlockchange', onLockChange);
    const onMouseMove = (e: MouseEvent): void => {
      if (document.pointerLockElement !== target) return;
      if (skipMoves > 0) {
        skipMoves--;
        return;
      }
      if (Math.abs(e.movementX) > 600 || Math.abs(e.movementY) > 600) return;
      this.addLook(e.movementX, e.movementY);
    };
    const onWheel = (e: WheelEvent): void => this.addWheel(Math.sign(e.deltaY));
    const onBlur = (): void => this.releaseAll();
    const onContext = (e: Event): void => e.preventDefault();
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    target.addEventListener('mousedown', onMouseDown);
    window.addEventListener('mouseup', onMouseUp);
    window.addEventListener('mousemove', onMouseMove);
    target.addEventListener('wheel', onWheel, { passive: true });
    window.addEventListener('blur', onBlur);
    target.addEventListener('contextmenu', onContext);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      target.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('mouseup', onMouseUp);
      window.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('pointerlockchange', onLockChange);
      target.removeEventListener('wheel', onWheel);
      window.removeEventListener('blur', onBlur);
      target.removeEventListener('contextmenu', onContext);
    };
  }
}
