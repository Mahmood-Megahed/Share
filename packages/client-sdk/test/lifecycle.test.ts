import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClientMessage, Device, ServerMessage } from '@lantern/protocol';
import { BrowserTrustedPeerStore, MemoryTrustedPeerStore, SignalingClient, type SocketLike, type TrustedPeerStore } from '../src/signaling.js';

const endpoint = 'ws://localhost:8787/ws';
const self: Device = { id: '00000000-0000-4000-8000-000000000001', name: 'Self', type: 'laptop', os: 'Test' };
const peer: Device = { ...self, id: '00000000-0000-4000-8000-000000000002', name: 'Peer' };
const token = (index: number) => index.toString().padStart(43, '0');
const clients: SignalingClient[] = [];

// Real EventTarget dispatch, with the network boundary and clock controlled.
class TestSocket extends EventTarget implements SocketLike {
  readyState = 0;
  readonly sent: ClientMessage[] = [];
  readonly closes: Array<{ code?: number; reason?: string }> = [];
  readonly handlers = new Map<string, Set<EventListener>>();
  override addEventListener(type: string, listener: EventListener): void {
    const entries = this.handlers.get(type) ?? new Set<EventListener>(); entries.add(listener); this.handlers.set(type, entries);
    super.addEventListener(type, listener);
  }
  override removeEventListener(type: string, listener: EventListener): void { this.handlers.get(type)?.delete(listener); super.removeEventListener(type, listener); }
  send(text: string): void { if (this.readyState !== 1) throw new Error('Socket not open'); this.sent.push(JSON.parse(text) as ClientMessage); }
  close(code?: number, reason?: string): void { this.closes.push({ ...(code === undefined ? {} : { code }), ...(reason === undefined ? {} : { reason }) }); this.readyState = 3; this.dispatchEvent(new Event('close')); }
  open(): void { this.readyState = 1; this.dispatchEvent(new Event('open')); }
  message(message: ServerMessage): void { this.text(JSON.stringify(message)); }
  text(text: string): void { this.dispatchEvent(new MessageEvent('message', { data: text })); }
  welcome(): void { this.message({ version: 1, type: 'welcome', self, heartbeatIntervalMs: 1000, presenceTimeoutMs: 1800 }); }
  get listenerCount(): number { return [...this.handlers.values()].reduce((sum, entries) => sum + entries.size, 0); }
}
function setup(options: { store?: TrustedPeerStore; random?: () => number; deviceId?: string } = {}) {
  const sockets: TestSocket[] = [];
  const client = new SignalingClient({ endpoint, device: { name: self.name, type: self.type, os: self.os }, socketFactory: () => { const socket = new TestSocket(); sockets.push(socket); return socket; }, random: () => 0.5, ...options });
  clients.push(client);
  return { client, sockets, online: async () => { await client.start(); const socket = sockets.at(-1)!; socket.open(); socket.welcome(); return socket; } };
}
const flush = async () => { for (let index = 0; index < 8; index++) await Promise.resolve(); };
class TestStorage implements Storage {
  private readonly values = new Map<string, string>();
  get length(): number { return this.values.size; }
  clear(): void { this.values.clear(); }
  getItem(key: string): string | null { return this.values.get(key) ?? null; }
  key(index: number): string | null { return [...this.values.keys()][index] ?? null; }
  removeItem(key: string): void { this.values.delete(key); }
  setItem(key: string, value: string): void { this.values.set(key, value); }
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => { for (const client of clients) client.stop(); clients.length = 0; vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('signaling SDK deadlines and lifecycle', () => {
  it('expires an unacknowledged heartbeat even while new heartbeats continue', async () => {
    const { online } = setup(); const socket = await online();
    await vi.advanceTimersByTimeAsync(46_001);
    expect(socket.closes).toContainEqual({ code: 4001, reason: 'Heartbeat acknowledgement timeout' });
    expect(socket.listenerCount).toBe(0);
  });
  it('clears the outstanding heartbeat deadline on an acknowledgement', async () => {
    const { online } = setup(); const socket = await online();
    await vi.advanceTimersByTimeAsync(2000); socket.message({ version: 1, type: 'heartbeat.ack', serverTime: 2000 });
    await vi.advanceTimersByTimeAsync(1201); expect(socket.closes).toEqual([]);
  });
  it('times out a socket that never opens and releases its listeners before reconnecting', async () => {
    const { client, sockets } = setup(); await client.start(); const first = sockets[0]!;
    await vi.advanceTimersByTimeAsync(5001);
    expect(first.closes.some((close) => close.code === 4000)).toBe(true); expect(first.listenerCount).toBe(0);
    await vi.advanceTimersByTimeAsync(500); expect(sockets).toHaveLength(2);
    first.open(); expect(first.sent).toEqual([]); client.stop(); expect(sockets[1]!.listenerCount).toBe(0);
  });
  it('does not extend the registration deadline when open is repeated', async () => {
    const { client, sockets } = setup(); await client.start(); const socket = sockets[0]!; socket.open();
    await vi.advanceTimersByTimeAsync(4000); socket.open(); await vi.advanceTimersByTimeAsync(1001);
    expect(socket.closes.some((close) => close.code === 4000)).toBe(true);
    expect(socket.sent.filter((message) => message.type === 'register')).toHaveLength(1);
  });
  it('ignores a completed store load from a stopped start generation', async () => {
    let resolveFirst!: (tokens: string[]) => void; let loads = 0;
    const store: TrustedPeerStore = { load: () => ++loads === 1 ? new Promise((resolve) => { resolveFirst = resolve; }) : Promise.resolve([token(2)]), save: async () => {} };
    const { client, sockets } = setup({ store }); const firstStart = client.start(); await flush(); client.stop(); await client.start();
    resolveFirst([token(1)]); await firstStart; expect(sockets).toHaveLength(1);
    sockets[0]!.open(); expect(sockets[0]!.sent[0]).toMatchObject({ type: 'register', trustedTokens: [token(2)] });
  });
  it('uses bounded exponential jitter and honors the server shutdown retry delay', async () => {
    const { client, sockets, online } = setup({ random: () => 1 }); const socket = await online();
    socket.message({ version: 1, type: 'server.shutdown', retryAfterMs: 5000 });
    await vi.advanceTimersByTimeAsync(4999); expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1); expect(sockets).toHaveLength(2);
    for (const delay of [1250, 2500, 5000, 10000, 20000, 30000, 30000]) {
      sockets.at(-1)!.close(); await vi.advanceTimersByTimeAsync(delay - 1); const before = sockets.length;
      await vi.advanceTimersByTimeAsync(1); expect(sockets).toHaveLength(before + 1);
    }
    client.stop(); expect(sockets.every((entry) => entry.listenerCount === 0)).toBe(true);
  });
  it('excludes the stable local ID before welcome and purges a cached server self on welcome', async () => {
    const { client, sockets } = setup({ deviceId: self.id });
    await client.start(); const socket = sockets[0]!; socket.open();
    socket.message({ version: 1, type: 'presence', devices: [self, peer] });
    expect(client.currentDevices).toEqual([peer]);
    socket.message({ version: 1, type: 'welcome', self: peer, heartbeatIntervalMs: 1000, presenceTimeoutMs: 1800 });
    expect(client.currentDevices).toEqual([]);
    socket.message({ version: 1, type: 'presence', devices: [self, peer] });
    expect(client.currentDevices).toEqual([]);
  });
  it('updates self on rename, excludes self from discovery, and re-registers with the renamed profile', async () => {
    const { client, sockets, online } = setup(); const socket = await online(); client.rename('Renamed');
    socket.message({ version: 1, type: 'device.upsert', device: { ...self, name: 'Renamed' } });
    expect(client.currentDevice?.name).toBe('Renamed'); expect(client.currentDevices).toEqual([]);
    socket.message({ version: 1, type: 'presence', devices: [self, peer] }); expect(client.currentDevices).toEqual([peer]);
    socket.close(); expect(client.currentDevice).toBeUndefined(); await vi.advanceTimersByTimeAsync(500); sockets[1]!.open();
    expect(sockets[1]!.sent[0]).toMatchObject({ type: 'register', device: { name: 'Renamed' } });
    client.stop(); expect(client.currentDevice).toBeUndefined();
  });
  it('updates state before notifying message subscribers and does not arm timers after a subscriber stops', async () => {
    const { client, sockets } = setup(); await client.start(); const socket = sockets[0]!; socket.open();
    let observed: string | undefined; client.subscribe((message) => { if (message.type === 'welcome') { observed = client.currentDevice?.name; client.stop(); } });
    socket.welcome(); expect(observed).toBe('Self'); expect(client.connectionStatus).toBe('stopped'); expect(vi.getTimerCount()).toBe(0);
  });
  it('does not replay the current offer to a peer subscribed during delivery', async () => {
    const { client, online } = setup(); const socket = await online();
    const added = vi.fn();
    client.subscribe((message) => { if (message.type === 'signal.offer') client.subscribe(added); });
    socket.message({ version: 1, type: 'signal.offer', from: peer.id, sessionId: peer.id, sdp: 'offer' });
    expect(added).not.toHaveBeenCalled();
    socket.message({ version: 1, type: 'relay.open', from: peer.id, sessionId: peer.id });
    expect(added).toHaveBeenCalledOnce();
  });

  it('does not let duplicate welcomes create duplicate heartbeat intervals', async () => {
    const { online } = setup(); const socket = await online(); socket.welcome(); await vi.advanceTimersByTimeAsync(1000);
    expect(socket.sent.filter((message) => message.type === 'heartbeat')).toHaveLength(1);
  });
});

describe('16KiB signaling frame bounds', () => {
  it('rejects oversized UTF-8 server frames before parsing or publishing them', async () => {
    const { client, online } = setup(); const socket = await online(); const received: ServerMessage[] = []; client.subscribe((message) => received.push(message));
    socket.text(JSON.stringify({ version: 1, type: 'signal.offer', from: peer.id, sessionId: peer.id, sdp: '界'.repeat(6000) }));
    expect(socket.closes.at(-1)?.code).toBe(4009); expect(received).toEqual([]);
  });
  it('accepts exactly 16384 UTF-8 bytes and rejects 16385 bytes outbound', async () => {
    const { client, online } = setup(); const socket = await online();
    const envelope = { version: 1 as const, type: 'signal.offer' as const, to: peer.id, sessionId: peer.id, sdp: '' };
    const overhead = new TextEncoder().encode(JSON.stringify(envelope)).byteLength;
    const exact = '界'.repeat(Math.floor((16384 - overhead) / 3)) + 'a'.repeat((16384 - overhead) % 3);
    client.send({ ...envelope, sdp: exact }); expect(socket.sent.at(-1)).toMatchObject({ sdp: exact });
    expect(() => client.send({ ...envelope, sdp: exact + 'a' })).toThrow(/16384|16KiB|limit|large/iu);
    expect(socket.sent.filter((message) => message.type === 'signal.offer')).toHaveLength(1);
  });
});

describe('remembered peers and persistence', () => {
  it('uses browser storage by default and isolates tokens by endpoint', async () => {
    vi.stubGlobal('localStorage', new TestStorage()); const first = setup(); const socket = await first.online();
    socket.message({ version: 1, type: 'pair.linked', peer, trustToken: token(1) }); await flush(); first.client.stop();
    const restored = setup(); await restored.client.start(); restored.sockets[0]!.open();
    expect(restored.sockets[0]!.sent[0]).toMatchObject({ trustedTokens: [token(1)] });
    expect(await new BrowserTrustedPeerStore().load('wss://elsewhere.example/ws')).toEqual([]);
  });
  it('falls back to memory when accessing browser storage throws', async () => {
    vi.stubGlobal('localStorage', undefined); Object.defineProperty(globalThis, 'localStorage', { configurable: true, get: () => { throw new Error('denied'); } });
    const { client, online } = setup(); await online(); expect(client.connectionStatus).toBe('online');
  });
  it('evicts the oldest trusted tokens and retains the newest32 in registration and persistence', async () => {
    const store = new MemoryTrustedPeerStore(); await store.save(endpoint, Array.from({ length: 33 }, (_, index) => token(index)));
    const { client, online } = setup({ store }); const socket = await online();
    expect(socket.sent[0]).toMatchObject({ trustedTokens: Array.from({ length: 32 }, (_, index) => token(index + 1)) });
    socket.message({ version: 1, type: 'pair.linked', peer, trustToken: token(33) }); await flush();
    expect(client.trustedTokens).toEqual(Array.from({ length: 32 }, (_, index) => token(index + 2)));
    expect(await store.load(endpoint)).toEqual(client.trustedTokens);
  });
  it('serializes asynchronous saves so forgetting cannot be overwritten by an older save', async () => {
    let persisted: readonly string[] = []; const releases: Array<() => void> = [];
    const store: TrustedPeerStore = { load: async () => [], save: (_endpoint, tokens) => new Promise<void>((resolve) => { releases.push(() => { persisted = [...tokens]; resolve(); }); }) };
    const { client, online } = setup({ store }); const socket = await online();
    socket.message({ version: 1, type: 'pair.linked', peer, trustToken: token(1) }); await flush();
    socket.message({ version: 1, type: 'pair.linked', peer, trustToken: token(2) }); const forgotten = client.forgetAllTrusted(); await flush();
    expect(releases).toHaveLength(1);
    releases[0]!(); await flush(); expect(releases).toHaveLength(2); releases[1]!(); await flush();
    expect(releases).toHaveLength(3); releases[2]!(); await forgotten; expect(persisted).toEqual([]);
    const updates = socket.sent.filter((message) => message.type === 'trusted.set'); expect(updates.at(-1)).toMatchObject({ trustedTokens: [] });
  });
});


describe('registration and reconnect state synchronization', () => {
  it('registers for automatic network discovery and validates four-digit pairing credentials', async () => {
    const { client, online } = setup(); const socket = await online();
    expect(socket.sent[0]).toMatchObject({ type: 'register', visibility: 'network', trustedTokens: [] });
    expect(socket.sent[0]).not.toHaveProperty('discoveryKey');
    client.joinPair({ code: '0042' });
    expect(socket.sent.at(-1)).toMatchObject({ type: 'pair.join', code: '0042' });
    for (const code of ['42', '12345', 'abcd', ' 042']) expect(() => client.joinPair({ code })).toThrow(TypeError);
    expect(socket.sent.filter((message) => message.type === 'pair.join')).toHaveLength(1);
  });

  it('revokes trust changed after register before publishing online', async () => {
    const store = new MemoryTrustedPeerStore(); await store.save(endpoint, [token(1)]);
    const { client, sockets } = setup({ store }); await client.start(); const socket = sockets[0]!; socket.open();
    expect(socket.sent[0]).toMatchObject({ trustedTokens: [token(1)] });
    await client.forgetAllTrusted();
    client.onStatus((status) => {
      if (status === 'online') expect(socket.sent.at(-1)).toMatchObject({ type: 'trusted.set', trustedTokens: [] });
    });
    socket.welcome();
    expect(socket.sent.filter((message) => message.type === 'trusted.set')).toEqual([{ version: 1, type: 'trusted.set', trustedTokens: [] }]);
    expect(await store.load(endpoint)).toEqual([]);
    socket.close(); await vi.advanceTimersByTimeAsync(500); sockets[1]!.open();
    expect(sockets[1]!.sent[0]).toMatchObject({ trustedTokens: [] });
  });

  it('resets exponential reconnect delay after a successful registration', async () => {
    const { client, sockets } = setup(); await client.start(); sockets[0]!.close();
    await vi.advanceTimersByTimeAsync(500); sockets[1]!.close();
    await vi.advanceTimersByTimeAsync(999); expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1); expect(sockets).toHaveLength(3);
    sockets[2]!.open(); sockets[2]!.welcome(); sockets[2]!.close();
    await vi.advanceTimersByTimeAsync(499); expect(sockets).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1); expect(sockets).toHaveLength(4);
  });

  it('does not lose an acknowledgement delivered during heartbeat send', async () => {
    const { online } = setup(); const socket = await online(); const send = socket.send.bind(socket);
    socket.send = (text) => {
      send(text);
      if ((JSON.parse(text) as ClientMessage).type === 'heartbeat') socket.message({ version: 1, type: 'heartbeat.ack', serverTime: Date.now() });
    };
    await vi.advanceTimersByTimeAsync(5000);
    expect(socket.closes).toEqual([]);
    expect(socket.sent.filter((message) => message.type === 'heartbeat')).toHaveLength(5);
  });
});
