/**
 * Profile settings: presentation and input preferences for this player on this device.
 * They are separate from world settings (stored in the world) and server settings.
 *
 * Every value is validated on load, so a damaged or hand-edited settings blob can never put the
 * game into a broken state; bad fields silently fall back to their defaults.
 */
import { clamp } from '../core/math.ts';
import { DEFAULT_SKIN, isSkin } from '../entities/outfit.ts';
import { COLOR_VISION, type ColorVision } from './colorVision.ts';
import { DEFAULT_BINDINGS, sanitizeBindings, type Bindings } from './input.ts';

export const SETTINGS_VERSION = 3;
const STORAGE_KEY = 'loamwright.settings';

export const SHADOW_MODES = ['off', 'simple', 'full'] as const;
export type ShadowMode = (typeof SHADOW_MODES)[number];
export const PARTICLE_MODES = ['off', 'few', 'all'] as const;
export type ParticleMode = (typeof PARTICLE_MODES)[number];
export const PARTICLE_BUDGET: Record<ParticleMode, number> = { off: 0, few: 150, all: 900 };

export interface Settings {
  version: number;
  playerName: string;
  language: string;
  // Video
  renderDistance: number;
  fov: number;
  gamma: number;
  pixelRatio: number;
  anisotropy: number;
  /** Blobs under creatures, or real shadows cast by the sun. */
  shadows: ShadowMode;
  particles: ParticleMode;
  clouds: boolean;
  fancyWater: boolean;
  ambientOcclusion: boolean;
  // Audio: each 0 (silent) to 1
  volume: number;
  effectsVolume: number;
  ambienceVolume: number;
  musicVolume: number;
  /** Written descriptions of sounds. */
  captions: boolean;
  // Controls
  sensitivity: number;
  invertY: boolean;
  toggleCrouch: boolean;
  toggleSprint: boolean;
  toggleAttack: boolean;
  /** Hop up single blocks while walking. */
  autoJump: boolean;
  /** Turning speed of a controller's stick. */
  padSensitivity: number;
  vibration: boolean;
  bindings: Bindings;
  // Interface
  uiScale: number;
  showCoordinates: boolean;
  hudCrosshair: boolean;
  hudHotbar: boolean;
  tutorialHints: boolean;
  // Accessibility
  highContrast: boolean;
  reducedMotion: boolean;
  /** No lightning flashes, screen shake or red flash when hurt. */
  reducedFlashes: boolean;
  colorVision: ColorVision;
  textScale: number;
  /** Last world opened, offered as "Continue". */
  lastWorld: string;
  /** Address of the server joined last. */
  lastServer: string;
  /** Colours of the player's skin. */
  skin: string;
}

export const DEFAULT_SETTINGS: Settings = {
  version: SETTINGS_VERSION,
  playerName: 'Player',
  language: 'en',
  renderDistance: 8,
  fov: 75,
  gamma: 1.0,
  volume: 0.7,
  effectsVolume: 1,
  ambienceVolume: 0.7,
  musicVolume: 0.5,
  captions: false,
  pixelRatio: 1,
  anisotropy: 1,
  shadows: 'full',
  particles: 'all',
  clouds: true,
  fancyWater: true,
  ambientOcclusion: true,
  sensitivity: 1,
  invertY: false,
  toggleCrouch: false,
  toggleSprint: false,
  toggleAttack: false,
  autoJump: false,
  padSensitivity: 1,
  vibration: true,
  bindings: DEFAULT_BINDINGS,
  uiScale: 1,
  showCoordinates: true,
  hudCrosshair: true,
  hudHotbar: true,
  tutorialHints: true,
  highContrast: false,
  reducedMotion: false,
  reducedFlashes: false,
  colorVision: 'off',
  textScale: 1,
  lastWorld: '',
  lastServer: '',
  skin: DEFAULT_SKIN,
};

/** Everything the graphics quality choice sets. */
type Graphics = Pick<Settings, 'renderDistance' | 'pixelRatio' | 'anisotropy' | 'shadows' | 'particles' | 'clouds' | 'fancyWater' | 'ambientOcclusion'>;
export const GRAPHICS_PRESETS: Record<'low' | 'medium' | 'high' | 'ultra', Graphics> = {
  low: { renderDistance: 5, pixelRatio: 0.75, anisotropy: 1, shadows: 'off', particles: 'few', clouds: false, fancyWater: false, ambientOcclusion: true },
  medium: { renderDistance: 8, pixelRatio: 1, anisotropy: 1, shadows: 'full', particles: 'all', clouds: true, fancyWater: true, ambientOcclusion: true },
  high: { renderDistance: 10, pixelRatio: 1, anisotropy: 4, shadows: 'full', particles: 'all', clouds: true, fancyWater: true, ambientOcclusion: true },
  ultra: { renderDistance: 16, pixelRatio: 1, anisotropy: 16, shadows: 'full', particles: 'all', clouds: true, fancyWater: true, ambientOcclusion: true },
};
export type Preset = keyof typeof GRAPHICS_PRESETS;

/** The preset these settings match, or null if they were chosen one by one. */
export const presetOf = (s: Settings): Preset | null =>
  (Object.keys(GRAPHICS_PRESETS) as Preset[]).find((p) => Object.entries(GRAPHICS_PRESETS[p]).every(([k, v]) => s[k as keyof Settings] === v)) ?? null;

/** Allowed range of each numeric setting; also drives the sliders in the settings screen. */
export const SETTING_RANGES = {
  renderDistance: { min: 2, max: 16, step: 1 },
  fov: { min: 50, max: 110, step: 1 },
  gamma: { min: 0.7, max: 1.6, step: 0.05 },
  volume: { min: 0, max: 1, step: 0.05 },
  effectsVolume: { min: 0, max: 1, step: 0.05 },
  ambienceVolume: { min: 0, max: 1, step: 0.05 },
  musicVolume: { min: 0, max: 1, step: 0.05 },
  pixelRatio: { min: 0.5, max: 2, step: 0.25 },
  anisotropy: { min: 1, max: 16, step: 1 },
  sensitivity: { min: 0.2, max: 3, step: 0.05 },
  padSensitivity: { min: 0.2, max: 3, step: 0.05 },
  uiScale: { min: 0.75, max: 1.5, step: 0.05 },
  textScale: { min: 0.85, max: 1.6, step: 0.05 },
} as const;
export type NumericSetting = keyof typeof SETTING_RANGES;

const num = (v: unknown, key: NumericSetting, fallback: number): number => {
  const r = SETTING_RANGES[key];
  return typeof v === 'number' && Number.isFinite(v) ? clamp(v, r.min, r.max) : fallback;
};
const oneOf = <T extends string>(v: unknown, list: readonly T[], fallback: T): T => (list.includes(v as T) ? (v as T) : fallback);
const bool = (v: unknown, fallback: boolean): boolean => (typeof v === 'boolean' ? v : fallback);

/** Builds valid settings from anything (stored JSON, older versions, garbage). */
export const sanitizeSettings = (raw: unknown): Settings => {
  const d = DEFAULT_SETTINGS;
  if (typeof raw !== 'object' || raw === null) return structuredClone(d);
  const r = raw as Record<string, unknown>;
  const name = typeof r.playerName === 'string' ? r.playerName.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 24) : '';
  return {
    version: SETTINGS_VERSION,
    playerName: name || d.playerName,
    language: typeof r.language === 'string' && /^[a-z]{2}(-[A-Z]{2})?$/.test(r.language) ? r.language : d.language,
    renderDistance: Math.round(num(r.renderDistance, 'renderDistance', d.renderDistance)),
    fov: num(r.fov, 'fov', d.fov),
    gamma: num(r.gamma, 'gamma', d.gamma),
    // Until version 3 'simple' was what everyone started with, rather than a choice.
    shadows: r.shadows === 'simple' && typeof r.version === 'number' && r.version < 3 ? d.shadows : oneOf(r.shadows, SHADOW_MODES, d.shadows),
    particles: oneOf(r.particles, PARTICLE_MODES, d.particles),
    clouds: bool(r.clouds, d.clouds),
    fancyWater: bool(r.fancyWater, d.fancyWater),
    ambientOcclusion: bool(r.ambientOcclusion, d.ambientOcclusion),
    volume: num(r.volume, 'volume', d.volume),
    effectsVolume: num(r.effectsVolume, 'effectsVolume', d.effectsVolume),
    ambienceVolume: num(r.ambienceVolume, 'ambienceVolume', d.ambienceVolume),
    musicVolume: num(r.musicVolume, 'musicVolume', d.musicVolume),
    captions: bool(r.captions, d.captions),
    pixelRatio: num(r.pixelRatio, 'pixelRatio', d.pixelRatio),
    anisotropy: num(r.anisotropy, 'anisotropy', d.anisotropy),
    sensitivity: num(r.sensitivity, 'sensitivity', d.sensitivity),
    invertY: bool(r.invertY, d.invertY),
    toggleCrouch: bool(r.toggleCrouch, d.toggleCrouch),
    toggleSprint: bool(r.toggleSprint, d.toggleSprint),
    toggleAttack: bool(r.toggleAttack, d.toggleAttack),
    autoJump: bool(r.autoJump, d.autoJump),
    padSensitivity: num(r.padSensitivity, 'padSensitivity', d.padSensitivity),
    vibration: bool(r.vibration, d.vibration),
    bindings: sanitizeBindings(r.bindings, typeof r.version === 'number' ? r.version : SETTINGS_VERSION),
    uiScale: num(r.uiScale, 'uiScale', d.uiScale),
    showCoordinates: bool(r.showCoordinates, d.showCoordinates),
    hudCrosshair: bool(r.hudCrosshair, d.hudCrosshair),
    hudHotbar: bool(r.hudHotbar, d.hudHotbar),
    tutorialHints: bool(r.tutorialHints, d.tutorialHints),
    highContrast: bool(r.highContrast, d.highContrast),
    reducedMotion: bool(r.reducedMotion, d.reducedMotion),
    reducedFlashes: bool(r.reducedFlashes, d.reducedFlashes),
    colorVision: oneOf(r.colorVision, COLOR_VISION, d.colorVision),
    textScale: num(r.textScale, 'textScale', d.textScale),
    lastWorld: typeof r.lastWorld === 'string' && /^[a-z0-9_-]{0,48}$/.test(r.lastWorld) ? r.lastWorld : '',
    lastServer: typeof r.lastServer === 'string' ? r.lastServer.slice(0, 200) : '',
    skin: isSkin(r.skin) ? r.skin : d.skin,
  };
};

export interface SettingsStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const loadSettings = (storage: SettingsStorage | undefined): Settings => {
  try {
    const text = storage?.getItem(STORAGE_KEY);
    return sanitizeSettings(text ? JSON.parse(text) : null);
  } catch {
    return structuredClone(DEFAULT_SETTINGS);
  }
};

/** Returns false when the settings could not be stored (storage disabled or full). */
export const saveSettings = (storage: SettingsStorage | undefined, settings: Settings): boolean => {
  try {
    storage?.setItem(STORAGE_KEY, JSON.stringify(settings));
    return storage !== undefined;
  } catch {
    return false;
  }
};
