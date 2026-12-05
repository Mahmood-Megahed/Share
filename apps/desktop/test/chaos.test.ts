import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, realpath, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { WriteStream } from 'node:fs';
import type * as NativeFs from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../../signaling/src/config';
import { cleanupTempFiles, createDownloadPart, hashDiskFile, isInsideDirectory, publishDownload, releaseDownloadPart, safeDownloadName } from '../../signaling/src/disk-storage';
import { LanStreamManager } from '../../signaling/src/lan-stream';
import { downloadToDisk } from '../src/downloads';
import { FIREWALL_FIX_COMMAND, getDesktopDiagnostics, startDesktopServer, startWithRecovery } from '../src/server';

const { writers } = vi.hoisted(() => ({ writers: [] as WriteStream[] }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof NativeFs>();
  return { ...fs, createWriteStream: (...args: Parameters<typeof fs.createWriteStream>) => {
    const stream = fs.createWriteStream(...args); writers.push(stream); return stream;
  } };
});

const roots: string[] = [];
const servers: Server[] = [];
const managers: LanStreamManager[] = [];
const data = Buffer.from(Uint8Array.from({ length: 4 * 1024 * 1024 + 317 }, (_, i) => i * 17 % 251));
const sha256 = createHash('sha256').update(data).digest('hex');
async function root() { const path = await realpath(await mkdtemp(join(tmpdir(), 'lanshare-chaos-'))); roots.push(path); return path; }
async function listen(server: Server) { servers.push(server); await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve)); return (server.address() as AddressInfo).port; }
afterEach(async () => {
  writers.length = 0;
  await Promise.all(managers.splice(0).map((manager) => manager.close()));
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })));
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function source() {
  const sourcePath = join(await root(), 'source.bin'); await writeFile(sourcePath, data);
  const server = createServer((request, response) => { if (!manager.handle(request, response)) { response.writeHead(404); response.end(); } });
  const port = await listen(server);
  const manager = new LanStreamManager(loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', DISABLE_MDNS: 'true' }), () => server.address()); managers.push(manager);
  const prepared = await manager.prepare('sender', 'receiver', 'chaos-session', 'chaos-transfer', [{ fileIndex: 0, path: 'source.bin', size: String(data.length), mime: 'application/octet-stream' }]);
  manager.respond('chaos-session', 'receiver', 'chaos-transfer', undefined);
  expect(await manager.registerDisk(prepared.token, 'chaos-session', 'sender', 0, sourcePath)).toBe(sha256);
  return { sourcePath, url: `http://127.0.0.1:${port}/api/lan-stream/${prepared.token}?sessionId=chaos-session&peer=receiver&fileIndex=0` };
}
it('rejects a one-byte mid-stream bit flip on the real LAN route and never publishes corrupt bytes', async () => {
  const { sourcePath, url } = await source();
  const corrupt = Buffer.from(data); corrupt[Math.floor(data.length / 2)] = (corrupt[Math.floor(data.length / 2)] ?? 0) ^ 1; await writeFile(sourcePath, corrupt);
  const downloads = await root();
  await expect(downloadToDisk({ operationId: 'corrupt', path: 'corrupt.bin', url, size: String(data.length), sha256 }, downloads, new AbortController().signal)).rejects.toThrow('SHA-256');
  expect(await readdir(downloads)).toEqual([]);
  await writeFile(sourcePath, data);
  const saved = await downloadToDisk({ operationId: 'clean-retry', path: 'corrupt.bin', url, size: String(data.length), sha256 }, downloads, new AbortController().signal);
  expect(await hashDiskFile(saved)).toBe(sha256);
});
it('aborts four concurrent streams and retries immediately with closed handles and no locked parts', async () => {
  const { url } = await source(); const downloads = await root();
  await Promise.all(Array.from({ length: 4 }, async (_, index) => {
    const controller = new AbortController(); let interrupted = false;
    const input = { operationId: `cancel-${index}`, path: `file-${index}.bin`, url, size: String(data.length), sha256 };
    await expect(downloadToDisk(input, downloads, controller.signal, (bytes) => { if (bytes > 0 && bytes < data.length) { interrupted = true; controller.abort(); } })).rejects.toThrow();
    expect(interrupted).toBe(true);
    const saved = await downloadToDisk(input, downloads, new AbortController().signal);
    expect(await hashDiskFile(saved)).toBe(sha256);
    await rename(saved, `${saved}.closed`); await rm(`${saved}.closed`);
  }));
  expect(await readdir(downloads)).toEqual([]);
  expect(writers).toHaveLength(8); expect(writers.every((writer) => writer.closed)).toBe(true);
  const moved = `${downloads}-closed`; await rename(downloads, moved); await rename(moved, downloads);
});
it.each([['CON.txt', '_CON.txt'], ['nul', '_nul'], ['PRN.log', '_PRN.log'], ['AUX', '_AUX'], ['COM1.zip', '_COM1.zip'], ['LPT9.pdf', '_LPT9.pdf'], ['file.. ', 'file'], ['bad<>:"|?*.txt', 'bad_______.txt'], [`${'a'.repeat(256)}.txt`, `${'a'.repeat(196)}.txt`]])('normalizes Windows filename %s deterministically inside Downloads', async (input, expected) => {
  expect(safeDownloadName(input)).toBe(expected); expect(safeDownloadName(input)).toBe(expected);
  const downloads = await root(); const part = await createDownloadPart(downloads, input); await writeFile(part, 'verified');
  const saved = await publishDownload(part, downloads, input);
  expect(isInsideDirectory(downloads, saved)).toBe(true); expect(basename(saved)).toBe(expected); expect(await readFile(saved, 'utf8')).toBe('verified');
});
it.each(['../../evil.exe', '..\\..\\evil.exe', 'C:\\evil.exe', '/evil.exe', 'folder/../evil.exe'])('rejects traversal %s before creating any download', async (path) => {
  const downloads = await root(); await expect(createDownloadPart(downloads, path)).rejects.toThrow('Unsafe'); expect(await readdir(downloads)).toEqual([]);
});
it('collects only expired owned parts, preserving active, fresh, journaled and unrelated files', async () => {
  const downloads = await root(); const staging = await root(); const now = Date.now(); const old = new Date(now - 25 * 3600000);
  const active = await createDownloadPart(downloads, 'active.bin'); await writeFile(active, 'active'); await utimes(active, old, old);
  const names = ['.lanshare-orphan.part', '.lanshare-fresh.part', '.lanshare-resume.part', 'unrelated.part', 'finished.bin'];
  for (const name of names) { const path = join(downloads, name); await writeFile(path, '12345'); if (!name.includes('fresh')) await utimes(path, old, old); }
  await writeFile(join(downloads, '.lanshare-resume.part.journal.json'), JSON.stringify({ part: '.lanshare-resume.part', expiresAt: now + 3600000 }));
  const expiredStage = join(staging, 'lantern-stream-expired'); const freshStage = join(staging, 'lantern-drop-fresh');
  const { mkdir } = await import('node:fs/promises');
  for (const path of [expiredStage, freshStage]) { await mkdir(path); await writeFile(join(path, 'payload'), 'staged'); }
  await utimes(join(expiredStage, 'payload'), old, old); await utimes(expiredStage, old, old);
  const result = await cleanupTempFiles({ downloadsDirectories: [downloads], stagingDirectory: staging, now });
  expect(result.reclaimedBytes).toBe(11); expect(result.removedFiles).toBe(2);
  expect(await readdir(downloads)).not.toContain('.lanshare-orphan.part');
  for (const name of names.slice(1)) expect(await stat(join(downloads, name))).toBeTruthy();
  expect(await stat(active)).toBeTruthy(); expect(await stat(freshStage)).toBeTruthy();
  await releaseDownloadPart(active); await rm(active);
});
it('handles an occupied port, logs structured diagnostics and retries only after recovery without an unhandled rejection', async () => {
  const blocker = createServer(); const port = await listen(blocker); const diagnostics: Record<string, unknown>[] = []; let prompts = 0;
  const server = await startWithRecovery(() => startDesktopServer({ port, disableMdns: true }), async (conflictPort) => {
    expect(conflictPort).toBe(port); prompts++; await new Promise<void>((resolve) => blocker.close(() => resolve())); return 'retry';
  }, (value) => diagnostics.push(value), port);
  try { expect(prompts).toBe(1); expect(diagnostics).toContainEqual(expect.objectContaining({ event: 'desktop_startup_failed', code: 'EADDRINUSE', port })); expect(server?.http.listening).toBe(true); } finally { await server?.close(); }
});
it('exits startup recovery cleanly when the user declines retry', async () => {
  const port = await listen(createServer());
  expect(await startWithRecovery(() => startDesktopServer({ port, disableMdns: true }), async () => 'exit', () => {}, port)).toBeUndefined();
});

it('checks an actual listening LAN endpoint and reports failure after it closes', async () => {
  const listener = createServer(); const port = await listen(listener);
  expect(await getDesktopDiagnostics(['127.0.0.1'], port)).toMatchObject({ port, remoteReachability: 'not-tested', addresses: [{ address: '127.0.0.1', reachable: true }] });
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  expect(await getDesktopDiagnostics(['127.0.0.1'], port)).toMatchObject({ addresses: [{ address: '127.0.0.1', reachable: false }] });
});
it('generates only a Private-network inbound TCP 8787 rule restricted to the local subnet', () => {
  expect(FIREWALL_FIX_COMMAND).toBe('netsh advfirewall firewall add rule name="LanShare TCP 8787 (Private)" dir=in action=allow protocol=TCP localport=8787 profile=private remoteip=LocalSubnet enable=yes');
});

it('preserves an old staging directory leased by a live process and never follows directory junctions', async () => {
  const { mkdir, symlink } = await import('node:fs/promises');
  const staging = await root(); const outside = await root(); const old = new Date(Date.now() - 25 * 3600000);
  await writeFile(join(outside, 'payload'), 'outside'); await utimes(join(outside, 'payload'), old, old); await utimes(outside, old, old);
  await symlink(outside, join(staging, 'lantern-stream-link'), 'junction');
  const leased = join(staging, 'lantern-drop-active'); await mkdir(leased);
  await writeFile(join(leased, 'payload'), 'active'); await writeFile(join(leased, '.lanshare-lease.json'), JSON.stringify({ pid: process.pid }));
  for (const path of [join(leased, 'payload'), join(leased, '.lanshare-lease.json'), leased]) await utimes(path, old, old);
  expect(await cleanupTempFiles({ stagingDirectory: staging })).toEqual({ reclaimedBytes: 0, removedFiles: 0, failedFiles: 0 });
  expect(await readFile(join(outside, 'payload'), 'utf8')).toBe('outside');
  expect(await readFile(join(leased, 'payload'), 'utf8')).toBe('active');
});
it('caps Unicode and colliding long names at 200 bytes while preserving their extensions', async () => {
  const downloads = await root(); const input = `${'ت'.repeat(260)}.pdf`;
  for (let index = 0; index < 2; index++) {
    const part = await createDownloadPart(downloads, input); await writeFile(part, 'verified');
    const name = basename(await publishDownload(part, downloads, input));
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(200); expect(name.endsWith('.pdf')).toBe(true);
    if (index) expect(name.endsWith(' (1).pdf')).toBe(true);
  }
});
it.each(['COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9', 'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9'])('escapes every reserved device basename %s even with an extension', (device) => {
  expect(safeDownloadName(`${device}.txt`)).toBe(`_${device}.txt`);
});
it('propagates non-port startup failures without offering a misleading port retry', async () => {
  let prompts = 0; const diagnostics: Record<string, unknown>[] = [];
  await expect(startWithRecovery(async () => { throw Object.assign(new Error('Access denied'), { code: 'EACCES' }); }, async () => { prompts++; return 'retry'; }, (value) => diagnostics.push(value))).rejects.toThrow('Access denied');
  expect(prompts).toBe(0); expect(diagnostics[0]).toMatchObject({ code: 'EACCES', port: 8787 });
});

it('publishes through a Downloads junction using its physical directory without escaping it', async () => {
  const { symlink } = await import('node:fs/promises');
  const downloads = await root(); const aliases = await root(); const alias = join(aliases, 'Downloads');
  await symlink(downloads, alias, 'junction');
  const part = await createDownloadPart(alias, 'CON.txt'); await writeFile(part, 'verified');
  const saved = await publishDownload(part, alias, 'CON.txt');
  expect(saved).toBe(join(await realpath(alias), '_CON.txt'));
  expect(await readFile(join(downloads, '_CON.txt'), 'utf8')).toBe('verified');
});
