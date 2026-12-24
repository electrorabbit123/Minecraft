/**
 * Packs a finished game for people who will never see the source: release/Loamwright-<version>.zip
 * with the single-file game, and a server that needs nothing but Node.js.
 *
 *   npm run release
 */
import { build } from 'esbuild';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { zip, type ZipEntry } from './zip.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const { version } = JSON.parse(await readFile(`${root}package.json`, 'utf8')) as { version: string };
const made = JSON.parse(await readFile(`${root}dist/build.json`, 'utf8')) as { version: string; release: boolean };
if (!made.release || made.version !== version) throw new Error('dist/ does not hold a release build of this version; use "npm run release"');

const server = await build({
  absWorkingDir: root,
  entryPoints: { server: 'src/server/dedicated.ts', nodeGenWorker: 'src/server/nodeGenWorker.ts' },
  outdir: 'release',
  outExtension: { '.js': '.mjs' },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  minifySyntax: true,
  define: { __BUNDLED__: 'true' },
  // The WebSocket package asks for Node's modules the old way.
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  logLevel: 'warning',
});

const text = (s: string): Uint8Array => new TextEncoder().encode(s);
const windows = (s: string): string => s.replaceAll('\n', '\r\n');
const readme = `Loamwright ${version}

PLAY
  Open Loamwright.html in a browser (Chrome, Edge, Firefox or Safari).
  Worlds are kept in that browser. Worlds > Manage > Download saves one as a file.

PLAY TOGETHER
  One computer runs the server; it needs Node.js 22.18 or newer from https://nodejs.org
    Windows:       double-click server\\start-server.bat
    Mac and Linux: run server/start-server.sh
  It prints the address the others open in their browsers.
  Settings are in server/loamwright-server.json, made on the first start.
  To use a downloaded world, put its file in the server folder and start the server once with
    start-server.bat --import MyWorld.lwworld
  In the server window, type:  role <your name> operator   (after joining once)

THIRD PARTY
  The server contains the "ws" package; see THIRD-PARTY.txt.
`;
const entries: ZipEntry[] = [
  { name: 'Loamwright.html', data: await readFile(`${root}dist/Loamwright.html`) },
  { name: 'README.txt', data: text(windows(readme)) },
  { name: 'THIRD-PARTY.txt', data: Buffer.concat([text(windows(`ws (https://github.com/websockets/ws)\n\n${await readFile(`${root}node_modules/ws/LICENSE`, 'utf8')}`)), text('\n\n----\nThe menu font (in Loamwright.html and server/game):\n\n'), await readFile(`${root}static/pixelify-sans-LICENSE.txt`)]) },
  { name: 'server/start-server.bat', data: text(windows('@echo off\ncd /d "%~dp0"\nwhere node >nul 2>nul || (echo The server needs Node.js. Get it from https://nodejs.org and try again. & pause & exit /b 1)\nnode server.mjs %*\npause\n')) },
  { name: 'server/start-server.sh', data: text('#!/bin/sh\ncd "$(dirname "$0")" || exit 1\ncommand -v node >/dev/null || { echo "The server needs Node.js. Get it from https://nodejs.org and try again."; exit 1; }\nexec node server.mjs "$@"\n'), executable: true },
  ...server.outputFiles.map((f) => ({ name: `server/${f.path.replaceAll('\\', '/').split('/').pop()!}`, data: f.contents })),
];
for (const name of (await readdir(`${root}dist`)).sort()) if (name !== 'Loamwright.html') entries.push({ name: `server/game/${name}`, data: await readFile(`${root}dist/${name}`) });

await rm(`${root}release`, { recursive: true, force: true });
await mkdir(`${root}release`);
const file = `${root}release/Loamwright-${version}.zip`;
const bytes = zip(entries.map((e) => ({ ...e, name: `Loamwright-${version}/${e.name}` })));
await writeFile(file, bytes);
console.log(`${file} (${(bytes.length / 1048576).toFixed(1)} MB, ${entries.length} files)`);
