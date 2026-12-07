import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { LanStreamManager } from '../../signaling/src/lan-stream';
import { loadConfig } from '../../signaling/src/config';

it.each([['off', 'photo.png'], ['sender', '_CON/photo.png'], ['type', 'Images/photo.png']] as const)('publishes server receives using %s and returns the actual saved file', async (organization, expected) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lanshare-organized-receive-')));
  const server = createServer((request, response) => { if (!manager.handle(request, response)) { response.writeHead(404); response.end(); } });
  const manager = new LanStreamManager(loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', DISABLE_MDNS: 'true' }), () => server.address(), undefined, () => root, undefined, undefined, { receiveOrganization: () => organization });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const payload = 'verified image'; const sha256 = createHash('sha256').update(payload).digest('hex');
  try {
    const prepared = await manager.prepare('sender', 'receiver', 'session', 'transfer', [{ fileIndex: 0, path: 'photo.png', size: String(payload.length), mime: 'image/png' }], false, 'CON');
    manager.respond('session', 'receiver', 'transfer', [0]);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/lan-stream/${prepared.token}?sessionId=session&fileIndex=0`;
    const upload = await fetch(`${base}&peer=sender`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-LanShare-SHA256': sha256 }, body: payload });
    expect(upload.status).toBe(201); await upload.text();
    const saved = manager.savedFile(prepared.token, 0, sha256);
    expect(saved).toBe(join(root, ...expected.split('/'))); expect(await readFile(saved!, 'utf8')).toBe(payload);
    const download = await fetch(`${base}&peer=receiver`); expect(download.status).toBe(200); expect(await download.text()).toBe(payload);
  } finally { await manager.close(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); await rm(root, { recursive: true, force: true }); }
});
