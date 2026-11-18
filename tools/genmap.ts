/**
 * World-generation debug maps (headless).
 *
 *   node tools/genmap.ts [--seed loam] [--x 0] [--z 0] [--size 512] [--step 4] [--out test-output/genmap]
 *                        [--slice]   also render a vertical slice and print an ore histogram
 *
 * Writes one colourised PNG per generation input (continentalness, erosion, weirdness,
 * temperature, humidity, river, cave entrances, target height) plus the resulting biome map.
 * North is up, east is right. Each pixel covers `step` blocks.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { parseSeed } from '../src/core/rng.ts';
import { createGenerator, loadContent } from '../src/content/content.ts';
import type { ColumnDebug } from '../src/gen/overworld.ts';
import { encodePng } from './png.ts';

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i]!;
  if (a.startsWith('--')) args.set(a.slice(2), process.argv[i + 1]?.startsWith('--') || process.argv[i + 1] === undefined ? 'true' : process.argv[++i]!);
}
const seedText = args.get('seed') ?? 'loam';
const centerX = Number(args.get('x') ?? 0);
const centerZ = Number(args.get('z') ?? 0);
const size = Number(args.get('size') ?? 512);
const step = Number(args.get('step') ?? 4);
const outDir = args.get('out') ?? 'test-output/genmap';

const content = loadContent();
const gen = createGenerator(content, 'lw:overworld', parseSeed(seedText));
mkdirSync(outDir, { recursive: true });

type Rgb = [number, number, number];
const ramp = (stops: Rgb[]) => (t: number): Rgb => {
  const f = Math.min(0.9999, Math.max(0, t)) * (stops.length - 1);
  const i = Math.floor(f);
  const a = stops[i]!;
  const b = stops[i + 1]!;
  const k = f - i;
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
};
const diverging = ramp([[30, 60, 160], [240, 240, 240], [170, 40, 40]]);
const sequential = ramp([[10, 10, 30], [40, 110, 160], [240, 230, 120]]);
const terrain = ramp([[8, 20, 70], [30, 80, 170], [70, 140, 210], [220, 210, 150], [90, 160, 70], [60, 120, 60], [130, 120, 100], [245, 245, 250]]);

const layers: { name: string; color: (d: ColumnDebug) => Rgb }[] = [
  { name: 'continentalness', color: (d) => diverging((d.continentalness + 1) / 2) },
  { name: 'erosion', color: (d) => diverging((d.erosion + 1) / 2) },
  { name: 'weirdness', color: (d) => diverging((d.weirdness + 1) / 2) },
  { name: 'peaks_valleys', color: (d) => diverging((d.peaksValleys + 1) / 2) },
  { name: 'temperature', color: (d) => diverging((d.temperature + 1) / 2) },
  { name: 'humidity', color: (d) => diverging((d.humidity + 1) / 2) },
  { name: 'river', color: (d) => sequential(d.river) },
  { name: 'cave_entrance', color: (d) => sequential(d.caveEntrance) },
  { name: 'roughness', color: (d) => sequential(d.roughness / 40) },
  { name: 'height', color: (d) => terrain((d.targetHeight + 20) / 190) },
  {
    name: 'biome',
    color: (d) => {
      const b = content.biomes.defs.require(d.biome);
      // Oceans and rivers are shown by water colour, land by grass colour, shaded by height.
      const base = b.category === 'ocean' || b.category === 'river' ? b.waterColor : b.category === 'dry' && b.top !== content.blocks.stateOf('lw:grass_block') ? ([214, 190, 130] as Rgb) : b.grassColor;
      const shade = 0.75 + Math.min(0.35, Math.max(-0.2, (d.targetHeight - 60) / 250));
      return [base[0] * shade, base[1] * shade, base[2] * shade];
    },
  },
];

const start = performance.now();
const samples: ColumnDebug[] = new Array<ColumnDebug>(size * size);
const biomeArea = new Map<string, number>();
for (let py = 0; py < size; py++) {
  for (let px = 0; px < size; px++) {
    const d = gen.debugColumn(centerX + (px - size / 2) * step, centerZ + (py - size / 2) * step);
    samples[py * size + px] = d;
    biomeArea.set(d.biome, (biomeArea.get(d.biome) ?? 0) + 1);
  }
}
for (const layer of layers) {
  const rgba = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const [r, g, b] = layer.color(samples[i]!);
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = 255;
  }
  writeFileSync(`${outDir}/${layer.name}.png`, encodePng(size, size, rgba));
}
console.log(`seed "${seedText}" centre ${centerX},${centerZ}, ${size * step} blocks across, ${(performance.now() - start).toFixed(0)} ms`);
console.log('biome coverage:');
for (const [id, n] of [...biomeArea.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${id.padEnd(20)} ${((n / (size * size)) * 100).toFixed(1)}%`);
}

if (args.has('slice')) {
  // Vertical slice along X through the centre, one pixel per block, plus an ore histogram.
  const dim = content.dimensions.get('lw:overworld')!;
  const chunks = 16;
  const height = dim.sectionCount * 16;
  const width = chunks * 16;
  const rgba = new Uint8Array(width * height * 4);
  const blocks = content.blocks;
  const palette = new Map<number, Rgb>();
  const colorOf = (state: number): Rgb => {
    let c = palette.get(state);
    if (!c) {
      const id = blocks.defOf(state).id;
      const known: Record<string, Rgb> = {
        'lw:air': [150, 190, 235], 'lw:stone': [125, 125, 125], 'lw:slate': [72, 74, 84], 'lw:worldstone': [20, 20, 24],
        'lw:water': [50, 100, 200], 'lw:magma': [240, 110, 20], 'lw:dirt': [120, 85, 55], 'lw:grass_block': [90, 160, 70],
        'lw:sand': [220, 205, 150], 'lw:gravel': [140, 135, 130], 'lw:coal_ore': [15, 15, 15], 'lw:iron_ore': [220, 170, 130],
        'lw:copper_ore': [230, 120, 70], 'lw:gold_ore': [250, 220, 40], 'lw:azurite_ore': [40, 80, 250], 'lw:glimmer_ore': [120, 255, 230],
      };
      c = known[id] ?? (blocks.hasTag(state, 'log') ? [90, 60, 30] : blocks.hasTag(state, 'leaves') ? [40, 120, 40] : [200, 80, 200]);
      palette.set(state, c);
    }
    return c;
  };
  const histogram = new Map<string, Int32Array>();
  const cz0 = Math.floor(centerZ / 16);
  const cx0 = Math.floor(centerX / 16) - chunks / 2;
  for (let i = 0; i < chunks; i++) {
    const chunk = gen.generateChunk(cx0 + i, cz0);
    const lz = ((centerZ % 16) + 16) % 16;
    for (let lx = 0; lx < 16; lx++) {
      for (let y = dim.minY; y < dim.minY + height; y++) {
        const [r, g, b] = colorOf(chunk.getState(lx, y, lz));
        const p = ((dim.minY + height - 1 - y) * width + i * 16 + lx) * 4;
        rgba[p] = r;
        rgba[p + 1] = g;
        rgba[p + 2] = b;
        rgba[p + 3] = 255;
      }
    }
    for (let y = dim.minY; y < dim.minY + height; y++) {
      for (let c = 0; c < 256; c++) {
        const def = blocks.defOf(chunk.getState(c & 15, y, c >> 4));
        if (!def.tags.has('ore')) continue;
        let h = histogram.get(def.id);
        if (!h) histogram.set(def.id, (h = new Int32Array(height / 16)));
        h[(y - dim.minY) >> 4]!++;
      }
    }
  }
  writeFileSync(`${outDir}/slice.png`, encodePng(width, height, rgba));
  console.log(`ore blocks per ${chunks} chunks, by 16-block layer (lowest first):`);
  for (const [id, h] of histogram) console.log(`  ${id.padEnd(18)} ${[...h].map((n) => String(n).padStart(4)).join('')}`);
}
console.log(`wrote ${outDir}/*.png`);
