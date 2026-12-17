/**
 * Synthesized world sounds. Every sound is made from noise and simple oscillators at play time,
 * so there are no audio files to ship and nothing borrowed from another game.
 *
 * Sounds are positional in the simplest useful way: louder when near, silent beyond 16 blocks,
 * panned toward the side they come from. The audio context starts on the first user gesture
 * (browsers block it before that), and everything is a no-op where Web Audio is missing.
 */

type Recipe = (ctx: AudioContext, out: AudioNode, t: number, rnd: () => number) => void;

const HEARING = 16;

/** A short burst of filtered noise: the body of knocks, scrapes and clicks. */
const noise = (ctx: AudioContext, out: AudioNode, t: number, dur: number, freq: number, q: number, gain: number): void => {
  const len = Math.max(1, Math.floor(ctx.sampleRate * dur));
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len) ** 2;
  const src = ctx.createBufferSource();
  src.buffer = buf;
  const f = ctx.createBiquadFilter();
  f.type = 'bandpass';
  f.frequency.value = freq;
  f.Q.value = q;
  const g = ctx.createGain();
  g.gain.value = gain;
  src.connect(f).connect(g).connect(out);
  src.start(t);
};

/** A pitched tone that drops and fades: thuds and clacks. */
const tone = (ctx: AudioContext, out: AudioNode, t: number, dur: number, from: number, to: number, gain: number, type: OscillatorType = 'triangle'): void => {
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
};

export const SOUND_NAMES = Object.keys(RECIPES);

export class Sounds {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private volume = 0.7;

  constructor() {
    if (typeof window === 'undefined') return;
    const start = (): void => {
      this.ensure();
      window.removeEventListener('pointerdown', start);
      window.removeEventListener('keydown', start);
    };
    window.addEventListener('pointerdown', start);
    window.addEventListener('keydown', start);
  }

  private ensure(): AudioContext | null {
    if (this.ctx) return this.ctx;
    const Ctor = typeof window !== 'undefined' ? (window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext) : undefined;
    if (!Ctor) return null;
    try {
      this.ctx = new Ctor();
      this.master = this.ctx.createGain();
      this.master.gain.value = this.volume;
      this.master.connect(this.ctx.destination);
    } catch {
      this.ctx = null;
    }
    return this.ctx;
  }

  setVolume(v: number): void {
    this.volume = Math.max(0, Math.min(1, v));
    if (this.master) this.master.gain.value = this.volume;
  }

  /**
   * Plays a named sound heard from (lx, ly, lz) facing `yaw`; quieter with distance, panned to
   * its side. Unknown names are ignored.
   */
  play(name: string, x: number, y: number, z: number, lx: number, ly: number, lz: number, yaw: number): void {
    const recipe = RECIPES[name];
    if (!recipe || this.volume <= 0) return;
    const ctx = this.ctx;
    if (!ctx || !this.master || ctx.state !== 'running') return;
    const dx = x - lx, dy = y - ly, dz = z - lz;
    const d = Math.hypot(dx, dy, dz);
    if (d > HEARING) return;
    const g = ctx.createGain();
    g.gain.value = (1 - d / HEARING) ** 1.5;
    // Right of the view is (cos yaw, sin yaw) on x/z.
    const pan = d > 0.01 ? (dx * Math.cos(yaw) + dz * Math.sin(yaw)) / d : 0;
    const panner = ctx.createStereoPanner();
    panner.pan.value = Math.max(-1, Math.min(1, pan * 0.8));
    g.connect(panner).connect(this.master);
    let seed = (Math.floor(x * 73 + z * 31) ^ Math.floor(performance.now())) >>> 0;
    const rnd = (): number => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
    recipe(ctx, g, ctx.currentTime + 0.005, rnd);
  }
}
