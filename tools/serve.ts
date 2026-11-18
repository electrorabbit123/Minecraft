/**
 * Minimal static server for dist/ (development and automated browser tests).
 *   node tools/serve.ts [--port 5173]
 */
import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
};

export const startServer = (port: number, dir = new URL('../dist', import.meta.url).pathname): Promise<Server> =>
  new Promise((resolveServer, reject) => {
    const root = resolve(dir);
    const server = createServer((req, res) => {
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
    });
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolveServer(server));
  });

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const i = process.argv.indexOf('--port');
  const port = i > 0 ? Number(process.argv[i + 1]) : 5173;
  await startServer(port);
  console.log(`Loamwright is being served at http://127.0.0.1:${port}/  (Ctrl+C to stop)`);
}
