/** The map screen: the explored world around the player, with waypoints to add, find and remove. */
import { t } from '../i18n.ts';
import { MAX_WAYPOINTS, REGION, WAYPOINT_NAME_LENGTH, type Waypoint, type WorldMap } from '../worldMap.ts';
import { button, el } from './dom.ts';

export interface MapPlace {
  dim: string;
  x: number;
  z: number;
  yaw: number;
}

const ZOOMS = [0.5, 1, 2, 4, 8];
/** Told apart by name as well as colour. */
export const WAYPOINT_COLOURS = ['#ffd23f', '#5ad0ff', '#ff7ab8', '#8aff80', '#ff9a4a', '#c8a0ff'];

/**
 * Builds the screen. It redraws itself while it is in the page and stops once removed.
 * `home` is the world's starting point.
 */
export const mapView = (map: WorldMap, place: () => MapPlace, home: { x: number; z: number } | null, homeDim: string): HTMLElement => {
  const canvas = el('canvas', { class: 'map-canvas', tabIndex: 0, role: 'img', 'aria-label': t('map.label') });
  const ctx = canvas.getContext('2d')!;
  const tiles = new Map<string, { canvas: HTMLCanvasElement; version: number }>();
  let zoom = 2;
  /** Dragged away from the player, or null to follow them. */
  let centre: { x: number; z: number } | null = null;

  const draw = (): void => {
    const me = place();
    const w = (canvas.width = Math.max(1, canvas.clientWidth));
    const h = (canvas.height = Math.max(1, canvas.clientHeight));
    const c = centre ?? me;
    const sx = (x: number): number => (x - c.x) * zoom + w / 2;
    const sy = (z: number): number => (z - c.z) * zoom + h / 2;
    ctx.fillStyle = '#17191d';
    ctx.fillRect(0, 0, w, h);
    ctx.imageSmoothingEnabled = false;
    const span = (size: number, mid: number): [number, number] => [Math.floor((mid - size / 2 / zoom) / REGION), Math.floor((mid + size / 2 / zoom) / REGION)];
    const [x0, x1] = span(w, c.x);
    const [z0, z1] = span(h, c.z);
    for (let rz = z0; rz <= z1; rz++) {
      for (let rx = x0; rx <= x1; rx++) {
        const r = map.region(me.dim, rx, rz);
        if (!r.data) continue;
        const key = `${me.dim}|${rx},${rz}`;
        let tile = tiles.get(key);
        if (!tile) tiles.set(key, (tile = { canvas: el('canvas', { width: REGION, height: REGION }), version: -1 }));
        if (tile.version !== r.version) {
          tile.canvas.getContext('2d')!.putImageData(new ImageData(r.data, REGION, REGION), 0, 0);
          tile.version = r.version;
        }
        ctx.drawImage(tile.canvas, Math.round(sx(rx * REGION)), Math.round(sy(rz * REGION)), REGION * zoom, REGION * zoom);
      }
    }
    ctx.font = 'bold 13px sans-serif';
    ctx.textAlign = 'center';
    ctx.lineJoin = 'round';
    const pin = (x: number, z: number, name: string, colour: string): void => {
      // Places off the edge are held at it, so they still show which way to go.
      const px = Math.max(10, Math.min(w - 10, sx(x + 0.5)));
      const py = Math.max(24, Math.min(h - 10, sy(z + 0.5)));
      ctx.fillStyle = colour;
      ctx.strokeStyle = '#000';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(px, py, 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.lineWidth = 3;
      const tx = Math.max(ctx.measureText(name).width / 2 + 4, Math.min(w - ctx.measureText(name).width / 2 - 4, px));
      ctx.strokeText(name, tx, py - 10);
      ctx.fillStyle = '#fff';
      ctx.fillText(name, tx, py - 10);
    };
    if (home && me.dim === homeDim) pin(home.x, home.z, t('map.start'), '#fff');
    map.waypoints.forEach((p, i) => p.dim === me.dim && pin(p.x, p.z, p.name, WAYPOINT_COLOURS[i % WAYPOINT_COLOURS.length]!));
    ctx.save();
    ctx.translate(sx(me.x), sy(me.z));
    ctx.rotate(me.yaw);
    ctx.beginPath();
    ctx.moveTo(0, -10);
    ctx.lineTo(7, 8);
    ctx.lineTo(0, 4);
    ctx.lineTo(-7, 8);
    ctx.closePath();
    ctx.fillStyle = '#ff4a3a';
    ctx.strokeStyle = '#fff';
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.fill();
    ctx.restore();
  };

  const setZoom = (step: number): void => {
    zoom = ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, ZOOMS.indexOf(zoom) + step))]!;
    draw();
  };
  const pan = (dx: number, dy: number): void => {
    const c = centre ?? place();
    centre = { x: c.x - dx / zoom, z: c.z - dy / zoom };
    draw();
  };
  let drag: { id: number; x: number; y: number } | null = null;
  canvas.addEventListener('pointerdown', (e) => {
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY };
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (drag?.id !== e.pointerId) return;
    pan(e.clientX - drag.x, e.clientY - drag.y);
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY };
  });
  const end = (): void => void (drag = null);
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    setZoom(e.deltaY < 0 ? 1 : -1);
  }, { passive: false });
  canvas.addEventListener('keydown', (e) => {
    const by: Record<string, [number, number]> = { ArrowLeft: [40, 0], ArrowRight: [-40, 0], ArrowUp: [0, 40], ArrowDown: [0, -40] };
    if (e.key === '+' || e.key === '=') setZoom(1);
    else if (e.key === '-') setZoom(-1);
    else if (by[e.key]) pan(...by[e.key]!);
    else return;
    e.preventDefault();
  });

  const list = el('ul', { class: 'waypoint-list' });
  const name = el('input', { type: 'text', id: 'waypoint-name', maxLength: WAYPOINT_NAME_LENGTH, autocomplete: 'off', placeholder: t('map.name'), 'aria-label': t('map.name') });
  const add = button('map.add', () => {
    const { dim, x, z } = place();
    map.setWaypoints([...map.waypoints, { name: name.value.trim() || t('map.default_name', { n: map.waypoints.length + 1 }), dim, x, z }]);
    name.value = '';
    refresh();
  }, { variant: 'primary', id: 'btn-waypoint-add' });
  const refresh = (): void => {
    const me = place();
    add.disabled = map.waypoints.length >= MAX_WAYPOINTS;
    const row = (p: Waypoint, i: number): HTMLElement => {
      const go = el('button', { type: 'button', class: 'btn quiet' }, el('i', { class: 'waypoint-dot', style: `background:${WAYPOINT_COLOURS[i % WAYPOINT_COLOURS.length]}` }), el('span', { text: t('map.distance', { name: p.name, distance: Math.round(Math.hypot(p.x - me.x, p.z - me.z)) }) }));
      go.addEventListener('click', () => {
        centre = { x: p.x, z: p.z };
        draw();
      });
      const remove = el('button', { type: 'button', class: 'btn quiet', text: '✕', 'aria-label': t('map.remove', { name: p.name }) });
      remove.addEventListener('click', () => {
        map.setWaypoints(map.waypoints.filter((o) => o !== p));
        refresh();
      });
      return el('li', {}, go, remove);
    };
    const here = map.waypoints.map((p, i) => (p.dim === me.dim ? row(p, i) : null));
    list.replaceChildren(...here.filter((n) => n !== null));
    draw();
  };

  const root = el(
    'div',
    { class: 'map-body' },
    canvas,
    el(
      'div',
      { class: 'map-side' },
      el('div', { class: 'map-tools' }, button('map.zoom_in', () => setZoom(1)), button('map.zoom_out', () => setZoom(-1)), button('map.centre', () => { centre = null; draw(); })),
      el('form', { class: 'map-add', onsubmit: (e: Event) => { e.preventDefault(); add.click(); } }, name, add),
      list,
    ),
  );
  const timer = setInterval(() => (root.isConnected ? draw() : clearInterval(timer)), 250);
  requestAnimationFrame(refresh);
  return root;
};
