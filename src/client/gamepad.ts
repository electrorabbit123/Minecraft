/**
 * Controllers. In the game buttons press the same actions as keys do (codes "Pad0".."Pad15", in the
 * browser's standard layout) and the sticks move and look. In menus the same buttons move the focus,
 * choose and go back.
 */
import type { Action, Input } from './input.ts';
import type { Direction } from './ui/focusNav.ts';

export type PadMenu = Direction | 'choose' | 'half' | 'quick' | 'back' | 'previous' | 'next' | 'resume';

export interface PadHost {
  /** A menu is open (or the game is not ready), so buttons work the menus. */
  inMenu(): boolean;
  menu(what: PadMenu): void;
  /** The right stick in a menu, in pixels. */
  scroll(dx: number, dy: number): void;
  /** Takes the next button for a new binding, if one is being asked for. */
  capture(code: string): boolean;
  /** The controller became the device in use, or stopped being it. */
  onActive(active: boolean): void;
}

const DEAD = 0.18;
/** Stick position past the dead zone, 0..1, gentle near the middle. */
export const stick = (x: number, y: number): { x: number; y: number } => {
  const d = Math.hypot(x, y);
  if (d < DEAD) return { x: 0, y: 0 };
  const k = Math.min(1, (d - DEAD) / (0.95 - DEAD)) / d;
  return { x: x * k, y: y * k };
};

const MENU: Partial<Record<number, PadMenu>> = { 0: 'choose', 1: 'back', 2: 'half', 3: 'quick', 4: 'previous', 5: 'next', 9: 'resume', 12: 'up', 13: 'down', 14: 'left', 15: 'right' };
const REPEAT_FIRST = 380;
const REPEAT = 110;
/** Pixels of mouse movement per second at full tilt. */
const LOOK_SPEED = 1150;

const XBOX = ['A', 'B', 'X', 'Y', 'LB', 'RB', 'LT', 'RT', 'View', 'Menu', 'L3', 'R3', '✚↑', '✚↓', '✚←', '✚→'];
const PLAYSTATION = ['✕', '○', '□', '△', 'L1', 'R1', 'L2', 'R2', 'Share', 'Options', 'L3', 'R3', '✚↑', '✚↓', '✚←', '✚→'];
let playstation = false;
/** What is printed on a controller button. */
export const padLabel = (code: string): string => (playstation ? PLAYSTATION : XBOX)[Number(code.slice(3))] ?? code;

export class Gamepads {
  /** Turning speed, 1 is normal. */
  sensitivity = 1;
  vibration = true;
  active = false;
  private readonly input: Input;
  private readonly host: PadHost;
  private readonly down = new Set<number>();
  /** Pressed in one place (a menu or the game) and not let go since; does nothing in the other. */
  private readonly spent = new Set<number>();
  private lean: { dir: Direction; next: number } | null = null;
  private running = false;
  private last = 0;
  private wasMenu = true;

  constructor(input: Input, host: PadHost) {
    this.input = input;
    this.host = host;
    window.addEventListener('gamepadconnected', () => this.start());
    // Using the mouse or keyboard hands the prompts back to them.
    window.addEventListener('keydown', (e) => e.isTrusted && this.setActive(false), true);
    window.addEventListener('mousemove', (e) => Math.hypot(e.movementX, e.movementY) > 4 && this.setActive(false), true);
  }

  private setActive(on: boolean): void {
    if (this.active === on) return;
    this.active = on;
    this.host.onActive(on);
  }

  private pad(): Gamepad | null {
    return navigator.getGamepads().find((p) => p?.connected && p.buttons.length >= 10) ?? null;
  }

  private start(): void {
    if (this.running) return;
    this.running = true;
    this.last = performance.now();
    const loop = (now: number): void => {
      const pad = this.pad();
      if (!pad) {
        this.running = false;
        this.input.setStick(0, 0);
        for (const b of this.down) this.input.codeUp(`Pad${b}`);
        this.down.clear();
        this.setActive(false);
        return;
      }
      this.poll(pad, now);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  poll(pad: Pick<Gamepad, 'id' | 'axes' | 'buttons'>, now: number): void {
    const dt = Math.min(0.1, (now - this.last) / 1000);
    this.last = now;
    playstation = /playstation|dualsense|dualshock|054c/i.test(pad.id);
    const left = stick(pad.axes[0] ?? 0, pad.axes[1] ?? 0);
    const right = stick(pad.axes[2] ?? 0, pad.axes[3] ?? 0);
    const menu = this.host.inMenu();
    if (menu !== this.wasMenu) {
      this.wasMenu = menu;
      for (const b of this.down) {
        this.input.codeUp(`Pad${b}`);
        this.spent.add(b);
      }
      this.lean = null;
    }
    if (left.x || left.y || right.x || right.y || pad.buttons.some((b) => b.pressed)) this.setActive(true);

    pad.buttons.slice(0, 16).forEach((b, i) => {
      const pressed = b.pressed || b.value > 0.35;
      if (pressed === this.down.has(i)) return;
      const code = `Pad${i}`;
      if (pressed) {
        this.down.add(i);
        if (this.host.capture(code)) this.spent.add(i);
        else if (!menu) this.input.codeDown(code, now);
        else {
          const what = MENU[i];
          if (what === 'up' || what === 'down' || what === 'left' || what === 'right') this.lean = { dir: what, next: now + REPEAT_FIRST };
          if (what) this.host.menu(what);
        }
      } else {
        this.down.delete(i);
        if (this.spent.delete(i)) return;
        // Sprinting is started with a click of the stick and lasts while it is pushed.
        if (!menu && this.input.actionsOf(code).includes('sprint' as Action) && Math.hypot(left.x, left.y) > 0.5) this.spent.add(-1 - i);
        else this.input.codeUp(code);
      }
    });
    for (const s of this.spent) {
      if (s >= 0 || Math.hypot(left.x, left.y) > 0.5) continue;
      this.spent.delete(s);
      this.input.codeUp(`Pad${-1 - s}`);
    }

    if (!menu) {
      this.input.setStick(left.x, -left.y);
      // Squared, so small corrections are easy and a full push turns fast.
      const turn = Math.hypot(right.x, right.y) * LOOK_SPEED * this.sensitivity * dt;
      this.input.addLook(right.x * turn, right.y * turn * 0.8);
      return;
    }
    this.input.setStick(0, 0);
    if (right.x || right.y) this.host.scroll(right.x * 900 * dt, right.y * 900 * dt);
    const dir: Direction | null = Math.hypot(left.x, left.y) > 0.5 ? (Math.abs(left.x) > Math.abs(left.y) ? (left.x > 0 ? 'right' : 'left') : left.y > 0 ? 'down' : 'up') : ([12, 13, 14, 15].map((b) => (this.down.has(b) ? MENU[b] : null)).find((d) => d) as Direction | undefined) ?? null;
    if (!dir) this.lean = null;
    else if (this.lean?.dir !== dir) {
      this.lean = { dir, next: now + REPEAT_FIRST };
      this.host.menu(dir);
    } else if (now >= this.lean.next) {
      this.lean.next = now + REPEAT;
      this.host.menu(dir);
    }
  }

  /** Shakes the controller, where it can. */
  rumble(strength: number, ms: number): void {
    if (!this.active || !this.vibration) return;
    void this.pad()?.vibrationActuator?.playEffect?.('dual-rumble', { duration: ms, strongMagnitude: Math.min(1, strength), weakMagnitude: Math.min(1, strength * 0.7) }).catch(() => {});
  }
}
