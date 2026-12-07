import { mkdtemp, mkdir, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { HttpPauseController, type ProgressSnapshot } from '@lantern/transfer-core';
import { downloadToDisk } from '../../desktop/src/downloads';
import { DownloadLayout } from '../../signaling/src/disk-storage';
import type { DesktopBridge } from '../src/desktop-bridge';
import { createHash, randomUUID } from 'node:crypto';
import { request, type ClientRequest } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { WebSocket } from 'ws';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryTrustedPeerStore, SignalingClient, type SocketLike, type ServerMessage } from '@lantern/client-sdk';
import { createSignalingServer } from '../../signaling/src/server';
import { loadConfig } from '../../signaling/src/config';
import { attachmentUrl, lanStreamUrl, receiveLanHttp, sendLanHttp, streamManifest, type HttpDownload, type LanStreamOffer } from '../src/lan-stream';
import type { TransferTimingSummary } from '../src/transfer-timing';
import { selectFiles } from '../src/sources';

class HttpXhr {
  static slow = false;
  static wedgeFirst = false;
  static uploads: Array<{ offset: number; size: number }> = [];
  static chunk: ((loaded: number) => void) | undefined;
  private url = ''; private method = ''; private headers: Record<string, string> = {};
  private request: ClientRequest | undefined;
  responseText = ''; status = 0; timeout = 0;
  upload = { onprogress: (_event: { loaded: number }) => {} };
  onload = () => {}; onerror = () => {}; onabort = () => {}; ontimeout = () => {};
  open(method: string, url: string) { this.method = method; this.url = url; }
  setRequestHeader(name: string, value: string) { this.headers[name] = value; }
  abort() { this.request?.destroy(); this.onabort(); }
  send(blob: Blob) {
    HttpXhr.uploads.push({ offset: Number(this.headers['Upload-Offset'] ?? 0), size: blob.size });
    this.request = request(this.url, { method: this.method, headers: { ...this.headers, 'Content-Length': String(blob.size) } }, (response) => {
      this.status = response.statusCode ?? 0;
      response.setEncoding('utf8'); response.on('data', (chunk: string) => { this.responseText += chunk; });
      response.on('end', () => this.onload()); response.on('error', () => this.onerror());
    });
    this.request.on('error', () => this.onerror());
    if (HttpXhr.wedgeFirst && HttpXhr.uploads.length === 1) {
      void blob.slice(0, 32768).arrayBuffer().then((bytes) => { this.request?.write(Buffer.from(bytes)); this.upload.onprogress({ loaded: bytes.byteLength }); });
      return;
    }
    const source = HttpXhr.slow ? Readable.from((async function* () {
      for (let offset = 0; offset < blob.size; offset += 65536) {
        await delay(2); yield Buffer.from(await blob.slice(offset, offset + 65536).arrayBuffer());
      }
    })()) : Readable.fromWeb(blob.stream() as Parameters<typeof Readable.fromWeb>[0]);
    let loaded = 0; source.on('data', (chunk: Buffer) => { loaded += chunk.length; this.upload.onprogress({ loaded }); HttpXhr.chunk?.(loaded); });
    void pipeline(source, this.request).catch(() => this.onerror());
  }
}
const directories: string[] = [];
const clients: SignalingClient[] = [];
const servers: ReturnType<typeof createSignalingServer>[] = [];
afterEach(async () => { for (const client of clients.splice(0)) client.stop(); await Promise.all(servers.splice(0).map((server) => server.close())); await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); HttpXhr.slow = false; HttpXhr.wedgeFirst = false; HttpXhr.chunk = undefined; HttpXhr.uploads = []; vi.unstubAllGlobals(); vi.restoreAllMocks(); });
async function register(endpoint: string, name: string, count: (binary: boolean) => void, os = 'Test') {
  const client = new SignalingClient({ endpoint, device: { name, type: 'desktop', os }, store: new MemoryTrustedPeerStore(), socketFactory: (url) => {
    const socket = new WebSocket(url, { origin: url.replace(/^ws/u, 'http').replace(/\/ws$/u, '') });
    const send = socket.send.bind(socket);
    socket.send = ((data: Parameters<WebSocket['send']>[0]) => { count(typeof data !== 'string'); send(data); }) as WebSocket['send'];
    socket.on('message', (_data, binary) => count(binary));
    return socket as unknown as SocketLike;
  } });
  clients.push(client);
  const online = new Promise<void>((resolve) => { const off = client.onStatus((status) => { if (status === 'online') { off(); resolve(); } }); });
  await client.start(); await online; return client;
}
it('resolves a stream against the connected signaling origin before ranked or stale interfaces', () => {
  const token = 'a'.repeat(32);
  const offer = { token, urls: [`http://127.0.0.1:8787/api/lan-stream/${token}`, `http://10.8.0.2:8787/api/lan-stream/${token}`] } as LanStreamOffer;
  expect(lanStreamUrl(offer, 'ws://192.168.1.4:8787/ws')).toBe(`http://192.168.1.4:8787/api/lan-stream/${token}`);
  expect(lanStreamUrl({ ...offer, urls: [`http://127.0.0.1:49152/api/lan-stream/${token}`] }, 'ws://192.168.1.4:8787/ws')).toBe(`http://192.168.1.4:49152/api/lan-stream/${token}`);
});

it('publishes a registered Windows disk stream to a LAN Android peer and verifies the downloaded SHA-256', async () => {
  const host = Object.values(networkInterfaces()).flat().find((item) => item?.family === 'IPv4' && !item.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/u.test(item.address))?.address;
  if (!host) throw new Error('LAN IPv4 required for the remote-peer regression');
  const server = createSignalingServer(loadConfig({ NODE_ENV: 'test', HOST: '0.0.0.0', PORT: '0', LOG_LEVEL: 'silent', DISABLE_MDNS: 'true' })); servers.push(server);
  const endpoint = (await server.listen()).url;
  const remote = endpoint.replace('127.0.0.1', host).replace('0.0.0.0', host);
  const sender = await register(endpoint.replace('0.0.0.0', '127.0.0.1'), 'Windows Desktop', () => {}, 'Windows');
  const receiver = await register(remote, 'Realme Android', () => {}, 'Android');
  const senderId = sender.currentDevice!.id, receiverId = receiver.currentDevice!.id;
  await vi.waitFor(() => expect(sender.currentDevices.some((peer) => peer.id === receiverId)).toBe(true));
  const directory = await mkdtemp(join(tmpdir(), 'desktop-lan-regression-')); directories.push(directory);
  const bytes = Buffer.alloc(3_290_000, 37), sha256 = createHash('sha256').update(bytes).digest('hex');
  const { writeFile } = await import('node:fs/promises'); const path = join(directory, 'disk.bin'); await writeFile(path, bytes);
  const tree = selectFiles([new File([bytes], 'disk.bin')]);
  const sessionId = randomUUID(), transferId = randomUUID();
  const offers: LanStreamOffer[] = [];
  for (const client of [sender, receiver]) client.onMessage((message) => { if (message.type === 'lan-stream.offer') offers.push(message); });
  sender.createLanStream(receiverId, sessionId, transferId, [...tree.manifest.entries], tree.manifest.hash);
  await vi.waitFor(() => expect(offers).toHaveLength(2));
  const remoteOffer = offers.find((offer) => offer.from === senderId)!;
  expect.soft(remoteOffer.urls.every((url) => !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname))).toBe(true);
  receiver.respondLanStream(senderId, sessionId, transferId, true, [0]);
  const sourceSession = randomUUID();
  const source = await server.streams.prepare(senderId, receiverId, sourceSession, sessionId, [{ fileIndex: 0, path: 'disk.bin', size: String(bytes.length), mime: 'application/octet-stream' }]);
  server.streams.respond(sourceSession, receiverId, sessionId, [0]);
  await server.streams.registerDisk(source.token, sourceSession, senderId, 0, path);
  const sourceUrl = attachmentUrl(`http://${host}:${new URL(endpoint).port}/api/lan-stream/${source.token}`, sourceSession, receiverId, 0);
  const complete = new Promise<Extract<ServerMessage, { type: 'lan-stream.complete' }>>((resolve) => receiver.onMessage((message) => { if (message.type === 'lan-stream.complete') resolve(message); }));
  const forbidden = [sourceUrl.replace(receiverId, senderId), sourceUrl.replace(source.token, 'z'.repeat(32)), sourceUrl.replace(host, '127.0.0.1')];
  for (const invalid of forbidden) {
    const rejected = new Promise<void>((resolve) => { const off = sender.onMessage((message) => { if (message.type === 'error' && message.code === 'SESSION_UNAVAILABLE') { off(); resolve(); } }); });
    sender.publishLanStream(receiverId, sessionId, transferId, 0, sha256, invalid); await rejected;
  }
  sender.publishLanStream(receiverId, sessionId, transferId, 0, sha256, sourceUrl);
  const published = await complete;
  expect(published.sourceUrl).toBe(sourceUrl);
  const downloaded = await fetch(published.sourceUrl!);
  expect(downloaded.status).toBe(200);
  expect(createHash('sha256').update(new Uint8Array(await downloaded.arrayBuffer())).digest('hex')).toBe(sha256);
  receiver.confirmLanStream(senderId, sessionId, transferId, 0, sha256);
  await tree.close();
});

it('streams 6 MiB through raw HTTP with selective consent, exact SHA-256, attachments and zero WebSocket binary frames', async () => {
  vi.stubGlobal('XMLHttpRequest', HttpXhr);
  const server = createSignalingServer(loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', LOG_LEVEL: 'silent', DISABLE_MDNS: 'true' })); servers.push(server);
  const listening = await server.listen(); const endpoint = listening.url;
  let binaryFrames = 0; const count = (binary: boolean) => { if (binary) binaryFrames++; };
  const sender = await register(endpoint, 'Android file input', count);
  const receiver = await register(endpoint, 'PC browser', count);
  const senderId = sender.currentDevice!.id; const receiverId = receiver.currentDevice!.id;
  await vi.waitFor(() => expect(sender.currentDevices.some((peer) => peer.id === receiverId)).toBe(true));
  expect(sender.lanStreamAvailable).toBe(true);
  const bytes = Uint8Array.from({ length: 6 * 1024 * 1024 + 317 }, (_, index) => (index * 31 + 7) % 251);
  const tree = selectFiles([new File(['not accepted'], 'skip.txt'), new File([bytes], 'payload.bin')]);
  const selected = tree.manifest.entries.find((entry) => entry.kind === 'file' && entry.path === 'payload.bin');
  if (!selected || selected.kind !== 'file') throw new Error('Missing file');
  const sessionId = randomUUID(); const transferId = randomUUID();
  const controller = new AbortController(); const progress = vi.fn();
  let links: HttpDownload[] = []; let offered: LanStreamOffer | undefined;
  const received = new Promise<void>((resolve, reject) => {
    const off = receiver.onMessage((message) => {
      if (message.type !== 'lan-stream.offer') return; off(); offered = message;
      void receiveLanHttp(receiver, message, streamManifest(message), endpoint, controller.signal, async () => [selected.fileIndex], progress, (files) => { links = files; }).then(resolve, reject);
    });
  });
  await sendLanHttp(sender, tree, receiverId, transferId, sessionId, endpoint, controller.signal, { progress, state: () => {} });
  await received; expect(links).toHaveLength(1);
  const expected = createHash('sha256').update(bytes).digest('hex');
  expect(links[0]?.sha256).toBe(expected); expect(progress).toHaveBeenCalled();
  const url = links[0]!.url;
  const response = await fetch(url);
  expect(response.status).toBe(200); expect(response.headers.get('content-disposition')).toContain('attachment;');
  expect(response.headers.get('content-disposition')).toContain('payload.bin');
  expect(response.headers.get('x-lanshare-sha256')).toBe(expected);
  expect(createHash('sha256').update(new Uint8Array(await response.arrayBuffer())).digest('hex')).toBe(expected);
  const parsed = new URL(url); parsed.searchParams.set('sessionId', randomUUID());
  expect((await fetch(parsed)).status).toBe(404);
  expect((await fetch(attachmentUrl(offered!.urls[0]!, sessionId, senderId, selected.fileIndex))).status).toBe(403);
  const skipped = tree.manifest.entries.find((entry) => entry.kind === 'file' && entry.path === 'skip.txt');
  if (!skipped || skipped.kind !== 'file') throw new Error('Missing skipped file');
  expect((await fetch(attachmentUrl(offered!.urls[0]!, sessionId, receiverId, skipped.fileIndex))).status).toBe(403);
  sender.closeSession(receiverId, sessionId);
  await new Promise((resolve) => setTimeout(resolve, 25));
  const retained = await fetch(url); expect(retained.status).toBe(200); await retained.body?.cancel();
  expect(binaryFrames).toBe(0); await tree.close();
}, 20000);

it('disables direct HTTP in Cloud/paired mode', async () => {
  const server = createSignalingServer(loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', DISCOVERY_MODE: 'paired', LOG_LEVEL: 'silent', DISABLE_MDNS: 'true' })); servers.push(server);
  const listening = await server.listen();
  const client = await register(listening.url, 'Cloud client', () => {});
  expect(client.lanStreamAvailable).toBe(false);
  expect((await fetch(listening.url.replace('ws:', 'http:').replace('/ws', `/api/lan-stream/${'a'.repeat(32)}`))).status).toBe(403);
});

it('preserves a nested folder through sender and receiver pauses, exact offsets, HTTP 206 and every SHA-256 without binary WebSocket frames', async () => {
  vi.stubGlobal('XMLHttpRequest', HttpXhr); HttpXhr.slow = true;
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lanshare-folder-pause-'))); directories.push(root);
  const uploaded = join(root, 'host'); const downloaded = join(root, 'receiver');
  await mkdir(uploaded); await mkdir(downloaded);
  const server = createSignalingServer(loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', LOG_LEVEL: 'silent', DISABLE_MDNS: 'true' }), { downloadsDirectory: () => uploaded }); servers.push(server);
  const endpoint = (await server.listen()).url;
  const ranges: string[] = [];
  server.http.on('request', (request) => { if (request.headers.range) ranges.push(request.headers.range); });
  let binaryFrames = 0;
  const count = (binary: boolean) => { if (binary) binaryFrames++; };
  const sender = await register(endpoint, 'Folder sender', count); const receiver = await register(endpoint, 'Folder receiver', count);
  const receiverId = receiver.currentDevice!.id; const senderId = sender.currentDevice!.id;
  await vi.waitFor(() => expect(sender.currentDevices.some((peer) => peer.id === receiverId)).toBe(true));
  const payloads: Map<string, Uint8Array<ArrayBuffer>> = new Map(Array.from({ length: 12 }, (_, index) => [`Folder/level-${index % 3}/deep/file-${index}.bin`, Uint8Array.from({ length: index === 0 ? 4 * 1024 * 1024 + 31 : 32768 + index }, (_, offset) => (offset * 31 + index * 17) % 251)] as const));
  const tree = selectFiles([...payloads].map(([path, bytes]) => {
    const file = new File([bytes], path.split('/').at(-1)!);
    Object.defineProperty(file, 'webkitRelativePath', { value: path }); return file;
  }));
  const sessionId = randomUUID(); const transferId = randomUUID(); const signal = new AbortController().signal;
  const sending = new HttpPauseController(); const receiving = new HttpPauseController();
  const diskPauses = new Map<string, HttpPauseController>();
  receiver.onMessage((message) => { if (message.type === 'lan-stream.control' && message.sessionId === sessionId) receiving.setPaused(message.paused); });
  sender.onMessage((message) => { if (message.type === 'lan-stream.control' && message.sessionId === sessionId) sending.setPaused(message.paused); });
  const diskProgress = new Set<(event: { operationId: string; bytes: number }) => void>();
  const layout = new DownloadLayout(downloaded); let receiverPaused = false; let receiverOffset = 0;
  let releaseDownloadPause: () => void = () => {};
  const downloadPaused = new Promise<void>((resolve) => { releaseDownloadPause = resolve; });
  const desktop = {
    hasDiskPath: () => false, getFreeSpaceBytes: async () => ({ bytes: '1000000000' }),
    setHttpPaused: async (id: string, paused: boolean) => { diskPauses.get(id)?.setPaused(paused); },
    cancel: async () => {},
    onProgress: (listener: (event: { operationId: string; bytes: number }) => void) => { diskProgress.add(listener); return () => { diskProgress.delete(listener); }; },
    download: async (input: Parameters<DesktopBridge['download']>[0]) => {
      const diskPause = new HttpPauseController(); diskPauses.set(input.operationId, diskPause);
      const finishDuringUploadPause = !senderPaused;
      try {
        const savedPath = await downloadToDisk(input, downloaded, signal, (bytes) => {
          for (const listener of diskProgress) listener({ operationId: input.operationId, bytes });
          if (!receiverPaused && bytes >= 524288 && bytes < Number(input.size)) {
            receiverPaused = true; receiving.setPaused(true);
            receiver.controlLanStream(senderId, sessionId, transferId, true); releaseDownloadPause();
          }
        }, layout, diskPause);
        // A completed small file can return while the rest of the batch is paused.
        if (finishDuringUploadPause) {
          await uploadPaused;
          await vi.waitFor(() => expect(receiving.paused).toBe(true));
        }
        return { savedPath };
      } finally { diskPauses.delete(input.operationId); }
    },
  } satisfies Pick<DesktopBridge, 'hasDiskPath' | 'getFreeSpaceBytes' | 'setHttpPaused' | 'cancel' | 'onProgress' | 'download'>;
  vi.stubGlobal('window', { lanternDesktop: desktop });
  let senderPaused = false; let releaseUploadPause: () => void = () => {};
  const uploadPaused = new Promise<void>((resolve) => { releaseUploadPause = resolve; });
  HttpXhr.chunk = (loaded) => {
    if (!senderPaused && loaded >= 3 * 1024 * 1024) {
      senderPaused = true; sending.setPaused(true);
      sender.controlLanStream(receiverId, sessionId, transferId, true); releaseUploadPause();
    }
  };
  let offer: LanStreamOffer | undefined; let links: HttpDownload[] = []; let lastProgress: ProgressSnapshot | undefined;
  const received = new Promise<void>((resolve, reject) => {
    receiver.onMessage((message) => {
      if (message.type !== 'lan-stream.offer') return; offer = message;
      void receiveLanHttp(receiver, message, streamManifest(message), endpoint, signal, async () => tree.manifest.entries.flatMap((entry) => entry.kind === 'file' ? [entry.fileIndex] : []), (progress) => { lastProgress = progress; }, (files) => { links = files; }, receiving).then(resolve, reject);
    });
  });
  const sent = sendLanHttp(sender, tree, receiverId, transferId, sessionId, endpoint, signal, { progress: () => {}, state: () => {} }, sending);
  void sent.catch(() => undefined); void received.catch(() => undefined);
  await uploadPaused;
  await vi.waitFor(() => expect(receiving.paused).toBe(true));
  const first = tree.manifest.entries.find((entry) => entry.kind === 'file'); if (!first || first.kind !== 'file' || !offer) throw new Error('No upload');
  let uploadOffset = 0;
  await vi.waitFor(async () => {
    const head = await fetch(attachmentUrl(offer!.urls[0]!, sessionId, senderId, first.fileIndex), { method: 'HEAD' });
    expect(head.headers.get('Upload-In-Progress')).toBe('false'); uploadOffset = Number(head.headers.get('Upload-Offset')); expect(uploadOffset).toBeGreaterThan(0);
  });
  expect((await readdir(uploaded)).some((path) => path.endsWith('.part'))).toBe(true);
  expect(uploadOffset).toBeLessThan(Number(first.size));
  await vi.waitFor(() => expect(diskProgress.size).toBe(0));
  sender.controlLanStream(receiverId, sessionId, transferId, false); sending.setPaused(false);
  await downloadPaused;
  await vi.waitFor(() => expect(sending.paused).toBe(true));
  await vi.waitFor(async () => {
    const parts = (await readdir(downloaded)).filter((path) => path.endsWith('.part'));
    expect(parts.length).toBeGreaterThan(0); expect(parts.length).toBeLessThanOrEqual(4);
    receiverOffset = Math.max(...await Promise.all(parts.map(async (path) => (await stat(join(downloaded, path))).size)));
    expect(receiverOffset).toBeGreaterThan(0);
  });
  receiver.controlLanStream(senderId, sessionId, transferId, false); receiving.setPaused(false);
  await Promise.all([sent, received]);
  expect(HttpXhr.uploads.some((upload) => upload.offset === uploadOffset)).toBe(true);
  expect(ranges).toContain(`bytes=${receiverOffset}-`);
  expect(links).toHaveLength(payloads.size); expect(lastProgress?.completedPercent).toBe(100);
  for (const file of links) {
    const expected = createHash('sha256').update(payloads.get(file.name)!).digest('hex');
    expect(file.sha256).toBe(expected); expect(relative(downloaded, file.savedPath!).split(sep).join("/")).toBe(file.name);
    expect(createHash('sha256').update(await readFile(file.savedPath!)).digest('hex')).toBe(expected);
    expect(createHash('sha256').update(await readFile(join(uploaded, file.name))).digest('hex')).toBe(expected);
  }
  for (const directory of [uploaded, downloaded]) expect((await readdir(directory, { recursive: true })).filter((path) => path.endsWith('.part'))).toEqual([]);
  expect(binaryFrames).toBe(0); sender.closeSession(receiverId, sessionId); await tree.close();
}, 20000);

it('records a failed real LAN handshake and disk-source publication without leaking the filename', async () => {
  const server = createSignalingServer(loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', LOG_LEVEL: 'silent', DISABLE_MDNS: 'true' })); servers.push(server);
  const endpoint = (await server.listen()).url;
  const sender = await register(endpoint, 'Desktop', () => {}), receiver = await register(endpoint, 'Phone', () => {});
  const receiverId = receiver.currentDevice!.id;
  await vi.waitFor(() => expect(sender.currentDevices.some((peer) => peer.id === receiverId)).toBe(true));
  receiver.onMessage((message) => { if (message.type === 'lan-stream.offer') receiver.respondLanStream(message.from, message.sessionId, message.transferId, true, [0]); });
  vi.stubGlobal('window', { lanternDesktop: { hasDiskPath: () => true, registerSource: async () => { throw new Error('Source unavailable'); } } });
  const tree = selectFiles([new File(['abc'], 'private-filename.png')]);
  const timings: TransferTimingSummary[] = [];
  try {
    await expect(sendLanHttp(sender, tree, receiverId, randomUUID(), randomUUID(), endpoint, new AbortController().signal, { progress: () => {}, state: () => {}, timing: (value) => timings.push(value) })).rejects.toThrow('Source unavailable');
    expect(timings).toHaveLength(1);
    expect(timings[0]).toMatchObject({ status: 'failed', fileCount: 1, effectiveMBps: 0 });
    expect(timings[0]!.hashAndPublishMs).toBeGreaterThan(0);
    expect(JSON.stringify(timings)).not.toContain('private-filename');
  } finally { await tree.close(); }
});

it('pipelines four registered desktop streams through the real sender and receiver with exact aggregate progress', async () => {
  const { writeFile } = await import('node:fs/promises');
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'desktop-batch-pipeline-'))); directories.push(directory);
  const downloaded = join(directory, 'received'); await mkdir(downloaded);
  const server = createSignalingServer(loadConfig({ NODE_ENV: 'test', HOST: '0.0.0.0', PORT: '0', LOG_LEVEL: 'silent', DISABLE_MDNS: 'true' })); servers.push(server);
  const endpoint = (await server.listen()).url.replace('0.0.0.0', '127.0.0.1');
  let binaryFrames = 0; const count = (binary: boolean) => { if (binary) binaryFrames++; };
  const sender = await register(endpoint, 'Desktop sender', count, 'Windows'); const receiver = await register(endpoint, 'Native disk receiver', count, 'Android');
  const senderId = sender.currentDevice!.id, receiverId = receiver.currentDevice!.id;
  await vi.waitFor(() => expect(sender.currentDevices.some((peer) => peer.id === receiverId)).toBe(true));
  const payloads = Array.from({ length: 8 }, (_, index) => new File([new Uint8Array(128 * 1024).fill(index + 1)], `image-${index}.png`, { type: 'image/png' }));
  for (const file of payloads) await writeFile(join(directory, file.name), new Uint8Array(await file.arrayBuffer()));
  const tree = selectFiles(payloads); const sessionId = randomUUID(), transferId = randomUUID();
  const controller = new AbortController(); const active = new Map<string, AbortController>();
  const listeners = new Set<(event: { operationId: string; bytes: number }) => void>();
  const layout = new DownloadLayout(downloaded); let peak = 0;
  let release = () => {}; const firstFour = new Promise<void>((resolve) => { release = resolve; });
  const timeout = setTimeout(() => controller.abort(new Error('Pipeline did not fill four streams')), 3000);
  const desktop = {
    hasDiskPath: () => true, getFreeSpaceBytes: async () => ({ bytes: '1000000000' }),
    registerSource: async (_file: File, metadata: Parameters<DesktopBridge['registerSource']>[1]) => {
      const sourceSession = randomUUID();
      const prepared = await server.streams.prepare(senderId, receiverId, sourceSession, sessionId, [{ fileIndex: metadata.fileIndex, path: metadata.path, size: metadata.size, mime: 'image/png' }], true);
      server.streams.respond(sourceSession, receiverId, sessionId, [metadata.fileIndex]);
      const sha256 = await server.streams.registerDisk(prepared.token, sourceSession, senderId, metadata.fileIndex, join(directory, metadata.path));
      const base = prepared.urls.find((value) => !['127.0.0.1', 'localhost'].includes(new URL(value).hostname));
      if (!base) throw new Error('No physical LAN address');
      return { sha256, sourceUrl: attachmentUrl(base, sourceSession, receiverId, metadata.fileIndex) };
    },
    onProgress: (listener: (event: { operationId: string; bytes: number }) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setHttpPaused: async () => {}, cancel: async (id: string) => { active.get(id)?.abort(); },
    download: async (input: Parameters<DesktopBridge['download']>[0]) => {
      const operation = new AbortController(); active.set(input.operationId, operation); peak = Math.max(peak, active.size);
      if (active.size === 4) { clearTimeout(timeout); release(); }
      try {
        await Promise.race([firstFour, new Promise<void>((_resolve, reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true }))]);
        return { savedPath: await downloadToDisk(input, downloaded, AbortSignal.any([controller.signal, operation.signal]), (bytes) => { for (const listener of listeners) listener({ operationId: input.operationId, bytes }); }, layout) };
      } finally { active.delete(input.operationId); }
    },
  } satisfies Pick<DesktopBridge, 'hasDiskPath' | 'getFreeSpaceBytes' | 'registerSource' | 'onProgress' | 'setHttpPaused' | 'cancel' | 'download'>;
  vi.stubGlobal('window', { lanternDesktop: desktop });
  const snapshots: ProgressSnapshot[] = []; let links: HttpDownload[] = [];
  const timings: TransferTimingSummary[] = [];
  const received = new Promise<void>((resolve, reject) => {
    const off = receiver.onMessage((message) => {
      if (message.type !== 'lan-stream.offer') return; off();
      void receiveLanHttp(receiver, message, streamManifest(message), endpoint, controller.signal, async () => [0, 1, 2, 3, 4, 5, 6, 7], (snapshot) => snapshots.push(snapshot), (files) => { links = files; }, new HttpPauseController(), (timing) => timings.push(timing)).then(resolve, reject);
    });
  });
  const sent = sendLanHttp(sender, tree, receiverId, transferId, sessionId, endpoint, controller.signal, { progress: () => {}, state: () => {}, timing: (timing) => timings.push(timing) });
  try { await Promise.all([sent, received]); } finally { clearTimeout(timeout); controller.abort(); }
  expect(timings).toHaveLength(2);
  for (const timing of timings) {
    expect(timing).toMatchObject({ fileCount: 8, status: 'complete', transport: 'Direct LAN HTTP' });
    expect(timing.effectiveMBps).toBeGreaterThan(0);
    expect([timing.handshakeMs, timing.networkTransferMs, timing.hashAndPublishMs].every((ms) => Number.isFinite(ms) && ms >= 0)).toBe(true);
  }
  expect(timings.some((timing) => timing.hashAndPublishMs > 0)).toBe(true);
  expect(peak).toBe(4); expect(active.size).toBe(0); expect(listeners.size).toBe(0); expect(links).toHaveLength(8);
  expect(snapshots.at(-1)).toMatchObject({ bytesTransferred: 1048576n, totalBytes: 1048576n, verifiedFiles: 8, completedPercent: 100 });
  expect(snapshots.every((snapshot, index) => snapshot.bytesTransferred <= 1048576n && (!index || snapshot.bytesTransferred >= snapshots[index - 1]!.bytesTransferred))).toBe(true);
  for (const file of links) expect(createHash('sha256').update(await readFile(file.savedPath!)).digest('hex')).toBe(createHash('sha256').update(new Uint8Array(await payloads[file.fileIndex]!.arrayBuffer())).digest('hex'));
  expect((await readdir(downloaded)).filter((path) => path.endsWith('.part'))).toEqual([]); expect(binaryFrames).toBe(0); await tree.close();
}, 15_000);

it('reports a user-canceled HTTP file as canceled, never failed or retryable, and removes its retained part', async () => {
  vi.stubGlobal('XMLHttpRequest', HttpXhr); HttpXhr.slow = true;
  const server = createSignalingServer(loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', LOG_LEVEL: 'silent', DISABLE_MDNS: 'true' })); servers.push(server);
  const endpoint = (await server.listen()).url;
  const sender = await register(endpoint, 'Sender', () => {}), receiver = await register(endpoint, 'Receiver', () => {});
  const receiverId = receiver.currentDevice!.id;
  await vi.waitFor(() => expect(sender.currentDevices.some((peer) => peer.id === receiverId)).toBe(true));
  receiver.onMessage((message) => { if (message.type === 'lan-stream.offer') receiver.respondLanStream(message.from, message.sessionId, message.transferId, true, [0]); });
  const controller = new AbortController(); const sessionId = randomUUID();
  const tree = selectFiles([new File([new Uint8Array(1048576)], 'cancel.bin')]);
  let outcome: { completed: number[]; failed: number[]; canceled: number[] } | undefined;
  HttpXhr.chunk = () => controller.abort(new DOMException('User canceled', 'AbortError'));
  try {
    await expect(sendLanHttp(sender, tree, receiverId, randomUUID(), sessionId, endpoint, controller.signal, { progress: () => {}, state: () => {}, batch: (value) => { outcome = value; } })).rejects.toThrow('User canceled');
    expect(outcome).toEqual({ completed: [], failed: [], canceled: [0] });
    sender.closeSession(receiverId, sessionId);
    await vi.waitFor(() => expect(server.streams.activeSessions).toBe(0)); await server.streams.settle();
    expect(HttpXhr.uploads).toHaveLength(1);
  } finally { await tree.close(); }
});

it('reconnects a silently wedged browser upload from its retained prefix with exact SHA-256', async () => {
  vi.stubGlobal('XMLHttpRequest', HttpXhr); HttpXhr.wedgeFirst = true;
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'lanshare-upload-stall-'))); directories.push(directory);
  const server = createSignalingServer(loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', LOG_LEVEL: 'silent', DISABLE_MDNS: 'true' }), { downloadsDirectory: () => directory }); servers.push(server);
  const endpoint = (await server.listen()).url;
  const sender = await register(endpoint, 'Sender', () => {}), receiver = await register(endpoint, 'Receiver', () => {});
  const receiverId = receiver.currentDevice!.id;
  await vi.waitFor(() => expect(sender.currentDevices.some((peer) => peer.id === receiverId)).toBe(true));
  const bytes = Buffer.alloc(128 * 1024, 71); const tree = selectFiles([new File([bytes], 'file.bin')]);
  const controller = new AbortController(); const states: boolean[] = [];
  const received = new Promise<void>((resolve, reject) => { const off = receiver.onMessage((message) => {
    if (message.type !== 'lan-stream.offer') return; off();
    void receiveLanHttp(receiver, message, streamManifest(message), endpoint, controller.signal, async () => [0], () => {}, () => {}).then(resolve, reject);
  }); });
  void received.catch(() => undefined);
  try {
    await sendLanHttp(sender, tree, receiverId, randomUUID(), randomUUID(), endpoint, controller.signal, { progress: () => {}, state: () => {}, reconnecting: (value) => states.push(value), stallMs: 80 });
    await received; expect(states).toContain(true); expect(states.at(-1)).toBe(false);
    expect(HttpXhr.uploads).toEqual([{ offset: 0, size: bytes.length }, { offset: 32768, size: bytes.length - 32768 }]);
    expect(createHash('sha256').update(await readFile(join(directory, 'file.bin'))).digest('hex')).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(await readdir(directory)).toEqual(['file.bin']);
  } finally { controller.abort(); await tree.close(); }
});
