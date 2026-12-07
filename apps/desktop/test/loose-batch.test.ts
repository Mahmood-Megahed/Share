import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { LanStreamManager } from '../../signaling/src/lan-stream';
import { loadConfig } from '../../signaling/src/config';
import { mkdtemp, mkdir, readdir, realpath, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { DownloadLayout, createDownloadPart, publishDownload } from '../../signaling/src/disk-storage';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function directory() { const root = await realpath(await mkdtemp(join(tmpdir(), 'lanshare-batch-'))); roots.push(root); return root; }
const now = new Date(2026, 11, 7, 14, 5);
const paths = ['a.png', 'b.pdf', 'c.txt', 'd.jpg', 'e.mp4'];

it('publishes five loose files into one dated folder, reserving a suffix for another batch', async () => {
  const root = await directory(); await mkdir(join(root, 'LanShare-2026-12-07_14-05'));
  const layout = new DownloadLayout(root, 'auto-rename', { paths, enabled: true, now });
  const mapped = await Promise.all(paths.map((path) => layout.path(path)));
  expect(mapped).toEqual(paths.map((path) => `LanShare-2026-12-07_14-05 (1)/${path}`));
  for (const path of mapped) {
    const part = await createDownloadPart(root, path); await writeFile(part, 'verified');
    const saved = await publishDownload(part, root, path); expect(await readFile(saved, 'utf8')).toBe('verified');
  }
  expect((await readdir(root)).sort()).toEqual(['LanShare-2026-12-07_14-05', 'LanShare-2026-12-07_14-05 (1)']);
  const next = new DownloadLayout(root, 'skip-identical', { paths, enabled: true, now });
  expect(await next.path('a.png')).toBe('LanShare-2026-12-07_14-05 (2)/a.png');
});
it.each([1, 2, 3, 4])('keeps %i loose files directly in the destination', async (count) => {
  const root = await directory(); const selected = paths.slice(0, count);
  const layout = new DownloadLayout(root, 'auto-rename', { paths: selected, enabled: true, now });
  expect(await Promise.all(selected.map((path) => layout.path(path)))).toEqual(selected);
  expect(await readdir(root)).toEqual([]);
});
it('leaves five files flat when grouping is disabled', async () => {
  const root = await directory(); const layout = new DownloadLayout(root, 'auto-rename', { paths, enabled: false, now });
  expect(await Promise.all(paths.map((path) => layout.path(path)))).toEqual(paths);
});
it('never wraps an existing folder hierarchy', async () => {
  const root = await directory(); const nested = paths.map((path) => `oled/${path}`);
  const layout = new DownloadLayout(root, 'auto-rename', { paths: nested, enabled: true, now });
  expect(await Promise.all(nested.map((path) => layout.path(path)))).toEqual(nested);
  expect(await readdir(root)).toEqual(['oled']);
});

it.each([true, false])('applies grouping=%s to server-side upload publication after file selection', async (enabled) => {
  const root = await directory();
  const server = createServer((request, response) => { if (!manager.handle(request, response)) { response.writeHead(404); response.end(); } });
  const manager = new LanStreamManager(loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', DISABLE_MDNS: 'true' }), () => server.address(), undefined, () => root, undefined, () => enabled);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const payload = 'hello'; const sha256 = createHash('sha256').update(payload).digest('hex');
  try {
    const files = paths.map((path, fileIndex) => ({ fileIndex, path, size: '5', mime: 'text/plain' }));
    const prepared = await manager.prepare('sender', 'receiver', 'session', 'transfer', files);
    manager.respond('session', 'receiver', 'transfer', [0, 1, 2, 3, 4]);
    await Promise.all(files.map(async (file) => {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/lan-stream/${prepared.token}?sessionId=session&peer=sender&fileIndex=${file.fileIndex}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-LanShare-SHA256': sha256 }, body: payload });
      expect(response.status).toBe(201); await response.text();
    }));
    const entries = await readdir(root);
    if (enabled) { expect(entries).toHaveLength(1); expect(entries[0]).toMatch(/^LanShare-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}$/u); expect((await readdir(join(root, entries[0]!))).sort()).toEqual([...paths].sort()); }
    else expect(entries.sort()).toEqual([...paths].sort());
  } finally { await manager.close(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
});
