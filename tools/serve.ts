/**
 * Minimal static server for dist/ (development and automated browser tests).
 *   node tools/serve.ts [--port 5173]
 */
import { createServer, type Server } from 'node:http';
import { pathToFileURL } from 'node:url';
import { staticFiles } from '../src/server/staticFiles.ts';

export const startServer = (port: number, dir?: string): Promise<Server> =>
  new Promise((resolveServer, reject) => {
    const server = createServer(staticFiles(dir));
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolveServer(server));
  });

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const i = process.argv.indexOf('--port');
  const port = i > 0 ? Number(process.argv[i + 1]) : 5173;
  await startServer(port);
  console.log(`Loamwright is being served at http://127.0.0.1:${port}/  (Ctrl+C to stop)`);
}
