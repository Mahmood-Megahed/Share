import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir, type NetworkInterfaceInfo } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../../signaling/src/config';
import { createDownloadPart, hashDiskFile, isInsideDirectory, publishDownload, safeDownloadName } from '../../signaling/src/disk-storage';
import { rankedLanIpv4 } from '../../signaling/src/lan-addresses';
import { LanStreamManager } from '../../signaling/src/lan-stream';
import { downloadToDisk, reusableLocalFile, validateStreamUrl } from '../src/downloads';

const directories: string[] = [];
const servers: Server[] = [];
const managers: LanStreamManager[] = [];
const payload = Buffer.from(Uint8Array.from({ length: 1024 * 1024 + 317 }, (_, i) => i * 31 % 251));
const sha256 = createHash('sha256').update(payload).digest('hex');
async function directory() { const path = await mkdtemp(join(tmpdir(), 'lanshare-desktop-test-')); directories.push(path); return path; }
async function listen(server: Server) { servers.push(server); await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve)); return `http://127.0.0.1:${(server.address() as AddressInfo).port}`; }
afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.close()));
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })));
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function stream(downloadsDirectory?: string) {
  const server = createServer((request, response) => { if (!manager.handle(request, response)) { response.writeHead(404); response.end(); } });
  const base = await listen(server);
  const manager = new LanStreamManager(loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', DISABLE_MDNS: 'true' }), () => server.address(), undefined, downloadsDirectory ? () => downloadsDirectory : undefined);
  managers.push(manager);
  const prepared = await manager.prepare('sender', 'receiver', 'session', 'transfer', [{ fileIndex: 0, path: 'folder/payload.bin', size: String(payload.length), mime: 'application/octet-stream' }]);
  manager.respond('session', 'receiver', 'transfer', undefined);
  const url = `${base}/api/lan-stream/${prepared.token}?sessionId=session&peer=receiver&fileIndex=0`;
  return { manager, token: prepared.token, url, senderUrl: url.replace('peer=receiver', 'peer=sender') };
}
it('serves a disk source without an upload or staging copy and resumes HTTP 206 with exact SHA-256', async () => {
  const sourceDirectory = await directory(); const source = join(sourceDirectory, 'source.bin'); await writeFile(source, payload);
  const { manager, token, url } = await stream();
  expect(await manager.registerDisk(token, 'session', 'sender', 0, source)).toBe(sha256);
  const offset = 123457;
  const full = await fetch(url); expect(full.status).toBe(200); expect(full.headers.get('accept-ranges')).toBe('bytes');
  expect(Buffer.from(await full.arrayBuffer())).toEqual(payload);
  const resumed = await fetch(url, { headers: { Range: `bytes=${offset}-` } });
  expect(resumed.status).toBe(206); expect(resumed.headers.get('content-range')).toBe(`bytes ${offset}-${payload.length - 1}/${payload.length}`);
  expect(resumed.headers.get('x-lanshare-sha256')).toBe(sha256);
  expect(createHash('sha256').update(payload.subarray(0, offset)).update(Buffer.from(await resumed.arrayBuffer())).digest('hex')).toBe(sha256);
  const bounded = await fetch(url, { headers: { Range: 'bytes=0-1' } });
  expect(bounded.status).toBe(206); expect(bounded.headers.get('content-range')).toBe(`bytes 0-1/${payload.length}`);
  expect(Buffer.from(await bounded.arrayBuffer())).toEqual(payload.subarray(0, 2));
  for (const Range of [`bytes=${payload.length}-`, 'bytes=2-1', 'bytes=-20', 'bytes=1-,2-']) expect((await fetch(url, { headers: { Range } })).status).toBe(416);
  await manager.close(); expect(await readFile(source)).toEqual(payload);
});
it('retains interrupted uploads, reports the exact offset, and publishes once after resumed SHA-256 verification', async () => {
  const downloads = await directory(); const { url, senderUrl } = await stream(downloads);
  const prefix = payload.subarray(0, 196608);
  const headers = { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.length) };
  await new Promise<void>((resolve, reject) => {
    const upload = request(senderUrl, { method: 'POST', headers });
    upload.on('error', () => resolve()); upload.on('response', () => reject(new Error('Unexpected complete upload')));
    upload.write(prefix);
    void vi.waitFor(async () => {
      const status = await fetch(senderUrl, { method: 'HEAD' });
      expect(Number(status.headers.get('upload-offset'))).toBe(prefix.length);
    }).then(() => { upload.destroy(); resolve(); }, reject);
  });
  await vi.waitFor(async () => {
    const response = await fetch(senderUrl, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'Upload-Offset': String(prefix.length), 'X-LanShare-SHA256': sha256 }, body: payload.subarray(prefix.length) });
    expect(response.status).toBe(201); expect(await response.json()).toEqual({ size: String(payload.length), sha256 });
  });
  const head = await fetch(senderUrl, { method: 'HEAD' }); expect(head.headers.get('upload-offset')).toBe(String(payload.length)); expect(head.headers.get('x-lanshare-sha256')).toBe(sha256);
  expect(await readdir(downloads)).toEqual(['folder']); expect(await hashDiskFile(join(downloads, 'folder', 'payload.bin'))).toBe(sha256);
  expect((await fetch(url)).status).toBe(200);
});
it('automatically resumes an interrupted desktop download and removes every partial file', async () => {
  const offsets: Array<string | undefined> = [];
  const server = createServer((request, response) => {
    offsets.push(request.headers.range);
    if (offsets.length === 1) {
      response.writeHead(200, { 'Content-Length': payload.length }); response.write(payload.subarray(0, 131072));
      void vi.waitFor(async () => {
        const parts = (await readdir(downloads)).filter((file) => file.endsWith('.part'));
        expect(parts).toHaveLength(1); expect((await readFile(join(downloads, parts[0]!))).length).toBe(131072);
      }).then(() => response.destroy(), () => response.destroy());
    } else {
      const offset = Number(request.headers.range?.match(/bytes=(\d+)-/u)?.[1]);
      response.writeHead(206, { 'Content-Length': payload.length - offset, 'Content-Range': `bytes ${offset}-${payload.length - 1}/${payload.length}` }); response.end(payload.subarray(offset));
    }
  });
  const downloads = await directory(); const base = await listen(server);
  const saved = await downloadToDisk({ operationId: 'test', path: 'payload.bin', url: `${base}/drop/${'a'.repeat(32)}`, size: String(payload.length), sha256 }, downloads, new AbortController().signal);
  expect(offsets).toEqual([undefined, 'bytes=131072-']); expect(await hashDiskFile(saved)).toBe(sha256); expect(await readdir(downloads)).toEqual(['payload.bin']);
});
it('rejects hash mismatches without publishing a file', async () => {
  const downloads = await directory(); const base = await listen(createServer((_request, response) => { response.writeHead(200, { 'Content-Length': payload.length }); response.end(payload); }));
  await expect(downloadToDisk({ operationId: 'bad', path: 'bad.bin', url: `${base}/drop/${'b'.repeat(32)}`, size: String(payload.length), sha256: '0'.repeat(64) }, downloads, new AbortController().signal)).rejects.toThrow('SHA-256');
  expect(await readdir(downloads)).toEqual([]);
});
it('hashes an empty download inline without reporting idle progress', async () => {
  const downloads = await directory();
  const base = await listen(createServer((_request, response) => { response.writeHead(200, { 'Content-Length': 0 }); response.end(); }));
  const progress: number[] = [];
  const saved = await downloadToDisk({ operationId: 'empty', path: 'empty.bin', url: `${base}/drop/${'c'.repeat(32)}`, size: '0', sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' }, downloads, new AbortController().signal, (bytes) => progress.push(bytes));
  expect(await readFile(saved)).toEqual(Buffer.alloc(0));
  expect(progress).toEqual([]);
  expect(await readdir(downloads)).toEqual(['empty.bin']);
});
it('cancels after an acknowledged write without publishing or leaving a partial file', async () => {
  const downloads = await directory();
  const base = await listen(createServer((_request, response) => { response.writeHead(200, { 'Content-Length': payload.length }); response.write(payload.subarray(0, 65536)); }));
  const controller = new AbortController(); const progress: number[] = [];
  await expect(downloadToDisk({ operationId: 'cancel', path: 'cancel.bin', url: `${base}/drop/${'d'.repeat(32)}`, size: String(payload.length), sha256 }, downloads, controller.signal, (bytes) => { progress.push(bytes); controller.abort(); })).rejects.toThrow();
  expect(progress.length).toBeGreaterThan(0);
  expect(progress.every((bytes) => bytes > 0 && bytes <= 65536)).toBe(true);
  expect(await readdir(downloads)).toEqual([]);
});
it('resolves only safe filenames and reserves collision suffixes without overwriting', async () => {
  const root = await directory(); const { mkdir } = await import('node:fs/promises'); await mkdir(join(root, 'folder')); await writeFile(join(root, 'folder', 'notes.txt'), 'original');
  for (let i = 1; i <= 2; i++) { const part = await createDownloadPart(root, 'folder/notes.txt'); await writeFile(part, `copy${i}`); expect(basename(await publishDownload(part, root, 'folder/notes.txt'))).toBe(`notes (${i}).txt`); }
  expect(await readFile(join(root, 'folder', 'notes.txt'), 'utf8')).toBe('original');
  expect(isInsideDirectory(root, join(root, 'notes.txt'))).toBe(true); expect(isInsideDirectory(root, root)).toBe(false); expect(isInsideDirectory(root, join(root, '../escape'))).toBe(false);
});
it.each(['../escape', 'folder/../../escape', '/absolute', 'C:\\escape.txt', 'C:relative.txt', '\\\\host\\share', 'folder\\escape', 'empty//name', 'folder/./name', 'a\0b'])('rejects path traversal or unsafe Windows name %s', (path) => { expect(() => safeDownloadName(path)).toThrow(); });
it('ranks physical private IPv4 and filters virtual, VPN, loopback, public and APIPA adapters', () => {
  const info = (address: string, internal = false): NetworkInterfaceInfo => ({ address, internal, family: 'IPv4', netmask: '255.255.255.0', cidr: `${address}/24`, mac: '00:11:22:33:44:55' });
  expect(rankedLanIpv4({ 'Wi-Fi': [info('192.168.1.9')], Ethernet: [info('10.0.0.8')], 'vEthernet (WSL)': [info('172.20.0.1')], 'Hyper-V': [info('192.168.99.1')], VirtualBox: [info('192.168.56.1')], 'Work VPN': [info('10.8.0.1')], Tailscale: [info('10.1.1.1')], other: [info('169.254.1.2'), info('8.8.8.8'), info('127.0.0.1', true)] })).toEqual(['192.168.1.9', '10.0.0.8']);
});
it('reuses received files across loopback, localhost, IPv6 loopback and active LAN hosts only', () => {
  const token = 'a'.repeat(32);
  const hash = 'b'.repeat(64);
  const saved = 'C:/Downloads/already-received.bin';
  const lookup = vi.fn(() => saved);
  for (const host of ['127.0.0.1', 'localhost', '[::1]', '192.168.1.9']) {
    const url = new URL(`http://${host}:8787/api/lan-stream/${token}?sessionId=session&peer=peer&fileIndex=3`);
    expect(reusableLocalFile(url, 8787, ['192.168.1.9'], hash, lookup)).toBe(saved);
  }
  expect(lookup).toHaveBeenCalledTimes(4);
  expect(reusableLocalFile(new URL(`http://127.0.0.1:8788/api/lan-stream/${token}?fileIndex=3`), 8787, ['192.168.1.9'], hash, lookup)).toBeUndefined();
  expect(reusableLocalFile(new URL(`http://192.168.1.10:8787/api/lan-stream/${token}?fileIndex=3`), 8787, ['192.168.1.9'], hash, lookup)).toBeUndefined();
  expect(lookup).toHaveBeenCalledTimes(4);
});

it.each(['https://192.168.1.2/drop/', 'http://8.8.8.8/drop/', 'http://user:pass@192.168.1.2/drop/', 'file:///drop/'])('rejects unsafe desktop source URL %s', (base) => { expect(() => validateStreamUrl(base + 'a'.repeat(32))).toThrow(); });
