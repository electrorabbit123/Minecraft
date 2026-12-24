/**
 * Heads-up display: crosshair, hotbar, coordinates, notices, contextual prompt, debug overlay.
 * Each group can be hidden independently. Values are pushed in by the game loop and elements are
 * only touched when their value actually changed.
 */
import { relativeBearing } from '../worldMap.ts';
import { bannerColourAt, type BannerDesign } from '../../items/decor.ts';
import { TintType, type BlockRegistry } from '../../blocks/registry.ts';
import type { ItemRegistry } from '../../items/items.ts';
import { PLAYER_OFFHAND } from '../../items/inventory.ts';
import { levelOf } from '../../survival/vitals.ts';
import type { WireStack } from '../../net/protocol.ts';
import type { DebugInfo } from '../game.ts';
import { t } from '../i18n.ts';
import { Profiler } from './profiler.ts';
import { TILE } from '../render/textureGen.ts';
import { el } from './dom.ts';

const DEFAULT_TINTS: Record<number, [number, number, number]> = {
  [TintType.Grass]: [131, 196, 90],
  [TintType.GrassMasked]: [131, 196, 90],
  [TintType.Foliage]: [98, 173, 56],
  [TintType.Water]: [63, 134, 217],
};

export const blockNameKey = (id: string): string => `block.${id.replace(':', '.')}`;

/** Localization key for any item: block items use the block's name. */
const ROMAN = ['', 'I', 'II', 'III', 'IV', 'V'];

export const itemNameKey = (items: ItemRegistry, id: string): string => (items.get(id)?.block === id ? blockNameKey(id) : `item.${id.replace(':', '.')}`);

/** Renders small icons for blocks and items from the same baked tiles the world uses. */
export class BlockIcons {
  private readonly cache = new Map<string, string>();
  private readonly blocks: BlockRegistry;
  private readonly items: ItemRegistry;
  private readonly tiles: readonly Uint8ClampedArray[];
  private readonly layerOf: ReadonlyMap<string, number>;

  constructor(blocks: BlockRegistry, items: ItemRegistry, tiles: readonly Uint8ClampedArray[], layerOf: ReadonlyMap<string, number>) {
    this.blocks = blocks;
    this.items = items;
    this.tiles = tiles;
    this.layerOf = layerOf;
  }

  /** An icon for a designed banner: the pole and its cloth in the banner's own colours. */
  bannerUrl(design: BannerDesign): string {
    const key = `banner:${JSON.stringify(design)}`;
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;
    let url = '';
    if (typeof document !== 'undefined') {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = TILE;
      const ctx = canvas.getContext('2d')!;
      const image = ctx.createImageData(TILE, TILE);
      const put = (x: number, y: number, c: readonly number[]): void => {
        const i = (y * TILE + x) * 4;
        image.data.set([c[0]!, c[1]!, c[2]!, 255], i);
      };
      for (let y = 1; y < 16; y++) put(3, y, [110, 82, 48]);
      for (let x = 2; x <= 13; x++) put(x, 2, [110, 82, 48]);
      // Cloth: 9 x 11 pixels, sampling the design.
      for (let y = 0; y < 11; y++) for (let x = 0; x < 9; x++) {
        const c = bannerColourAt(design, (x + 0.5) / 9, (y + 0.5) / 11);
        const shade = x === 8 || y === 10 ? 0.8 : 1;
        put(4 + x, 3 + y, [c[0] * shade, c[1] * shade, c[2] * shade]);
      }
      ctx.putImageData(image, 0, 0);
      url = canvas.toDataURL();
    }
    this.cache.set(key, url);
    return url;
  }

  url(id: string): string {
    const cached = this.cache.get(id);
    if (cached !== undefined) return cached;
    let url = '';
    let layer: number | undefined;
    let tint: number = TintType.None;
    const item = this.items.get(id);
    if (item?.texture) layer = this.layerOf.get(item.texture);
    else {
      const def = this.blocks.defs.get(id);
      if (def) {
        const state = def.defaultState;
        const cube = this.blocks.cubeModel(state);
        const quads = this.blocks.quadModel(state);
        // Front for facing blocks, a side face for other cubes, the first quad for models.
        const icon = this.blocks.iconLayers[state];
        layer = icon !== undefined ? icon : cube ? cube.layers[def.modelType === 'facing' || def.modelType === 'machine' || def.modelType === 'chest' ? 2 : 3]! : quads?.[0]?.layer;
        tint = cube ? cube.tints[3]! : (quads?.[0]?.tint ?? TintType.None);
      }
    }
    const tile = layer === undefined ? undefined : this.tiles[layer];
    if (tile && typeof document !== 'undefined') {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = TILE;
      const ctx = canvas.getContext('2d')!;
      const image = ctx.createImageData(TILE, TILE);
      const rgb = DEFAULT_TINTS[tint];
      const masked = tint === TintType.GrassMasked;
      for (let i = 0; i < tile.length; i += 4) {
        const a = tile[i + 3]! / 255;
        for (let c = 0; c < 3; c++) {
          const v = tile[i + c]!;
          image.data[i + c] = rgb ? (masked ? v + (v * (rgb[c]! / 255) - v) * a : (v * rgb[c]!) / 255) : v;
        }
        image.data[i + 3] = masked ? 255 : tile[i + 3]!;
      }
      ctx.putImageData(image, 0, 0);
      url = canvas.toDataURL();
    }
    this.cache.set(id, url);
    return url;
  }
}

/**
 * The visual of one inventory slot: icon, count and durability bar. Shared by the HUD hotbar and
 * every inventory screen so stacks look the same everywhere.
 */
export const renderStack = (slot: HTMLElement, stack: WireStack | null, icons: BlockIcons, items: ItemRegistry): void => {
  slot.replaceChildren();
  if (!stack) return;
  const url = stack.data?.banner ? icons.bannerUrl(stack.data.banner) : icons.url(stack.item);
  if (url) slot.append(el('img', { src: url, alt: '', draggable: false, class: stack.data?.runes ? 'runed' : '' }));
  if (stack.count > 1) slot.append(el('span', { class: 'count', text: String(stack.count) }));
  const max = items.get(stack.item)?.durability ?? 0;
  const damage = stack.data?.damage ?? 0;
  if (max > 0 && damage > 0) {
    const left = 1 - damage / max;
    // Length shows wear; the bar also changes from a solid to a striped pattern when low, so it
    // does not rely on colour alone.
    const bar = el('span', { class: `durability${left < 0.25 ? ' low' : ''}` });
    bar.style.setProperty('--left', String(left));
    slot.append(bar);
  }
};

export interface HudGroups {
  crosshair: boolean;
  hotbar: boolean;
  coordinates: boolean;
}

export class Hud {
  private readonly bossBars: HTMLElement;
  readonly root: HTMLElement;
  private readonly crosshair: HTMLElement;
  private readonly hotbar: HTMLElement;
  private readonly itemName: HTMLElement;
  private readonly coords: HTMLElement;
  private readonly notices: HTMLElement;
  private readonly prompt: HTMLElement;
  private readonly captions: HTMLElement;
  private readonly padHints: HTMLElement;
  readonly profiler = new Profiler();
  private readonly goal: HTMLElement;
  private readonly compass: HTMLElement;
  private compassStamp = '';
  private readonly debug: HTMLElement;
  private readonly armor: HTMLElement;
  private lastArmor = -1;
  private readonly hearts: HTMLElement;
  private readonly food: HTMLElement;
  private readonly air: HTMLElement;
  private readonly xp: HTMLElement;
  private readonly xpFill: HTMLElement;
  private readonly xpLevel: HTMLElement;
  private readonly vitalsEl: HTMLElement;
  private readonly eatBar: HTMLElement;
  private readonly hurtFlash: HTMLElement;
  private lastVitals = '';
  private readonly effectsEl: HTMLElement;
  private lastEffects = '';
  readonly icons: BlockIcons;
  private readonly items: ItemRegistry;
  private lastHotbar = '';
  private lastSelectedItem = '';
  private lastCoords = '';
  private lastDebug = '';
  private lastNoticeAt = 0;
  private lastNoticeText = '';
  debugVisible = false;

  constructor(parent: HTMLElement, icons: BlockIcons, items: ItemRegistry) {
    this.icons = icons;
    this.items = items;
    this.crosshair = el('div', { class: 'crosshair', 'aria-hidden': 'true' });
    this.hotbar = el('div', { class: 'hotbar', role: 'listbox', 'aria-label': t('hud.hotbar') });
    this.itemName = el('div', { class: 'item-name', 'aria-live': 'polite' });
    this.coords = el('div', { class: 'coords' });
    this.notices = el('div', { class: 'notices', role: 'log', 'aria-live': 'polite' });
    this.compass = el('div', { class: 'compass', 'aria-hidden': 'true', hidden: true });
    this.goal = el('div', { class: 'goal', role: 'status', hidden: true });
    this.prompt = el('div', { class: 'prompt', role: 'status' });
    this.captions = el('div', { class: 'captions' });
    this.padHints = el('div', { class: 'pad-hints', hidden: true });
    parent.append(this.padHints);
    this.debug = el('pre', { class: 'debug', hidden: true });
    this.armor = el('div', { class: 'armor-bar', role: 'meter', hidden: true });
    this.hearts = el('div', { class: 'stat-row hearts', role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': '20' });
    this.food = el('div', { class: 'stat-row food', role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': '20' });
    this.air = el('div', { class: 'stat-row air', role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': '10', hidden: true });
    this.xpFill = el('span', { class: 'xp-fill' });
    this.xpLevel = el('em', { class: 'xp-level' });
    this.xp = el('div', { class: 'xp-bar', role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': '100' }, this.xpFill, this.xpLevel);
    this.vitalsEl = el(
      'div',
      { class: 'vitals', hidden: true },
      el('div', { class: 'vitals-left' }, this.armor, this.hearts),
      el('div', { class: 'vitals-right' }, this.air, this.food),
      this.xp,
    );
    this.eatBar = el('div', { class: 'eat-bar', role: 'progressbar', 'aria-label': t('hud.eating'), hidden: true }, el('span'));
    this.usingImg = el('img', { alt: '', draggable: false }) as HTMLImageElement;
    this.usingEl = el('div', { class: 'using-item', 'aria-hidden': 'true', hidden: true }, this.usingImg);
    this.hurtFlash = el('div', { class: 'hurt-flash', 'aria-hidden': 'true' });
    this.effectsEl = el('ul', { class: 'effects', 'aria-label': t('hud.effects'), hidden: true });
    this.bossBars = el('div', { class: 'boss-bars' });
    this.root = el('div', { class: 'hud', hidden: true }, this.hurtFlash, this.usingEl, this.crosshair, this.eatBar, this.coords, this.effectsEl, this.bossBars, this.notices, this.compass, this.goal, this.prompt, this.captions, this.itemName, this.vitalsEl, this.hotbar, this.debug, this.profiler.root);
    parent.append(this.root);
  }

  private readonly usingEl: HTMLElement;
  private readonly usingImg: HTMLImageElement;
  private usingUrl = '';
  private lastBite = 0;
  private crumbColours: string[] = [];

  /**
   * The food being eaten, raised to the mouth and bobbing with each bite, with crumbs (in the
   * food's own colours) on every bite. `url` null hides it.
   */
  updateEating(url: string | null, lastBiteAt: number): void {
    if (!url) {
      if (!this.usingEl.hidden) this.usingEl.hidden = true;
      this.usingUrl = '';
      return;
    }
    if (url !== this.usingUrl) {
      this.usingUrl = url;
      this.usingImg.src = url;
      this.crumbColours = [];
      this.usingImg.onload = () => {
        // Sample the icon for crumb colours.
        const c = document.createElement('canvas');
        c.width = c.height = TILE;
        const ctx = c.getContext('2d');
        if (!ctx) return;
        ctx.drawImage(this.usingImg, 0, 0, TILE, TILE);
        const d = ctx.getImageData(0, 0, TILE, TILE).data;
        const out: string[] = [];
        for (let i = 0; i < d.length && out.length < 12; i += 4 * 7) if (d[i + 3]! > 200) out.push(`rgb(${d[i]},${d[i + 1]},${d[i + 2]})`);
        this.crumbColours = out;
      };
    }
    if (this.usingEl.hidden) {
      this.usingEl.hidden = false;
      // Restart the raise-to-mouth animation.
      this.usingEl.classList.remove('raise');
      void this.usingEl.offsetWidth;
      this.usingEl.classList.add('raise');
    }
    if (lastBiteAt > this.lastBite) {
      this.lastBite = lastBiteAt;
      this.usingImg.classList.remove('bite');
      void this.usingImg.offsetWidth;
      this.usingImg.classList.add('bite');
      const colours = this.crumbColours.length > 0 ? this.crumbColours : ['#c89a5a'];
      for (let i = 0; i < 5; i++) {
        const crumb = el('span', { class: 'crumb' });
        crumb.style.background = colours[Math.floor(Math.random() * colours.length)]!;
        crumb.style.setProperty('--dx', `${(Math.random() - 0.5) * 9}rem`);
        crumb.style.setProperty('--dy', `${2 + Math.random() * 3}rem`);
        this.usingEl.append(crumb);
        setTimeout(() => crumb.remove(), 600);
      }
    }
  }

  /** The hotbar row (touch controls make its slots tappable). */
  get hotbarElement(): HTMLElement {
    return this.hotbar;
  }

  setVisible(visible: boolean): void {
    this.root.hidden = !visible;
  }

  setGroups(groups: HudGroups): void {
    this.crosshair.hidden = !groups.crosshair;
    this.hotbar.hidden = !groups.hotbar;
    this.itemName.hidden = !groups.hotbar;
    this.vitalsEl.classList.toggle('suppressed', !groups.hotbar);
    this.coords.hidden = !groups.coordinates;
  }

  /**
   * Armor points (0..20) as ten shields above the hotbar, each full, half or empty. Hidden when
   * nothing is worn. The number is shown too, so the bar is readable without its shapes.
   */
  updateArmor(points: number, visible: boolean): void {
    const shown = visible && points > 0 ? points : 0;
    if (shown === this.lastArmor) return;
    this.lastArmor = shown;
    this.armor.hidden = shown === 0;
    if (shown === 0) return;
    const label = t('hud.armor', { points: shown });
    this.armor.setAttribute('aria-label', label);
    this.armor.setAttribute('aria-valuenow', String(shown));
    this.armor.setAttribute('aria-valuemin', '0');
    this.armor.setAttribute('aria-valuemax', '20');
    this.armor.title = label;
    const icons = [];
    for (let i = 0; i < 10; i++) {
      const fill = shown >= i * 2 + 2 ? 'full' : shown === i * 2 + 1 ? 'half' : 'empty';
      icons.push(el('span', { class: `shield ${fill}`, 'aria-hidden': 'true' }));
    }
    this.armor.replaceChildren(...icons, el('em', { text: String(shown), 'aria-hidden': 'true' }));
  }

  /**
   * Health (hearts), food, air (only while it is not full) and the experience bar. Each row is a
   * meter with a text label, and icons change shape as well as colour when they empty.
   */
  updateVitals(v: { health: number; food: number; air: number; maxAir: number; xp: number; eating: number; eatTotal: number; burning?: boolean } | null, visible: boolean): void {
    this.hurtFlash.classList.toggle('burning', !!v?.burning);
    const show = visible && v !== null;
    const { level, progress } = levelOf(v?.xp ?? 0);
    const air10 = v ? Math.ceil((v.air / v.maxAir) * 10) : 10;
    const stamp = show ? `${Math.ceil(v!.health)}|${v!.food}|${air10}|${level}|${progress.toFixed(2)}|${v!.eating}|${v!.eatTotal}` : 'hidden';
    if (stamp === this.lastVitals) return;
    this.lastVitals = stamp;
    this.vitalsEl.hidden = !show;
    this.eatBar.hidden = !show || !v || v.eating <= 0 || v.eatTotal <= 0;
    if (!show || !v) return;
    const row = (host: HTMLElement, value: number, max: number, cls: string, labelKey: string): void => {
      const pts = Math.max(0, Math.ceil(value));
      host.setAttribute('aria-label', t(labelKey, { value: max === 10 ? air10 : pts }));
      host.setAttribute('aria-valuenow', String(max === 10 ? air10 : pts));
      const icons: HTMLElement[] = [];
      for (let i = 0; i < 10; i++) {
        const fill = max === 10 ? (air10 > i ? 'full' : 'empty') : pts >= i * 2 + 2 ? 'full' : pts === i * 2 + 1 ? 'half' : 'empty';
        icons.push(el('span', { class: `${cls} ${fill}`, 'aria-hidden': 'true' }));
      }
      host.replaceChildren(...icons);
    };
    row(this.hearts, v.health, 20, 'heart', 'hud.health');
    this.hearts.classList.toggle('low', v.health <= 4);
    row(this.food, v.food, 20, 'drumstick', 'hud.food');
    this.air.hidden = v.air >= v.maxAir;
    if (!this.air.hidden) row(this.air, v.air, 10, 'bubble', 'hud.air');
    this.xpFill.style.width = `${(progress * 100).toFixed(1)}%`;
    this.xpLevel.textContent = level > 0 ? String(level) : '';
    this.xp.setAttribute('aria-label', t('hud.level', { level }));
    this.xp.setAttribute('aria-valuenow', String(Math.round(progress * 100)));
    if (!this.eatBar.hidden) (this.eatBar.firstElementChild as HTMLElement).style.width = `${((1 - v.eating / v.eatTotal) * 100).toFixed(0)}%`;
  }

  /** Active effects with level and time left, counted down locally between server updates. */
  updateEffects(effects: readonly { id: string; level: number; ticks: number; at: number }[], msPerTick: number): void {
    const now = performance.now();
    const items = effects.map((e) => {
      const secs = Math.max(0, Math.ceil((e.ticks * msPerTick - (now - e.at)) / 1000));
      const time = secs >= 60 ? `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}` : `0:${String(secs).padStart(2, '0')}`;
      return { id: e.id, label: e.level > 1 ? t('effect.level', { name: t(`effect.${e.id}`), level: ROMAN[e.level] ?? String(e.level) }) : t(`effect.${e.id}`), time };
    });
    const stamp = items.map((i) => `${i.label}${i.time}`).join('|');
    if (stamp === this.lastEffects) return;
    this.lastEffects = stamp;
    this.effectsEl.hidden = items.length === 0;
    this.effectsEl.replaceChildren(...items.map((i) => el('li', { class: `effect effect-${i.id}` }, el('span', { class: 'effect-dot', 'aria-hidden': 'true' }), el('span', { text: i.label }), el('em', { text: i.time }))));
  }

  /** A short red flash at the screen edges when hurt (dimmed, not removed, with reduced motion). */
  flashHurt(): void {
    this.hurtFlash.classList.remove('on');
    void this.hurtFlash.offsetWidth;
    this.hurtFlash.classList.add('on');
  }

  updateHotbar(slots: readonly (WireStack | null)[], selected: number): void {
    const stamp = `${JSON.stringify([...slots.slice(0, 9), slots[PLAYER_OFFHAND]])}#${selected}`;
    if (stamp === this.lastHotbar) return;
    const selectionChanged = !this.lastHotbar.endsWith(`#${selected}`) || JSON.stringify(slots[selected]?.item) !== this.lastSelectedItem;
    this.lastHotbar = stamp;
    this.lastSelectedItem = JSON.stringify(slots[selected]?.item);
    this.hotbar.replaceChildren(
      ...slots.slice(0, 9).map((stack, i) => {
        const name = stack ? t(itemNameKey(this.items, stack.item)) : t('hud.empty_slot');
        const slot = el('div', { class: `slot${i === selected ? ' selected' : ''}`, role: 'option', 'aria-selected': String(i === selected), 'aria-label': `${i + 1}: ${name}${stack && stack.count > 1 ? ` ×${stack.count}` : ''}`, title: name });
        renderStack(slot, stack, this.icons, this.items);
        // The number and the thick frame mark selection without relying on colour.
        slot.append(el('span', { class: 'key', text: String(i + 1) }));
        return slot;
      }),
    );
    const off = slots[PLAYER_OFFHAND];
    if (off) {
      const name = `${t('inventory.offhand')}: ${t(itemNameKey(this.items, off.item))}`;
      const slot = el('div', { class: 'slot offhand', role: 'note', 'aria-label': name, title: name });
      renderStack(slot, off, this.icons, this.items);
      this.hotbar.append(slot);
    }
    if (selectionChanged) {
      const held = slots[selected];
      this.itemName.textContent = held ? t(itemNameKey(this.items, held.item)) : '';
      this.itemName.classList.remove('fade');
      void this.itemName.offsetWidth;
      this.itemName.classList.add('fade');
    }
  }

  /**
   * The compass strip: directions and places in the third of a turn ahead, and the name and
   * distance of the place nearest the middle. Null hides it.
   */
  updateCompass(view: { yaw: number; places: { name: string; colour: string; dx: number; dz: number }[] } | null): void {
    if (!view) {
      this.compass.hidden = true;
      return;
    }
    const half = Math.PI / 3;
    const at = (dx: number, dz: number): number => relativeBearing(view.yaw, dx, dz);
    const mark = (angle: number, props: Record<string, string>): HTMLElement | null =>
      Math.abs(angle) > half ? null : el('span', { ...props, style: `left:${((angle / half + 1) * 50).toFixed(1)}%;${props.style ?? ''}` });
    const marks = ([['north', 0, -1], ['east', 1, 0], ['south', 0, 1], ['west', -1, 0]] as const).map(([d, dx, dz]) => mark(at(dx, dz), { class: 'compass-dir', text: t(`compass.${d}`) }));
    let best: { off: number; text: string } | null = null;
    for (const p of view.places) {
      const angle = at(p.dx, p.dz);
      const off = Math.abs(angle);
      marks.push(mark(angle, { class: 'compass-mark', style: `background:${p.colour}` }));
      if (off <= half && (!best || off < best.off)) best = { off, text: t('map.distance', { name: p.name, distance: Math.round(Math.hypot(p.dx, p.dz)) }) };
    }
    const stamp = marks.map((m) => m?.outerHTML ?? '').join('') + (best?.text ?? '');
    if (!this.compass.hidden && stamp === this.compassStamp) return;
    this.compassStamp = stamp;
    this.compass.hidden = false;
    this.compass.replaceChildren(el('div', { class: 'compass-strip' }, ...marks), el('div', { class: 'compass-text', text: best?.text ?? '' }));
  }

  updateCoords(x: number, y: number, z: number, facing: string): void {
    const text = t('hud.coordinates', { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z), facing: t(`direction.${facing}`) });
    if (text === this.lastCoords) return;
    this.lastCoords = text;
    this.coords.textContent = text;
  }

  /** Shows a message. Identical messages arriving in quick succession are collapsed. */
  /** A boss's health bar: shown, updated, or (not visible) removed. */
  updateBossBar(bar: { id: number; name: string; health: number; phase: number; phases: number; shielded: boolean; visible: boolean }): void {
    const key = String(bar.id);
    let row = this.bossBars.querySelector<HTMLElement>(`[data-boss="${key}"]`);
    if (!bar.visible) {
      row?.remove();
      return;
    }
    if (!row) {
      row = el('div', { class: 'boss-bar', 'data-boss': key, role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': '100' }, el('div', { class: 'boss-name' }), el('div', { class: 'boss-track' }, el('span', { class: 'boss-fill' })));
      this.bossBars.append(row);
    }
    const pct = Math.round(Math.max(0, Math.min(1, bar.health)) * 100);
    const label = `${t(bar.name)} · ${t('boss.bar.phase', { phase: bar.phase, phases: bar.phases })}${bar.shielded ? ` · ${t('boss.bar.shielded')}` : ''}`;
    row.querySelector('.boss-name')!.textContent = label;
    (row.querySelector('.boss-fill') as HTMLElement).style.width = `${pct}%`;
    row.classList.toggle('shielded', bar.shielded);
    row.setAttribute('aria-valuenow', String(pct));
    row.setAttribute('aria-label', label);
  }

  /** Every boss bar goes (leaving a dimension). */
  clearBossBars(): void {
    this.bossBars.replaceChildren();
  }

  notice(level: 'info' | 'warn' | 'error', text: string): void {
    const now = performance.now();
    if (text === this.lastNoticeText && now - this.lastNoticeAt < 1500) return;
    this.lastNoticeText = text;
    this.lastNoticeAt = now;
    // The level is conveyed by a text prefix and an icon, not only by colour.
    const prefix = level === 'error' ? `⚠ ${t('notice.prefix.error')} ` : level === 'warn' ? `▲ ${t('notice.prefix.warning')} ` : '';
    const item = el('div', { class: `notice ${level}`, text: prefix + text });
    this.notices.append(item);
    while (this.notices.childElementCount > 5) this.notices.firstElementChild?.remove();
    setTimeout(() => item.remove(), level === 'error' ? 14000 : 6500);
  }

  /** What the controller's buttons do right now, along the bottom edge; empty for none. */
  setPadHints(hints: readonly { button: string; text: string }[]): void {
    const stamp = JSON.stringify(hints);
    if (stamp === this.padHints.dataset.stamp) return;
    this.padHints.dataset.stamp = stamp;
    this.padHints.hidden = hints.length === 0;
    this.padHints.replaceChildren(...hints.map((h) => el('span', {}, el('kbd', { class: 'pad-key', text: h.button }), ` ${h.text}`)));
  }

  /** Describes a sound in words. The same words again only stay longer. */
  caption(text: string, side: 'left' | 'right' | 'here'): void {
    let line = [...this.captions.children].find((c) => c.querySelector('span')?.textContent === text) as HTMLElement | undefined;
    if (!line) {
      line = el('p', {}, el('b'), el('span', { text }), el('b'));
      this.captions.append(line);
      while (this.captions.childElementCount > 6) this.captions.firstElementChild!.remove();
    }
    line.firstElementChild!.textContent = side === 'left' ? '◀' : '';
    line.lastElementChild!.textContent = side === 'right' ? '▶' : '';
    clearTimeout(Number(line.dataset.timer));
    const shown = line;
    line.dataset.timer = String(setTimeout(() => shown.remove(), 3000));
  }

  /** The tutorial's current goal, or null for none. */
  setGoal(text: string | null): void {
    this.goal.hidden = text === null;
    this.goal.textContent = text ?? '';
  }

  setPrompt(text: string | null): void {
    this.prompt.hidden = text === null;
    if (text !== null && this.prompt.textContent !== text) this.prompt.textContent = text;
  }

  toggleDebug(): void {
    this.debugVisible = !this.debugVisible;
    this.debug.hidden = !this.debugVisible;
  }

  updateDebug(info: DebugInfo): void {
    if (!this.debugVisible) return;
    const s = info.server;
    const lines = [
      `Loamwright  ${info.fps.toFixed(0)} fps  (${info.frameMs.toFixed(1)} ms)`,
      `pos  ${info.x.toFixed(2)}  ${info.y.toFixed(2)}  ${info.z.toFixed(2)}   chunk ${Math.floor(info.x / 16)}, ${Math.floor(info.z / 16)}`,
      `facing ${info.facing}   state ${info.moveState}`,
      `biome ${info.biome}`,
      `light  sky ${info.skyLight}  block ${info.blockLight}`,
      `time ${info.dayTime}  day ${info.day}`,
      `target ${info.target || '-'}`,
      `render  ${info.render.drawCalls} draws  ${(info.render.triangles / 1000).toFixed(1)}k tris  ${info.render.sectionsVisible}/${info.render.sectionsTotal} sections  ${(info.render.vertexBytes / 1048576).toFixed(1)} MB`,
      `client  ${info.chunksLoaded} chunks  mesh queue ${info.meshQueue}  mesh ${info.avgMeshMs.toFixed(2)} ms`,
      s ? `server  ${s.tps.toFixed(1)} ticks/s  tick ${s.tickMs.toFixed(2)} ms (max ${s.maxTickMs.toFixed(1)})  light ${s.lightMs.toFixed(1)} ms` : 'server  -',
      s ? `server  ${s.loadedChunks} chunks (${s.readyChunks} ready)  loading ${s.pendingLoads}  saving ${s.pendingSaves}` : '',
    ];
    const text = lines.join('\n');
    if (text !== this.lastDebug) {
      this.lastDebug = text;
      this.debug.textContent = text;
    }
  }
}
