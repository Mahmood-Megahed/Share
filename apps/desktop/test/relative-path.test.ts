import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { ClientMessageSchema, PROTOCOL_VERSION, safeRelativePath, ServerMessageSchema } from '@lantern/protocol';
import { buildManifest } from '@lantern/transfer-core';
import { DownloadLayout, createDownloadPart, publishDownload } from '../../signaling/src/disk-storage';
import { LanStreamManager } from '../../signaling/src/lan-stream';
import { loadConfig } from '../../signaling/src/config';
import { downloadToDisk } from '../src/downloads';

const directories: string[] = []; const managers: LanStreamManager[] = []; const servers: Server[] = [];
async function root() { const value = await realpath(await mkdtemp(join(tmpdir(), 'lanshare-path-test-'))); directories.push(value); return value; }
afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.close();
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});
const id = '11111111-1111-4111-8111-111111111111';
const entries = [{ kind: 'directory' as const, path: 'Course' }, { kind: 'directory' as const, path: 'Course/Week1' }, { kind: 'file' as const, fileIndex: 0, path: 'Course/Week1/notes.pdf', size: '5', mime: 'application/pdf' }];
it('carries nested relative paths unchanged in both protocol offers and manifests', () => {
  const manifest = buildManifest(entries);
  const offer = { version: PROTOCOL_VERSION, type: 'lan-stream.offer', from: id, sessionId: id, transferId: id, token: 'a'.repeat(32), urls: [`http://192.168.1.2/api/lan-stream/${'a'.repeat(32)}`], entries: manifest.entries, manifestHash: manifest.hash };
  expect(ServerMessageSchema.parse(offer).type).toBe('lan-stream.offer');
  expect(buildManifest(entries).entries[2]?.path).toBe('Course/Week1/notes.pdf');
});
it.each(['../escape', 'Course/../escape', '/root/file', 'C:/file', 'C:relative', 'Course//file', 'Course/./file', 'CON/file', 'Course/NUL.txt', 'Course/AUX/file', 'Course/COM1.txt', 'Course/LPT9/notes', 'Course/CLOCK$/file', 'Course/CONIN$/file', 'Course/CONOUT$/file', 'Course/COM¹.txt', 'Course/trailing./file', 'Course/trailing /file', 'Course/a:b', 'Course/..\\file'])('rejects unsafe segment %s at protocol, stream and desktop publishing boundaries', async (path) => {
  expect(() => safeRelativePath(path)).toThrow();
  const entry = { kind: 'file', fileIndex: 0, path, size: '0', mime: '' };
  expect(ClientMessageSchema.safeParse({ version: PROTOCOL_VERSION, type: 'lan-stream.create', to: id, sessionId: id, transferId: id, entries: [entry], manifestHash: '0'.repeat(64) }).success).toBe(false);
  const downloads = await root();
  await expect(createDownloadPart(downloads, path)).rejects.toThrow();
  const manager = new LanStreamManager(loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', DISABLE_MDNS: 'true' }), () => ({ address: '127.0.0.1', family: 'IPv4', port: 8787 })); managers.push(manager);
  await expect(manager.prepare(id, id, id, id, [entry])).rejects.toThrow();
  expect(await readdir(downloads)).toEqual([]);
});
it('reserves one collision-safe root for an entire folder transfer', async () => {
  const downloads = await root(); await mkdir(join(downloads, 'Course')); await writeFile(join(downloads, 'Course', 'original.txt'), 'old');
  const layout = new DownloadLayout(downloads);
  const paths = await Promise.all(['Course/Week1/notes.pdf', 'Course/Week2/notes.pdf'].map((path) => layout.path(path)));
  expect(paths).toEqual(['Course (1)/Week1/notes.pdf', 'Course (1)/Week2/notes.pdf']);
  for (const path of paths) { const part = await createDownloadPart(downloads, path); await writeFile(part, 'verified'); expect(await publishDownload(part, downloads, path)).toBe(join(downloads, path)); }
  expect(await readFile(join(downloads, 'Course', 'original.txt'), 'utf8')).toBe('old');
  expect(await new DownloadLayout(downloads).path('Course/Week1/notes.pdf')).toBe('Course (2)/Week1/notes.pdf');
});
it('refuses a nested directory junction and leaves its target untouched', async () => {
  const downloads = await root(); const outside = await root(); await symlink(outside, join(downloads, 'Course'), 'junction');
  const part = await createDownloadPart(downloads, 'Course/notes.pdf'); await writeFile(part, 'verified');
  await expect(publishDownload(part, downloads, 'Course/notes.pdf')).rejects.toThrow('Unsafe'); expect(await readdir(outside)).toEqual([]);
});
it('publishes a nested LAN HTTP upload and direct download with its exact bytes', async () => {
  const downloads = await root(); const received = await root(); const payload = Buffer.from('hello'); const sha256 = createHash('sha256').update(payload).digest('hex');
  const server = createServer((request, response) => { if (!manager.handle(request, response)) { response.writeHead(404); response.end(); } }); servers.push(server);
  const manager = new LanStreamManager(loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', DISABLE_MDNS: 'true' }), () => server.address(), undefined, () => downloads); managers.push(manager);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const prepared = await manager.prepare('sender', 'receiver', 'session', 'transfer', [{ fileIndex: 0, path: 'Course/Week1/notes.pdf', size: '5', mime: 'application/pdf' }]); manager.respond('session', 'receiver', 'transfer', undefined);
  const url = `${base}/api/lan-stream/${prepared.token}?sessionId=session&peer=sender&fileIndex=0`;
  const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-LanShare-SHA256': sha256 }, body: payload }); expect(response.status).toBe(201);
  expect(await readFile(join(downloads, 'Course', 'Week1', 'notes.pdf'))).toEqual(payload);
  const saved = await downloadToDisk({ operationId: 'session:0:download', url: url.replace('peer=sender', 'peer=receiver'), path: 'Course/Week1/notes.pdf', size: '5', sha256 }, received, new AbortController().signal, undefined, new DownloadLayout(received));
  expect(saved).toBe(join(received, 'Course', 'Week1', 'notes.pdf')); expect(await readFile(saved)).toEqual(payload);
});

it('preserves a valid Unicode folder name without truncating its hierarchy', async () => {
  const downloads = await root(); const name = 'ت'.repeat(120);
  expect(await new DownloadLayout(downloads).path(`${name}/Week1/notes.pdf`)).toBe(`${name}/Week1/notes.pdf`);
  expect(await new DownloadLayout(downloads).path(`${name}/Week1/notes.pdf`)).toBe(`${name} (1)/Week1/notes.pdf`);
});
it('bounds a long Unicode extension and its collision suffix within filesystem limits', async () => {
  const downloads = await root(); const path = `file.${'ت'.repeat(120)}`;
  for (let index = 0; index < 2; index++) {
    const part = await createDownloadPart(downloads, path); await writeFile(part, 'verified');
    const saved = await publishDownload(part, downloads, path);
    expect(Buffer.byteLength(saved.slice(downloads.length + 1))).toBeLessThanOrEqual(200);
    expect(await readFile(saved, 'utf8')).toBe('verified');
  }
});
