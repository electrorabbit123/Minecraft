/** Sounds in words, for players who cannot hear them. */
import { t } from './i18n.ts';

/** Only ever heard from oneself. */
const SILENT = new Set(['ui_click', 'swim', 'land', 'level', 'pickup', 'splash']);

/** The caption key and parameters for a sound; null if it has none. */
export const captionKey = (name: string): { key: string; creature?: string } | null => {
  if (SILENT.has(name)) return null;
  const voice = /^(call|hurt|die):(.+)$/.exec(name);
  if (voice) return { key: `caption.${voice[1]}`, creature: `creature.${voice[2]!.replace(':', '.')}` };
  const touch = /^(step|dig|break|place)_/.exec(name);
  return { key: `caption.${touch ? touch[1] : name === 'hurt' ? 'hurt_player' : name}` };
};

export const captionFor = (name: string): string | null => {
  const c = captionKey(name);
  return c && t(c.key, c.creature ? { name: t(c.creature) } : undefined);
};
