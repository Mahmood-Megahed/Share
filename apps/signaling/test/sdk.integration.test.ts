import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { SignalingClient, MemoryTrustedPeerStore, type SocketLike } from '../../../packages/client-sdk/dist/signaling.js';
import type { Device, ServerMessage } from '@lantern/protocol';
import { startServer } from './helpers.js';
import { createSignalingServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';

const profile = (name: string) => ({ name, type: 'laptop' as const, os: 'Test' });
const socketFactory = (url: string) => new WebSocket(url, { origin: 'http://localhost:5173' }) as unknown as SocketLike;
const waitFor = <T>(subscribe: (listener: (value: T) => void) => () => void, predicate: (value: T) => boolean) => new Promise<T>((resolve, reject) => {
  const timer = setTimeout(() => { unsubscribe(); reject(new Error('Timed out waiting for signaling SDK event')); }, 3000);
  const unsubscribe = subscribe((value) => { if (predicate(value)) { clearTimeout(timer); unsubscribe(); resolve(value); } });
});

describe('browser signaling SDK on the real signaling server', () => {
  it('can stop a real Node WebSocket before open without an unhandled transport error', () => {
    // An isolated process turns an unhandled EventEmitter error into an exit status.
    const sdkUrl = new URL('../../../packages/client-sdk/dist/signaling.js', import.meta.url).href;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { SignalingClient } from ${JSON.stringify(sdkUrl)};
      import { WebSocket } from 'ws';
      const client = new SignalingClient({ endpoint: 'ws://localhost:1/ws', device: { name: 'Early stop', type: 'laptop', os: 'Test' }, socketFactory: (url) => new WebSocket(url) });
      await client.start(); client.stop();
      await new Promise((resolve) => setTimeout(resolve, 20));
    `], { encoding: 'utf8', timeout: 5000 });
    expect(result.status, result.stderr).toBe(0);
  });

  it.each([
    ['192.168.1.2', '192.168.2.2', '10.1.1.2', '10.2.1.2'],
    ['8.8.8.8', '8.8.8.9', '1.1.1.1', '1.0.0.1'],
    ['fd00:1::2', 'fd00:2::2', 'fd00:3::2', 'fd00:4::2'],
    ['2606:4700::1', '2606:4700::2', '2606:4700::3', '2606:4700::4'],
    ['192.168.1.2', 'fd00:1::2', '2606:4700::1', '8.8.8.8'],
  ])('restores approved trust after real WS reconnects across address buckets %s and %s', async (initialA, initialB, nextA, nextB) => {
    const { url } = await startServer({ TRUSTED_PROXIES: '127.0.0.1/32' });
    let addressA = initialA; let addressB = initialB; const sockets: WebSocket[] = [];
    const factory = (address: () => string) => (endpoint: string): SocketLike => {
      const socket = new WebSocket(endpoint, { origin: 'http://localhost:5173', headers: { 'x-forwarded-for': address() } });
      sockets.push(socket); return socket as unknown as SocketLike;
    };
    const a = new SignalingClient({ endpoint: url, device: profile('A'), socketFactory: factory(() => addressA), store: new MemoryTrustedPeerStore(), random: () => 0 });
    const b = new SignalingClient({ endpoint: url, device: profile('B'), socketFactory: factory(() => addressB), store: new MemoryTrustedPeerStore(), visibility: 'trusted', random: () => 0 });
    try {
      const readyA = waitFor((listener) => a.onStatus(listener), (status) => status === 'online');
      const readyB = waitFor((listener) => b.onStatus(listener), (status) => status === 'online');
      await Promise.all([a.start(), b.start(), readyA, readyB]);
      expect(a.currentDevices).toEqual([]); expect(b.currentDevices).toEqual([]);
      const createdPromise = waitFor<ServerMessage>((listener) => a.subscribe(listener), (message) => message.type === 'pair.created'); a.createPair();
      const created = await createdPromise; if (created.type !== 'pair.created') throw new Error('Expected pairing ticket');
      expect(created.code).toMatch(/^\d{4}$/u);
      const requestPromise = waitFor<ServerMessage>((listener) => a.subscribe(listener), (message) => message.type === 'pair.request'); b.joinPair({ code: created.code });
      const request = await requestPromise; if (request.type !== 'pair.request') throw new Error('Expected owner request');
      expect(a.currentDevices).toEqual([]); expect(b.currentDevices).toEqual([]);
      const linkedA = waitFor<readonly Device[]>((listener) => a.onDevices(listener), (devices) => devices.length === 1);
      const linkedB = waitFor<readonly Device[]>((listener) => b.onDevices(listener), (devices) => devices.length === 1);
      a.respondPair(request.requestId, true); await Promise.all([linkedA, linkedB]);
      const oldA = a.currentDevice!.id; const oldB = b.currentDevice!.id;
      expect(a.trustedTokens).toEqual(b.trustedTokens); expect(a.trustedTokens).toHaveLength(1);
      addressA = nextA; addressB = nextB;
      const restoredA = waitFor<readonly Device[]>((listener) => a.onDevices(listener), (devices) => devices.some((device) => device.name === 'B' && device.id !== oldB));
      const restoredB = waitFor<readonly Device[]>((listener) => b.onDevices(listener), (devices) => devices.some((device) => device.name === 'A' && device.id !== oldA));
      for (const socket of [...sockets]) socket.terminate();
      await Promise.all([restoredA, restoredB]);
      expect(a.currentDevice!.id).not.toBe(oldA); expect(b.currentDevice!.id).not.toBe(oldB);
      expect(a.currentDevices).toHaveLength(1); expect(b.currentDevices).toHaveLength(1);
    } finally { a.stop(); b.stop(); }
  });

  it('registers, pairs, remembers trust tokens, and switches to trusted-only visibility', async () => {
    const { server, url } = await startServer({ DISCOVERY_MODE: 'paired' });
    const storeA = new MemoryTrustedPeerStore();
    const storeB = new MemoryTrustedPeerStore();
    const a = new SignalingClient({ endpoint: url, device: profile('A'), socketFactory, store: storeA });
    const b = new SignalingClient({ endpoint: url, device: profile('B'), socketFactory, store: storeB });
    let replacement: ReturnType<typeof createSignalingServer> | undefined;
    let restoredA: SignalingClient | undefined;
    let restoredB: SignalingClient | undefined;
    try {
      const onlineA = waitFor((listener) => a.onStatus(listener), (value) => value === 'online');
      const onlineB = waitFor((listener) => b.onStatus(listener), (value) => value === 'online');
      await Promise.all([a.start(), b.start()]);
      const [aOnline, bOnline] = await Promise.all([onlineA, onlineB]);
      expect(aOnline).toBe('online'); expect(bOnline).toBe('online');
      const aEvents: ServerMessage[] = [];
      const bEvents: ServerMessage[] = [];
      a.subscribe((event) => aEvents.push(event)); b.subscribe((event) => bEvents.push(event));
      const createdPromise = waitFor<ServerMessage>((listener) => a.subscribe(listener), (event) => event.type === 'pair.created');
      a.createPair();
      const created = await createdPromise;
      const requestPromise = waitFor<ServerMessage>((listener) => a.subscribe(listener), (event) => event.type === 'pair.request');
      b.joinPair({ token: created.type === 'pair.created' ? created.token : '' });
      const request = await requestPromise;
      const linkedAPromise = waitFor<ServerMessage>((listener) => a.subscribe(listener), (event) => event.type === 'pair.linked');
      const linkedBPromise = waitFor<ServerMessage>((listener) => b.subscribe(listener), (event) => event.type === 'pair.linked');
      a.respondPair(request.type === 'pair.request' ? request.requestId : '', true);
      const linked = await linkedAPromise;
      await linkedBPromise;
      expect(linked.type === 'pair.linked' && linked.trustToken).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      expect(a.currentDevices).toHaveLength(1); expect(b.currentDevices).toHaveLength(1);
      expect(a.trustedTokens).toHaveLength(1); expect(b.trustedTokens).toHaveLength(1);
      a.setVisibility('trusted');
      expect(a.connectionStatus).toBe('online');
      expect(aEvents.some((event) => event.type === 'pair.linked')).toBe(true);
      expect(bEvents.some((event) => event.type === 'pair.linked')).toBe(true);

      const retainedA = await storeA.load(url);
      const retainedB = await storeB.load(url);
      a.stop(); b.stop();
      await server.close();
      replacement = createSignalingServer(loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: new URL(url).port, ALLOWED_ORIGINS: 'http://localhost:5173', LOG_LEVEL: 'silent', DISCOVERY_MODE: 'paired' }));
      const restarted = await replacement.listen();
      expect(restarted.url).toBe(url);
      restoredA = new SignalingClient({ endpoint: url, device: profile('A restored'), socketFactory, store: storeA });
      restoredB = new SignalingClient({ endpoint: url, device: profile('B restored'), socketFactory, store: storeB });
      const sawPairA = waitFor<readonly Device[]>((listener) => restoredA!.onDevices(listener), (devices) => devices.length === 1);
      const sawPairB = waitFor<readonly Device[]>((listener) => restoredB!.onDevices(listener), (devices) => devices.length === 1);
      const readyA = waitFor((listener) => restoredA!.onStatus(listener), (value) => value === 'online');
      const readyB = waitFor((listener) => restoredB!.onStatus(listener), (value) => value === 'online');
      await Promise.all([restoredA.start(), restoredB.start()]);
      await Promise.all([readyA, readyB, sawPairA, sawPairB]);
      expect(await storeA.load(url)).toEqual(retainedA);
      expect(await storeB.load(url)).toEqual(retainedB);
      expect(restoredA.trustedTokens).toHaveLength(1);
      expect(restoredB.trustedTokens).toHaveLength(1);
    } finally { a.stop(); b.stop(); restoredA?.stop(); restoredB?.stop(); await replacement?.close(); }
  });
});
