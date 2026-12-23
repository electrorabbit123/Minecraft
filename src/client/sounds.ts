/**
 * Sound: effects, ambience and music, all synthesized while playing, so there are no audio files to
 * ship and nothing borrowed from another game.
 *
 * Effects are positional: louder when near, panned toward the side they come from. Every one that can
 * be heard is also reported to `onHeard` for captions, even with the volume at zero. The audio
 * context starts on the first user gesture (browsers block it before that), and everything is silent
 * where Web Audio is missing.
 */
import { Music, type Mood } from './music.ts';

type Recipe = (ctx: BaseAudioContext, out: AudioNode, t: number, rnd: () => number) => void;

const HEARING = 16;
/** Sounds that carry further than the usual distance. */
const LOUD: Record<string, number> = { explosion: 64, boss_roar: 48, boss_charge: 40, slam: 40, bell: 32 };
/** Effects started in this many milliseconds count toward the limit below. */
const BUDGET_MS = 250;
const MAX_IN_BUDGET = 14;

const noiseBuffers = new WeakMap<BaseAudioContext, AudioBuffer>();
/** Two seconds of noise, made once and shared by everything hissy. */
const noiseBuffer = (ctx: BaseAudioContext): AudioBuffer => {
  let buf = noiseBuffers.get(ctx);
  if (!buf) {
    buf = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    noiseBuffers.set(ctx, buf);
  }
  return buf;
};

/** A short burst of filtered noise: the body of knocks, scrapes and clicks. */
const noise = (ctx: BaseAudioContext, out: AudioNode, t: number, dur: number, freq: number, q: number, gain: number): void => {
  const src = ctx.createBufferSource();
  src.buffer = noiseBuffer(ctx);
  src.loop = true;
  const f = ctx.createBiquadFilter();
  f.type = 'bandpass';
  f.frequency.value = freq;
  f.Q.value = q;
  const g = ctx.createGain();
  g.gain.setValueAtTime(gain, t);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  src.connect(f).connect(g).connect(out);
  src.start(t, Math.random() * 2);
  src.stop(t + dur + 0.02);
};

/** A pitched tone that drops and fades: thuds and clacks. */
const tone = (ctx: BaseAudioContext, out: AudioNode, t: number, dur: number, from: number, to: number, gain: number, type: OscillatorType = 'triangle'): void => {
  const o = ctx.createOscillator();
  o.type = type;
  o.frequency.setValueAtTime(from, t);
  o.frequency.exponentialRampToValueAtTime(Math.max(20, to), t + dur);
  const g = ctx.createGain();
  g.gain.setValueAtTime(gain, t);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g).connect(out);
  o.start(t);
  o.stop(t + dur + 0.02);
};

const RECIPES: Record<string, Recipe> = {
  /** A wooden door swinging open: a short creak, then a soft knock against the frame. */
  door_open: (ctx, out, t, rnd) => {
    const base = 300 + rnd() * 60;
    tone(ctx, out, t, 0.18, base, base * 1.6, 0.05, 'sawtooth');
    noise(ctx, out, t + 0.12, 0.08, 900, 2, 0.5);
  },
  /** A door shutting: a firm wooden clack. */
  door_close: (ctx, out, t, rnd) => {
    tone(ctx, out, t, 0.12, 180 + rnd() * 30, 70, 0.35);
    noise(ctx, out, t, 0.07, 1400, 1.5, 0.6);
  },
  /** A hatch flipping: lighter and quicker than a door. */
  trapdoor_open: (ctx, out, t, rnd) => {
    noise(ctx, out, t, 0.06, 1100 + rnd() * 200, 2, 0.5);
    tone(ctx, out, t, 0.08, 260, 140, 0.2);
  },
  trapdoor_close: (ctx, out, t, rnd) => {
    noise(ctx, out, t, 0.06, 1500 + rnd() * 200, 2, 0.6);
    tone(ctx, out, t, 0.1, 220, 90, 0.3);
  },
  /** A switch being thrown: a dry click. */
  click: (ctx, out, t, rnd) => {
    noise(ctx, out, t, 0.025, 2500 + rnd() * 400, 4, 0.5);
    tone(ctx, out, t, 0.03, 900, 500, 0.12, 'square');
  },
  /** A bite of food: a short wet crunch, pitched a little differently each time. */
  eat: (ctx, out, t, rnd) => {
    noise(ctx, out, t, 0.07, 700 + rnd() * 500, 1.2, 0.55);
    noise(ctx, out, t + 0.05, 0.05, 1200 + rnd() * 600, 2, 0.3);
  },
  /** The contented burp after a meal: a low wobbling tone. */
  burp: (ctx, out, t, rnd) => {
    const o = ctx.createOscillator();
    o.type = 'sawtooth';
    const f = 95 + rnd() * 25;
    o.frequency.setValueAtTime(f, t);
    o.frequency.linearRampToValueAtTime(f * 0.8, t + 0.25);
    const lfo = ctx.createOscillator();
    lfo.frequency.value = 28;
    const depth = ctx.createGain();
    depth.gain.value = 18;
    lfo.connect(depth).connect(o.frequency);
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = 600;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.3, t + 0.03);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.3);
    o.connect(filter).connect(g).connect(out);
    o.start(t);
    lfo.start(t);
    o.stop(t + 0.32);
    lfo.stop(t + 0.32);
  },
  /** The village bell: a bright struck tone with slowly fading overtones. */
  bell: (ctx, out, t) => {
    for (const [f, g] of [[880, 0.25], [1320, 0.12], [2210, 0.06]] as const) tone(ctx, out, t, 2.2, f, f * 0.995, g, 'sine');
  },
  /** A piston: a hiss of air with a thump. */
  piston: (ctx, out, t, rnd) => {
    noise(ctx, out, t, 0.2, 600 + rnd() * 200, 0.8, 0.5);
    tone(ctx, out, t + 0.02, 0.15, 120, 50, 0.35);
  },
  /** A rift opening or carrying someone through: a rising, wavering hum. */
  portal: (ctx, out, t) => {
    for (const [f, g] of [[110, 0.22], [165, 0.12], [222, 0.06]] as const) tone(ctx, out, t, 1.6, f, f * 2.2, g, 'sine');
  },
  /** The Shardwarden's roar: a low grinding sweep with a cracking edge. */
  boss_roar: (ctx, out, t, rnd) => {
    tone(ctx, out, t, 1.2, 140, 45, 0.5, 'sawtooth');
    noise(ctx, out, t, 0.9, 300 + rnd() * 100, 0.6, 0.45);
  },
  /** An attack winding up: a rising whine. */
  boss_charge: (ctx, out, t) => {
    tone(ctx, out, t, 0.9, 300, 1400, 0.25, 'square');
  },
  /** Something huge hitting the ground. */
  slam: (ctx, out, t, rnd) => {
    tone(ctx, out, t, 0.6, 90, 30, 0.8);
    noise(ctx, out, t, 0.5, 180 + rnd() * 60, 0.7, 0.7);
  },
  /** Crystal or glass shattering. */
  shatter: (ctx, out, t, rnd) => {
    for (let i = 0; i < 4; i++) noise(ctx, out, t + i * 0.03, 0.15, 3000 + rnd() * 3000, 2, 0.25);
  },
  chest_open: (ctx, out, t, rnd) => {
    const f = 210 + rnd() * 40;
    tone(ctx, out, t, 0.22, f, f * 1.5, 0.05, 'sawtooth');
    noise(ctx, out, t + 0.16, 0.08, 700, 2, 0.35);
  },
  chest_close: (ctx, out, t, rnd) => {
    tone(ctx, out, t, 0.12, 150 + rnd() * 20, 60, 0.35);
    noise(ctx, out, t, 0.08, 900, 1.5, 0.45);
  },
  hurt: (ctx, out, t, rnd) => {
    tone(ctx, out, t, 0.16, 330 + rnd() * 60, 150, 0.3, 'triangle');
    noise(ctx, out, t, 0.08, 700, 1, 0.35);
  },
  death: (ctx, out, t) => {
    tone(ctx, out, t, 0.9, 260, 60, 0.3, 'triangle');
    noise(ctx, out, t, 0.3, 300, 0.8, 0.4);
  },
  /** Landing from a height. */
  land: (ctx, out, t, rnd) => {
    tone(ctx, out, t, 0.12, 110 + rnd() * 20, 45, 0.5);
    noise(ctx, out, t, 0.1, 350, 0.8, 0.45);
  },
  splash: (ctx, out, t, rnd) => {
    noise(ctx, out, t, 0.35, 900 + rnd() * 300, 0.6, 0.6);
    noise(ctx, out, t + 0.08, 0.3, 2200, 0.8, 0.25);
  },
  swim: (ctx, out, t, rnd) => {
    noise(ctx, out, t, 0.25, 500 + rnd() * 250, 0.7, 0.3);
  },
  /** Something picked up: a soft rising blip. */
  pickup: (ctx, out, t, rnd) => {
    const f = 520 + rnd() * 160;
    tone(ctx, out, t, 0.09, f, f * 1.7, 0.18, 'sine');
  },
  /** A new experience level. */
  level: (ctx, out, t) => {
    [523, 659, 784, 1047].forEach((f, i) => tone(ctx, out, t + i * 0.09, 0.5, f, f, 0.12, 'sine'));
  },
  shoot: (ctx, out, t, rnd) => {
    tone(ctx, out, t, 0.12, 420 + rnd() * 60, 160, 0.25);
    noise(ctx, out, t, 0.14, 1800, 0.8, 0.25);
  },
  arrow_hit: (ctx, out, t, rnd) => {
    tone(ctx, out, t, 0.08, 260 + rnd() * 50, 120, 0.35);
    noise(ctx, out, t, 0.05, 1600, 2, 0.4);
  },
  fuse: (ctx, out, t) => {
    noise(ctx, out, t, 1.6, 4200, 1, 0.3);
  },
  explosion: (ctx, out, t, rnd) => {
    tone(ctx, out, t, 0.9, 110 + rnd() * 20, 24, 0.6);
    noise(ctx, out, t, 1.2, 220, 0.4, 0.8);
    noise(ctx, out, t, 0.25, 1500, 0.5, 0.6);
  },
  thunder: (ctx, out, t, rnd) => {
    noise(ctx, out, t, 0.3, 900, 0.4, 0.5);
    for (let i = 0; i < 4; i++) noise(ctx, out, t + 0.1 + i * (0.25 + rnd() * 0.3), 1.4, 90 + rnd() * 70, 0.5, 2);
  },
  /* Small sounds of a place, now and then. */
  bird: (ctx, out, t, rnd) => {
    const f = 2100 + rnd() * 1100;
    const n = 2 + Math.floor(rnd() * 3);
    for (let i = 0; i < n; i++) tone(ctx, out, t + i * 0.14, 0.1, f * (0.9 + rnd() * 0.3), f * (1 + rnd() * 0.3), 0.08, 'sine');
  },
  cricket: (ctx, out, t, rnd) => {
    const f = 4100 + rnd() * 400;
    for (let i = 0; i < 6; i++) tone(ctx, out, t + i * 0.055, 0.035, f, f, 0.05, 'sine');
  },
  drip: (ctx, out, t, rnd) => {
    tone(ctx, out, t, 0.12, 900 + rnd() * 500, 1700, 0.15, 'sine');
  },
  /** A cave settling somewhere far off. */
  cave_moan: (ctx, out, t, rnd) => {
    const f = 70 + rnd() * 40;
    tone(ctx, out, t, 2.6, f, f * 0.7, 0.3, 'sine');
    noise(ctx, out, t, 2.2, 160, 3, 0.35);
  },
  ember_pop: (ctx, out, t, rnd) => {
    for (let i = 0; i < 3; i++) noise(ctx, out, t + rnd() * 0.3, 0.04, 1200 + rnd() * 1500, 3, 0.35);
  },
  void_chime: (ctx, out, t, rnd) => {
    const f = 660 * [1, 1.125, 1.5, 1.875][Math.floor(rnd() * 4)]!;
    tone(ctx, out, t, 2.4, f, f, 0.07, 'sine');
    tone(ctx, out, t + 0.05, 2.4, f * 2.01, f * 2.01, 0.03, 'sine');
  },
  ui_click: (ctx, out, t) => {
    tone(ctx, out, t, 0.04, 620, 480, 0.12, 'triangle');
  },
};

/** How each block material sounds: the colour of its noise and the pitch of its knock (0 = none). */
const MATERIALS: Record<string, { freq: number; q: number; knock: number }> = {
  stone: { freq: 1700, q: 1.6, knock: 190 },
  wood: { freq: 900, q: 1.8, knock: 230 },
  grass: { freq: 2600, q: 0.7, knock: 0 },
  soil: { freq: 520, q: 0.9, knock: 95 },
  sand: { freq: 3200, q: 0.6, knock: 0 },
  snow: { freq: 1300, q: 0.6, knock: 0 },
  glass: { freq: 4200, q: 2.5, knock: 1250 },
};
/** Length, loudness and pitch of each thing done to a block. */
const TOUCH: Record<string, { dur: number; gain: number; pitch: number }> = {
  step: { dur: 0.07, gain: 0.22, pitch: 1 },
  dig: { dur: 0.07, gain: 0.35, pitch: 0.9 },
  place: { dur: 0.09, gain: 0.5, pitch: 1.1 },
  break: { dur: 0.2, gain: 0.65, pitch: 0.75 },
};
for (const [touch, a] of Object.entries(TOUCH)) {
  for (const [material, m] of Object.entries(MATERIALS)) {
    RECIPES[`${touch}_${material}`] = (ctx, out, t, rnd) => {
      const v = (0.88 + rnd() * 0.24) * a.pitch;
      noise(ctx, out, t, a.dur, m.freq * v, m.q, a.gain);
      if (touch === 'break') noise(ctx, out, t + 0.05, a.dur, m.freq * v * 0.7, m.q, a.gain * 0.6);
      if (m.knock > 0) tone(ctx, out, t, a.dur * 1.2, m.knock * v, m.knock * v * 0.6, a.gain * 0.45, material === 'glass' ? 'sine' : 'triangle');
    };
  }
}

/** What each kind of creature sounds like: where its call starts and ends, and how rough it is. */
const VOICES: Record<string, { from: number; to: number; dur: number; wave: OscillatorType; rough: number; calls?: number }> = {
  'lw:mossback': { from: 120, to: 85, dur: 0.7, wave: 'triangle', rough: 0.15 },
  'lw:bristlehog': { from: 210, to: 140, dur: 0.18, wave: 'sawtooth', rough: 0.3, calls: 2 },
  'lw:dunfowl': { from: 620, to: 460, dur: 0.1, wave: 'triangle', rough: 0.05, calls: 3 },
  'lw:gloomwalker': { from: 95, to: 62, dur: 0.9, wave: 'sawtooth', rough: 0.5 },
  'lw:thornslinger': { from: 300, to: 380, dur: 0.12, wave: 'square', rough: 0.35, calls: 3 },
  'lw:cave_skitter': { from: 900, to: 1300, dur: 0.05, wave: 'square', rough: 0.4, calls: 5 },
  'lw:emberfox': { from: 520, to: 700, dur: 0.12, wave: 'triangle', rough: 0.1, calls: 2 },
  'lw:villager': { from: 200, to: 165, dur: 0.22, wave: 'triangle', rough: 0.08, calls: 2 },
  'lw:cinder_crawler': { from: 140, to: 190, dur: 0.35, wave: 'sawtooth', rough: 0.6 },
  'lw:ash_wisp': { from: 740, to: 520, dur: 0.9, wave: 'sine', rough: 0.25 },
  'lw:void_skulker': { from: 170, to: 330, dur: 0.6, wave: 'sine', rough: 0.35 },
  'lw:shard_sentinel': { from: 880, to: 660, dur: 0.3, wave: 'triangle', rough: 0.2, calls: 2 },
};
export const VOICED = Object.keys(VOICES);
export const hasVoice = (id: string): boolean => id in VOICES;
for (const [id, v] of Object.entries(VOICES)) {
  // The same call for everything it says: as it is, sharp and high when hurt, long and falling at the end.
  for (const [mood, up, long, gain] of [['call', 1, 1, 0.16], ['hurt', 1.45, 0.6, 0.24], ['die', 1.1, 1.8, 0.24]] as const) {
    RECIPES[`${mood}:${id}`] = (ctx, out, t, rnd) => {
      const p = up * (0.92 + rnd() * 0.16);
      const n = mood === 'call' ? (v.calls ?? 1) : 1;
      for (let i = 0; i < n; i++) {
        const at = t + i * v.dur * 1.5;
        tone(ctx, out, at, v.dur * long, v.from * p, (mood === 'die' ? v.to * 0.6 : v.to) * p, gain * (v.wave === 'sine' || v.wave === 'triangle' ? 1.6 : 1), v.wave);
        noise(ctx, out, at, v.dur * long, v.from * p * 3, 1, gain * v.rough * 2);
      }
    };
  }
}

export const SOUND_NAMES = Object.keys(RECIPES);

/** Which side a sound comes from, for captions. */
export type Side = 'left' | 'right' | 'here';
/** Steady background sounds, each with a level 0..1. */
export const LOOPS = ['rain', 'wind', 'water', 'cinder', 'void'] as const;
export type Loop = (typeof LOOPS)[number];
const LOOP_FILTERS: Record<Loop, { type: BiquadFilterType; freq: number; gain: number }> = {
  rain: { type: 'highpass', freq: 1800, gain: 0.09 },
  wind: { type: 'bandpass', freq: 320, gain: 0.14 },
  water: { type: 'lowpass', freq: 240, gain: 0.3 },
  cinder: { type: 'lowpass', freq: 110, gain: 0.55 },
  void: { type: 'bandpass', freq: 180, gain: 0.22 },
};

export interface Volumes {
  volume: number;
  effectsVolume: number;
  ambienceVolume: number;
  musicVolume: number;
}

export class Sounds {
  /** Told of every effect near enough to hear. */
  onHeard: ((name: string, side: Side) => void) | null = null;
  readonly music = new Music();
  private ctx: AudioContext | null = null;
  private out: { master: GainNode; muffle: BiquadFilterNode; effects: GainNode; ambience: GainNode; music: GainNode } | null = null;
  private readonly loops = new Map<Loop, GainNode>();
  private volumes: Volumes = { volume: 0.7, effectsVolume: 1, ambienceVolume: 1, musicVolume: 1 };
  private readonly started: number[] = [];
  private readonly lastPlayed = new Map<string, number>();
  private x = 0;
  private y = 0;
  private z = 0;
  private yaw = 0;

  constructor() {
    if (typeof window === 'undefined') return;
    const start = (): void => {
      this.ensure();
      window.removeEventListener('pointerdown', start);
      window.removeEventListener('keydown', start);
    };
    window.addEventListener('pointerdown', start);
    window.addEventListener('keydown', start);
    // A hidden page is quiet.
    document.addEventListener('visibilitychange', () => void (document.hidden ? this.ctx?.suspend() : this.ctx?.resume()));
  }

  private ensure(): void {
    if (this.ctx) return;
    const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return;
    try {
      const ctx = new Ctor();
      const master = ctx.createGain();
      // Keeps many sounds at once from clipping.
      master.connect(ctx.createDynamicsCompressor()).connect(ctx.destination);
      const muffle = ctx.createBiquadFilter();
      muffle.type = 'lowpass';
      muffle.frequency.value = 20_000;
      muffle.connect(master);
      const group = (to: AudioNode): GainNode => {
        const g = ctx.createGain();
        g.connect(to);
        return g;
      };
      this.out = { master, muffle, effects: group(muffle), ambience: group(muffle), music: group(master) };
      this.ctx = ctx;
      this.setVolumes(this.volumes);
    } catch {
      this.ctx = null;
    }
  }

  setVolumes(v: Volumes): void {
    this.volumes = v;
    if (!this.out) return;
    this.out.master.gain.value = v.volume;
    this.out.effects.gain.value = v.effectsVolume;
    this.out.ambience.gain.value = v.ambienceVolume;
    this.out.music.gain.value = v.musicVolume;
  }

  /** Where the ears are, and whether they are under water. */
  listen(x: number, y: number, z: number, yaw: number, submerged: boolean): void {
    this.x = x;
    this.y = y;
    this.z = z;
    this.yaw = yaw;
    if (this.ctx) this.out!.muffle.frequency.setTargetAtTime(submerged ? 600 : 20_000, this.ctx.currentTime, 0.08);
  }

  /** Plays a sound at a place. Unknown names are ignored. */
  play(name: string, x: number, y: number, z: number): void {
    const dx = x - this.x, dy = y - this.y, dz = z - this.z;
    const d = Math.hypot(dx, dy, dz);
    const range = LOUD[name] ?? HEARING;
    if (d > range) return;
    // Right of the view is (cos yaw, sin yaw) on x/z.
    const pan = d > 0.5 ? (dx * Math.cos(this.yaw) + dz * Math.sin(this.yaw)) / d : 0;
    this.onHeard?.(name, pan < -0.35 ? 'left' : pan > 0.35 ? 'right' : 'here');
    this.emit(name, (1 - d / range) ** 1.5, pan, 'effects');
  }

  /** Plays a sound that has no place. The player's own (effects) are not captioned: they know what they did. */
  playHere(name: string, gain = 1, group: 'effects' | 'ambience' = 'effects', pan = 0): void {
    if (group === 'ambience') this.onHeard?.(name, 'here');
    this.emit(name, gain, pan, group);
  }

  private emit(name: string, gain: number, pan: number, group: 'effects' | 'ambience'): void {
    const recipe = RECIPES[name];
    if (!recipe) return;
    const ctx = this.ctx;
    if (!ctx || !this.out || ctx.state !== 'running' || this.volumes.volume <= 0) return;
    // The same sound twice at once is only louder, and a landslide of them only costs time.
    const now = performance.now();
    if (now - (this.lastPlayed.get(name) ?? -1e9) < 25) return;
    while (this.started.length > 0 && now - this.started[0]! > BUDGET_MS) this.started.shift();
    if (this.started.length >= MAX_IN_BUDGET) return;
    this.started.push(now);
    this.lastPlayed.set(name, now);
    const g = ctx.createGain();
    g.gain.value = gain;
    const panner = ctx.createStereoPanner();
    panner.pan.value = Math.max(-1, Math.min(1, pan * 0.8));
    g.connect(panner).connect(this.out[group]);
    recipe(ctx, g, ctx.currentTime + 0.005, Math.random);
  }

  /** Eases the steady background sounds to these levels; ones left out fade away. */
  setLoops(levels: Partial<Record<Loop, number>>): void {
    const ctx = this.ctx;
    if (!ctx || !this.out) return;
    for (const loop of LOOPS) {
      const level = levels[loop] ?? 0;
      let g = this.loops.get(loop);
      if (!g) {
        if (level <= 0) continue;
        const src = ctx.createBufferSource();
        src.buffer = noiseBuffer(ctx);
        src.loop = true;
        const f = ctx.createBiquadFilter();
        f.type = LOOP_FILTERS[loop].type;
        f.frequency.value = LOOP_FILTERS[loop].freq;
        g = ctx.createGain();
        g.gain.value = 0;
        src.connect(f).connect(g).connect(this.out.ambience);
        src.start();
        this.loops.set(loop, g);
      }
      g.gain.setTargetAtTime(level * LOOP_FILTERS[loop].gain, ctx.currentTime, 0.7);
    }
  }

  updateMusic(mood: Mood | null): void {
    if (this.ctx && this.out && this.ctx.state === 'running') this.music.update(this.ctx, this.out.music, this.volumes.musicVolume > 0 ? mood : null);
  }
}

/** Renders one sound offline (for checks). */
export const renderSound = (ctx: OfflineAudioContext, name: string): Promise<AudioBuffer> => {
  RECIPES[name]!(ctx, ctx.destination, 0, Math.random);
  return ctx.startRendering();
};
