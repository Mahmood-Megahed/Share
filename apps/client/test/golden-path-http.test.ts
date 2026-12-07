import { mkdtemp, mkdir, readFile, readdir, realpath, rm, stat } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request, type ClientRequest } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { MemoryTrustedPeerStore, SignalingClient, type SocketLike } from '@lantern/client-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { createSignalingServer } from '../../signaling/src/server';
import { loadConfig } from '../../signaling/src/config';
import { downloadToDisk } from '../../desktop/src/downloads';
import { DownloadLayout } from '../../signaling/src/disk-storage';
import { ClientRuntime, type ClientSnapshot } from '../src/runtime';
import { selectFiles } from '../src/sources';
import type { DesktopBridge } from '../src/desktop-bridge';

class BlipXhr {
  static failures = new Set([46, 47]);
  static uploads: Array<{ index: number; offset: number }> = [];
  static dropped = false;
  static persisted: () => Promise<void> = async () => {};
  private url = ''; private headers: Record<string, string> = {}; private request: ClientRequest | undefined;
  responseText = ''; status = 0; timeout = 0;
  upload = { onprogress: (_event: { loaded: number }) => {} };
  onload = () => {}; onerror = () => {}; onabort = () => {}; ontimeout = () => {};
  open(_method: string, url: string) { this.url = url; }
  setRequestHeader(name: string, value: string) { this.headers[name] = value; }
  abort() { this.request?.destroy(); this.onabort(); }
  send(blob: Blob) {
    const index = Number(this.headers['X-LanShare-File-Index']);
    BlipXhr.uploads.push({ index, offset: Number(this.headers['Upload-Offset']) });
    if (BlipXhr.failures.has(index)) { this.status = 507; this.responseText = '{}'; queueMicrotask(() => this.onload()); return; }
    const outgoing = request(this.url, { method: 'POST', headers: { ...this.headers, 'Content-Length': String(blob.size) } }, (response) => {
      this.status = response.statusCode ?? 0;
      response.setEncoding('utf8'); response.on('data', (chunk: string) => { this.responseText += chunk; });
      response.on('end', () => this.onload()); response.on('error', () => this.onerror());
    });
    this.request = outgoing; outgoing.on('error', () => this.onerror());
    const source = Readable.from((async function* () {
      for (let offset = 0; offset < blob.size; offset += 65536) {
        if (index === 0 && !BlipXhr.dropped && offset >= 262144) { BlipXhr.dropped = true; await BlipXhr.persisted(); outgoing.destroy(new Error('Forced mid-stream TCP reset')); return; }
        await delay(index === 0 ? 2 : 0); yield Buffer.from(await blob.slice(offset, offset + 65536).arrayBuffer());
      }
    })());
    let loaded = 0;
    source.on('data', (chunk: Buffer) => {
      loaded += chunk.length; this.upload.onprogress({ loaded });
    });
    void pipeline(source, outgoing).catch(() => this.onerror());
  }
}
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); BlipXhr.failures = new Set([46, 47]); BlipXhr.uploads = []; BlipXhr.dropped = false; });

it('Golden Path Lock: 48 HTTP files survive a TCP blip, retry only the two failures, and release every source and part', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lanshare-golden-')));
  const uploaded = join(root, 'host'), downloaded = join(root, 'receiver'); await mkdir(uploaded); await mkdir(downloaded);
  const server = createSignalingServer(loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', LOG_LEVEL: 'silent', DISABLE_MDNS: 'true' }), { downloadsDirectory: () => uploaded, groupLooseFiles: () => false });
  const endpoint = (await server.listen()).url; let binaryFrames = 0;
  const clients: SignalingClient[] = []; const runtimes: ClientRuntime[] = [];
  const preferences = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => preferences.get(key) ?? null, setItem: (key: string, value: string) => preferences.set(key, value) });
  vi.stubGlobal('XMLHttpRequest', BlipXhr);
  BlipXhr.persisted = async () => {
    await vi.waitFor(async () => {
      const parts = (await readdir(uploaded)).filter((name) => name.endsWith('.part'));
      const sizes = await Promise.all(parts.map((name) => stat(join(uploaded, name)).then((info) => info.size).catch(() => 0)));
      expect(sizes.some((size) => size >= 65536)).toBe(true);
    });
  };
  const listeners = new Set<Parameters<DesktopBridge['onProgress']>[0]>();
  const operations = new Set<string>(); const layouts = new Map<string, DownloadLayout>();
  const bridge = {
    hasDiskPath: () => false, getFreeSpaceBytes: async () => ({ bytes: '1000000000' }),
    onProgress: (listener: Parameters<DesktopBridge['onProgress']>[0]) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setHttpPaused: async () => {}, cancel: async () => {},
    download: async (input: Parameters<DesktopBridge['download']>[0]) => {
      operations.add(input.operationId);
      const key = input.operationId.split(':')[0]!;
      if (!layouts.has(key)) layouts.set(key, new DownloadLayout(downloaded));
      try { return { savedPath: await downloadToDisk(input, downloaded, new AbortController().signal, (bytes) => { for (const listener of listeners) listener({ operationId: input.operationId, bytes }); }, layouts.get(key)) }; }
      finally { operations.delete(input.operationId); }
    },
  } satisfies Pick<DesktopBridge, 'hasDiskPath' | 'getFreeSpaceBytes' | 'onProgress' | 'setHttpPaused' | 'cancel' | 'download'>;
  vi.stubGlobal('window', { lanternDesktop: bridge });
  try {
    for (const name of ['Sender', 'Receiver']) {
      const client = new SignalingClient({ endpoint, deviceId: randomUUID(), device: { name, type: 'desktop', os: 'Test' }, store: new MemoryTrustedPeerStore(), socketFactory: (url) => {
        const socket = new WebSocket(url, { origin: url.replace('ws:', 'http:').replace('/ws', '') });
        const send = socket.send.bind(socket);
        socket.send = ((data: Parameters<WebSocket['send']>[0]) => { if (typeof data !== 'string') binaryFrames++; send(data); }) as WebSocket['send'];
        socket.on('message', (_data, binary) => { if (binary) binaryFrames++; });
        return socket as unknown as SocketLike;
      } });
      clients.push(client); await client.start(); await vi.waitFor(() => expect(client.connectionStatus).toBe('online'));
      const runtime = new ClientRuntime(); runtimes.push(runtime); Object.assign(runtime, { client, endpoint });
      client.onMessage((message) => (runtime as unknown as { message(value: typeof message): void }).message(message));
    }
    await vi.waitFor(() => expect(clients[0]!.currentDevices).toHaveLength(1));
    for (let index = 0; index < 2; index++) {
      const runtime = runtimes[index]!, client = clients[index]!;
      (runtime as unknown as { patch(value: Partial<ClientSnapshot>): void }).patch({ status: 'online', devices: [...client.currentDevices], connectionRoute: 'lan' });
      runtime.setDeviceTrusted(client.currentDevices[0]!.id, true); runtime.setAutoAcceptTrusted(true);
    }
    const payloads = Array.from({ length: 48 }, (_, index) => new File([new Uint8Array(index === 0 ? 1048576 : 1024 + index).fill(index + 1)], `file-${String(index).padStart(2, '0')}.bin`));
    const tree = selectFiles(payloads); const reads = tree.sources.map((source) => vi.spyOn(source, 'read')); const closes = tree.sources.map((source) => vi.spyOn(source, 'close'));
    const sender = runtimes[0]!, receiver = runtimes[1]!; const reconnecting: boolean[] = [];
    sender.subscribe(() => { reconnecting.push(sender.getSnapshot().active?.reconnecting ?? false); });
    const senderClient = clients[0]!;
    const closeSession = senderClient.closeSession.bind(senderClient);
    let delayedClose: (() => void) | undefined;
    let previousClosed = false;
    senderClient.onMessage((message) => { if (message.type === 'session.closed') previousClosed = true; });
    vi.spyOn(senderClient, 'closeSession').mockImplementationOnce((peer, session) => { delayedClose = () => closeSession(peer, session); });
    const createStream = senderClient.createLanStream.bind(senderClient);
    vi.spyOn(senderClient, 'createLanStream').mockImplementation((...args) => {
      // Replay the prior batch's second close after the retry installs its mailbox.
      delayedClose?.(); delayedClose = undefined;
      createStream(...args);
    });
    await sender.send(tree, clients[0]!.currentDevices[0]!);
    await vi.waitFor(() => expect(sender.getSnapshot().active, sender.getSnapshot().active?.detail).toMatchObject({ state: 'partial-failure', retryable: true, batch: { failed: [46, 47] } }), { timeout: 5000 });
    await vi.waitFor(() => expect(receiver.getSnapshot().active?.state).toBe('partial-failure'));
    expect(sender.getSnapshot().active?.batch?.completed).toHaveLength(46); expect(reconnecting).toContain(true);
    expect(BlipXhr.uploads.filter((upload) => upload.index === 0).some((upload) => upload.offset > 0), JSON.stringify(BlipXhr.uploads)).toBe(true);
    const counts = reads.map((read) => read.mock.calls.length);
    await vi.waitFor(() => { for (let index = 0; index < 46; index++) expect(closes[index]).toHaveBeenCalledOnce(); });
    expect(closes[46]).not.toHaveBeenCalled(); expect(closes[47]).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(previousClosed).toBe(true));
    BlipXhr.failures.clear(); const before = BlipXhr.uploads.length;
    await sender.retry(sender.getSnapshot().active!.id);
    await vi.waitFor(() => expect(sender.getSnapshot().active).toMatchObject({ state: 'complete', verified: true }), { timeout: 5000 });
    await vi.waitFor(() => expect(receiver.getSnapshot().active).toMatchObject({ state: 'complete', verified: true }));
    expect(BlipXhr.uploads.slice(before).map((upload) => upload.index).sort()).toEqual([0, 1]);
    for (let index = 0; index < 46; index++) expect(reads[index]!.mock.calls.length).toBe(counts[index]);
    await vi.waitFor(() => { for (const close of closes) expect(close).toHaveBeenCalledOnce(); });
    for (const file of payloads) {
      const hash = createHash('sha256').update(new Uint8Array(await file.arrayBuffer())).digest('hex');
      for (const directory of [uploaded, downloaded]) expect(createHash('sha256').update(await readFile(join(directory, file.name))).digest('hex')).toBe(hash);
    }
    for (const directory of [uploaded, downloaded]) { const files = await readdir(directory, { recursive: true }); expect(files).toHaveLength(48); expect(files.filter((name) => name.endsWith('.part'))).toEqual([]); }
    expect(binaryFrames).toBe(0); expect(operations.size).toBe(0); expect(listeners.size).toBe(0);
  } finally { for (const runtime of runtimes) runtime.stop(); for (const client of clients) client.stop(); await server.close(); await rm(root, { recursive: true, force: true }); }
}, 15000);
