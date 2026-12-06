import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, realpath, rename, rm } from 'node:fs/promises';
import { request } from 'node:http';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { buildManifest, ProgressTracker } from '@lantern/transfer-core';
import { DownloadLayout, hashDiskFile } from '../src/disk-storage.js';
import { createSignalingServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { RELAY_MAX_FRAME_BYTES } from '../src/hub.js';
import { ORIGIN, registered } from './helpers.js';

const { downloadToDisk } = await vi.importActual('../../desktop/src/downloads.ts') as { downloadToDisk(input: { operationId: string; path: string; size: string; sha256: string; url: string }, directory: string, signal: AbortSignal, progress?: (bytes: number) => void, layout?: DownloadLayout): Promise<string> };
const roots: string[] = [];
const servers: ReturnType<typeof createSignalingServer>[] = [];
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const binary = Buffer.from(Uint8Array.from({ length: 8 * 1024 * 1024 + 137 }, (_, index) => index * 31 % 251));
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture(files: Array<{ path: string; bytes: Buffer }>) {
  files.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lanshare-faults-'))); roots.push(root);
  const uploads = join(root, 'uploads'), downloads = join(root, 'downloads'); await mkdir(uploads); await mkdir(downloads);
  const server = createSignalingServer(loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', ALLOWED_ORIGINS: ORIGIN, LOG_LEVEL: 'silent', DISABLE_MDNS: 'true' }), { downloadsDirectory: () => uploads });
  servers.push(server); const { url } = await server.listen();
  const sender = await registered(url, 'Fault sender'), receiver = await registered(url, 'Fault receiver');
  let binaryFrames = 0;
  for (const socket of [sender.client.socket, receiver.client.socket]) {
    socket.on('message', (_data, isBinary) => { if (isBinary) binaryFrames++; });
    const send = socket.send.bind(socket);
    socket.send = ((data: Parameters<typeof send>[0]) => { if (typeof data !== 'string') binaryFrames++; send(data); }) as typeof socket.send;
  }
  const directories = new Set<string>();
  for (const file of files) { const parts = file.path.split('/'); parts.pop(); while (parts.length) { directories.add(parts.join('/')); parts.pop(); } }
  const manifest = buildManifest([...Array.from(directories).sort().map((path) => ({ kind: 'directory' as const, path })), ...files.map((file, fileIndex) => ({ kind: 'file' as const, fileIndex, path: file.path, size: String(file.bytes.length), mime: 'application/octet-stream' }))]);
  const sessionId = randomUUID(), transferId = randomUUID();
  sender.client.send({ version: 1, type: 'lan-stream.create', to: receiver.id, sessionId, transferId, entries: [...manifest.entries], manifestHash: manifest.hash });
  const offer = await receiver.client.wait('lan-stream.offer');
  receiver.client.send({ version: 1, type: 'lan-stream.respond', to: sender.id, sessionId, transferId, accept: true });
  await sender.client.wait('lan-stream.response');
  const base = offer.urls.find((value) => new URL(value).hostname === '127.0.0.1'); if (!base) throw new Error('Missing loopback stream');
  const endpoint = (peer: string, index = 0) => `${base}?sessionId=${sessionId}&peer=${peer}&fileIndex=${index}`;
  return { server, sender, receiver, uploads, downloads, endpoint, frames: () => binaryFrames };
}
async function post(url: string, bytes: Buffer, offset = 0, sha256 = hash(bytes)) {
  const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes.length - offset), 'Upload-Offset': String(offset), 'X-LanShare-SHA256': sha256 }, body: bytes.subarray(offset) });
  expect(response.status).toBe(201); expect(await response.json()).toMatchObject({ sha256, size: String(bytes.length) });
}

it('streams an empty file and a mixed Arabic/emoji nested folder with exact hashes, finite progress and no WS binary frames', async () => {
  const files = [{ path: 'مجلد 📁/داخل/فارغ.txt', bytes: Buffer.alloc(0) }, { path: 'مجلد 📁/داخل/بيانات 🚀.bin', bytes: binary }, { path: 'مجلد 📁/مرحبا 😀.txt', bytes: Buffer.from('مرحبا بالعالم 🌍') }];
  const f = await fixture(files); const layout = new DownloadLayout(f.downloads);
  const snapshots: Array<{ completedPercent: number; speedBytesPerSec: number }> = [];
  const tracker = new ProgressTracker({ transferId: 'empty', totalBytes: 0n, totalFiles: 1, onProgress: (snapshot) => snapshots.push(snapshot) });
  try {
    tracker.update({ state: 'complete', bytesTransferred: 0n, verifiedFiles: 1, currentFileIndex: 0, currentFileName: 'empty.txt' }, true);
    for (const [index, file] of files.entries()) {
      const sha256 = hash(file.bytes); await post(f.endpoint(f.sender.id, index), file.bytes);
      await f.receiver.client.wait('lan-stream.complete', (event) => event.fileIndex === index);
      const progress: number[] = [];
      const saved = await downloadToDisk({ operationId: String(index), path: file.path, size: String(file.bytes.length), sha256, url: f.endpoint(f.receiver.id, index) }, f.downloads, new AbortController().signal, (bytes) => progress.push(bytes), layout);
      expect(await hashDiskFile(saved)).toBe(sha256); expect(progress.every(Number.isFinite)).toBe(true);
      if (file.bytes.length === 0) {
        expect(sha256).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
        const response = await fetch(f.endpoint(f.receiver.id, index), { headers: { Range: 'bytes=0-' } });
        expect(response.status).toBe(200); expect((await response.arrayBuffer()).byteLength).toBe(0);
      }
    }
    expect(snapshots.length).toBeGreaterThan(0); expect(snapshots.every((s) => Number.isFinite(s.completedPercent) && Number.isFinite(s.speedBytesPerSec))).toBe(true);
    expect(snapshots.at(-1)?.completedPercent).toBe(100);
    await f.sender.client.barrier(); await f.receiver.client.barrier(); expect(f.frames()).toBe(0);
    expect((await readdir(f.downloads)).some((name) => name.endsWith('.part'))).toBe(false);
  } finally { tracker.dispose(); }
});

it('recovers hard TCP socket destruction during upload and download through the same token with closed files and no parts', async () => {
  const f = await fixture([{ path: 'hard-reset.bin', bytes: binary }]); const uploadUrl = f.endpoint(f.sender.id);
  const outgoing = request(uploadUrl, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(binary.length) } });
  outgoing.on('error', () => {}); outgoing.write(binary.subarray(0, 512 * 1024));
  await vi.waitFor(async () => { const head = await fetch(uploadUrl, { method: 'HEAD' }); expect(Number(head.headers.get('Upload-Offset'))).toBeGreaterThan(0); });
  const closed = once(outgoing, 'close').catch(() => undefined); outgoing.socket?.destroy(); await closed;
  let offset = 0;
  await vi.waitFor(async () => { const head = await fetch(uploadUrl, { method: 'HEAD' }); expect(head.headers.get('Upload-In-Progress')).toBe('false'); offset = Number(head.headers.get('Upload-Offset')); });
  expect(offset).toBeGreaterThan(0); expect(offset).toBeLessThan(binary.length); await post(uploadUrl, binary, offset);
  await f.receiver.client.wait('lan-stream.complete');
  let socket: Socket | undefined; let dropped = false; const ranges: string[] = [];
  f.server.http.on('request', (incoming) => { if (incoming.method === 'GET' && incoming.url?.includes('/api/lan-stream/')) { socket = incoming.socket; if (incoming.headers.range) ranges.push(incoming.headers.range); } });
  const saved = await downloadToDisk({ operationId: 'hard-download', path: 'hard-reset.bin', size: String(binary.length), sha256: hash(binary), url: f.endpoint(f.receiver.id) }, f.downloads, new AbortController().signal, (bytes) => { if (!dropped && bytes > 0 && bytes < binary.length) { dropped = true; socket?.destroy(); } });
  expect(dropped).toBe(true); expect(ranges.some((range) => /^bytes=[1-9][0-9]*-$/u.test(range))).toBe(true); expect(await hashDiskFile(saved)).toBe(hash(binary));
  expect(await readdir(f.uploads)).toEqual(['hard-reset.bin']); expect(await readdir(f.downloads)).toEqual(['hard-reset.bin']);
  await rename(saved, `${saved}.closed`); await rm(`${saved}.closed`);
  const uploaded = join(f.uploads, 'hard-reset.bin'); await rename(uploaded, `${uploaded}.closed`); await rm(`${uploaded}.closed`);
  await f.server.close(); expect(f.server.http.listening).toBe(false);
}, 15000);

it('survives malformed signaling, oversized control frames, invalid tokens and fuzzed headers then completes a normal transfer', async () => {
  const f = await fixture([{ path: 'after-fuzz.bin', bytes: Buffer.from('normal after malformed traffic') }]);
  const unhandled = vi.fn(); process.on('unhandledRejection', unhandled);
  try {
    const attacker = await registered(`ws://${new URL(f.endpoint(f.sender.id)).host}/ws`, 'Fuzz peer');
    attacker.client.socket.send('{broken json'); await attacker.client.wait('error');
    attacker.client.socket.send(JSON.stringify({ type: 'unknown', version: 999 })); await attacker.client.wait('error');
    attacker.client.socket.send('x'.repeat(RELAY_MAX_FRAME_BYTES + 1)); await attacker.client.closed;
    for (const token of ['bad', 'a'.repeat(32), '%00', '../invalid']) {
      const url = new URL(f.endpoint(f.receiver.id)); url.pathname = `/api/lan-stream/${token}`; const response = await fetch(url); expect(response.status).toBe(404); await response.arrayBuffer();
    }
    for (const offset of ['-1', 'NaN', '1e3', '999999999999999999999999', '0,1']) {
      const response = await fetch(f.endpoint(f.sender.id), { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'Upload-Offset': offset }, body: '' }); expect(response.status).toBe(400); await response.arrayBuffer();
    }
    const bytes = Buffer.from('normal after malformed traffic'); await post(f.endpoint(f.sender.id), bytes); await f.receiver.client.wait('lan-stream.complete');
    for (const range of ['garbage', 'bytes=-1-', 'bytes=NaN-', 'bytes=0-1,2-3', 'bytes=999999999999999999-', `bytes=${bytes.length}-`]) {
      const response = await fetch(f.endpoint(f.receiver.id), { headers: { Range: range } }); expect(response.status).toBe(416); await response.arrayBuffer();
    }
    const saved = await downloadToDisk({ operationId: 'after-fuzz', path: 'after-fuzz.bin', size: String(bytes.length), sha256: hash(bytes), url: f.endpoint(f.receiver.id) }, f.downloads, new AbortController().signal);
    expect(await hashDiskFile(saved)).toBe(hash(bytes)); await f.sender.client.barrier(); await f.receiver.client.barrier(); expect(f.frames()).toBe(0); expect(unhandled).not.toHaveBeenCalled();
  } finally { process.removeListener('unhandledRejection', unhandled); }
}, 15000);


it('retries an empty download after a hard drop before response headers and publishes the verified empty file', async () => {
  const bytes = Buffer.alloc(0); const f = await fixture([{ path: 'empty.txt', bytes }]);
  await post(f.endpoint(f.sender.id), bytes); await f.receiver.client.wait('lan-stream.complete');
  f.server.http.prependOnceListener('request', (incoming) => incoming.socket.destroy());
  const saved = await downloadToDisk({ operationId: 'empty-reset', path: 'empty.txt', size: '0', sha256: hash(bytes), url: f.endpoint(f.receiver.id) }, f.downloads, new AbortController().signal);
  expect(await hashDiskFile(saved)).toBe(hash(bytes)); expect(await readdir(f.downloads)).toEqual(['empty.txt']);
});
