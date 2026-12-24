/**
 * Builds the browser game into dist/.
 *
 *   node tools/build.ts            development build (debug hooks, source maps)
 *   node tools/build.ts --release  release build (minified, debug hooks compiled out)
 *
 * Four bundles are produced: the page, the server host worker, the generation worker and the
 * mesh worker. Assets and data are imported by the code, so they are bundled and versioned with it.
 */
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';

const release = process.argv.includes('--release');
const root = fileURLToPath(new URL('..', import.meta.url));
const out = `${root}dist`;
const pkg = JSON.parse(await readFile(`${root}package.json`, 'utf8')) as { version: string };
const version = `${pkg.version}${release ? '' : '-dev'}`;

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });

const started = performance.now();
const result = await build({
  absWorkingDir: root,
  entryPoints: {
    main: 'src/client/main.ts',
    'server.worker': 'src/server/hostWorker.ts',
    'gen.worker': 'src/server/genWorker.ts',
    'mesh.worker': 'src/client/mesh/meshWorker.ts',
  },
  outdir: out,
  bundle: true,
  format: 'esm',
  target: 'es2022',
  platform: 'browser',
  minify: release,
  sourcemap: release ? false : 'linked',
  define: { __DEV__: String(!release), __VERSION__: JSON.stringify(version) },
  logLevel: 'warning',
  loader: { '.jpg': 'dataurl' },
  metafile: true,
});

await cp(`${root}static`, out, { recursive: true });

/*
 * Single-file build: dist/Loamwright.html runs by double-clicking it, with no server.
 * Browsers will not load module scripts or workers from file:// URLs, so everything is inlined:
 * the page script directly, and each worker as source text turned into a Blob URL at startup.
 */
const define = { __DEV__: String(!release), __VERSION__: JSON.stringify(version) };
const bundleText = async (entry: string, format: 'esm' | 'iife'): Promise<string> => {
  const r = await build({ absWorkingDir: root, entryPoints: [entry], bundle: true, write: false, format, target: 'es2022', platform: 'browser', minify: true, define, loader: { '.jpg': 'dataurl' }, logLevel: 'warning' });
  return r.outputFiles[0]!.text;
};
// Text placed inside <script> must never contain a closing tag.
const scriptSafe = (js: string): string => js.replace(/<\/(script)/gi, '<\\/$1');
const workers = {
  host: await bundleText('src/server/hostWorker.ts', 'iife'),
  gen: await bundleText('src/server/genWorker.ts', 'iife'),
  mesh: await bundleText('src/client/mesh/meshWorker.ts', 'iife'),
};
const mainJs = await bundleText('src/client/main.ts', 'esm');
// The style sheet's font goes into the single file as well.
let css = await readFile(`${root}static/style.css`, 'utf8');
css = css.replace('url(./pixelify-sans.woff2)', `url(data:font/woff2;base64,${(await readFile(`${root}static/pixelify-sans.woff2`)).toString('base64')})`);
const html = (await readFile(`${root}static/index.html`, 'utf8'))
  .replace('<link rel="stylesheet" href="./style.css">', () => `<style>\n${css.replace(/<\/style/gi, '<\\/style')}\n</style>`)
  .replace(
    '<script type="module" src="./main.js"></script>',
    () => `<script>window.__LW_WORKERS = ${scriptSafe(JSON.stringify(workers))};</script>\n<script type="module">\n${scriptSafe(mainJs)}\n</script>`,
  );
await writeFile(`${out}/Loamwright.html`, html);
await writeFile(`${out}/build.json`, JSON.stringify({ version, release, builtAt: new Date().toISOString() }, null, 2));

const sizes = Object.entries(result.metafile.outputs)
  .filter(([name]) => name.endsWith('.js'))
  .map(([name, o]) => `${name.replace('dist/', '')} ${(o.bytes / 1024).toFixed(0)} kB`);
console.log(`single file: dist/Loamwright.html (${(html.length / 1024).toFixed(0)} kB)`);
console.log(`built ${version} in ${(performance.now() - started).toFixed(0)} ms: ${sizes.join(', ')}`);
