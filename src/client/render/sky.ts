/**
 * Sky and ambient lighting derived from world time. Pure functions: the simulation stores only
 * the tick counter, and everything visual here is recomputed from it (nothing derived is saved).
 *
 * Day fraction: 0 = sunrise, 0.25 = noon, 0.5 = sunset, 0.75 = midnight.
 */
import { clamp, smoothstep } from '../../core/math.ts';

export type Rgb = [number, number, number];

export interface SkyState {
  /** Unit vector toward the sun (rises in the east, +X). */
  sunDir: Rgb;
  moonDir: Rgb;
  /** 0..7. */
  moonPhase: number;
  /** Multiplier for sky light on terrain: 1 at midday, a dim moonlit floor at night. */
  skyLight: number;
  /** Colour cast of sky light on terrain. */
  ambient: Rgb;
  zenith: Rgb;
  horizon: Rgb;
  fog: Rgb;
  /** Light every surface gets even with no light source near (realms without a sky). */
  glow: number;
  /** 0..1 visibility of stars. */
  stars: number;
  /** Strength of the warm glow around a low sun. */
  sunGlow: number;
}

const mixRgb = (a: Rgb, b: Rgb, t: number): Rgb => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const scaleRgb = (a: Rgb, s: number): Rgb => [a[0] * s, a[1] * s, a[2] * s];

const NIGHT_ZENITH: Rgb = [0.015, 0.02, 0.055];
const NIGHT_HORIZON: Rgb = [0.04, 0.055, 0.11];
const DUSK_HORIZON: Rgb = [0.98, 0.52, 0.26];
const DUSK_ZENITH: Rgb = [0.26, 0.28, 0.52];
export const NIGHT_SKY_LIGHT = 0.22;

export const dayFraction = (dayTime: number, dayLength: number): number => (((dayTime % dayLength) + dayLength) % dayLength) / dayLength;

/**
 * @param fraction  day fraction, may be fractional between ticks for smooth motion
 * @param day       whole days elapsed (moon phase)
 * @param biomeSky  biome sky colour at the camera, 0..1
 * @param biomeFog  biome fog colour at the camera, 0..1
 */
export const computeSky = (fraction: number, day: number, biomeSky: Rgb, biomeFog: Rgb): SkyState => {
  const angle = fraction * Math.PI * 2;
  // The sun's path is tilted slightly south so shadows of the "noon" sun are not perfectly vertical.
  const tilt = 0.28;
  const len = Math.hypot(1, tilt);
  const sunDir: Rgb = [Math.cos(angle) / len, Math.sin(angle), (Math.cos(angle) * 0 + tilt * Math.sin(angle)) / len];
  const sLen = Math.hypot(sunDir[0], sunDir[1], sunDir[2]);
  sunDir[0] /= sLen;
  sunDir[1] /= sLen;
  sunDir[2] /= sLen;
  const moonDir: Rgb = [-sunDir[0], -sunDir[1], -sunDir[2]];

  const elevation = sunDir[1];
  const daylight = smoothstep(clamp((elevation + 0.12) / 0.42, 0, 1));
  // Twilight peaks when the sun is at the horizon and fades both ways.
  const twilight = clamp(1 - Math.abs(elevation) / 0.32, 0, 1) ** 1.5;

  const dayZenith = scaleRgb(biomeSky, 0.82);
  const dayHorizon = mixRgb(biomeSky, biomeFog, 0.75);
  let zenith = mixRgb(NIGHT_ZENITH, dayZenith, daylight);
  let horizon = mixRgb(NIGHT_HORIZON, dayHorizon, daylight);
  zenith = mixRgb(zenith, DUSK_ZENITH, twilight * 0.45);
  horizon = mixRgb(horizon, DUSK_HORIZON, twilight * 0.7);

  const skyLight = NIGHT_SKY_LIGHT + (1 - NIGHT_SKY_LIGHT) * daylight;
  const ambient = mixRgb(mixRgb([0.55, 0.66, 1.0], [1, 1, 1], daylight), [1.0, 0.82, 0.66], twilight * 0.5);
  return {
    sunDir,
    moonDir,
    moonPhase: ((day % 8) + 8) % 8,
    skyLight,
    ambient,
    zenith,
    horizon,
    fog: horizon,
    glow: 0,
    stars: clamp(1 - daylight * 1.6, 0, 1),
    sunGlow: twilight,
  };
};

/**
 * A sky with no sun or moon (realms with a fixed sky): one unchanging light level from the
 * dimension, coloured by the biome, with stars as bright as the dimension says. The sun and moon
 * are put below the horizon so neither is drawn.
 */
export const computeFixedSky = (light: number, stars: number, glow: number, biomeSky: Rgb, biomeFog: Rgb): SkyState => {
  const l = clamp(light, 0, 1);
  const zenith = scaleRgb(biomeSky, 0.35 + 0.55 * l);
  const horizon = mixRgb(biomeSky, biomeFog, 0.75);
  return {
    sunDir: [0, -1, 0],
    moonDir: [0, -1, 0],
    moonPhase: 0,
    skyLight: NIGHT_SKY_LIGHT + (1 - NIGHT_SKY_LIGHT) * l,
    ambient: mixRgb([0.7, 0.72, 1.0], [1, 1, 1], l),
    zenith,
    horizon,
    fog: horizon,
    glow: clamp(glow, 0, 1),
    stars: clamp(stars, 0, 1),
    sunGlow: 0,
  };
};
