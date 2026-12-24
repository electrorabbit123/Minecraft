/**
 * Touch controls for phones and tablets: a movement stick on the left, drag anywhere else to
 * look, and buttons for jumping, crouching, mining, placing / using, the inventory and the pause
 * menu. They press the same actions the keyboard and mouse do (see Input.touchCode), so the game
 * itself does not know which device is in use.
 *
 *  - Pushing the stick all the way forward sprints.
 *  - Double-tapping jump toggles flight in creative, as on a keyboard.
 *  - Tapping a hotbar slot selects it.
 */
import { touchCode, type Action, type Input } from './input.ts';
import { t } from './i18n.ts';

/** Should the touch controls be used on this device? (Overridable with ?touch=1 / ?touch=0.) */
export const wantsTouchControls = (): boolean => {
  if (typeof window === 'undefined') return false;
  const q = new URLSearchParams(location.search).get('touch');
  if (q === '1') return true;
  if (q === '0') return false;
  return window.matchMedia?.('(pointer: coarse)').matches === true || navigator.maxTouchPoints > 0 && !window.matchMedia?.('(pointer: fine)').matches;
};

const LOOK_SCALE = 2.2;
/** Stick travel (as a fraction of its radius) before a direction counts. */
const DEAD_ZONE = 0.28;
const SPRINT_AT = 0.92;

export class TouchControls {
  readonly root: HTMLElement;
  private readonly input: Input;
  private readonly stick: HTMLElement;
  private readonly knob: HTMLElement;
  private stickId: number | null = null;
  private stickOrigin = { x: 0, y: 0 };
  private readonly lookIds = new Map<number, { x: number; y: number }>();
  private readonly moveHeld = new Set<Action>();

  constructor(parent: HTMLElement, input: Input, actions: { fullscreen(): void }) {
    this.input = input;
    this.knob = document.createElement('div');
    this.knob.className = 'touch-knob';
    this.stick = document.createElement('div');
    this.stick.className = 'touch-stick';
    this.stick.append(this.knob);
    this.root = document.createElement('div');
    this.root.className = 'touch-controls';
    this.root.hidden = true;

    const button = (cls: string, label: string, action: Action | null, opts: { hold?: boolean; onTap?: () => void } = {}): HTMLElement => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `touch-btn t-${cls}`;
      b.textContent = label;
      b.setAttribute('aria-label', t(`touch.${cls}`));
      b.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        b.setPointerCapture(e.pointerId);
        b.classList.add('down');
        if (action) this.input.codeDown(touchCode(action), e.timeStamp);
        opts.onTap?.();
      });
      const up = (e: PointerEvent): void => {
        e.preventDefault();
        b.classList.remove('down');
        if (action) this.input.codeUp(touchCode(action));
      };
      b.addEventListener('pointerup', up);
      b.addEventListener('pointercancel', up);
      return b;
    };

    // Crouch latches: tap to crouch, tap again to stand.
    let crouched = false;
    const crouch = button('crouch', '⇩', null, {
      onTap: () => {
        crouched = !crouched;
        crouch.classList.toggle('on', crouched);
        if (crouched) this.input.codeDown(touchCode('crouch'), performance.now());
        else this.input.codeUp(touchCode('crouch'));
      },
    });

    const top = document.createElement('div');
    top.className = 'touch-top';
    top.append(
      button('pause', 'Ⅱ', 'pause'),
      button('map', '⌖', 'map'),
      button('inventory', '▦', 'inventory'),
      button('fullscreen', '⛶', null, { onTap: () => actions.fullscreen() }),
    );
    const right = document.createElement('div');
    right.className = 'touch-right';
    right.append(button('use', '✋', 'use'), button('attack', '⛏', 'attack'), button('jump', '⇧', 'jump'), crouch);
    this.root.append(this.stick, right, top);
    parent.append(this.root);

    this.stick.addEventListener('pointerdown', (e) => this.stickStart(e));
    this.stick.addEventListener('pointermove', (e) => this.stickMove(e));
    const stickEnd = (e: PointerEvent): void => {
      if (e.pointerId !== this.stickId) return;
      this.stickId = null;
      this.knob.style.transform = '';
      this.setMove(0, 0);
    };
    this.stick.addEventListener('pointerup', stickEnd);
    this.stick.addEventListener('pointercancel', stickEnd);

    // Look: any touch on the open screen (the controls stop their own touches).
    this.root.addEventListener('pointerdown', (e) => {
      if (e.target !== this.root) return;
      this.root.setPointerCapture(e.pointerId);
      this.lookIds.set(e.pointerId, { x: e.clientX, y: e.clientY });
    });
    this.root.addEventListener('pointermove', (e) => {
      const last = this.lookIds.get(e.pointerId);
      if (!last) return;
      this.input.addLook((e.clientX - last.x) * LOOK_SCALE, (e.clientY - last.y) * LOOK_SCALE);
      last.x = e.clientX;
      last.y = e.clientY;
    });
    const lookEnd = (e: PointerEvent): void => void this.lookIds.delete(e.pointerId);
    this.root.addEventListener('pointerup', lookEnd);
    this.root.addEventListener('pointercancel', lookEnd);
  }

  setVisible(visible: boolean): void {
    if (this.root.hidden === !visible) return;
    this.root.hidden = !visible;
    // The hotbar is raised above the controls (to be tappable) only while playing, not over menus.
    document.documentElement.classList.toggle('touch-playing', visible);
    if (!visible) {
      this.stickId = null;
      this.lookIds.clear();
      this.knob.style.transform = '';
      this.setMove(0, 0);
    }
  }

  /** Makes the HUD hotbar tappable: a tap selects that slot. */
  bindHotbar(hotbar: HTMLElement, select: (slot: number) => void, swap: () => void): void {
    hotbar.addEventListener('pointerdown', (e) => {
      const slots = [...hotbar.children];
      const i = slots.findIndex((s) => s === e.target || s.contains(e.target as Node));
      if (i < 0) return;
      e.preventDefault();
      // The off hand's slot comes after the nine.
      if (i > 8) return swap();
      // Directly, not as a buffered key press, so a tap during a slow frame is never dropped.
      select(i);
    });
  }

  private stickStart(e: PointerEvent): void {
    e.preventDefault();
    e.stopPropagation();
    if (this.stickId !== null) return;
    this.stickId = e.pointerId;
    this.stick.setPointerCapture(e.pointerId);
    const r = this.stick.getBoundingClientRect();
    this.stickOrigin = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    this.stickMove(e);
  }

  private stickMove(e: PointerEvent): void {
    if (e.pointerId !== this.stickId) return;
    const radius = this.stick.getBoundingClientRect().width / 2;
    let dx = (e.clientX - this.stickOrigin.x) / radius;
    let dy = (e.clientY - this.stickOrigin.y) / radius;
    const len = Math.hypot(dx, dy);
    if (len > 1) {
      dx /= len;
      dy /= len;
    }
    this.knob.style.transform = `translate(${(dx * radius * 0.6).toFixed(1)}px, ${(dy * radius * 0.6).toFixed(1)}px)`;
    this.setMove(dx, dy);
  }

  /** Turns the stick position into held movement (and sprint) actions. */
  private setMove(dx: number, dy: number): void {
    const want = new Set<Action>();
    if (dy < -DEAD_ZONE) want.add('move_forward');
    if (dy > DEAD_ZONE) want.add('move_back');
    if (dx < -DEAD_ZONE) want.add('move_left');
    if (dx > DEAD_ZONE) want.add('move_right');
    if (dy < -SPRINT_AT) want.add('sprint');
    for (const a of [...this.moveHeld]) {
      if (want.has(a)) continue;
      this.moveHeld.delete(a);
      this.input.codeUp(touchCode(a));
    }
    for (const a of want) {
      if (this.moveHeld.has(a)) continue;
      this.moveHeld.add(a);
      this.input.codeDown(touchCode(a), performance.now());
    }
  }
}
