import { existsSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';

const directory = resolve(process.env['LANSHARE_CLIENT_DIR'] ?? fileURLToPath(new URL('../../client/dist/', import.meta.url)));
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
function hasUnsafePathCharacter(path: string): boolean {
  for (const character of path) {
    const code = character.codePointAt(0) ?? 0;
    if (character === '\\' || code === 0 || code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}
const securityHeaders = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};
function notFound(response: ServerResponse): void {
  response.writeHead(404, securityHeaders); response.end();
}
export function hasClient(): boolean { return existsSync(resolve(directory, 'index.html')); }
export async function serveClient(request: IncomingMessage, response: ServerResponse): Promise<void> {
  try {
    const rawPath = (request.url ?? '/').split('?')[0] ?? '/';
    const path = decodeURIComponent(rawPath);
    if (!path.startsWith('/') || path.startsWith('//') || hasUnsafePathCharacter(path) || path.split('/').some((part) => part.startsWith('.') || part.includes(':'))) {
      notFound(response); return;
    }
    const root = await realpath(directory);
    let file = resolve(root, '.' + path);
    if (!inside(root, file)) { notFound(response); return; }
    try { if (!(await stat(file)).isFile()) throw new Error('Not a file'); }
    catch {
      if (extname(path) || !(request.headers.accept ?? '').includes('text/html')) {
        notFound(response); return;
      }
      file = resolve(root, 'index.html');
    }
    file = await realpath(file);
    if (!inside(root, file)) { notFound(response); return; }
    const body = await readFile(file);
    response.writeHead(200, {
      ...securityHeaders,
      'Content-Type': types[extname(file)] ?? 'application/octet-stream',
      'Content-Length': body.length,
      'Cache-Control': /[\\/]assets[\\/]/u.test(file) ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    response.end(request.method === 'HEAD' ? undefined : body);
  } catch { notFound(response); }
}
