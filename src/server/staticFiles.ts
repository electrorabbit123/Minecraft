/** Serves the built game's files over HTTP (dedicated server, development, browser tests). */
import { fileURLToPath } from 'node:url';
import type { RequestListener } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

declare const __BUNDLED__: boolean | undefined;
/** True in the release package, where the server is one file beside the game's folder (see tools/release.ts). */
export const BUNDLED = typeof __BUNDLED__ !== 'undefined';
export const DIST = fileURLToPath(new URL(BUNDLED ? './game' : '../../dist', import.meta.url));

export const staticFiles = (dir = DIST): RequestListener => {
  const root = resolve(dir);
  return (req, res) => {
    void (async () => {
      try {
        const urlPath = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname);
        const file = resolve(join(root, normalize(urlPath === '/' ? '/index.html' : urlPath)));
        // Never serve anything outside the build directory.
        if (file !== root && !file.startsWith(root + sep)) {
          res.writeHead(403).end('forbidden');
          return;
        }
        const data = await readFile(file);
        res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' }).end(data);
      } catch {
        res.writeHead(404).end('not found');
      }
    })();
  };
};
