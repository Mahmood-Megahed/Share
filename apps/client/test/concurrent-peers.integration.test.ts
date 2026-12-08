import { createHash } from 'node:crypto';
import { request, type ClientRequest } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryTrustedPeerStore, SignalingClient, type SocketLike, type ServerMessage } from '@lantern/client-sdk';
import { selectFiles } from '../src/sources';
import { createTextTree } from '@lantern/transfer-core';
import { createSignalingServer } from '../../signaling/src/server';
import { loadConfig } from '../../signaling/src/config';
import { ClientRuntime, type ClientSnapshot } from '../src/runtime';

// Real local HTTP with deliberately incremental uploads keeps both peers active.
class SlowUpload {
  private url = ''; private method = ''; private headers: Record<string, string> = {}; private request: ClientRequest | undefined;
  responseText = ''; status = 0; timeout = 0;
  upload = { onprogress: (_event: { loaded: number }) => {} };
  onload = () => {}; onerror = () => {}; onabort = () => {}; ontimeout = () => {};
  open(method: string, url: string) { this.method = method; this.url = url; }
  setRequestHeader(name: string, value: string) { this.headers[name] = value; }
  abort() { this.request?.destroy(); this.onabort(); }
  send(blob: Blob) {
    const req = request(this.url, { method: this.method, headers: { ...this.headers, 'Content-Length': String(blob.size) } }, (response) => {
      this.status = response.statusCode ?? 0; response.setEncoding('utf8'); response.on('data', (chunk: string) => { this.responseText += chunk; }); response.on('end', () => this.onload());
    });
    this.request = req; req.on('error', () => this.onerror());
    void (async () => {
      try {
        for (let offset = 0; offset < blob.size && !req.destroyed; offset += 32768) {
          await delay(3); if (req.destroyed) return;
          req.write(Buffer.from(await blob.slice(offset, offset + 32768).arrayBuffer())); this.upload.onprogress({ loaded: Math.min(offset + 32768, blob.size) });
        }
        if (!req.destroyed) req.end();
      } catch { this.onerror(); }
    })();
  }
}
const clients: SignalingClient[] = []; const runtimes: ClientRuntime[] = [];
let server: ReturnType<typeof createSignalingServer> | undefined;
afterEach(async () => { for (const runtime of runtimes.splice(0)) runtime.stop(); for (const client of clients.splice(0)) client.stop(); await server?.close(); server = undefined; vi.unstubAllGlobals(); });
it('delivers both offers before consent, transfers concurrently, and cancels one peer while the other completes exact SHA-256', async () => {
  const errors = await fixture();
  const echoes: ServerMessage[] = []; clients[0]!.onMessage((message) => { if (message.type === 'lan-stream.offer') echoes.push(message); });
  const bytes = Uint8Array.from({ length: 2 * 1024 * 1024 + 17 }, (_, index) => (index * 31 + 7) % 251);
  const expected = createHash('sha256').update(bytes).digest('hex');
  const tree = selectFiles([new File([bytes], 'shared.bin')]);
  const close = vi.spyOn(tree.sources[0]!, 'close');
  const sending = runtimes[0]!, first = runtimes[1]!, second = runtimes[2]!;
  sending.sendMany(tree, clients.slice(1).map((client) => client.currentDevice!));
  await vi.waitFor(() => { expect(first.getSnapshot().incoming).not.toBeNull(); expect(second.getSnapshot().incoming).not.toBeNull(); }, { interval: 5 });
  expect(sending.getSnapshot().incoming).toBeNull(); expect(sending.getSnapshot().transfers).toHaveLength(2); expect(new Set(sending.getSnapshot().transfers?.map((view) => view.id)).size).toBe(2);
  await Promise.all([first.accept(), second.accept()]);
  await vi.waitFor(() => {
    expect(sending.getSnapshot().transfers?.map((view) => ({ state: view.state, detail: view.detail, bytes: view.progress?.bytesTransferred }))).toEqual([expect.objectContaining({ state: 'transferring', bytes: expect.any(BigInt) }), expect.objectContaining({ state: 'transferring', bytes: expect.any(BigInt) })]);
    expect(sending.getSnapshot().transfers?.every((view) => (view.progress?.bytesTransferred ?? 0n) > 0n)).toBe(true);
  }, { interval: 5 });
  const firstId = sending.getSnapshot().transfers?.find((view) => view.peer.id === clients[1]!.currentDevice!.id)!.id;
  const secondId = sending.getSnapshot().transfers?.find((view) => view.peer.id === clients[2]!.currentDevice!.id)!.id;
  sending.pause(secondId); expect(sending.getSnapshot().transfers?.find((view) => view.id === secondId)?.paused).toBe(true); expect(sending.getSnapshot().transfers?.find((view) => view.id === firstId)?.paused).not.toBe(true);
  sending.cancel(firstId);
  await vi.waitFor(() => expect(sending.getSnapshot().transfers?.find((view) => view.id === firstId)?.state).toBe('cancelled'), { interval: 5 }); expect(close).not.toHaveBeenCalled();
  await sending.resume(secondId);
  await vi.waitFor(() => expect(sending.getSnapshot().transfers?.find((view) => view.id === secondId)).toMatchObject({ state: 'complete', verified: true }), { timeout: 10000, interval: 10 });
  await vi.waitFor(() => expect(second.getSnapshot().active?.httpDownloads).toHaveLength(1));
  const download = second.getSnapshot().active!.httpDownloads![0]!; expect(download.sha256).toBe(expected);
  const response = await fetch(download.url); expect(response.status).toBe(200); expect(createHash('sha256').update(new Uint8Array(await response.arrayBuffer())).digest('hex')).toBe(expected);
  await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1)); expect(sending.getSnapshot().incoming).toBeNull(); expect(errors).toEqual([]);
  for (const echo of echoes) (sending as unknown as { message(message: ServerMessage): void }).message(echo);
  await Promise.resolve(); expect(sending.getSnapshot().incoming).toBeNull(); expect(sending.getSnapshot().active?.direction).toBe('send');
}, 15000);

it('delivers consecutive queued batches to the same peer with special filenames, exact SHA-256 and no session-ended errors', async () => {
  const errors = await fixture();
  const sending = runtimes[0]!, receiving = runtimes[1]!, peer = clients[1]!.currentDevice!;
  const names = ['first batch.bin', 'Head & neck revision 2025.pptx', 'مراجعة #100%.pptx'];
  const payloads = names.map((name, index) => new File([new Uint8Array(131073 + index).fill(37 + index)], name));
  const details: string[] = [];
  const downloads: NonNullable<ClientSnapshot['active']>['httpDownloads'][] = [];
  receiving.subscribe(() => {
    const active = receiving.getSnapshot().active;
    if (active?.detail) details.push(active.detail);
    if (receiving.getSnapshot().incoming) void receiving.accept();
    if (active?.httpDownloads && !downloads.includes(active.httpDownloads)) downloads.push(active.httpDownloads);
  });
  sending.subscribe(() => { for (const view of sending.getSnapshot().transfers ?? []) if (view.detail) details.push(view.detail); });
  for (const file of payloads) sending.sendMany(selectFiles([file]), [peer]);
  await vi.waitFor(() => expect(sending.getSnapshot().queueOutcomes?.map((outcome) => outcome.status)).toEqual(['complete', 'complete', 'complete']), { timeout: 10000 });
  expect(downloads).toHaveLength(3);
  for (let index = 0; index < payloads.length; index++) {
    const file = payloads[index]!, download = downloads[index]![0]!;
    const expected = createHash('sha256').update(new Uint8Array(await file.arrayBuffer())).digest('hex');
    expect(download.name).toBe(file.name); expect(download.sha256).toBe(expected);
    const response = await fetch(download.url);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-disposition')).toContain(`filename*=UTF-8''${encodeURIComponent(file.name)}`);
    expect(createHash('sha256').update(new Uint8Array(await response.arrayBuffer())).digest('hex')).toBe(expected);
  }
  expect(details).toEqual([]); expect(errors).toEqual([]);
}, 15000);

async function fixture(): Promise<ServerMessage[]> {
  const preferences = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => preferences.get(key) ?? null, setItem: (key: string, value: string) => preferences.set(key, value) });
  vi.stubGlobal('window', { isSecureContext: false }); vi.stubGlobal('XMLHttpRequest', SlowUpload);
  server = createSignalingServer(loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', LOG_LEVEL: 'silent', DISABLE_MDNS: 'true' }));
  const endpoint = (await server.listen()).url;
  const errors: ServerMessage[] = [];
  for (const name of ['Sender', 'Peer 1', 'Peer 2']) {
    const client = new SignalingClient({ endpoint, device: { name, type: 'desktop', os: 'Test' }, store: new MemoryTrustedPeerStore(), socketFactory: (url) => new WebSocket(url, { origin: url.replace(/^ws/u, 'http').replace(/\/ws$/u, '') }) as unknown as SocketLike });
    clients.push(client); client.onMessage((message) => { if (message.type === 'error') errors.push(message); }); await client.start(); await vi.waitFor(() => expect(client.connectionStatus).toBe('online'));
  }
  const sender = clients[0]!; await vi.waitFor(() => expect(sender.currentDevices).toHaveLength(2));
  for (const client of clients) {
    const runtime = new ClientRuntime(); runtimes.push(runtime);
    Object.assign(runtime, { client, endpoint, snapshot: { ...runtime.getSnapshot(), status: 'online', serverUrl: endpoint, devices: client.currentDevices, connectionMode: 'lan', connectionRoute: 'lan' } satisfies ClientSnapshot });
    client.onMessage((message) => (runtime as unknown as { message(message: ServerMessage): void }).message(message));
  }
  return errors;
}

it('keeps concurrent relay negotiations independent and holds text sources until the last peer accepts', async () => {
  await fixture();
  const sending = runtimes[0]!, first = runtimes[1]!, second = runtimes[2]!;
  const tree = createTextTree('Concurrent relay text'); const close = vi.spyOn(tree.sources[0]!, 'close');
  sending.sendMany(tree, clients.slice(1).map((client) => client.currentDevice!));
  await vi.waitFor(() => { expect(first.getSnapshot().incoming).not.toBeNull(); expect(second.getSnapshot().incoming).not.toBeNull(); });
  await first.accept();
  await vi.waitFor(() => expect(first.getSnapshot().active).toMatchObject({ state: 'complete', verified: true, text: 'Concurrent relay text' }));
  expect(second.getSnapshot().incoming).not.toBeNull(); expect(close).not.toHaveBeenCalled();
  await second.accept();
  await vi.waitFor(() => expect(second.getSnapshot().active).toMatchObject({ state: 'complete', verified: true, text: 'Concurrent relay text' }));
  await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  expect(sending.getSnapshot().transfers?.map((view) => view.transportKind)).toEqual(['lan-tcp', 'lan-tcp']);
}, 10000);
