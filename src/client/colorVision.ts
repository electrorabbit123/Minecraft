/**
 * Help for colour vision deficiencies: colours that would look alike are shifted apart. For each
 * kind, what a person cannot tell is worked out (Machado and others, 2009) and added back to
 * channels they can see. Greys stay as they are.
 */
export const COLOR_VISION = ['off', 'protanopia', 'deuteranopia', 'tritanopia'] as const;
export type ColorVision = (typeof COLOR_VISION)[number];

const SEEN: Record<Exclude<ColorVision, 'off'>, number[][]> = {
  protanopia: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
  deuteranopia: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.01182, 0.04294, 0.968881]],
  tritanopia: [[1.255528, -0.076749, -0.178779], [-0.078411, 0.930809, 0.147602], [0.004733, 0.691367, 0.3039]],
};

/** The 3x3 correction, row by row. */
export const correction = (kind: Exclude<ColorVision, 'off'>): number[][] => {
  const shift = kind === 'tritanopia' ? [[1, 0, 0.7], [0, 1, 0.7], [0, 0, 0]] : [[0, 0, 0], [0.7, 1, 0], [0.7, 0, 1]];
  const lost = SEEN[kind].map((row, i) => row.map((v, j) => (i === j ? 1 : 0) - v));
  return [0, 1, 2].map((i) => [0, 1, 2].map((j) => (i === j ? 1 : 0) + [0, 1, 2].reduce((sum, k) => sum + shift[i]![k]! * lost[k]![j]!, 0)));
};

/** Applies the correction to the whole page. */
export const applyColorVision = (kind: ColorVision): void => {
  document.getElementById('color-vision')?.remove();
  document.documentElement.classList.toggle('color-vision-on', kind !== 'off');
  if (kind === 'off') return;
  const holder = document.createElement('div');
  holder.id = 'color-vision';
  holder.innerHTML = `<svg width="0" height="0" style="position:absolute" aria-hidden="true"><filter id="cv" color-interpolation-filters="linearRGB"><feColorMatrix type="matrix" values="${correction(kind).map((r) => `${r.map((v) => v.toFixed(4)).join(' ')} 0 0`).join(' ')} 0 0 0 1 0"/></filter></svg>`;
  document.body.append(holder);
};
