import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignalingClient, MemoryTrustedPeerStore, type SocketLike } from '@lantern/client-sdk';
import { connectTransferPeer, LanPeerConnection, isAllowedHostCandidate, createSourceTree } from '@lantern/transfer-core';
import { NodeDestination } from '@lantern/transfer-core/node';
import { validHostCandidate } from '../src/ice.js';
import { createSignalingServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { ORIGIN, sdp } from './helpers.js';

const clients: SignalingClient[] = [];
const servers: ReturnType<typeof createSignalingServer>[] = [];
const connections: Awaited<ReturnType<typeof connectTransferPeer>>[] = [];
const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks(); vi.useRealTimers();
  await Promise.all(connections.splice(0).map((peer) => peer.close()));
  for (const client of clients.splice(0)) client.stop();
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function start(env: NodeJS.ProcessEnv = {}) {
  const server = createSignalingServer(loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', ALLOWED_ORIGINS: ORIGIN, LOG_LEVEL: 'silent', ...env }));
  servers.push(server); return (await server.listen()).url;
}
async function client(url: string, name: string) {
  const value = new SignalingClient({ endpoint: url, device: { name, type: 'phone', os: 'Test' }, store: new MemoryTrustedPeerStore(), socketFactory: (endpoint) => new WebSocket(endpoint, { origin: ORIGIN }) as unknown as SocketLike });
  clients.push(value);
  const online = new Promise<void>((resolve) => { const off = value.onStatus((status) => { if (status === 'online') { off(); resolve(); } }); });
  await value.start(); await online; return value;
}
// SDP negotiation succeeds; ICE fails before either DataChannel can open.
class BlockedUdp extends EventTarget {
  connectionState = 'new';
  createDataChannel() { return Object.assign(new EventTarget(), { label: this.channel++ === 0 ? 'lantern.control.v1' : 'lantern.data.v1', protocol: 'lantern-v1', ordered: true, readyState: 'connecting', binaryType: 'arraybuffer', close() {} }); }
  private channel = 0;
  async createOffer() { return { type: 'offer' as const, sdp: sdp() }; }
  async createAnswer() { return { type: 'answer' as const, sdp: sdp('active') }; }
  async setLocalDescription() {}
  async setRemoteDescription() { this.connectionState = 'failed'; this.dispatchEvent(new Event('connectionstatechange')); }
  close() { this.connectionState = 'closed'; }
}
const blocked = () => new BlockedUdp() as unknown as ReturnType<NonNullable<Parameters<typeof connectTransferPeer>[0]['createPeerConnection']>>;

async function pair(destination: NodeDestination, approve = true) {
  const url = await start(); const sender = await client(url, 'Sender'); const receiver = await client(url, 'Receiver');
  const senderId = sender.currentDevice?.id, receiverId = receiver.currentDevice?.id;
  if (!senderId || !receiverId) throw new Error('Missing registered identities');
  let consents = 0;
  const receiving = new Promise<Awaited<ReturnType<typeof connectTransferPeer>>>((resolve, reject) => {
    const off = receiver.subscribe((offer) => {
      if (offer.type !== 'signal.offer') return;
      off();
      void connectTransferPeer({ signaling: receiver, peerId: senderId, sessionId: offer.sessionId, initiator: false, offer, createPeerConnection: blocked, engine: { destination, onIncoming: () => { consents++; return approve; } } }).then((peer) => { connections.push(peer); resolve(peer); }, reject);
    });
  });
  const sending = await connectTransferPeer({ signaling: sender, peerId: receiverId, sessionId: randomUUID(), initiator: true, createPeerConnection: blocked });
  connections.push(sending);
  const incoming = await receiving;
  return { sending, incoming, consents: () => consents, sender, receiver };
}

function tree(bytes: Uint8Array) {
  return createSourceTree([{ kind: 'file', path: 'offline.bin', source: { id: 'memory', size: BigInt(bytes.length), async read(offset, size) { return bytes.slice(Number(offset), Number(offset) + size); }, async close() {} } }]);
}

describe('mobile LAN transport regressions', () => {
  it.each([
    ['550e8400-e29b-41d4-a716-446655440000.local', 'host', true],
    ['DEVICE.local.', 'host', true], ['10.1.2.3', 'host', true], ['172.16.0.1', 'host', true], ['192.168.1.4', 'host', true],
    ['192.168.1.4', 'srflx', false], ['192.168.1.4', 'prflx', false], ['192.168.1.4', 'relay', false],
    ['8.8.8.8', 'host', false], ['host.local.evil.com', 'host', false], ['-host.local', 'host', false], ['host..local', 'host', false],
    [`${'a'.repeat(64)}.local`, 'host', false], [`${('a'.repeat(63) + '.').repeat(4)}local`, 'host', false],
  ])('validates %s typ %s consistently in server and browser', (address, kind, accepted) => {
    const candidate = `candidate:1 1 udp 2122260223 ${address} 50000 typ ${kind}`;
    expect(validHostCandidate(candidate)).toBe(accepted); expect(isAllowedHostCandidate(candidate)).toBe(accepted);
  });

  it('automatically transfers multiple binary frames after ICE failure with consent and matching SHA-256', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'lan-relay-')); directories.push(parent);
    const destination = await NodeDestination.create(parent, 'received');
    const { sending, consents } = await pair(destination);
    const bytes = Uint8Array.from({ length: 220_000 }, (_, index) => index % 251);
    const result = await sending.engine.sendTree(tree(bytes));
    const received = await readFile(join(destination.rootPath, 'offline.bin'));
    expect(received).toEqual(Buffer.from(bytes)); expect(consents()).toBe(1);
    expect(result.receipts).toHaveLength(1);
    expect(result.receipts[0]?.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
  });

  it('retains receiver consent on the TCP path', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'lan-decline-')); directories.push(parent);
    const destination = await NodeDestination.create(parent, 'received');
    const { sending, consents } = await pair(destination, false);
    await expect(sending.engine.sendTree(tree(new Uint8Array([1, 2, 3])))).rejects.toThrow();
    expect(consents()).toBe(1);
    await expect(readFile(join(destination.rootPath, 'offline.bin'))).rejects.toThrow();
  });

  it('closes the relay session on cancellation without disconnecting signaling', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'lan-close-')); directories.push(parent);
    const destination = await NodeDestination.create(parent, 'received');
    const { sending, incoming, sender, receiver } = await pair(destination);
    const closed = new Promise<void>((resolve) => incoming.connection.transport.control.addEventListener('close', () => resolve(), { once: true }));
    sending.connection.close(); await closed;
    expect(sender.connectionStatus).toBe('online'); expect(receiver.connectionStatus).toBe('online');
    expect(incoming.connection.transport.data.readyState).toBe('closed');
  });

  it('caps local DataChannel setup at four seconds and leaves cloud failure on WebRTC', async () => {
    const connect = vi.spyOn(LanPeerConnection, 'connect').mockRejectedValue(new Error('UDP blocked'));
    const transport = { control: Object.assign(new EventTarget(), { readyState: 'open', close() {} }), data: Object.assign(new EventTarget(), { readyState: 'open', close() {} }), getMaxMessageSize: () => 65536, close() {} };
    const openRelay = vi.fn().mockRejectedValue(new Error('test relay'));
    const signaling = { send() {}, subscribe() { return () => {}; }, lanRelayAvailable: true, openRelay };
    const options = { signaling, peerId: randomUUID(), sessionId: randomUUID(), initiator: true, timeoutMs: 25_000 };
    await expect(connectTransferPeer(options)).rejects.toThrow('test relay');
    expect(connect).toHaveBeenLastCalledWith(expect.objectContaining({ timeoutMs: 4000 })); expect(openRelay).toHaveBeenCalledTimes(1);
    signaling.lanRelayAvailable = false; openRelay.mockResolvedValue(transport);
    await expect(connectTransferPeer({ ...options, preferLocalTcp: true })).rejects.toThrow('UDP blocked');
    expect(connect).toHaveBeenLastCalledWith(expect.objectContaining({ timeoutMs: 25_000 })); expect(openRelay).toHaveBeenCalledTimes(1);
  });

  it.each([{ DISCOVERY_MODE: 'paired' }, { PUBLIC_WS_URL: 'wss://signal.example.com/ws' }])('does not advertise or open a relay on a cloud configuration %j', async (env) => {
    const value = await client(await start(env), 'Cloud');
    expect(value.lanRelayAvailable).toBe(false);
    await expect(value.openRelay(randomUUID(), randomUUID())).rejects.toThrow('only on a local LAN host');
  });
});
