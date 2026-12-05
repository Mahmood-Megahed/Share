import assert from 'node:assert/strict';
import { resolve } from 'node:path';
process.env.LANSHARE_CLIENT_DIR = resolve('../client/dist');
const { startDesktopServer } = await import('./dist/server.mjs');
const server = await startDesktopServer({ port: 0, disableMdns: true });
try {
  const address = server.http.address();
  const health = await fetch(`http://127.0.0.1:${address.port}/healthz`);
  assert.equal(health.status, 200);
  const page = await fetch(`http://127.0.0.1:${address.port}/`, { headers: { accept: 'text/html' } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<html/u);
  process.stdout.write('Bundled desktop server: healthz and client HTTP 200');
} finally { await server.close(); }
