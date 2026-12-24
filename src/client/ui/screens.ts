/**
 * Menu screens. Each screen has an explicit open/close lifecycle managed by `Screens`: opening
 * one gives it input focus, Escape goes back, and only one screen is active at a time.
 * No text is hard-coded here; everything goes through localization keys.
 */
import type { GameMode } from '../../physics/player.ts';
import { DIFFICULTIES, type Difficulty } from '../../survival/vitals.ts';
import type { WorldSummary } from '../../server/save/worldStorage.ts';
import { COLOR_VISION, type ColorVision } from '../colorVision.ts';
import type { Vocabulary } from '../completions.ts';
import { padLabel } from '../gamepad.ts';
import { SKINS, SKIN_PARTS, skinColour } from '../../entities/outfit.ts';
import { drawLogo } from './logo.ts';
import { commandBar } from './commandBar.ts';
import type { CommandInfo } from '../../net/protocol.ts';
import type { LoadStage } from '../game.ts';
import { t } from '../i18n.ts';
import { ACTIONS, DEFAULT_BINDINGS, findConflicts, isPad, rebound, type Action } from '../input.ts';
import { GRAPHICS_PRESETS, PARTICLE_MODES, SETTING_RANGES, SHADOW_MODES, presetOf, type Preset, type NumericSetting, type Settings } from '../settings.ts';
import { BOOK_PAGES, BOOK_PAGE_LENGTH, BOOK_TITLE_LENGTH, SIGN_LINE_LENGTH } from '../../items/decor.ts';
import { advancementProgress, type AdvancementDef } from '../../survival/advancements.ts';
import { button, confirmDialog, el, field, focusFirst, segmented, slider, toggle, trapFocus } from './dom.ts';

export interface PlaceableBlock {
  id: string;
  name: string;
  tags: string[];
}

export interface AppActions {
  listWorlds(): Promise<WorldSummary[]>;
  playWorld(id: string): void;
  createWorld(name: string, seed: string, mode: GameMode, difficulty: Difficulty): void;
  /** Joins a dedicated server; false if that is not an address. */
  joinServer(address: string): boolean;
  suggestedServer(): string;
  /** Whether the open world is on someone else's server. */
  isRemote(): boolean;
  deleteWorld(id: string): Promise<void>;
  renameWorld(id: string, name: string): Promise<void>;
  /** Saves a world to a file on this device. */
  downloadWorld(id: string, name: string): Promise<void>;
  /** Adds a world from a file; resolves with its name. */
  importWorld(file: File): Promise<string>;
  /** When a world was backed up, newest first. */
  listBackups(id: string): Promise<number[]>;
  backupWorld(id: string): Promise<void>;
  /** Brings a backup back as a new world; resolves with its name. */
  restoreBackup(id: string, at: number): Promise<string>;
  resume(): void;
  saveNow(): void;
  quitToTitle(): void;
  settings(): Settings;
  updateSettings(patch: Partial<Settings>): void;
  /** Resolves with the next key/mouse code pressed, or null if cancelled with Escape. */
  captureBinding(): Promise<string | null>;
  placeableBlocks(): PlaceableBlock[];
  iconUrl(id: string): string;
  assignHotbar(id: string): void;
  sendCommand(text: string): void;
  /** Says something to everyone. */
  say(text: string): void;
  commandList(): readonly CommandInfo[];
  /** Names that can follow a command: items, creatures, players. */
  vocabulary(): Vocabulary;
  nextCamera(): void;
  chatLines(): readonly string[];
  lastWorld(): string;
  /** Draws a player with these colours, turned by `yaw` (0 faces the viewer). */
  drawSkin(canvas: HTMLCanvasElement, skin: string, yaw: number): void;
  /** Opens the player's own inventory (builders reach it from the block list). */
  openInventory(): void;
  version(): string;
  /** The inventory window view (owned by the app; the screen only hosts it). */
  inventoryRoot(): HTMLElement;
  /** Builds the map screen's contents. */
  mapRoot(): HTMLElement;
  closeWindow(): void;
  respawn(): void;
  leaveBed(): void;
  /** Display name of a block or item id. */
  itemName(id: string): string;
  /** Opens the statistics screen and asks the server for the numbers. */
  openStats(): void;
  /** Opens the advancements screen; it is filled when the statistics arrive. */
  openAdvancements(): void;
  advancements(): readonly AdvancementDef[];
  /** Sends a sign's new text. */
  saveSign(x: number, y: number, z: number, lines: string[]): void;
  /** Saves the held notebook's pages; with a title, signs it. */
  saveBook(pages: string[], title?: string): void;
}

export interface SignEdit {
  x: number;
  y: number;
  z: number;
  lines: string[];
}

export interface BookView {
  pages: string[];
  title?: string;
  author?: string;
  /** False for signed books (read only). */
  editable: boolean;
}

export type ScreenName = 'title' | 'worlds' | 'world' | 'create' | 'join' | 'settings' | 'pause' | 'credits' | 'skins' | 'palette' | 'command' | 'loading' | 'error' | 'window' | 'death' | 'sleep' | 'stats' | 'advancements' | 'map' | 'sign' | 'book';

/** General statistics in display order. */
const STAT_ORDER = ['play_time', 'distance_walked', 'distance_sprinted', 'distance_swum', 'distance_flown', 'distance_fallen', 'jumps', 'blocks_placed', 'food_eaten', 'damage_taken', 'deaths', 'times_slept', 'trades'] as const;

export const formatCode = (code: string): string => {
  if (code.startsWith('Pad')) return padLabel(code);
  if (code.startsWith('Mouse')) return t(`input.mouse.${code.slice(5)}`);
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  return code.replace(/([a-z])([A-Z])/g, '$1 $2');
};

/** Shows how a task went, in words, and then runs `after`. */
const report = async (line: HTMLElement, task: Promise<string>, after?: () => void): Promise<void> => {
  line.hidden = false;
  line.className = 'hint';
  line.textContent = t('ui.working');
  try {
    line.textContent = await task;
    after?.();
  } catch (e) {
    line.className = 'error-text';
    line.textContent = e instanceof Error ? e.message : String(e);
  }
};

export class Screens {
  private readonly host: HTMLElement;
  private readonly actions: AppActions;
  private stack: { name: ScreenName; node: HTMLElement }[] = [];
  private loadingBar: HTMLElement | null = null;
  private loadingText: HTMLElement | null = null;
  /** Called whenever the active screen changes (null = no menu open). */
  onChange: ((active: ScreenName | null) => void) | null = null;

  constructor(host: HTMLElement, actions: AppActions) {
    this.host = host;
    this.actions = actions;
  }

  get active(): ScreenName | null {
    return this.stack[this.stack.length - 1]?.name ?? null;
  }

  /** Opens a screen on top of the current one (Back returns to it). */
  open(name: ScreenName, arg?: unknown): void {
    const node = this.build(name, arg);
    node.classList.add('screen', `screen-${name}`);
    node.setAttribute('role', name === 'loading' ? 'status' : 'dialog');
    trapFocus(node);
    for (const s of this.stack) s.node.hidden = true;
    this.stack.push({ name, node });
    this.host.append(node);
    focusFirst(node);
    this.onChange?.(name);
  }

  /** Replaces every open screen with this one. */
  show(name: ScreenName, arg?: unknown): void {
    this.clear(false);
    this.open(name, arg);
  }

  back(): void {
    const top = this.stack.pop();
    if (!top) return;
    top.node.remove();
    const next = this.stack[this.stack.length - 1];
    if (next) {
      next.node.hidden = false;
      focusFirst(next.node);
    }
    this.onChange?.(next?.name ?? null);
  }

  clear(notify = true): void {
    for (const s of this.stack) s.node.remove();
    this.stack = [];
    this.loadingBar = this.loadingText = null;
    if (notify) this.onChange?.(null);
  }

  /** Handles Escape for the active screen. Returns true if it was consumed. */
  escape(): boolean {
    const name = this.active;
    if (!name) return false;
    if (name === 'loading' || name === 'title' || name === 'error' || name === 'death') return true;
    if (name === 'sleep') {
      this.actions.leaveBed();
      return true;
    }
    if (name === 'pause') {
      this.actions.resume();
      return true;
    }
    if (name === 'window') {
      this.actions.closeWindow();
      return true;
    }
    if (name === 'sign' || name === 'book') {
      // Leaving saves what was written.
      this.closeEditor?.();
      return true;
    }
    if (name === 'palette' || name === 'command' || (name === 'map' && this.stack.length === 1)) {
      this.clear();
      this.actions.resume();
      return true;
    }
    this.back();
    return true;
  }

  setLoading(stage: LoadStage, done: number, total: number): void {
    if (!this.loadingBar || !this.loadingText) return;
    const fraction = total > 0 ? done / total : 0;
    // Three stages share one bar; each owns a third, so it only ever moves forward.
    const base = stage === 'opening' ? 0 : stage === 'terrain' ? 1 / 3 : stage === 'meshing' ? 2 / 3 : 1;
    const value = Math.min(1, base + (stage === 'ready' ? 0 : fraction / 3));
    this.loadingBar.style.width = `${(value * 100).toFixed(1)}%`;
    this.loadingBar.parentElement!.setAttribute('aria-valuenow', String(Math.round(value * 100)));
    this.loadingText.textContent = t(`loading.${stage}`, { done, total });
  }

  private build(name: ScreenName, arg: unknown): HTMLElement {
    switch (name) {
      case 'title':
        return this.title();
      case 'worlds':
        return this.worlds();
      case 'world':
        return this.world(arg as WorldSummary);
      case 'create':
        return this.create();
      case 'join':
        return this.join();
      case 'settings':
        return this.settings(arg as string | undefined);
      case 'pause':
        return this.pause();
      case 'skins':
        return this.skins();
      case 'credits':
        return this.credits();
      case 'palette':
        return this.palette();
      case 'command':
        return this.command((arg as string | undefined) ?? '');
      case 'loading':
        return this.loading(String(arg ?? ''));
      case 'error':
        return this.error(arg as { title: string; detail: string });
      case 'death':
        return this.death(arg as { cause: string; level: number; creature?: string });
      case 'sleep':
        return this.sleep();
      case 'stats':
        return this.stats();
      case 'advancements':
        return this.advancements();
      case 'map':
        return this.panel('map.title', this.actions.mapRoot(), button('ui.close', () => void this.escape(), { variant: 'quiet', id: 'btn-map-close' }));
      case 'window':
        return el('div', { class: 'window-host' }, this.actions.inventoryRoot());
      case 'sign':
        return this.sign(arg as SignEdit);
      case 'book':
        return this.book(arg as BookView);
    }
  }

  /** Saves and closes the open sign or book editor (set while one is open). */
  private closeEditor: (() => void) | null = null;

  private sign(edit: SignEdit): HTMLElement {
    const inputs = edit.lines.map((line, i) => el('input', { type: 'text', value: line, maxLength: SIGN_LINE_LENGTH, autocomplete: 'off', spellcheck: false, class: 'sign-line', 'aria-label': t('sign.line', { n: i + 1 }) }));
    const done = (): void => {
      this.closeEditor = null;
      this.actions.saveSign(edit.x, edit.y, edit.z, inputs.map((i) => i.value));
      this.clear();
      this.actions.resume();
    };
    this.closeEditor = done;
    // Enter moves to the next line; on the last line it finishes.
    inputs.forEach((input, i) =>
      input.addEventListener('keydown', (e: KeyboardEvent) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        if (i < inputs.length - 1) inputs[i + 1]!.focus();
        else done();
      }),
    );
    return this.panel('sign.title', el('div', { class: 'sign-board' }, ...inputs), button('sign.done', done, { variant: 'primary', id: 'btn-sign-done' }));
  }

  private book(view: BookView): HTMLElement {
    const pages = view.pages.length > 0 ? [...view.pages] : [''];
    let page = 0;
    const counter = el('p', { class: 'hint book-counter', role: 'status' });
    const text = el('textarea', { class: 'book-page', maxLength: BOOK_PAGE_LENGTH, rows: 12, spellcheck: true, 'aria-label': t('book.page', { n: 1, count: pages.length }) }) as HTMLTextAreaElement;
    text.readOnly = !view.editable;
    const show = (): void => {
      text.value = pages[page] ?? '';
      counter.textContent = t('book.page', { n: page + 1, count: pages.length });
      text.setAttribute('aria-label', counter.textContent);
      prev.disabled = page === 0;
      next.disabled = page >= pages.length - 1;
    };
    text.addEventListener('input', () => (pages[page] = text.value));
    const prev = button('book.prev', () => {
      page = Math.max(0, page - 1);
      show();
    });
    const next = button('book.next', () => {
      page = Math.min(pages.length - 1, page + 1);
      show();
    });
    const finish = (title?: string): void => {
      this.closeEditor = null;
      if (view.editable) this.actions.saveBook(pages, title);
      this.clear();
      this.actions.resume();
    };
    this.closeEditor = () => finish();
    const controls = el('div', { class: 'row' }, prev, next);
    const children: (Node | null)[] = [];
    if (view.title) children.push(el('p', { class: 'hint', text: t('book.by', { author: view.author ?? '?' }) }));
    children.push(text, counter, controls);
    if (view.editable) {
      const add = button('book.add_page', () => {
        if (pages.length >= BOOK_PAGES) return;
        pages.push('');
        page = pages.length - 1;
        show();
        text.focus();
      });
      const titleInput = el('input', { type: 'text', maxLength: BOOK_TITLE_LENGTH, autocomplete: 'off', 'aria-label': t('book.sign_title') });
      const signRow = el('div', { class: 'book-sign', hidden: true }, el('label', { text: t('book.sign_title') }, titleInput), el('p', { class: 'hint', text: t('book.sign_warning') }), button('book.sign_confirm', () => {
        if (titleInput.value.trim()) finish(titleInput.value.trim());
      }, { variant: 'primary' }));
      controls.append(add, button('book.sign', () => {
        signRow.hidden = false;
        titleInput.focus();
      }));
      children.push(signRow);
    }
    children.push(button('book.done', () => finish(), { variant: view.editable ? undefined : 'primary', id: 'btn-book-done' }));
    queueMicrotask(show);
    const panel = el('div', { class: 'panel book-panel' }, el('h1', { text: view.title ?? t('book.title') }));
    for (const c of children) if (c) panel.append(c);
    show();
    return el('div', { 'aria-label': view.title ?? t('book.title') }, panel);
  }

  private panel(titleKey: string, ...children: (Node | null)[]): HTMLElement {
    const panel = el('div', { class: 'panel' }, el('h1', { text: t(titleKey) }));
    for (const c of children) if (c) panel.append(c);
    return el('div', { 'aria-label': t(titleKey) }, panel);
  }

  private title(): HTMLElement {
    const logo = el('canvas', { 'aria-hidden': 'true' });
    drawLogo(logo, t('title.name'));
    const status = el('p', { class: 'title-status', role: 'status' });
    // Browsers only let a page close itself in some cases; otherwise say that it is safe to.
    const quit = (): void => {
      window.close();
      setTimeout(() => (status.textContent = t('title.quit_hint')), 150);
    };
    const icon = (glyph: string, label: string, open: () => void): HTMLElement => el('button', { type: 'button', class: 'btn title-icon', text: glyph, title: t(label), 'aria-label': t(label), onclick: open });
    return el(
      'div',
      { 'aria-label': t('title.name') },
      el(
        'div',
        { class: 'title' },
        el('h1', { class: 'title-logo', 'aria-label': t('title.name') }, logo, el('span', { class: 'splash', 'aria-hidden': 'true', text: t(`title.splash.${Math.floor(Math.random() * 12)}`) })),
        el(
          'div',
          { class: 'title-buttons' },
          button('title.worlds', () => this.open('worlds'), { id: 'btn-worlds' }),
          button('title.join', () => this.open('join'), { id: 'btn-join' }),
          button('title.skins', () => this.open('skins'), { id: 'btn-skins' }),
          el('div', { class: 'title-row' }, icon('i', 'title.credits', () => this.open('credits')), button('title.settings', () => this.open('settings'), { id: 'btn-settings' }), button('title.quit', quit, { id: 'btn-quit-game' }), icon('☺', 'settings.tab.accessibility', () => this.open('settings', 'settings.tab.accessibility'))),
          status,
        ),
      ),
      el('p', { class: 'title-version', text: `${t('title.name')} ${this.actions.version()}` }),
      el('p', { class: 'title-tagline', text: t('title.tagline') }),
    );
  }

  /** Choosing how the player looks: a ready-made skin, or a colour for each part. */
  private skins(): HTMLElement {
    const a = this.actions;
    let yaw = 0.4;
    let skin = a.settings().skin;
    const big = el('canvas', { class: 'skin-figure', width: 132, height: 240, role: 'img', 'aria-label': t('skins.preview') });
    const colours = SKIN_PARTS.map((part) => el('input', { type: 'color', id: `skin-${part}`, oninput: () => set(colours.map((c) => c.value.slice(1)).join('')) }));
    const presets = Object.entries(SKINS).map(([name, value]) => {
      const small = el('canvas', { width: 44, height: 80 });
      a.drawSkin(small, value, 0.4);
      return { value, button: el('button', { type: 'button', class: 'btn skin-choice', 'data-skin': name, onclick: () => set(value) }, small, el('span', { text: t(`skins.${name}`) })) };
    });
    const show = (): void => {
      a.drawSkin(big, skin, yaw);
      SKIN_PARTS.forEach((part, i) => (colours[i]!.value = `#${skinColour(skin, part)}`));
      for (const p of presets) p.button.setAttribute('aria-pressed', String(p.value === skin));
    };
    const set = (value: string): void => {
      skin = value;
      a.updateSettings({ skin });
      show();
    };
    const turn = (by: number): void => {
      yaw += by;
      a.drawSkin(big, skin, yaw);
    };
    big.addEventListener('pointerdown', (e) => big.setPointerCapture(e.pointerId));
    big.addEventListener('pointermove', (e) => big.hasPointerCapture(e.pointerId) && turn(-e.movementX * 0.02));
    show();
    return this.panel(
      'skins.title',
      el('p', { class: 'hint', text: t('skins.hint') }),
      el(
        'div',
        { class: 'skin-editor' },
        el('div', { class: 'skin-preview' }, big, el('div', { class: 'row' }, el('button', { type: 'button', class: 'btn', text: '◀', 'aria-label': t('skins.turn_left'), onclick: () => turn(0.5) }), el('button', { type: 'button', class: 'btn', text: '▶', 'aria-label': t('skins.turn_right'), onclick: () => turn(-0.5) }))),
        el('div', {}, el('div', { class: 'skin-choices' }, ...presets.map((p) => p.button)), el('div', { class: 'skin-colours' }, ...SKIN_PARTS.map((part, i) => el('label', {}, colours[i]!, el('span', { text: t(`skins.part.${part}`) }))))),
      ),
      el(
        'div',
        { class: 'row' },
        button('ui.done', () => this.back(), { variant: 'primary', id: 'btn-skin-done' }),
        button('skins.random', () => set(SKIN_PARTS.map(() => Math.floor(Math.random() * 0x1000000).toString(16).padStart(6, '0')).join('')), { id: 'btn-skin-random' }),
      ),
    );
  }

  private worlds(): HTMLElement {
    const list = el('div', { class: 'world-list', role: 'list', 'aria-busy': 'true' }, el('p', { text: t('worlds.loading') }));
    const refresh = (): void => {
      void this.actions.listWorlds().then(
        (worlds) => {
          list.setAttribute('aria-busy', 'false');
          if (worlds.length === 0) {
            list.replaceChildren(el('p', { class: 'hint', text: t('worlds.empty') }));
            return;
          }
          list.replaceChildren(...worlds.map((w) => this.worldRow(w)));
        },
        (e: unknown) => list.replaceChildren(el('p', { class: 'error-text', text: t('worlds.list_failed', { detail: e instanceof Error ? e.message : String(e) }) })),
      );
    };
    refresh();
    this.refreshWorlds = refresh;
    const status = el('p', { class: 'hint', role: 'status', hidden: true });
    const file = el('input', { type: 'file', accept: '.lwworld', hidden: true, id: 'world-file', onchange: () => {
      const picked = file.files?.[0];
      file.value = '';
      if (picked) void report(status, this.actions.importWorld(picked).then((name) => t('worlds.imported', { name })), refresh);
    } });
    const last = this.actions.lastWorld();
    return this.panel('worlds.title', last ? button('title.continue', () => this.actions.playWorld(last), { variant: 'primary', id: 'btn-continue' }) : null, list, status, file, el('div', { class: 'row' }, button('worlds.create', () => this.open('create'), { variant: 'primary', id: 'btn-new-world' }), button('worlds.import', () => file.click(), { id: 'btn-import-world' }), button('ui.back', () => this.back(), { variant: 'quiet' })));
  }

  private refreshWorlds: () => void = () => {};

  /** Everything about one world except playing it. */
  private world(w: WorldSummary): HTMLElement {
    const title = w.meta?.name ?? w.id;
    const status = el('p', { class: 'hint', role: 'status', hidden: true });
    const backups = el('div', { class: 'world-list', role: 'list' });
    const refresh = (): void => {
      void this.actions.listBackups(w.id).then((times) =>
        backups.replaceChildren(
          ...(times.length > 0
            ? times.map((at) => el('div', { class: 'world', role: 'listitem' }, el('span', { text: new Date(at).toLocaleString() }), button('worlds.restore', () => void report(status, this.actions.restoreBackup(w.id, at).then((name) => t('worlds.restored', { name })), this.refreshWorlds))))
            : [el('p', { class: 'hint', text: t('worlds.no_backups') })]),
        ),
      );
    };
    refresh();
    const name = el('input', { type: 'text', maxLength: 64, value: title, id: 'world-rename', onchange: () => {
      const next = name.value.trim();
      if (next) void report(status, this.actions.renameWorld(w.id, next).then(() => t('worlds.renamed', { name: next })), this.refreshWorlds);
    } });
    return this.panel(
      'worlds.manage_title',
      w.meta ? field('worlds.name', name) : el('p', { class: 'error-text', text: t('worlds.damaged', { detail: w.error ?? '' }) }),
      el('h2', { text: t('worlds.backups') }),
      el('p', { class: 'hint', text: t('worlds.backups_hint') }),
      backups,
      status,
      el(
        'div',
        { class: 'row' },
        w.meta ? button('worlds.backup_now', () => void report(status, this.actions.backupWorld(w.id).then(() => t('worlds.backed_up')), refresh), { id: 'btn-backup-world' }) : null,
        w.meta ? button('worlds.download', () => void report(status, this.actions.downloadWorld(w.id, name.value.trim() || title).then(() => t('worlds.downloaded'))), { id: 'btn-download-world' }) : null,
        button('worlds.delete', () => void this.confirmDelete(w.id, title, () => {
          this.back();
          this.refreshWorlds();
        }), { variant: 'danger', id: 'btn-delete-world' }),
        button('ui.back', () => this.back(), { variant: 'quiet' }),
      ),
    );
  }

  private worldRow(w: WorldSummary): HTMLElement {
    const meta = w.meta;
    if (!meta) {
      return el(
        'div',
        { class: 'world damaged', role: 'listitem' },
        el('div', { class: 'world-info' }, el('strong', { text: w.id }), el('span', { class: 'error-text', text: t('worlds.damaged', { detail: w.error ?? '' }) })),
        button('worlds.manage', () => this.open('world', w)),
      );
    }
    const played = new Date(meta.lastPlayedAt).toLocaleString();
    const minutes = Math.round(meta.playTimeTicks / 20 / 60);
    return el(
      'div',
      { class: 'world', role: 'listitem' },
      el(
        'div',
        { class: 'world-info' },
        el('strong', { text: meta.name }),
        el('span', { class: 'hint', text: t('worlds.details', { played, minutes, mode: t(`mode.${meta.defaultMode}`), version: meta.generationVersion }) }),
      ),
      el(
        'div',
        { class: 'row' },
        button('worlds.play', () => this.actions.playWorld(meta.id), { variant: 'primary' }),
        button('worlds.manage', () => this.open('world', w)),
      ),
    );
  }

  private async confirmDelete(id: string, name: string, refresh: () => void): Promise<void> {
    if (!(await confirmDialog(this.host, 'worlds.delete_title', 'worlds.delete_body', 'worlds.delete_confirm', { name }))) return;
    await this.actions.deleteWorld(id);
    refresh();
  }

  private create(): HTMLElement {
    const name = el('input', { type: 'text', maxLength: 64, value: t('create.default_name'), autofocus: true, id: 'world-name' });
    const seed = el('input', { type: 'text', maxLength: 64, placeholder: t('create.seed_placeholder'), id: 'world-seed', autocomplete: 'off', spellcheck: false });
    const mode = el('select', { id: 'world-mode' }, el('option', { value: 'survive', text: t('mode.survive') }), el('option', { value: 'build', text: t('mode.build') }), el('option', { value: 'adventure', text: t('mode.adventure') }), el('option', { value: 'spectate', text: t('mode.spectate') }));
    const difficulty = el('select', { id: 'world-difficulty' }, ...DIFFICULTIES.map((d) => el('option', { value: d, text: t(`difficulty.${d}`), selected: d === 'normal' })));
    const submit = (): void => this.actions.createWorld(name.value, seed.value, mode.value as GameMode, difficulty.value as Difficulty);
    const form = el(
      'form',
      {
        onsubmit: (e: Event) => {
          e.preventDefault();
          submit();
        },
      },
      field('create.name', name),
      field('create.seed', seed, 'create.seed_hint'),
      field('create.mode', mode, 'create.mode_hint'),
      field('create.difficulty', difficulty, 'create.difficulty_hint'),
      el('div', { class: 'row' }, el('button', { type: 'submit', class: 'btn primary', text: t('create.submit'), id: 'btn-create' }), button('ui.back', () => this.back(), { variant: 'quiet' })),
    );
    return this.panel('create.title', form);
  }

  /** Direct connect to a dedicated server. */
  private join(): HTMLElement {
    const a = this.actions;
    const address = el('input', { type: 'text', maxLength: 200, value: a.suggestedServer(), autofocus: true, id: 'server-address', autocomplete: 'off', spellcheck: false, autocapitalize: 'none', inputMode: 'url' });
    const name = el('input', { type: 'text', maxLength: 24, value: a.settings().playerName, id: 'server-name', autocomplete: 'off' });
    const problem = el('p', { class: 'error-text', role: 'alert', hidden: true, text: t('join.bad_address') });
    const form = el(
      'form',
      {
        onsubmit: (e: Event) => {
          e.preventDefault();
          a.updateSettings({ playerName: name.value });
          problem.hidden = a.joinServer(address.value);
        },
      },
      field('join.address', address, location.protocol === 'https:' ? 'join.address_hint_secure' : 'join.address_hint'),
      field('settings.player_name', name, 'join.name_hint'),
      problem,
      el('div', { class: 'row' }, el('button', { type: 'submit', class: 'btn primary', text: t('join.submit'), id: 'btn-join-server' }), button('ui.back', () => this.back(), { variant: 'quiet' })),
    );
    return this.panel('join.title', form);
  }

  /** Shown when the player dies; the only ways on are respawning or leaving the world. */
  private death(info: { cause: string; level: number; creature?: string }): HTMLElement {
    return this.panel(
      'death.title',
      el('p', { class: 'death-cause', text: t(`deaths.${info.cause}`, { name: t('death.you'), creature: info.creature ?? '' }) }),
      el('p', { class: 'hint', text: t('death.items') }),
      el('p', { class: 'hint', text: t('death.lost_level', { level: info.level }) }),
      button('death.respawn', () => this.actions.respawn(), { variant: 'primary', id: 'btn-respawn' }),
      button('death.quit', () => this.actions.quitToTitle(), { id: 'btn-death-quit' }),
    );
  }

  /** In bed: the world fades to dark; the night passes once everyone is asleep. */
  private sleep(): HTMLElement {
    const node = el(
      'div',
      { class: 'sleep-overlay' },
      el('div', { class: 'sleep-panel' }, el('p', { class: 'sleep-text', text: t('bed.sleeping') }), el('p', { class: 'hint', text: t('bed.waiting') }), button('bed.leave', () => this.actions.leaveBed(), { id: 'btn-leave-bed' })),
    );
    return node;
  }

  private statsBody: HTMLElement | null = null;

  private stats(): HTMLElement {
    this.statsBody = el('div', { class: 'stats-body', 'aria-live': 'polite' }, el('p', { class: 'hint', text: t('loading.title') }));
    return this.panel('stats.title', this.statsBody, button('ui.back', () => this.back(), { variant: 'quiet', id: 'btn-stats-back' }));
  }

  /** Fills the statistics screen once the numbers arrive. */
  updateStats(values: Record<string, number>): void {
    if (this.active === 'advancements') this.fillAdvancements(values);
    if (!this.statsBody || this.active !== 'stats') return;
    const fmt = (key: string, v: number): string => {
      if (key === 'play_time') {
        const m = Math.floor(v / 20 / 60);
        return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
      }
      if (key.startsWith('distance_')) return v >= 100000 ? `${(v / 100000).toFixed(2)} km` : `${(v / 100).toFixed(1)} m`;
      if (key === 'damage_taken') return (v / 10).toFixed(1);
      return Math.floor(v).toLocaleString();
    };
    const rows = (pairs: [string, string][]): HTMLElement =>
      el('dl', { class: 'stats-list' }, ...pairs.flatMap(([k, v]) => [el('dt', { text: k }), el('dd', { text: v })]));
    const general = STAT_ORDER.map((k): [string, string] => [t(`stats.${k}`), fmt(k, values[k] ?? 0)]);
    const sum = (prefix: string): number => Object.entries(values).reduce((n, [k, v]) => (k.startsWith(prefix) ? n + v : n), 0);
    general.push([t('stats.blocks_mined'), fmt('', sum('mined:'))], [t('stats.items_crafted'), fmt('', sum('crafted:'))]);
    const top = (prefix: string): [string, string][] =>
      Object.entries(values)
        .filter(([k]) => k.startsWith(prefix))
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([k, v]) => [this.actions.itemName(k.slice(prefix.length)), fmt('', v)]);
    const mined = top('mined:');
    const crafted = top('crafted:');
    this.statsBody.replaceChildren(
      el('h2', { text: t('stats.general') }),
      rows(general),
      el('h2', { text: t('stats.mined') }),
      mined.length ? rows(mined) : el('p', { class: 'hint', text: t('stats.none') }),
      el('h2', { text: t('stats.crafted') }),
      crafted.length ? rows(crafted) : el('p', { class: 'hint', text: t('stats.none') }),
    );
  }

  private advancements(): HTMLElement {
    this.statsBody = el('div', { class: 'stats-body', 'aria-live': 'polite' }, el('p', { class: 'hint', text: t('loading.title') }));
    return this.panel('advancements.title', this.statsBody, button('ui.back', () => this.back(), { variant: 'quiet', id: 'btn-advancements-back' }));
  }

  private fillAdvancements(values: Record<string, number>): void {
    const defs = this.actions.advancements();
    let earned = 0;
    const rows = defs.map((d) => {
      const progress = advancementProgress(d, values);
      if (progress >= 1) earned++;
      return el(
        'li',
        { class: progress >= 1 ? 'advancement earned' : 'advancement' },
        el('img', { src: this.actions.iconUrl(d.icon), alt: '', width: 32, height: 32 }),
        el('div', {}, el('strong', { text: t(`advancement.${d.id}`) }), el('p', { class: 'hint', text: t(`advancement.${d.id}.hint`) })),
        el('span', { class: 'advancement-state', text: progress >= 1 ? t('advancements.earned') : (d.count ?? 1) > 1 ? `${Math.floor(progress * 100)}%` : '' }),
      );
    });
    this.statsBody?.replaceChildren(el('p', { text: t('advancements.count', { done: earned, total: defs.length }) }), el('ul', { class: 'advancement-list' }, ...rows));
  }

  private pause(): HTMLElement {
    return this.panel(
      'pause.title',
      button('pause.resume', () => this.actions.resume(), { variant: 'primary', id: 'btn-resume' }),
      button('pause.chat', () => this.show('command'), { id: 'btn-pause-chat' }),
      button('pause.advancements', () => this.actions.openAdvancements(), { id: 'btn-pause-advancements' }),
      button('map.title', () => this.open('map'), { id: 'btn-pause-map' }),
      button('pause.stats', () => this.actions.openStats(), { id: 'btn-pause-stats' }),
      button('title.settings', () => this.open('settings'), { id: 'btn-pause-settings' }),
      button('action.camera', () => {
        this.actions.nextCamera();
        this.actions.resume();
      }, { id: 'btn-pause-camera' }),
      this.actions.isRemote() ? null : button('pause.save', () => this.actions.saveNow()),
      button(this.actions.isRemote() ? 'pause.leave' : 'pause.quit', () => this.actions.quitToTitle(), { id: 'btn-quit', variant: 'danger' }),
    );
  }

  private credits(): HTMLElement {
    return this.panel('credits.title', el('p', { text: t('credits.body') }), el('p', { class: 'hint', text: t('credits.assets') }), button('ui.back', () => this.back(), { variant: 'quiet' }));
  }

  private loading(worldName: string): HTMLElement {
    this.loadingBar = el('div', { class: 'bar-fill' });
    this.loadingText = el('p', { class: 'loading-text', text: t('loading.opening', { done: 0, total: 1 }) });
    return this.panel(
      'loading.title',
      worldName ? el('p', { class: 'hint', text: worldName }) : null,
      el('div', { class: 'bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '0', 'aria-label': t('loading.title') }, this.loadingBar),
      this.loadingText,
    );
  }

  private error(info: { title: string; detail: string }): HTMLElement {
    return this.panel(
      'error.title',
      el('p', { class: 'error-text', text: info.title }),
      info.detail ? el('pre', { class: 'error-detail', text: info.detail }) : null,
      button('error.back_to_title', () => this.actions.quitToTitle(), { variant: 'primary' }),
    );
  }

  private command(start: string): HTMLElement {
    const bar = commandBar(start, {
      commands: () => this.actions.commandList(),
      vocabulary: () => this.actions.vocabulary(),
      chatLines: () => this.actions.chatLines(),
      send: (text) => {
        if (text.startsWith('/')) {
          if (text.length > 1) this.actions.sendCommand(text);
        } else if (text) this.actions.say(text);
        this.clear();
        this.actions.resume();
      },
    });
    this.refreshCommands = bar.refresh;
    return el('div', { 'aria-label': t('command.label') }, bar.root);
  }

  /** Call when the list of commands has arrived. */
  refreshCommands: () => void = () => {};

  private palette(): HTMLElement {
    const all = this.actions.placeableBlocks();
    const grid = el('div', { class: 'palette-grid', role: 'listbox', 'aria-label': t('palette.title') });
    const count = el('p', { class: 'hint', role: 'status' });
    const render = (query: string): void => {
      const q = query.trim().toLowerCase();
      const matches = all.filter((b) => q === '' || b.name.toLowerCase().includes(q) || b.id.includes(q) || b.tags.some((tag) => tag.includes(q)));
      count.textContent = t('palette.count', { count: matches.length });
      grid.replaceChildren(
        ...matches.map((b) => {
          const url = this.actions.iconUrl(b.id);
          return el(
            'button',
            { type: 'button', class: 'palette-item', role: 'option', title: b.name, 'aria-label': b.name, 'data-block': b.id, onclick: () => {
              this.actions.assignHotbar(b.id);
              this.clear();
              this.actions.resume();
            } },
            url ? el('img', { src: url, alt: '', draggable: false }) : null,
            el('span', { text: b.name }),
          );
        }),
      );
    };
    const search = el('input', { type: 'search', placeholder: t('palette.search'), 'aria-label': t('palette.search'), autofocus: true, oninput: () => render(search.value) });
    render('');
    return this.panel('palette.title', el('p', { class: 'hint', text: t('palette.hint') }), search, count, grid, el('div', { class: 'row' }, button('palette.inventory', () => this.actions.openInventory(), { id: 'btn-own-inventory' }), button('ui.close', () => {
      this.clear();
      this.actions.resume();
    }, { variant: 'quiet' })));
  }

  private settings(tab?: string): HTMLElement {
    const a = this.actions;
    const s = structuredClone(a.settings());
    const numeric = (key: NumericSetting, labelKey: string, format: (v: number) => string = String, hint?: string): HTMLElement => {
      const sl = slider(s[key], SETTING_RANGES[key], (v) => a.updateSettings({ [key]: v }), format);
      return field(labelKey, sl.root, hint, sl.input);
    };
    const flag = (key: keyof Settings, labelKey: string, hint?: string): HTMLElement => field(labelKey, toggle(s[key] as boolean, (v) => a.updateSettings({ [key]: v })), hint);
    const choice = <T extends string>(labelKey: string, value: T | null, options: readonly T[], textKey: string, pick: (v: T) => void, hint?: string, id?: string): HTMLElement => {
      const row = segmented(value, options.map((o) => ({ value: o, label: t(`${textKey}.${o}`) })), pick);
      if (id) row.id = id;
      return field(labelKey, row, hint);
    };
    const group = (titleKey: string, ...fields: HTMLElement[]): HTMLElement => el('fieldset', { class: 'field-group' }, el('legend', { text: t(titleKey) }), ...fields);
    const percent = (v: number): string => `${Math.round(v * 100)}%`;

    const colorVision = el('select', { onchange: () => a.updateSettings({ colorVision: colorVision.value as ColorVision }) }, ...COLOR_VISION.map((c) => el('option', { value: c, text: t(`settings.color_vision.${c}`) })));
    colorVision.value = s.colorVision;

    const tabs: { key: string; content: () => HTMLElement }[] = [
      {
        key: 'settings.tab.video',
        content: () =>
          el(
            'div',
            {},
            group(
              'settings.group.quality',
              choice('settings.preset', presetOf(a.settings()), Object.keys(GRAPHICS_PRESETS) as Preset[], 'settings.preset', (p) => {
                a.updateSettings(GRAPHICS_PRESETS[p]);
                Object.assign(s, a.settings());
                select(0);
                body.querySelector<HTMLElement>('#graphics-preset [aria-checked="true"]')?.focus();
              }, 'settings.preset_hint', 'graphics-preset'),
              numeric('renderDistance', 'settings.render_distance', (v) => t('settings.chunks', { count: v }), 'settings.render_distance_hint'),
              numeric('pixelRatio', 'settings.resolution', percent, 'settings.resolution_hint'),
              numeric('anisotropy', 'settings.anisotropy', (v) => `${v}x`),
            ),
            group(
              'settings.group.effects',
              choice('settings.shadows', a.settings().shadows, SHADOW_MODES, 'settings.shadows', (shadows) => a.updateSettings({ shadows }), 'settings.shadows_hint'),
              choice('settings.particles', a.settings().particles, PARTICLE_MODES, 'settings.particles', (particles) => a.updateSettings({ particles })),
              flag('clouds', 'settings.clouds'),
              flag('fancyWater', 'settings.fancy_water'),
              flag('ambientOcclusion', 'settings.ambient_occlusion', 'settings.ambient_occlusion_hint'),
            ),
            group('settings.group.view', numeric('fov', 'settings.fov', (v) => `${v}°`), numeric('gamma', 'settings.gamma', (v) => v.toFixed(2))),
          ),
      },
      {
        key: 'settings.tab.audio',
        content: () =>
          el(
            'div',
            {},
            group('settings.group.volume', numeric('volume', 'settings.volume', percent), numeric('effectsVolume', 'settings.volume_effects', percent), numeric('ambienceVolume', 'settings.volume_ambience', percent), numeric('musicVolume', 'settings.volume_music', percent)),
            group('settings.group.captions', flag('captions', 'settings.captions', 'settings.captions_hint')),
          ),
      },
      {
        key: 'settings.tab.controls',
        content: () => {
          const list = el('div', { class: 'bindings' });
          const warning = el('p', { class: 'error-text', role: 'status' });
          const render = (): void => {
            const bindings = a.settings().bindings;
            const conflicts = findConflicts(bindings);
            warning.textContent = conflicts.length > 0 ? t('settings.binding_conflict', { keys: conflicts.map((c) => `${formatCode(c.code)} (${c.actions.map((x) => t(`action.${x}`)).join(', ')})`).join('; ') }) : '';
            list.replaceChildren(
              ...ACTIONS.map((action: Action) => {
                const current = bindings[action];
                const rebind = button('settings.rebind', () => {
                  rebind.textContent = t('settings.press_key');
                  void a.captureBinding().then((code) => {
                    if (code) a.updateSettings({ bindings: { ...a.settings().bindings, [action]: rebound(a.settings().bindings[action], code) } });
                    render();
                  });
                });
                rebind.setAttribute('aria-label', t('settings.rebind_label', { action: t(`action.${action}`) }));
                return el('div', { class: 'binding' }, el('span', { text: t(`action.${action}`) }), el('span', { class: 'keys' }, ...(current.length > 0 ? current.map((c) => el('kbd', { class: isPad(c) ? 'pad-key' : '', text: formatCode(c) })) : [el('span', { class: 'hint', text: t('settings.unbound') })])), rebind);
              }),
            );
          };
          render();
          return el(
            'div',
            {},
            group('settings.group.look', numeric('sensitivity', 'settings.sensitivity', percent), flag('invertY', 'settings.invert_y')),
            group('settings.group.controller', numeric('padSensitivity', 'settings.pad_sensitivity', percent), flag('vibration', 'settings.vibration')),
            group(
              'settings.group.movement',
              flag('toggleCrouch', 'settings.toggle_crouch', 'settings.toggle_hint'),
              flag('toggleSprint', 'settings.toggle_sprint'),
              flag('toggleAttack', 'settings.toggle_attack'),
              flag('autoJump', 'settings.auto_jump', 'settings.auto_jump_hint'),
            ),
            group('settings.bindings', warning, list),
            button('settings.reset_controls', () => {
              void confirmDialog(this.host, 'settings.reset_title', 'settings.reset_body', 'settings.reset_confirm').then((ok) => {
                if (!ok) return;
                a.updateSettings({ bindings: structuredClone(DEFAULT_BINDINGS) });
                render();
              });
            }, { variant: 'danger' }),
          );
        },
      },
      {
        key: 'settings.tab.interface',
        content: () =>
          el(
            'div',
            {},
            group('settings.group.you', field('settings.player_name', el('input', { type: 'text', maxLength: 24, value: s.playerName, onchange: (e: Event) => a.updateSettings({ playerName: (e.target as HTMLInputElement).value }) }), 'settings.player_name_hint')),
            group('settings.group.screen', numeric('uiScale', 'settings.ui_scale', percent), flag('showCoordinates', 'settings.show_coordinates'), flag('hudCrosshair', 'settings.show_crosshair'), flag('hudHotbar', 'settings.show_hotbar'), flag('tutorialHints', 'settings.tutorial_hints')),
          ),
      },
      {
        key: 'settings.tab.accessibility',
        content: () =>
          el(
            'div',
            {},
            group(
              'settings.group.seeing',
              numeric('textScale', 'settings.text_scale', percent),
              flag('highContrast', 'settings.high_contrast', 'settings.high_contrast_hint'),
              field('settings.color_vision', colorVision, 'settings.color_vision_hint'),
            ),
            group('settings.group.hearing', flag('captions', 'settings.captions', 'settings.captions_hint')),
            group('settings.group.comfort', flag('reducedMotion', 'settings.reduced_motion', 'settings.reduced_motion_hint'), flag('reducedFlashes', 'settings.reduced_flashes', 'settings.reduced_flashes_hint')),
          ),
      },
    ];

    const body = el('div', { class: 'tab-body', role: 'tabpanel' });
    const tabButtons: HTMLButtonElement[] = [];
    const select = (index: number): void => {
      tabButtons.forEach((b, i) => {
        b.setAttribute('aria-selected', String(i === index));
        b.tabIndex = i === index ? 0 : -1;
      });
      body.replaceChildren(tabs[index]!.content());
    };
    const tablist = el('div', { class: 'tabs', role: 'tablist' });
    tabs.forEach((tab, i) => {
      const b = el('button', { type: 'button', class: 'tab', role: 'tab', text: t(tab.key), onclick: () => select(i), onkeydown: (e: Event) => {
        const k = (e as KeyboardEvent).key;
        if (k !== 'ArrowRight' && k !== 'ArrowLeft') return;
        const next = (i + (k === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length;
        select(next);
        tabButtons[next]!.focus();
      } });
      tabButtons.push(b);
      tablist.append(b);
    });
    select(Math.max(0, tabs.findIndex((x) => x.key === tab)));
    return this.panel('settings.title', el('p', { class: 'hint', text: t('settings.description') }), el('div', { class: 'settings-body' }, tablist, body), el('div', { class: 'row end' }, button('ui.done', () => this.back(), { variant: 'primary', id: 'btn-settings-done' })));
  }
}
