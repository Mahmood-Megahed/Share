import { WebSocket } from 'ws';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryTrustedPeerStore, SignalingClient, type SocketLike } from '@lantern/client-sdk';
import { createSignalingServer } from '../../signaling/src/server';
import { loadConfig } from '../../signaling/src/config';
import { cachedLanDiscovery, privateLanHost, probeLastLanHost, rememberLanHost } from '../src/last-lan-host';

const servers: ReturnType<typeof createSignalingServer>[] = [];
const clients: SignalingClient[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) client.stop();
  await Promise.all(servers.splice(0).map((server) => server.close()));
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});
function storage() {
  const values = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) });
  return values;
}
it.each(['http://8.8.8.8:8787', 'http://172.32.0.1:8787', 'http://172.15.0.1:8787', 'http://127.0.0.1:8787', 'http://169.254.1.2:8787', 'http://192.168.1.999:8787', 'http://192.168.01.1:8787', 'http://192.168.1.2.evil.test:8787', 'http://user@192.168.1.2:8787', 'http://192.168.1.2:8787/path', 'https://192.168.1.2:8787', 'http://192.168.1.2:8787/?token=secret', 'http://192.168.1.2:80', 'http://3232235777:8787'])('rejects unsafe cached host %s without any probe', async (host) => {
  const values = storage(); values.set('lantern.lastLanHost', host);
  const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
  expect(privateLanHost(host)).toBeUndefined(); rememberLanHost(host);
  expect(await probeLastLanHost(new AbortController().signal)).toBeUndefined(); expect(fetcher).not.toHaveBeenCalled();
});
it.each(['10.0.0.1', '172.16.0.1', '172.31.255.254', '192.168.1.2'])('persists only a canonical private signaling host %s', (ip) => {
  const values = storage(); rememberLanHost(`ws://${ip}:8787/ws`);
  expect(values.get('lantern.lastLanHost')).toBe(`http://${ip}:8787`);
});
it('connects to a healthy cached host before slow discovery using a real health and signaling server', async () => {
  storage(); rememberLanHost('ws://192.168.1.20:8787/ws');
  const server = createSignalingServer(loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', LOG_LEVEL: 'silent', DISABLE_MDNS: 'true' })); servers.push(server);
  const endpoint = (await server.listen()).url; const fetcher = globalThis.fetch;
  vi.stubGlobal('fetch', (url: string, options: RequestInit) => fetcher(url.replace('http://192.168.1.20:8787', endpoint.replace('ws:', 'http:').replace('/ws', '')), options));
  let cancelled = false;
  const discovery = vi.fn((signal: AbortSignal) => new Promise<string | undefined>((resolve) => {
    signal.addEventListener('abort', () => { cancelled = true; resolve(undefined); }, { once: true });
  }));
  const start = performance.now(); const cached = await cachedLanDiscovery(new AbortController().signal, discovery);
  expect(cached).toBe('ws://192.168.1.20:8787/ws'); expect(discovery).toHaveBeenCalledOnce(); expect(cancelled).toBe(true);
  const client = new SignalingClient({ endpoint: cached!, device: { name: 'Cached host client', type: 'phone', os: 'Test' }, store: new MemoryTrustedPeerStore(), socketFactory: () => new WebSocket(endpoint, { origin: endpoint.replace('ws:', 'http:').replace('/ws', '') }) as unknown as SocketLike }); clients.push(client);
  const online = new Promise<void>((resolve) => { client.onStatus((status) => { if (status === 'online') resolve(); }); });
  await client.start(); await online; expect(performance.now() - start).toBeLessThan(300);
});
it('falls back silently when stale or unhealthy and keeps discovery independent of the probe timeout', async () => {
  storage(); rememberLanHost('http://192.168.1.20:8787');
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('PC offline'); }));
  expect(await cachedLanDiscovery(new AbortController().signal, async () => 'ws://192.168.1.21:8787/ws')).toBe('ws://192.168.1.21:8787/ws');
  expect(await cachedLanDiscovery(new AbortController().signal, async () => undefined)).toBeUndefined();
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{"status":"stopping"}', { status: 503 })));
  expect(await cachedLanDiscovery(new AbortController().signal, async () => undefined)).toBeUndefined();
});
it('bounds a blackholed cached probe to 600 ms and permits offline hosting afterwards', async () => {
  storage(); rememberLanHost('http://10.0.0.20:8787');
  vi.stubGlobal('fetch', (_url: string, options: RequestInit) => new Promise<Response>((_resolve, reject) => {
    options.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true });
  }));
  const start = performance.now();
  expect(await cachedLanDiscovery(new AbortController().signal, async () => undefined)).toBeUndefined();
  expect(performance.now() - start).toBeGreaterThanOrEqual(550); expect(performance.now() - start).toBeLessThan(1000);
});
