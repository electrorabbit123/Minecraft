/**
 * Application entry point: boots content and assets, owns the UI shell and the current game
 * session, and moves between title, loading, playing and paused states.
 */
import { OVERWORLD } from '../content/content.ts';
import { WorldMap } from './worldMap.ts';
import { WAYPOINT_COLOURS, mapView } from './ui/mapView.ts';
import texturesJson from '../../assets/textures.json' with { type: 'json' };
import { GameError, describeError } from '../core/errors.ts';
import { consoleSink, getLogger, logHub } from '../core/log.ts';
import { loadContent, type GameContent } from '../content/content.ts';
import { PLAYER_ARMOR_START, PLAYER_OFFHAND } from '../items/inventory.ts';
import { armorTotals } from '../items/items.ts';
import { isMortal, type GameMode } from '../physics/player.ts';
import { IdbStore } from '../server/save/idbStore.ts';
import { listBackups, makeBackup, packWorld, restoreBackup, unpackWorld } from '../server/save/archive.ts';
import { WorldStorage, deleteWorld, listWorlds } from '../server/save/worldStorage.ts';
import { serverUrl } from '../net/socket.ts';
import { ClientGame, type WorkerUrls } from './game.ts';
import { InventoryView } from './ui/inventoryScreen.ts';
import { startPanorama } from './ui/panorama.ts';
import { installPixelIcons } from './ui/pixelIcons.ts';
import { setLanguage, t } from './i18n.ts';
import { nextTutorial, type AdvancementDef } from '../survival/advancements.ts';
import { Input, isPad, type Action } from './input.ts';
import { drawFigure, type FigureParts } from './render/figure.ts';
import { buildTextureLayers } from './render/atlas.ts';
import { validateTextureSet, type TextureSet } from './render/textureGen.ts';
import { TouchControls, wantsTouchControls } from './touch.ts';
import { loadSettings, GRAPHICS_PRESETS, sanitizeSettings, saveSettings, type Settings } from './settings.ts';
import { BlockIcons, Hud, itemNameKey } from './ui/hud.ts';
import { applyColorVision } from './colorVision.ts';
import { Gamepads, padLabel, type PadMenu } from './gamepad.ts';
import { moveFocus } from './ui/focusNav.ts';
import { captionFor } from './captions.ts';
import { Sounds } from './sounds.ts';
import { Screens, type AppActions, type ScreenName } from './ui/screens.ts';

declare const __DEV__: boolean;
declare const __VERSION__: string;

/**
 * Where worker code comes from. The single-file build embeds each worker's source in the page
 * (so it runs from a file on disk with no server); the normal build loads them by URL.
 */
let workerUrls: WorkerUrls | null = null;
const resolveWorkerUrls = (): WorkerUrls => {
  if (workerUrls) return workerUrls;
  const embedded = (globalThis as { __LW_WORKERS?: Record<'host' | 'gen' | 'mesh', string> }).__LW_WORKERS;
  const fromSource = (source: string): string => URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  workerUrls = embedded
    ? { host: fromSource(embedded.host), gen: fromSource(embedded.gen), mesh: fromSource(embedded.mesh), type: 'classic' }
    : { host: './server.worker.js', gen: './gen.worker.js', mesh: './mesh.worker.js', type: 'module' };
  return workerUrls;
};

const log = getLogger('app');

const storage = (): Storage | undefined => {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
};

class App {
  private readonly canvas: HTMLCanvasElement;
  private readonly uiRoot: HTMLElement;
  private readonly content: GameContent;
  private readonly tiles: Uint8ClampedArray[];
  private readonly layerOf: ReadonlyMap<string, number>;
  private readonly input: Input;
  private readonly screens: Screens;
  private readonly hud: Hud;
  private readonly inventoryView: InventoryView;
  private readonly icons: BlockIcons;
  private settings: Settings;
  private game: ClientGame | null = null;
  /** Next tutorial goal, from the latest statistics. */
  private goal: AdvancementDef | null = null;
  private store: Promise<IdbStore> | null = null;
  private capture: ((code: string | null) => void) | null = null;
  private hudHidden = false;
  /** What was said this session, oldest first. */
  private chatLines: string[] = [];
  private readonly sounds = new Sounds();
  private quitting = false;
  /** The canvas can never draw again; only a fresh page can. */
  private graphicsLost = false;
  private pads: Gamepads | null = null;

  constructor() {
    this.canvas = document.getElementById('view') as HTMLCanvasElement;
    this.uiRoot = document.getElementById('ui')!;
    const scenery = document.createElement('canvas');
    const panorama = document.createElement('div');
    panorama.className = 'panorama';
    panorama.append(scenery);
    this.uiRoot.before(panorama);
    void startPanorama(scenery, () => !this.game && !document.hidden, () => this.settings.reducedMotion).catch((e: unknown) => log.warn('The menu background could not be shown', { error: describeError(e) }));
    this.settings = loadSettings(storage());
    // Phones and tablets: lighter defaults the first time (nothing saved yet), touch controls on.
    this.touchMode = wantsTouchControls();
    if (this.touchMode) {
      document.documentElement.classList.add('touch');
      if (!this.hasSavedSettings()) this.settings = sanitizeSettings({ ...this.settings, ...GRAPHICS_PRESETS.low });
    }
    if (!this.hasSavedSettings()) this.settings = { ...this.settings, reducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches, highContrast: matchMedia('(prefers-contrast: more)').matches };
    setLanguage(this.settings.language);
    document.documentElement.lang = this.settings.language;

    // Content and assets are validated before anything can be played.
    this.content = loadContent();
    const textures = texturesJson as TextureSet;
    const problems = validateTextureSet(textures);
    const baked = buildTextureLayers(this.content, textures);
    if (problems.length > 0 || baked.missing.length > 0) {
      throw new GameError(`Texture assets are invalid: ${[...problems, ...baked.missing.map((m) => `missing texture "${m}"`)].join('; ')}`, {
        subsystem: 'render',
        code: 'assets.invalid',
        severity: 'fatal',
        recovery: 'Run "npm run validate" and fix assets/textures.json.',
      });
    }
    this.tiles = baked.tiles;
    this.layerOf = baked.layerOf;
    this.icons = new BlockIcons(this.content.blocks, this.content.items, this.tiles, this.layerOf);

    this.input = new Input(this.settings.bindings);
    this.input.attach(this.canvas);
    this.input.onPress = (action) => this.onAction(action);
    installPixelIcons();
    this.hud = new Hud(this.uiRoot, this.icons, this.content.items);
    if (this.touchMode) {
      this.touch = new TouchControls(this.uiRoot, this.input, {
        fullscreen: () => {
          const el = document.documentElement;
          if (document.fullscreenElement) void document.exitFullscreen?.();
          else
            void el.requestFullscreen?.().then(() => {
              const o = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> };
              return o.lock?.('landscape');
            }).catch(() => {});
        },
      });
      this.touch.bindHotbar(this.hud.hotbarElement, (slot) => this.game?.selectSlot(slot), () => this.game?.swapHands());
    }
    this.inventoryView = new InventoryView(this.content.items, this.content.recipes, this.icons, {
      op: (op, slot, button, hotbar, all, slots) => this.game?.windowOp(op, slot, button, hotbar, all, slots),
      close: () => this.game?.closeWindow(),
      fill: (recipe, all) => this.game?.fillRecipe(recipe, all),
      selectTrade: (index) => this.game?.selectTrade(index),
      drawPlayer: (canvas, yaw) => this.drawPlayer(canvas, yaw),
    });
    this.screens = new Screens(this.uiRoot, this.actions());
    this.screens.onChange = (active) => this.onScreenChange(active);
    this.applySettings();
    this.sounds.onHeard = (name, side) => {
      const text = this.settings.captions ? captionFor(name) : null;
      if (text) this.hud.caption(text, side);
    };
    this.uiRoot.addEventListener('click', (e) => {
      if ((e.target as Element).closest('button')) this.sounds.playHere('ui_click');
    });

    this.pads = new Gamepads(this.input, {
      inMenu: () => !this.input.enabled,
      menu: (what) => this.padMenu(what),
      scroll: (dx, dy) => {
        const map = this.uiRoot.querySelector<HTMLElement>('.screen-map .map-canvas');
        if (map) {
          if (Math.abs(dx) + Math.abs(dy) > 4) map.dispatchEvent(new KeyboardEvent('keydown', { key: Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'ArrowRight' : 'ArrowLeft') : dy > 0 ? 'ArrowDown' : 'ArrowUp' }));
          return;
        }
        let n = document.activeElement as HTMLElement | null;
        while (n && n !== this.uiRoot && !(n.scrollHeight > n.clientHeight + 4 && getComputedStyle(n).overflowY !== 'visible')) n = n.parentElement;
        n?.scrollBy(0, dy);
      },
      capture: (code) => {
        if (!this.capture) return false;
        this.finishCapture(code);
        return true;
      },
      onActive: (active) => {
        document.documentElement.classList.toggle('pad', active);
        this.refreshPrompt();
      },
    });
    this.applySettings();

    // Rebinding captures the next key or mouse button before anything else sees it.
    // This capturing listener is the single owner of Escape while a menu is open, so one key
    // press can never both open and close a screen.
    window.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape') this.escapeHeld = true;
        if (this.capture) {
          e.preventDefault();
          e.stopImmediatePropagation();
          this.finishCapture(e.code === 'Escape' ? null : e.code);
        } else if (e.key === 'Escape' && this.screens.active && !this.uiRoot.querySelector('.overlay')) {
          e.preventDefault();
          e.stopImmediatePropagation();
          this.screens.escape();
        }
      },
      true,
    );
    // Taking the pointer back while Escape is still held would let the browser treat that same key
    // press as "release the pointer", which reads as a request to pause. Wait for the key to come up.
    window.addEventListener(
      'keyup',
      (e) => {
        if (e.key !== 'Escape') return;
        this.escapeHeld = false;
        if (this.lockPending) {
          this.lockPending = false;
          this.lockPointer();
        }
      },
      true,
    );
    window.addEventListener('blur', () => {
      this.escapeHeld = false;
      this.lockPending = false;
    });
    window.addEventListener(
      'mousedown',
      (e) => {
        if (!this.capture) {
          // A click that only takes the pointer back (after a menu) must not also dig or place.
          if (e.target === this.canvas && document.pointerLockElement !== this.canvas && this.game?.isReady && !this.screens.active && this.pointerWasLockedOnce) {
            e.stopPropagation();
            this.lockPointer();
          }
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        this.finishCapture(`Mouse${e.button}`);
      },
      true,
    );
    this.canvas.addEventListener('click', () => this.lockPointer());
    document.addEventListener('pointerlockchange', () => {
      // The browser releases the pointer on Escape without delivering the key: treat that as "pause".
      // A release right after the pointer was taken back from a closed menu is the tail of the key
      // press that closed the menu, not a new request, so it does not pause.
      const locked = document.pointerLockElement === this.canvas;
      const justRelocked = performance.now() - this.lockedAt < 400;
      if (!locked && this.game?.isReady && !this.screens.active && !this.quitting && this.pointerWasLocked && !justRelocked) this.screens.show('pause');
      if (locked) {
        this.lockedAt = performance.now();
        this.pointerWasLockedOnce = true;
      }
      this.pointerWasLocked = locked;
      this.refreshPrompt();
    });
    window.addEventListener('beforeunload', () => {
      // Best effort: ask the server to save. A hard close is still detected and recovered on next open.
      void this.game?.stop();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && this.game?.isReady && !this.screens.active) this.screens.show('pause');
    });

    setInterval(() => {
      this.refreshHud();
      this.hud.setPadHints(this.padHints());
      if (!this.game) this.sounds.updateMusic('title');
    }, 100);
    setInterval(() => void this.game?.map?.save(), 15_000);
    this.screens.show('title');
    document.getElementById('boot')?.remove();
  }

  private hasSavedSettings(): boolean {
    try {
      return !!storage()?.getItem('loamwright.settings');
    } catch {
      return false;
    }
  }

  /** A controller button pressed in a menu. */
  private padMenu(what: PadMenu): void {
    const root = this.uiRoot.querySelector<HTMLElement>('.overlay') ?? [...this.uiRoot.querySelectorAll<HTMLElement>('.screen')].find((s) => !s.hidden);
    if (!root) return;
    const focused = document.activeElement as HTMLElement | null;
    const key = (code: string, name = code, shiftKey = false): void => void focused?.dispatchEvent(new KeyboardEvent('keydown', { code, key: name, shiftKey, bubbles: true, cancelable: true }));
    const slot = focused?.classList.contains('inv-slot') === true;
    if (what === 'up' || what === 'down' || what === 'left' || what === 'right') moveFocus(root, what);
    else if (what === 'choose') slot ? key('Enter') : focused?.click();
    else if (what === 'half') slot && key('Space', ' ');
    else if (what === 'quick') slot && key('Enter', 'Enter', true);
    else if (what === 'back' || what === 'resume') {
      if (root.classList.contains('overlay')) root.querySelector('button')?.click();
      else if (what === 'back' || this.screens.active === 'pause') this.screens.escape();
    } else {
      const map = root.querySelector<HTMLElement>('.map-canvas');
      if (map) return void map.dispatchEvent(new KeyboardEvent('keydown', { key: what === 'next' ? '+' : '-' }));
      const tabs = [...root.querySelectorAll<HTMLElement>('[role="tab"]')];
      const at = tabs.findIndex((b) => b.getAttribute('aria-selected') === 'true');
      const next = tabs[at + (what === 'next' ? 1 : -1)];
      next?.click();
      next?.focus();
    }
  }

  /** What the controller's buttons do here. */
  private padHints(): { button: string; text: string }[] {
    if (!this.pads?.active) return [];
    const hint = (code: string, key: string): { button: string; text: string } => ({ button: padLabel(code), text: t(key) });
    const screen = this.screens.active;
    if (screen === 'loading') return [];
    if (screen) {
      const out = [hint('Pad0', 'pad.select')];
      if (screen !== 'title' && screen !== 'death' && screen !== 'error') out.push(hint('Pad1', 'pad.back'));
      if (screen === 'window') out.push(hint('Pad2', 'pad.half'), hint('Pad3', 'pad.quick'));
      if (screen === 'settings') out.push({ button: `${padLabel('Pad4')} ${padLabel('Pad5')}`, text: t('pad.tabs') });
      if (screen === 'map') out.push({ button: `${padLabel('Pad4')} ${padLabel('Pad5')}`, text: t('pad.zoom') });
      return out;
    }
    const game = this.game;
    if (!game?.isReady) return [];
    const bound = (action: Action): string | undefined => this.settings.bindings[action].find(isPad);
    const out: { button: string; text: string }[] = [];
    const add = (action: Action, key: string): void => {
      const code = bound(action);
      if (code) out.push(hint(code, key));
    };
    if (game.targetCreature) add('attack', 'pad.attack');
    if (game.targetCreature && !game.targetCreature.name) add('use', 'pad.use');
    const block = !game.targetCreature && game.target ? this.content.blocks.defOf(game.target.state) : null;
    if (block?.interaction || block?.blockEntity) add('use', 'pad.use');
    return out;
  }

  /** Phone or tablet: on-screen controls instead of pointer lock. */
  private readonly touchMode: boolean;
  private touch: TouchControls | null = null;
  private pointerWasLocked = false;
  /** Escape is physically down; pointer lock waits for it to be released. */
  private escapeHeld = false;
  private lockPending = false;
  /** Pointer lock has worked in this session (automated browsers may never grant it). */
  private pointerWasLockedOnce = false;
  /** When the pointer was last locked (to tell a menu-closing Escape from a pause request). */
  private lockedAt = -Infinity;

  private finishCapture(code: string | null): void {
    const done = this.capture;
    this.capture = null;
    done?.(code);
  }

  private lockPointer(): void {
    if (this.touchMode) {
      this.refreshPrompt();
      return;
    }
    if (!this.game?.isReady || this.screens.active || document.pointerLockElement === this.canvas) return;
    if (this.escapeHeld) {
      this.lockPending = true;
      return;
    }
    try {
      const result = this.canvas.requestPointerLock() as unknown;
      if (result instanceof Promise) result.catch(() => {});
    } catch {
      /* not available (e.g. automated browser): keyboard still works */
    }
  }

  private getStore(): Promise<IdbStore> {
    return (this.store ??= IdbStore.open());
  }

  private actions(): AppActions {
    return {
      listWorlds: async () => listWorlds(await this.getStore()),
      playWorld: (id) => void this.play(async () => id),
      createWorld: (name, seed, mode, difficulty) => void this.play((game) => game.createWorld(name, seed, mode, difficulty)),
      joinServer: (address) => {
        const url = serverUrl(address, location.protocol === 'https:');
        if (!url) return false;
        this.updateSettings({ lastServer: address });
        void this.play(async () => url.replace(/^wss?:\/\//, '').replace(/[^a-z0-9.-]+/g, '_'), url);
        return true;
      },
      // A page served over plain http came from a dedicated server on this network.
      suggestedServer: () => this.settings.lastServer || (location.protocol === 'http:' ? location.host : ''),
      isRemote: () => this.game?.remote === true,
      leaveBed: () => this.game?.leaveBed(),
      itemName: (id) => (this.content.items.get(id) ? t(itemNameKey(this.content.items, id)) : id),
      saveSign: (x, y, z, lines) => this.game?.saveSign(x, y, z, lines),
      saveBook: (pages, title) => this.game?.saveBook(pages, title),
      mapRoot: () => {
        const game = this.game!;
        return mapView(game.map!, () => ({ dim: game.dimensionId, x: game.body.x, z: game.body.z, yaw: game.body.yaw }), game.worldSpawn, OVERWORLD);
      },
      openStats: () => {
        this.screens.open('stats');
        this.game?.requestStats();
      },
      openAdvancements: () => {
        this.screens.open('advancements');
        this.game?.requestStats();
      },
      advancements: () => this.content.advancements,
      respawn: () => {
        this.game?.respawn();
        this.screens.clear();
        this.lockPointer();
      },
      deleteWorld: async (id) => {
        await deleteWorld(await this.getStore(), id);
        if (this.settings.lastWorld === id) this.updateSettings({ lastWorld: '' });
      },
      downloadWorld: async (id, name) => {
        const store = await this.getStore();
        const release = await store.lock(`worlds/${id}`);
        try {
          const url = URL.createObjectURL(new Blob([(await packWorld(store, id)) as BlobPart], { type: 'application/octet-stream' }));
          const link = document.createElement('a');
          link.href = url;
          link.download = `${name.replace(/[^\p{L}\p{N} _-]+/gu, '').trim() || 'World'}.lwworld`;
          link.click();
          setTimeout(() => URL.revokeObjectURL(url), 60_000);
        } finally {
          await release();
        }
      },
      importWorld: async (file) => (await unpackWorld(await this.getStore(), new Uint8Array(await file.arrayBuffer()))).name,
      listBackups: async (id) => listBackups(await this.getStore(), id),
      backupWorld: async (id) => {
        const store = await this.getStore();
        const release = await store.lock(`worlds/${id}`);
        try {
          await makeBackup(store, id);
        } finally {
          await release();
        }
      },
      restoreBackup: async (id, at) => (await restoreBackup(await this.getStore(), id, at, (name) => t('worlds.restored_name', { name: name.slice(0, 40), date: new Date(at).toLocaleDateString() }))).name,
      renameWorld: async (id, name) => {
        const ws = new WorldStorage(await this.getStore(), id);
        await ws.acquire();
        try {
          const meta = await ws.loadMeta();
          if (meta) await ws.saveMeta({ ...meta, name });
        } finally {
          await ws.releaseLock();
        }
      },
      resume: () => {
        this.screens.clear();
        this.lockPointer();
      },
      saveNow: () => this.game?.sendCommand('/save'),
      quitToTitle: () => void this.quit(),
      settings: () => this.settings,
      updateSettings: (patch) => this.updateSettings(patch),
      captureBinding: () =>
        new Promise((resolve) => {
          this.capture = resolve;
        }),
      placeableBlocks: () =>
        this.content.items.defs
          .values()
          .map((d) => ({ id: d.id, name: t(itemNameKey(this.content.items, d.id)), tags: [...d.tags] }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      iconUrl: (id) => this.icons.url(id),
      assignHotbar: (id) => {
        if (!this.game) return;
        this.game.setHotbarSlot(this.game.selectedSlot, id);
      },
      sendCommand: (text) => this.game?.sendCommand(text),
      say: (text) => this.game?.say(text),
      chatLines: () => this.chatLines,
      commandList: () => this.game?.commands ?? [],
      vocabulary: () => {
        const short = (defs: Iterable<{ id: string }>): string[] => [...defs].map((d) => d.id.replace(/^lw:/, '')).sort();
        const players = [this.settings.playerName, ...[...(this.game?.creatures.values() ?? [])].flatMap((c) => c.name ?? [])];
        return { item: short(this.content.items.defs.values()), creature: short(this.content.creatures.defs.values()).filter((c) => c !== 'player'), block: short(this.content.blocks.defs.values()), id: short(this.content.dimensions.values()), player: players, name: [] };
      },
      nextCamera: () => this.game?.nextView(),
      lastWorld: () => this.settings.lastWorld,
      drawSkin: (canvas, skin, yaw) => drawFigure(canvas, this.figureParts(), yaw, 0, { skin, armor: [], shield: 'none' }, null, null),
      openInventory: () => {
        this.screens.clear();
        this.game?.openInventory();
      },
      inventoryRoot: () => this.inventoryView.root,
      closeWindow: () => {
        if (this.game?.window) this.game.closeWindow();
        else this.screens.clear();
      },
      version: () => __VERSION__,
    };
  }

  private updateSettings(patch: Partial<Settings>): void {
    this.settings = sanitizeSettings({ ...this.settings, ...patch });
    if (!saveSettings(storage(), this.settings)) log.warn('Settings could not be saved (storage unavailable)');
    this.applySettings();
  }

  /** Applies presentation settings. Nothing here can affect simulation or saved world data. */
  private applySettings(): void {
    const s = this.settings;
    const root = document.documentElement;
    root.style.setProperty('--ui-scale', String(s.uiScale));
    root.style.setProperty('--text-scale', String(s.textScale));
    root.classList.toggle('high-contrast', s.highContrast);
    root.classList.toggle('reduced-motion', s.reducedMotion);
    this.input.setBindings(s.bindings);
    this.sounds.setVolumes(s);
    this.refreshGoal();
    this.input.options.toggleCrouch = s.toggleCrouch;
    this.input.options.toggleAttack = s.toggleAttack;
    root.classList.toggle('reduced-flashes', s.reducedFlashes);
    applyColorVision(s.colorVision);
    if (this.pads) {
      this.pads.sensitivity = s.padSensitivity;
      this.pads.vibration = s.vibration;
    }
    this.input.options.toggleSprint = s.toggleSprint;
    this.hud.setGroups({ crosshair: s.hudCrosshair, hotbar: s.hudHotbar, coordinates: s.showCoordinates });
    this.game?.applySettings(s);
  }

  /** A secret made for this server the first time, so the name we use there stays ours. */
  private serverToken(url: string): string {
    const key = 'loamwright.identity';
    let known: Record<string, unknown> = {};
    try {
      known = JSON.parse(storage()?.getItem(key) ?? '{}') as Record<string, unknown>;
    } catch {
      /* unreadable: start again */
    }
    const old = known[url];
    if (typeof old === 'string') return old;
    const token = Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, '0')).join('');
    try {
      storage()?.setItem(key, JSON.stringify({ ...known, [url]: token }));
    } catch {
      log.warn('The name used on this server cannot be kept (storage unavailable)');
    }
    return token;
  }

  /** Opens a local world, or with `server` (a socket URL) joins someone else's. */
  private async play(resolveWorld: (game: ClientGame) => Promise<string>, server?: string): Promise<void> {
    if (this.game) return;
    this.quitting = false;
    this.screens.show('loading');
    const urls = resolveWorkerUrls();
    let game: ClientGame;
    try {
      game = new ClientGame(this.canvas, this.content, this.tiles, this.layerOf, this.settings, this.input, this.sounds, urls, {
        onView: (yaw) => this.refreshCompass(yaw),
        onBossBar: (bar) => this.hud.updateBossBar(bar),
        // Off to another dimension: its terrain loads behind the loading screen.
        onTravel: () => {
          this.hud.clearBossBars();
          this.screens.clear();
          this.hud.setVisible(false);
          this.screens.show('loading');
          this.screens.setLoading('terrain', 0, 1);
        },
        onLoadProgress: (stage, done, total) => {
          this.screens.setLoading(stage, done, total);
          if (stage === 'ready' && this.screens.active === 'loading') {
            this.screens.clear();
            this.hud.setVisible(true);
            this.game?.requestStats();
            this.game?.requestCommands();
            this.lockPointer();
          }
        },
        // Parameters written "@key" are names to translate (e.g. a creature in a death message).
        onNotice: (level, key, params) => {
          // The next tutorial goal follows from the new statistics.
          if (key === 'advancements.notice') this.game?.requestStats();
          this.hud.notice(level, t(key, params && Object.fromEntries(Object.entries(params).map(([k, v]) => [k, typeof v === 'string' && v.startsWith('@') ? t(v.slice(1)) : v]))));
        },
        onChat: (from, text, whisper) => {
          const line = t(whisper ? 'chat.whisper' : 'chat.line', { from, text });
          this.chatLines = [...this.chatLines, line].slice(-50);
          this.hud.notice('info', line);
        },
        onInventoryChange: () => {
          this.refreshHud();
          this.inventoryView.refreshFigure();
        },
        onWindow: (msg) => {
          if (msg) {
            if (this.screens.active !== 'window') {
              this.screens.show('window');
              this.inventoryView.update(msg);
              this.inventoryView.focus();
            } else this.inventoryView.update(msg);
          } else if (this.screens.active === 'window') {
            this.screens.clear();
            this.lockPointer();
          }
        },
        onModeChange: (mode: GameMode) => {
          this.hud.notice('info', t('notice.mode', { mode: t(`mode.${mode}`) }));
          this.refreshGoal();
        },
        onHurt: () => {
          this.hud.flashHurt();
          this.pads?.rumble(0.5, 140);
        },
        onShake: (strength) => this.pads?.rumble(strength, 350),
        onFrame: (ms) => this.hud.profiler.frame(ms),
        onCommands: () => this.screens.refreshCommands(),
        onSleep: (sleeping, morning) => {
          if (sleeping) {
            this.screens.show('sleep');
            if (document.pointerLockElement) document.exitPointerLock();
          } else if (this.screens.active === 'sleep') {
            this.screens.clear();
            this.lockPointer();
            if (morning) this.hud.notice('info', t('bed.morning'));
          }
        },
        onStats: (values) => {
          this.goal = nextTutorial(this.content.advancements, values);
          this.refreshGoal();
          this.screens.updateStats(values);
        },
        onEditSign: (x, y, z, lines) => {
          this.screens.show('sign', { x, y, z, lines });
          if (document.pointerLockElement) document.exitPointerLock();
        },
        onOpenBook: (view) => {
          this.screens.show('book', view);
          if (document.pointerLockElement) document.exitPointerLock();
        },
        onDeath: (cause, level, by) => {
          // Show the screen first so releasing the pointer is not taken as a request to pause.
          this.screens.show('death', { cause, level, creature: by ? (this.content.creatures.get(by) ? t(`creature.${by.replace(':', '.')}`) : by) : '' });
          if (document.pointerLockElement) document.exitPointerLock();
        },
        onFatal: (key, detail) => {
          if (key === 'error.graphics_lost') this.graphicsLost = true;
          this.fail(t(key), detail);
        },
      }, server !== undefined);
    } catch (e) {
      this.fail(t('error.start_failed'), String(describeError(e).message ?? e));
      return;
    }
    this.game = game;
    this.chatLines = [];
    if (__DEV__) (window as unknown as { __lw: unknown }).__lw = { app: this, game };
    try {
      const id = await resolveWorld(game);
      const store = await this.getStore();
      if (server) await game.join(server, this.serverToken(server));
      else await game.start(id);
      const map = new WorldMap(this.content, this.tiles, store, server ? `servers/${id}` : `worlds/${id}`);
      await map.loadWaypoints();
      game.map = map;
      if (!server) this.updateSettings({ lastWorld: id });
    } catch (e) {
      const details = (e as { details?: Record<string, unknown> }).details ?? describeError(e);
      log.error('Could not open world', { error: details });
      this.fail(t(server ? 'error.join_failed' : 'error.open_failed'), [details.message, details.recovery].filter(Boolean).join('\n'));
    }
  }

  private fail(title: string, detail: string): void {
    this.hud.setVisible(false);
    this.input.enabled = false;
    document.exitPointerLock?.();
    this.screens.show('error', { title, detail });
  }

  private async quit(): Promise<void> {
    const game = this.game;
    this.quitting = true;
    this.hud.setVisible(false);
    document.exitPointerLock?.();
    if (game) {
      this.screens.show('loading');
      this.screens.setLoading('opening', 0, 1);
      await game.map?.save();
      const result = await game.stop();
      this.game = null;
      this.sounds.setLoops({});
      if (!result.ok) {
        // Never pretend a save succeeded.
        this.screens.show('error', { title: t('error.save_incomplete'), detail: t('error.save_incomplete_detail', { count: result.failed }) });
        return;
      }
    }
    if (this.graphicsLost) return location.reload();
    this.screens.show('title');
  }

  private onScreenChange(active: ScreenName | null): void {
    const playing = active === null && !!this.game?.isReady;
    document.documentElement.classList.toggle('in-world', this.game !== null);
    this.input.enabled = playing;
    this.touch?.setVisible(playing);
    if (!playing) {
      this.input.releaseAll();
      if (active !== null && document.pointerLockElement === this.canvas) document.exitPointerLock();
    }
    this.refreshPrompt();
  }

  private refreshPrompt(): void {
    const needsClick = !this.touchMode && !this.pads?.active && !!this.game?.isReady && !this.screens.active && document.pointerLockElement !== this.canvas;
    this.hud.setPrompt(needsClick ? t('hud.click_to_play') : null);
  }

  /** Shows the next tutorial goal while playing in survival, unless the player turned that off. */
  private refreshGoal(): void {
    const show = this.goal && this.settings.tutorialHints && isMortal(this.game?.mode ?? '');
    this.hud.setGoal(show ? t('tutorial.goal', { text: t(`advancement.${this.goal!.id}.hint`) }) : null);
  }

  private figureParts(): FigureParts {
    return { blocks: this.content.blocks, items: this.content.items, tiles: this.tiles, layerOf: this.layerOf, def: this.content.creatures.get('lw:player')! };
  }

  /** The player with what they wear and hold now. */
  private drawPlayer(canvas: HTMLCanvasElement, yaw: number): void {
    const game = this.game;
    if (game) drawFigure(canvas, this.figureParts(), yaw, 0, game.outfit(), game.heldStack()?.item ?? null, game.inventory[PLAYER_OFFHAND]?.item ?? null);
  }

  private onAction(action: Action): void {
    const game = this.game;
    if (action === 'debug_overlay') {
      if (game) this.hud.toggleDebug();
      return;
    }
    if (!game?.isReady) return;
    if (action === 'profiler') return this.hud.profiler.toggle();
    if (action === 'circuit_overlay' && !this.screens.active) {
      game.circuitOverlay = !game.circuitOverlay;
      this.hud.notice('info', t(game.circuitOverlay ? 'overlay.circuits_on' : 'overlay.circuits_off'));
      return;
    }
    if (action === 'toggle_hud' && !this.screens.active) {
      this.hudHidden = !this.hudHidden;
      this.hud.setVisible(!this.hudHidden);
      game.handHidden = this.hudHidden;
      return;
    }
    if (action === 'camera' && !this.screens.active) {
      this.hud.notice('info', t(`camera.${game.nextView()}`));
      return;
    }
    if (action === 'smooth_camera' && !this.screens.active) {
      game.smoothCamera = !game.smoothCamera;
      this.hud.notice('info', t(game.smoothCamera ? 'camera.smooth_on' : 'camera.smooth_off'));
      return;
    }
    if (this.screens.active) return;
    if (action === 'pause') this.screens.show('pause');
    else if (action === 'inventory') {
      // Builders pick from every block; survivors open their real inventory.
      if (game.mode === 'build') this.screens.show('palette');
      else if (isMortal(game.mode)) game.openInventory();
    }
    else if (action === 'map' && game.map) this.screens.show('map');
    else if (action === 'command') {
      game.requestCommands();
      this.screens.show('command', this.input.lastCode === 'Slash' ? '/' : '');
    }
  }

  /** Turns the compass strip while one is carried. */
  private refreshCompass(yaw: number): void {
    const game = this.game;
    if (!game?.isReady || !game.inventory.some((s) => s?.item === 'lw:compass')) return this.hud.updateCompass(null);
    const places = (game.map?.waypoints ?? []).flatMap((p, i) => (p.dim === game.dimensionId ? [{ ...p, colour: WAYPOINT_COLOURS[i % WAYPOINT_COLOURS.length]! }] : []));
    if (game.worldSpawn && game.dimensionId === OVERWORLD) places.unshift({ ...game.worldSpawn, dim: OVERWORLD, name: t('map.start'), colour: '#fff' });
    this.hud.updateCompass({ yaw, places: places.map((p) => ({ name: p.name, colour: p.colour, dx: p.x + 0.5 - game.body.x, dz: p.z + 0.5 - game.body.z })) });
  }

  private refreshHud(): void {
    const game = this.game;
    if (!game?.isReady) return;
    const info = game.debugInfo();
    document.documentElement.classList.toggle('front-view', game.view === 'front');
    this.hud.updateHotbar(game.inventory, game.selectedSlot);
    this.hud.updateArmor(armorTotals(this.content.items, game.inventory.slice(PLAYER_ARMOR_START, PLAYER_ARMOR_START + 4)).defense, isMortal(game.mode));
    // The eating bar doubles as the bow's draw meter.
    const drawing = game.drawingSince !== null ? Math.min(1, (performance.now() - game.drawingSince) / 1000) : null;
    // The small meter is now only the bow's draw; eating shows the food itself.
    this.hud.updateVitals(game.vitals ? { ...game.vitals, eating: drawing !== null ? Math.round((1 - drawing) * 100) : 0, eatTotal: 100 } : null, isMortal(game.mode) && !game.dead);
    const meal = game.eatingItem();
    this.hud.updateEating(meal ? this.hud.icons.url(meal) : null, game.lastBiteAt);
    this.hud.updateEffects(game.effects, 1000 / 20);
    this.hud.updateCoords(info.x, info.y, info.z, info.facing);
    this.hud.updateDebug(info);
    this.hud.profiler.update(game.timings.entries(), info.server?.systems ?? []);
    if (this.screens.active === null && !this.input.enabled) this.onScreenChange(null);
  }
}

const boot = (): void => {
  logHub.level = __DEV__ ? 'debug' : 'info';
  logHub.addSink(consoleSink);
  try {
    new App();
  } catch (e) {
    // Startup failures are shown in plain text; there is no UI framework to rely on yet.
    const d = describeError(e);
    console.error(e);
    const box = document.getElementById('boot');
    if (box) {
      box.textContent = `${t('error.boot_failed')}\n\n${String(d.message ?? e)}${d.recovery ? `\n\n${String(d.recovery)}` : ''}`;
      box.classList.add('boot-error');
    }
  }
};
boot();
