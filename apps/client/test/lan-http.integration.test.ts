import { createHash, randomUUID } from 'node:crypto';
import { request, type ClientRequest } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { WebSocket } from 'ws';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryTrustedPeerStore, SignalingClient, type SocketLike } from '@lantern/client-sdk';
import { createSignalingServer } from '../../signaling/src/server';
import { loadConfig } from '../../signaling/src/config';
import { attachmentUrl, receiveLanHttp, sendLanHttp, streamManifest, type HttpDownload, type LanStreamOffer } from '../src/lan-stream';
import { selectFiles } from '../src/sources';

class HttpXhr {
  private url = ''; private method = ''; private headers: Record<string, string> = {};
  private request: ClientRequest | undefined;
  responseText = ''; status = 0; timeout = 0;
  upload = { onprogress: (_event: { loaded: number }) => {} };
  onload = () => {}; onerror = () => {}; onabort = () => {}; ontimeout = () => {};
  open(method: string, url: string) { this.method = method; this.url = url; }
  setRequestHeader(name: string, value: string) { this.headers[name] = value; }
  abort() { this.request?.destroy(); this.onabort(); }
  send(blob: Blob) {
    this.request = request(this.url, { method: this.method, headers: { ...this.headers, 'Content-Length': String(blob.size) } }, (response) => {
      this.status = response.statusCode ?? 0;
      response.setEncoding('utf8'); response.on('data', (chunk: string) => { this.responseText += chunk; });
      response.on('end', () => this.onload()); response.on('error', () => this.onerror());
    });
    this.request.on('error', () => this.onerror());
    const source = Readable.fromWeb(blob.stream() as Parameters<typeof Readable.fromWeb>[0]);
    let loaded = 0; source.on('data', (chunk: Buffer) => { loaded += chunk.length; this.upload.onprogress({ loaded }); });
    void pipeline(source, this.request).catch(() => this.onerror());
  }
}
const clients: SignalingClient[] = [];
const servers: ReturnType<typeof createSignalingServer>[] = [];
afterEach(async () => { for (const client of clients.splice(0)) client.stop(); await Promise.all(servers.splice(0).map((server) => server.close())); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
async function register(endpoint: string, name: string, count: (binary: boolean) => void) {
  const client = new SignalingClient({ endpoint, device: { name, type: 'desktop', os: 'Test' }, store: new MemoryTrustedPeerStore(), socketFactory: (url) => {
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
