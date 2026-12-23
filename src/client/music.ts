/**
 * Generated music. A piece is composed as a plain list of notes for a mood (day, night, a cave, a
 * realm, a boss fight), then played with simple oscillators. No recordings, no borrowed melodies:
 * chords and a wandering bell line drawn from a scale, different every time.
 */

export const MOODS = ['title', 'day', 'night', 'cave', 'cinderdeep', 'stillvoid', 'boss'] as const;
export type Mood = (typeof MOODS)[number];

export interface Note {
  /** Seconds from the start of the piece. */
  at: number;
  dur: number;
  midi: number;
  gain: number;
  voice: 'pad' | 'bell' | 'bass';
}

interface Style {
  root: number;
  scale: readonly number[];
  /** Seconds per beat, beats per bar, bars. */
  beat: number;
  bars: number;
  /** Chance of a bell note on each beat. */
  bells: number;
  /** Bass on every beat (a pulse) instead of once a bar. */
  drive?: boolean;
  chords: readonly number[];
}

const MAJOR = [0, 2, 4, 7, 9];
const MINOR = [0, 3, 5, 7, 10];
const DARK = [0, 1, 5, 7, 8];
const STYLES: Record<Mood, Style> = {
  title: { root: 50, scale: MAJOR, beat: 0.95, bars: 16, bells: 0.5, chords: [0, 3, 1, 4] },
  day: { root: 53, scale: MAJOR, beat: 0.85, bars: 18, bells: 0.55, chords: [0, 2, 3, 1] },
  night: { root: 48, scale: MINOR, beat: 1.15, bars: 14, bells: 0.35, chords: [0, 3, 2, 0] },
  cave: { root: 41, scale: DARK, beat: 1.5, bars: 10, bells: 0.18, chords: [0, 0, 2, 1] },
  cinderdeep: { root: 38, scale: DARK, beat: 1.2, bars: 12, bells: 0.22, chords: [0, 1, 0, 3] },
  stillvoid: { root: 45, scale: [0, 2, 5, 7, 11], beat: 1.4, bars: 12, bells: 0.3, chords: [0, 2, 4, 1] },
  boss: { root: 40, scale: MINOR, beat: 0.42, bars: 16, bells: 0.4, drive: true, chords: [0, 0, 3, 4] },
};
const BEATS = 4;

/** The note `degree` steps up a scale from its root (past the top it goes on an octave higher). */
const pitch = (s: Style, degree: number): number => s.root + s.scale[degree % s.scale.length]! + 12 * Math.floor(degree / s.scale.length);

export const compose = (mood: Mood, rnd: () => number): Note[] => {
  const s = STYLES[mood];
  const notes: Note[] = [];
  const bar = s.beat * BEATS;
  let step = 7;
  for (let b = 0; b < s.bars; b++) {
    const at = b * bar;
    const chord = s.chords[b % s.chords.length]!;
    for (const d of [0, 2, 4]) notes.push({ at, dur: bar * 1.15, midi: pitch(s, chord + d), gain: 0.05, voice: 'pad' });
    for (let k = 0; k < (s.drive ? BEATS * 2 : 1); k++) notes.push({ at: at + (k * s.beat) / 2, dur: s.drive ? s.beat * 0.45 : bar * 0.9, midi: pitch(s, chord) - 12, gain: s.drive ? 0.13 : 0.08, voice: 'bass' });
    // The first and last bar are chords only, so a piece breathes in and out.
    if (b === 0 || b === s.bars - 1) continue;
    for (let k = 0; k < BEATS; k++) {
      if (rnd() >= s.bells) continue;
      step = Math.max(5, Math.min(14, step + Math.floor(rnd() * 5) - 2));
      notes.push({ at: at + k * s.beat + (rnd() < 0.25 ? s.beat / 2 : 0), dur: s.beat * 2.5, midi: pitch(s, step), gain: 0.05 + rnd() * 0.03, voice: 'bell' });
    }
  }
  return notes.sort((a, b) => a.at - b.at);
};

/** Silence between pieces, in seconds. A boss fight has none. */
const restAfter = (mood: Mood, rnd: () => number): number => (mood === 'boss' ? 0 : mood === 'title' ? 5 : 45 + rnd() * 90);

/** Notes are handed to the audio clock this far ahead. */
const LOOKAHEAD = 1.5;

const playNote = (ctx: BaseAudioContext, out: AudioNode, n: Note, at: number): void => {
  const f = 440 * 2 ** ((n.midi - 69) / 12);
  const g = ctx.createGain();
  g.connect(out);
  const attack = n.voice === 'pad' ? Math.min(1.2, n.dur / 3) : 0.012;
  g.gain.setValueAtTime(0.0001, at);
  g.gain.linearRampToValueAtTime(n.gain, at + attack);
  if (n.voice === 'pad') g.gain.setValueAtTime(n.gain, at + n.dur - attack);
  g.gain.exponentialRampToValueAtTime(0.0001, at + n.dur);
  const partials: [OscillatorType, number, number][] = n.voice === 'pad' ? [['triangle', 1, 3], ['triangle', 1, -4]] : n.voice === 'bell' ? [['sine', 1, 0], ['sine', 2.01, 0]] : [['triangle', 1, 0]];
  for (const [type, ratio, detune] of partials) {
    const o = ctx.createOscillator();
    o.type = type;
    o.frequency.value = f * ratio;
    o.detune.value = detune;
    o.connect(g);
    o.start(at);
    o.stop(at + n.dur + 0.05);
  }
};

export class Music {
  private piece: { mood: Mood; notes: Note[]; next: number; start: number; end: number; out: GainNode } | null = null;
  private restUntil = 3;

  /** Call often. `mood` is what fits right now; null fades to silence. */
  update(ctx: BaseAudioContext, out: AudioNode, mood: Mood | null): void {
    const now = ctx.currentTime;
    const p = this.piece;
    if (p && (mood === null || urgent(p.mood, mood))) {
      p.out.gain.setTargetAtTime(0, now, 0.6);
      const old = p.out;
      setTimeout(() => old.disconnect(), 4000);
      this.piece = null;
      this.restUntil = now + 1.5;
      return;
    }
    if (p) {
      while (p.next < p.notes.length && p.start + p.notes[p.next]!.at < now + LOOKAHEAD) {
        const n = p.notes[p.next++]!;
        // After a long pause of the page, late notes are dropped instead of all sounding at once.
        if (p.start + n.at > now - 0.05) playNote(ctx, p.out, n, Math.max(now, p.start + n.at));
      }
      if (now < p.end) return;
      p.out.disconnect();
      this.piece = null;
      this.restUntil = now + restAfter(p.mood, Math.random);
    }
    if (mood === null || now < this.restUntil) return;
    const notes = compose(mood, Math.random);
    const gain = ctx.createGain();
    gain.connect(out);
    const start = now + 0.1;
    this.piece = { mood, notes, next: 0, start, end: start + Math.max(...notes.map((n) => n.at + n.dur)), out: gain };
  }

  get playing(): Mood | null {
    return this.piece?.mood ?? null;
  }
}

/** Day turning to night waits for the piece to end; a boss, a realm or leaving to the title does not. */
const PLACE: Record<Mood, string> = { title: 'title', day: 'world', night: 'world', cave: 'world', cinderdeep: 'cinderdeep', stillvoid: 'stillvoid', boss: 'boss' };
export const urgent = (from: Mood, to: Mood): boolean => PLACE[from] !== PLACE[to];
