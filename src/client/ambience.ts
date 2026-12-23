/** Which background sounds and music fit where the player is. Pure, so it can be tested. */
import type { Mood } from './music.ts';
import type { Loop } from './sounds.ts';

export interface Surroundings {
  dimension: string;
  /** Sky light at the player's head, 0..15. */
  sky: number;
  /** Fraction of the day: 0 sunrise, 0.5 sunset. */
  day: number;
  rain: number;
  y: number;
  submerged: boolean;
  boss: boolean;
}

export interface Ambience {
  loops: Partial<Record<Loop, number>>;
  /** Small sounds heard now and then, and the average seconds between them. */
  now: readonly string[];
  every: number;
  mood: Mood;
}

export const ambienceFor = (s: Surroundings): Ambience => {
  const mood = (m: Mood): Mood => (s.boss ? 'boss' : m);
  if (s.dimension === 'lw:cinderdeep') return { loops: { cinder: 1 }, now: ['ember_pop'], every: 5, mood: mood('cinderdeep') };
  if (s.dimension === 'lw:stillvoid') return { loops: { void: 1 }, now: ['void_chime'], every: 14, mood: mood('stillvoid') };
  const open = s.sky / 15;
  const night = s.day >= 0.5;
  const cave = s.sky <= 3;
  const loops: Ambience['loops'] = { rain: s.rain * (0.25 + 0.75 * open) * (cave ? 0 : 1), wind: open * Math.min(1, Math.max(0.15, (s.y - 60) / 60)) };
  if (s.submerged) return { loops: { water: 1 }, now: [], every: 60, mood: mood(cave ? 'cave' : night ? 'night' : 'day') };
  if (cave) return { loops, now: ['drip', 'drip', 'drip', 'cave_moan'], every: 11, mood: mood('cave') };
  // Birds and crickets keep quiet in the rain.
  return { loops, now: s.rain > 0.3 ? [] : [night ? 'cricket' : 'bird'], every: night ? 5 : 9, mood: mood(night ? 'night' : 'day') };
};
