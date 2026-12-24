/** The name of the game in blocks of soil with grass on top, drawn cell by cell on a canvas. */
const GLYPHS: Record<string, string[]> = {
  L: ['##  ', '##  ', '##  ', '##  ', '##  ', '####', '####'],
  O: [' ### ', '#####', '## ##', '## ##', '## ##', '#####', ' ### '],
  A: [' ### ', '#####', '## ##', '#####', '#####', '## ##', '## ##'],
  M: ['##   ##', '### ###', '#######', '#######', '## # ##', '##   ##', '##   ##'],
  W: ['##   ##', '##   ##', '## # ##', '#######', '#######', '### ###', '##   ##'],
  R: ['#### ', '#####', '## ##', '#### ', '#### ', '## ##', '## ##'],
  I: ['##', '##', '##', '##', '##', '##', '##'],
  G: [' ####', '#####', '##   ', '## ##', '## ##', '#####', ' ### '],
  H: ['## ##', '## ##', '#####', '#####', '## ##', '## ##', '## ##'],
  T: ['######', '######', '  ##  ', '  ##  ', '  ##  ', '  ##  ', '  ##  '],
};
const SOIL = ['#8a6242', '#7c5638', '#94694a'], GRASS = ['#6fb43c', '#7ec648', '#5f9f33'];

export const drawLogo = (canvas: HTMLCanvasElement, word: string): void => {
  const C = 8;
  const DEPTH = 10;
  const letters = [...word.toUpperCase()].map((c) => GLYPHS[c] ?? ['']);
  const cells: [number, number, boolean][] = [];
  let x = 0;
  for (const g of letters) {
    g.forEach((row, y) => [...row].forEach((c, i) => c === '#' && cells.push([x + i, y, y === 0 || g[y - 1]![i] !== '#'])));
    x += g[0]!.length + 1;
  }
  canvas.width = (x - 1) * C + 8;
  canvas.height = 7 * C + DEPTH + 8;
  const ctx = canvas.getContext('2d')!;
  const all = (grow: number, dy: number, colour: string): void => {
    ctx.fillStyle = colour;
    for (const [cx, cy] of cells) ctx.fillRect(4 + cx * C - grow, 4 + cy * C - grow + dy, C + grow * 2, C + grow * 2);
  };
  // Outline, then the blocks' undersides, then their faces.
  for (let d = 0; d <= DEPTH; d++) all(3, d, '#0d0a07');
  for (let d = DEPTH; d > 0; d--) all(0, d, d > DEPTH - 3 ? '#2a1c11' : '#46301e');
  for (const [cx, cy, top] of cells) {
    for (let py = 0; py < 4; py++) {
      for (let px = 0; px < 4; px++) {
        const h = (Math.imul(cx * 4 + px, 73856093) ^ Math.imul(cy * 4 + py, 19349663)) >>> 5;
        // Grass hangs down unevenly over the soil.
        const grass = top && py < 1 + (h & 1);
        ctx.fillStyle = (grass ? GRASS : SOIL)[h % 3]!;
        ctx.fillRect(4 + cx * C + px * 2, 4 + cy * C + py * 2, 2, 2);
      }
    }
  }
};
