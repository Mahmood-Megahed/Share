import { existsSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';

const directory = fileURLToPath(new URL('../../client/dist/', import.meta.url));
const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.ico': 'image/x-icon', '.webp': 'image/webp',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json',
};
function inside(root: string, file: string): boolean {
  const path = relative(root, file);
  return path !== '..' && !path.startsWith('../') && !path.startsWith('..\\') && !isAbsolute(path);
}
export function hasClient(): boolean { return existsSync(resolve(directory, 'index.html')); }
export async function serveClient(request: IncomingMessage, response: ServerResponse): Promise<void> {
  try {
    const path = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname);
    if (path.includes('\0') || path.split('/').some((part) => part.startsWith('.'))) {
      response.writeHead(404); response.end(); return;
    }
    const root = await realpath(directory);
    let file = resolve(root, '.' + path);
    if (!inside(root, file)) { response.writeHead(404); response.end(); return; }
    try { if (!(await stat(file)).isFile()) throw new Error('Not a file'); }
    catch {
      if (extname(path) || !(request.headers.accept ?? '').includes('text/html')) {
        response.writeHead(404); response.end(); return;
      }
      file = resolve(root, 'index.html');
    }
    file = await realpath(file);
    if (!inside(root, file)) { response.writeHead(404); response.end(); return; }
    const body = await readFile(file);
    response.writeHead(200, {
      'Content-Type': types[extname(file)] ?? 'application/octet-stream',
      'Content-Length': body.length,
      'Cache-Control': /[\\/]assets[\\/]/u.test(file) ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    response.end(request.method === 'HEAD' ? undefined : body);
  } catch { if (!response.headersSent) response.writeHead(404); response.end(); }
}
