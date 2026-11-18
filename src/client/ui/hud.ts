/**
 * Heads-up display: crosshair, hotbar, coordinates, notices, contextual prompt, debug overlay.
 * Each group can be hidden independently. Values are pushed in by the game loop and elements are
 * only touched when their value actually changed.
 */
import { TintType, type BlockRegistry } from '../../blocks/registry.ts';
import type { DebugInfo } from '../game.ts';
import { t } from '../i18n.ts';
import { TILE } from '../render/textureGen.ts';
import { el } from './dom.ts';

const DEFAULT_TINTS: Record<number, [number, number, number]> = {
  [TintType.Grass]: [131, 196, 90],
  [TintType.GrassMasked]: [131, 196, 90],
  [TintType.Foliage]: [98, 173, 56],
  [TintType.Water]: [63, 134, 217],
};

export const blockNameKey = (id: string): string => `block.${id.replace(':', '.')}`;

/** Renders small block icons from the same baked tiles the world uses. */
export class BlockIcons {
  private readonly cache = new Map<string, string>();
  private readonly blocks: BlockRegistry;
  private readonly tiles: readonly Uint8ClampedArray[];

  constructor(blocks: BlockRegistry, tiles: readonly Uint8ClampedArray[]) {
    this.blocks = blocks;
    this.tiles = tiles;
  }

  url(blockId: string): string {
    const cached = this.cache.get(blockId);
    if (cached !== undefined) return cached;
    let url = '';
    const def = this.blocks.defs.get(blockId);
    if (def) {
      const state = def.defaultState;
      const cube = this.blocks.cubeModel(state);
      const quads = this.blocks.quadModel(state);
      // Side face for cubes (it shows the most character), first quad for models.
      const layer = cube ? cube.layers[3]! : quads?.[0]?.layer;
      const tint = cube ? cube.tints[3]! : (quads?.[0]?.tint ?? TintType.None);
      const tile = layer === undefined ? undefined : this.tiles[layer];
      if (tile) {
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
    }
    this.cache.set(blockId, url);
    return url;
  }
}

export interface HudGroups {
  crosshair: boolean;
  hotbar: boolean;
  coordinates: boolean;
}

export class Hud {
  readonly root: HTMLElement;
  private readonly crosshair: HTMLElement;
  private readonly hotbar: HTMLElement;
  private readonly itemName: HTMLElement;
  private readonly coords: HTMLElement;
  private readonly notices: HTMLElement;
  private readonly prompt: HTMLElement;
  private readonly debug: HTMLElement;
  private readonly icons: BlockIcons;
  private lastHotbar = '';
  private lastCoords = '';
  private lastDebug = '';
  private lastNoticeAt = 0;
  private lastNoticeText = '';
  debugVisible = false;

  constructor(parent: HTMLElement, icons: BlockIcons) {
    this.icons = icons;
    this.crosshair = el('div', { class: 'crosshair', 'aria-hidden': 'true' });
    this.hotbar = el('div', { class: 'hotbar', role: 'listbox', 'aria-label': t('hud.hotbar') });
    this.itemName = el('div', { class: 'item-name', 'aria-hidden': 'true' });
    this.coords = el('div', { class: 'coords' });
    this.notices = el('div', { class: 'notices', role: 'log', 'aria-live': 'polite' });
    this.prompt = el('div', { class: 'prompt', role: 'status' });
    this.debug = el('pre', { class: 'debug', hidden: true });
    this.root = el('div', { class: 'hud', hidden: true }, this.crosshair, this.coords, this.notices, this.prompt, this.itemName, this.hotbar, this.debug);
    parent.append(this.root);
  }

  setVisible(visible: boolean): void {
    this.root.hidden = !visible;
  }

  setGroups(groups: HudGroups): void {
    this.crosshair.hidden = !groups.crosshair;
    this.hotbar.hidden = !groups.hotbar;
    this.itemName.hidden = !groups.hotbar;
    this.coords.hidden = !groups.coordinates;
  }

  updateHotbar(slots: readonly string[], selected: number): void {
    const stamp = `${slots.join('|')}#${selected}`;
    if (stamp === this.lastHotbar) return;
    this.lastHotbar = stamp;
    this.hotbar.replaceChildren(
      ...slots.map((id, i) => {
        const name = t(`block.${id.replace(':', '.')}`);
        const slot = el('div', { class: `slot${i === selected ? ' selected' : ''}`, role: 'option', 'aria-selected': String(i === selected), 'aria-label': `${i + 1}: ${name}`, title: name });
        const url = this.icons.url(id);
        if (url) slot.append(el('img', { src: url, alt: '', draggable: false }));
        // The number and the thick frame mark selection without relying on colour.
        slot.append(el('span', { class: 'key', text: String(i + 1) }));
        return slot;
      }),
    );
    this.itemName.textContent = t(blockNameKey(slots[selected] ?? ''));
    this.itemName.classList.remove('fade');
    void this.itemName.offsetWidth;
    this.itemName.classList.add('fade');
  }

  updateCoords(x: number, y: number, z: number, facing: string): void {
    const text = t('hud.coordinates', { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z), facing: t(`direction.${facing}`) });
    if (text === this.lastCoords) return;
    this.lastCoords = text;
    this.coords.textContent = text;
  }

  /** Shows a message. Identical messages arriving in quick succession are collapsed. */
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
      s ? `server  tick ${s.tickMs.toFixed(2)} ms (max ${s.maxTickMs.toFixed(1)})  light ${s.lightMs.toFixed(1)} ms` : 'server  -',
      s ? `server  ${s.loadedChunks} chunks (${s.readyChunks} ready)  loading ${s.pendingLoads}  saving ${s.pendingSaves}` : '',
    ];
    const text = lines.join('\n');
    if (text !== this.lastDebug) {
      this.lastDebug = text;
      this.debug.textContent = text;
    }
  }
}
