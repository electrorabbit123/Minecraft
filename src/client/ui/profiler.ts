/** Developer dashboard: recent frame times as a graph, and where the time goes, page and server. */
import { t } from '../i18n.ts';
import { el } from './dom.ts';

const FRAMES = 240;
/** The graph's full height, in milliseconds. */
const SCALE = 50;

export class Profiler {
  readonly root: HTMLElement;
  private readonly graph = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  private readonly summary = el('p');
  private readonly tables = el('div', { class: 'profiler-tables' });
  private readonly frames: number[] = [];

  constructor() {
    this.graph.setAttribute('viewBox', `0 0 ${FRAMES} 60`);
    this.graph.setAttribute('preserveAspectRatio', 'none');
    this.root = el('div', { class: 'profiler', hidden: true, 'aria-hidden': 'true' }, this.graph, this.summary, this.tables);
  }

  frame(ms: number): void {
    this.frames.push(ms);
    if (this.frames.length > FRAMES) this.frames.shift();
  }

  toggle(): void {
    this.root.hidden = !this.root.hidden;
  }

  /** Redraws with the latest averages, in milliseconds per frame and per tick. */
  update(page: readonly (readonly [string, number])[], server: readonly (readonly [string, number])[]): void {
    if (this.root.hidden || this.frames.length === 0) return;
    const y = (ms: number): string => (60 - Math.min(60, (ms / SCALE) * 60)).toFixed(1);
    const bars = (from: number, to: number, colour: string): string => `<path stroke="${colour}" d="${this.frames.map((ms, i) => (ms > from && ms <= to ? `M${i + 0.5} 60V${y(ms)}` : '')).join('')}"/>`;
    // Within 60 a second, within 30, and slower; the line marks 60.
    this.graph.innerHTML = `${bars(-1, 16.8, '#7fd36b')}${bars(16.8, 33.4, '#e3a94a')}${bars(33.4, Infinity, '#e2674f')}<path stroke="#fff8" d="M0 ${y(16.7)}H${FRAMES}"/>`;
    const sorted = [...this.frames].sort((a, b) => a - b);
    const at = (q: number): string => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]!.toFixed(1);
    this.summary.textContent = t('profiler.frames', { median: at(0.5), slow: at(0.99), worst: at(1) });
    const table = (title: string, rows: readonly (readonly [string, number])[]): HTMLElement => {
      const most = Math.max(0.001, ...rows.map((r) => r[1]));
      return el('section', {}, el('h3', { text: t(title, { total: rows.reduce((n, r) => n + r[1], 0).toFixed(2) }) }), ...[...rows].sort((a, b) => b[1] - a[1]).map(([name, ms]) => el('div', { style: `--part:${((ms / most) * 100).toFixed(0)}%` }, el('span', { text: name }), el('span', { text: ms.toFixed(2) }))));
    };
    this.tables.replaceChildren(table('profiler.page', page), table('profiler.server', server));
  }
}
