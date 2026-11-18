/**
 * Builds the browser game into dist/.
 *
 *   node tools/build.ts            development build (debug hooks, source maps)
 *   node tools/build.ts --release  release build (minified, debug hooks compiled out)
 *
 * Four bundles are produced: the page, the server host worker, the generation worker and the
 * mesh worker. Assets and data are imported by the code, so they are bundled and versioned with it.
 */
import { build } from 'esbuild';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';

const release = process.argv.includes('--release');
const root = new URL('..', import.meta.url).pathname;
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
  metafile: true,
});

await cp(`${root}static`, out, { recursive: true });
await writeFile(`${out}/build.json`, JSON.stringify({ version, release, builtAt: new Date().toISOString() }, null, 2));

const sizes = Object.entries(result.metafile.outputs)
  .filter(([name]) => name.endsWith('.js'))
  .map(([name, o]) => `${name.replace('dist/', '')} ${(o.bytes / 1024).toFixed(0)} kB`);
console.log(`built ${version} in ${(performance.now() - started).toFixed(0)} ms: ${sizes.join(', ')}`);
