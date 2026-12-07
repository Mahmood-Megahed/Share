import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
process.env.LANSHARE_CLIENT_DIR = fileURLToPath(new URL('../client/dist', import.meta.url));
const { startDesktopServer } = await import('./dist/server.mjs');
const directory = await mkdtemp(join(tmpdir(), 'lanshare-desktop-smoke-'));
const server = await startDesktopServer({ port: 0, disableMdns: true, downloadsDirectory: () => directory });
try {
  const address = server.http.address();
  const health = await fetch(`http://127.0.0.1:${address.port}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok', version: '1.8.3', guestReceive: true });
  const page = await fetch(`http://127.0.0.1:${address.port}/`, { headers: { accept: 'text/html' } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<html/u);
  const base = `http://127.0.0.1:${address.port}`;
  const urls = server.drops.urls();
  if (urls.length) {
    const filename = 'تقرير عربي.pdf';
    const upload = await fetch(`${base}/api/drops`, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(filename) }, body: 'abcdefgh' });
    assert.equal(upload.status, 201);
    const drop = await upload.json();
    assert.equal(new URL(drop.url).origin, urls[0]);
    const partial = await fetch(`${base}/drop/${drop.token}`, { headers: { Range: 'bytes=2-5' } });
    assert.equal(partial.status, 206); assert.equal(await partial.text(), 'cdef');
    assert.equal(partial.headers.get('content-range'), 'bytes 2-5/8');
    assert.ok(partial.headers.get('content-disposition').includes("filename*=UTF-8''" + encodeURIComponent(filename)));
    const forbidden = await fetch(`${base}/api/drops/${drop.token}`, { method: 'DELETE', headers: { Origin: base } });
    assert.equal(forbidden.status, 403); await forbidden.text();
    const stopped = await fetch(`${base}/api/drops/${drop.token}`, { method: 'DELETE', headers: { Origin: base, 'X-LanShare-Owner': drop.ownerToken } });
    assert.equal(stopped.status, 200); await stopped.text();
    const revoked = await fetch(`${base}/drop/${drop.token}`);
    assert.equal(revoked.status, 404); await revoked.text();
    const receive = await fetch(`${base}/api/guest-receive`, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify({ language: 'ar' }) });
    assert.equal(receive.status, 201); const session = await receive.json();
    const receivePath = `${base}/api/guest-receive/${session.token}`;
    const offered = await fetch(`${receivePath}/offer`, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify({ files: [{ name: filename, size: 4 }], senderLabel: 'Smoke browser' }) });
    assert.equal(offered.status, 201); const offer = await offered.json();
    const uploadHeaders = { Origin: base, 'Content-Type': 'application/octet-stream', 'X-LanShare-Offer': offer.uploadSecret };
    const rejected = await fetch(`${receivePath}/offers/${offer.offerId}/files/0`, { method: 'PUT', headers: uploadHeaders, body: 'abcd' });
    assert.equal(rejected.status, 403); await rejected.text();
    const approved = await fetch(`${receivePath}/offers/${offer.offerId}/decision`, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', 'X-LanShare-Owner': session.ownerSecret }, body: '{"accept":true}' });
    assert.equal(approved.status, 200); await approved.text();
    const streamed = await fetch(`${receivePath}/offers/${offer.offerId}/files/0`, { method: 'PUT', headers: uploadHeaders, body: 'abcd' });
    assert.equal(streamed.status, 201); assert.equal((await streamed.json()).sha256, '88d4266fd4e6338d13b845fcf289579d209c897823b9217da3e161936f031589');
    assert.equal(await readFile(join(directory, filename), 'utf8'), 'abcd'); assert.deepEqual(await readdir(directory), [filename]);
    process.stdout.write('Bundled desktop server: healthz/client HTTP 200; Guest Drop 206, Arabic filename, owner isolation and revocation; approved Guest Receive streamed and published with exact SHA-256 and no partial files passed\n');
  } else {
    const unavailable = await fetch(`${base}/api/drops`, { method: 'POST', headers: { Origin: base, 'Content-Type': 'application/octet-stream', 'X-Filename': 'file.txt' }, body: 'data' });
    assert.equal(unavailable.status, 503); await unavailable.text();
    process.stdout.write('Bundled desktop server: healthz/client HTTP 200; Guest Drop safely unavailable without a physical LAN adapter\n');
  }
} finally { await server.close(); await rm(directory, { recursive: true, force: true }); }
