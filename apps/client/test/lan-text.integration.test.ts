import { WebSocket } from 'ws';
import { afterEach, expect, it, vi } from 'vitest';
import { SignalingClient, MemoryTrustedPeerStore, type SocketLike } from '@lantern/client-sdk';
import { createSignalingServer } from '../../signaling/src/server';
import { loadConfig } from '../../signaling/src/config';
import { ClientRuntime, type ClientSnapshot } from '../src/runtime';

it('delivers 25-byte LAN text through authenticated TCP without constructing blocked WebRTC', async () => {
  const server = createSignalingServer(loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', LOG_LEVEL: 'silent', DISABLE_MDNS: 'true' }));
  const endpoint = (await server.listen()).url;
  const clients: SignalingClient[] = []; const runtimes: ClientRuntime[] = [];
  const rtc = vi.fn(function () { throw new Error('UDP blocked'); });
  const preferences = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => preferences.get(key) ?? null, setItem: (key: string, value: string) => preferences.set(key, value), removeItem: (key: string) => preferences.delete(key) });
  vi.stubGlobal('window', { isSecureContext: true });
  vi.stubGlobal('RTCPeerConnection', rtc); vi.stubGlobal('isSecureContext', true);
  try {
    for (const name of ['Windows', 'Realme']) {
      const client = new SignalingClient({ endpoint, device: { name, type: 'desktop', os: name }, store: new MemoryTrustedPeerStore(), socketFactory: (url) => new WebSocket(url, { origin: url.replace('ws:', 'http:').replace('/ws', '') }) as unknown as SocketLike });
      clients.push(client);
      const online = new Promise<void>((resolve) => client.onStatus((status) => { if (status === 'online') resolve(); }));
      await client.start(); await online;
      const runtime = new ClientRuntime(); runtimes.push(runtime);
      Object.assign(runtime, { client, endpoint });
      client.onMessage((message) => (runtime as unknown as { message(value: typeof message): void }).message(message));
    }
    await vi.waitFor(() => expect(clients[0]!.currentDevices).toHaveLength(1));
    for (let index = 0; index < 2; index++) {
      const runtime = runtimes[index]!, client = clients[index]!;
      (runtime as unknown as { patch(update: Partial<ClientSnapshot>): void }).patch({ status: 'online', devices: [...client.currentDevices], connectionMode: 'lan', connectionRoute: 'lan' });
      const peer = client.currentDevices[0]!; runtime.setDeviceTrusted(peer.id, true); runtime.setAutoAcceptTrusted(true);
    }
    const text = '1234567890123456789012345';
    const received = new Promise<void>((resolve) => runtimes[1]!.subscribe(() => { if (runtimes[1]!.getSnapshot().active?.state === 'complete') resolve(); }));
    const before = performance.now();
    await runtimes[0]!.sendText(text, clients[0]!.currentDevices[0]!);
    await received;
    const elapsed = performance.now() - before;
    expect(runtimes[1]!.getSnapshot().active).toMatchObject({ text, verified: true, transportKind: 'lan-tcp' });
    expect(rtc).not.toHaveBeenCalled();
    expect(elapsed).toBeLessThan(200);
  } finally { for (const runtime of runtimes) runtime.stop(); for (const client of clients) client.stop(); await server.close(); }
}, 5000);
afterEach(() => { vi.unstubAllGlobals(); });
