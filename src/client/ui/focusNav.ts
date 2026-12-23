/** Moving through menus without a pointer: the nearest control in a direction, and using it. */
import { FOCUSABLE } from './dom.ts';

export type Direction = 'up' | 'down' | 'left' | 'right';

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Index of the best target from `from` in a direction, or -1. Straight ahead beats nearer but off to the side. */
export const nearest = (from: Rect, targets: readonly Rect[], dir: Direction): number => {
  const dx = dir === 'right' ? 1 : dir === 'left' ? -1 : 0;
  const dy = dir === 'down' ? 1 : dir === 'up' ? -1 : 0;
  let best = -1;
  let bestScore = Infinity;
  targets.forEach((r, i) => {
    // Gaps between the edges, so a wide control counts as ahead of a narrow one it overlaps.
    const along = dx !== 0 ? (dx > 0 ? r.x - (from.x + from.w) : from.x - (r.x + r.w)) : dy > 0 ? r.y - (from.y + from.h) : from.y - (r.y + r.h);
    const middle = dx !== 0 ? (r.x + r.w / 2 - from.x - from.w / 2) * dx : (r.y + r.h / 2 - from.y - from.h / 2) * dy;
    if (middle <= 1 || along < -Math.min(dx !== 0 ? r.w : r.h, dx !== 0 ? from.w : from.h) * 0.6) return;
    const across = dx !== 0 ? Math.max(0, r.y - (from.y + from.h), from.y - (r.y + r.h)) : Math.max(0, r.x - (from.x + from.w), from.x - (r.x + r.w));
    const offset = dx !== 0 ? Math.abs(r.y + r.h / 2 - from.y - from.h / 2) : Math.abs(r.x + r.w / 2 - from.x - from.w / 2);
    const score = Math.max(0, along) + across * 4 + offset * 0.15;
    if (score < bestScore) {
      bestScore = score;
      best = i;
    }
  });
  return best;
};

const rectOf = (n: HTMLElement): Rect => {
  const r = n.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height };
};

const changed = (n: HTMLElement): void => {
  n.dispatchEvent(new Event('input', { bubbles: true }));
  n.dispatchEvent(new Event('change', { bubbles: true }));
};

/** Moves the focus, or changes the slider or list that has it when going sideways. */
export const moveFocus = (root: HTMLElement, dir: Direction): void => {
  const now = document.activeElement as HTMLElement | null;
  const step = dir === 'right' ? 1 : dir === 'left' ? -1 : 0;
  if (step !== 0 && now instanceof HTMLInputElement && now.type === 'range') {
    if (step > 0) now.stepUp();
    else now.stepDown();
    return changed(now);
  }
  if (step !== 0 && now instanceof HTMLSelectElement) {
    now.selectedIndex = Math.max(0, Math.min(now.options.length - 1, now.selectedIndex + step));
    return changed(now);
  }
  const all = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((n) => n !== now && n.offsetParent !== null);
  if (!now || !root.contains(now)) return all[0]?.focus();
  const i = nearest(rectOf(now), all.map(rectOf), dir);
  all[i]?.focus();
};
