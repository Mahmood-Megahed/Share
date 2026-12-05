import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignalingClient, MemoryTrustedPeerStore, type SocketLike } from '@lantern/client-sdk';
import { connectTransferPeer, createSourceTree } from '@lantern/transfer-core';
import { NodeDestination } from '@lantern/transfer-core/node';
import { createSignalingServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { sdp } from './helpers.js';

type Peer = Awaited<ReturnType<typeof connectTransferPeer>>;
const clients: SignalingClient[] = [];
const peers: Peer[] = [];
const servers: ReturnType<typeof createSignalingServer>[] = [];
const directories: string[] = [];
const lanAddress = Object.values(networkInterfaces()).flat().find((address) => address?.family === 'IPv4' && !address.internal && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/u.test(address.address))?.address ?? '127.0.0.1';

afterEach(async () => {
  await Promise.all(peers.splice(0).map((peer) => peer.close()));
  for (const client of clients.splice(0)) client.stop();
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function register(endpoint: string, name: string) {
  const client = new SignalingClient({ endpoint, device: { name, type: 'desktop', os: 'Test' }, store: new MemoryTrustedPeerStore(), socketFactory: (url) => new WebSocket(url, { origin: url.replace(/^ws/u, 'http').replace(/\/ws$/u, '') }) as unknown as SocketLike });
  clients.push(client);
  const online = new Promise<void>((resolve) => {
    const off = client.onStatus((status) => { if (status === 'online') { off(); resolve(); } });
  });
  await client.start(); await online;
  return client;
}

class WaitingRtc extends EventTarget {
  connectionState = 'new';
  private channels = 0;
  createDataChannel() {
    return Object.assign(new EventTarget(), { label: this.channels++ === 0 ? 'lantern.control.v1' : 'lantern.data.v1', protocol: 'lantern-v1', ordered: true, readyState: 'connecting', close() {} });
  }
  async createOffer() { return { type: 'offer', sdp: sdp() }; }
  async createAnswer() { return { type: 'answer', sdp: sdp('active') }; }
  async setLocalDescription() {}
  async setRemoteDescription() {}
  close() { this.connectionState = 'closed'; }
}

async function transfer(mode: 'synchronous' | 'timeout' | 'hung-offer' | 'preferred') {
  const server = createSignalingServer(loadConfig({ NODE_ENV: 'test', HOST: '0.0.0.0', PORT: '0', LOG_LEVEL: 'silent', DISABLE_MDNS: 'true' }));
  servers.push(server);
  const listening = await server.listen();
  const port = new URL(listening.url).port;
  const sender = await register(`ws://localhost:${port}/ws`, 'Brave localhost');
  const receiver = await register(`ws://${lanAddress}:${port}/ws`, 'LAN receiver');
  expect(sender.lanRelayAvailable).toBe(true); expect(receiver.lanRelayAvailable).toBe(true);
  const senderId = sender.currentDevice?.id, receiverId = receiver.currentDevice?.id;
  if (!senderId || !receiverId) throw new Error('Missing peer identities');
  await vi.waitFor(() => expect(sender.currentDevices.some((peer) => peer.id === receiverId)).toBe(true));
  const parent = await mkdtemp(join(tmpdir(), 'lan-tcp-102-')); directories.push(parent);
  const destination = await NodeDestination.create(parent, 'received');
  let consents = 0;
  let receiverStarts = 0;
  const receiving = new Promise<Peer>((resolve, reject) => {
    const off = receiver.subscribe((message) => {
      if (message.type !== 'signal.offer' && message.type !== 'relay.open') return;
      off(); receiverStarts++;
      void connectTransferPeer({ signaling: receiver, peerId: senderId, sessionId: message.sessionId, initiator: false,
        ...(message.type === 'signal.offer' ? { offer: message } : { preferLocalTcp: true }),
        createPeerConnection: () => new WaitingRtc() as unknown as ReturnType<NonNullable<Parameters<typeof connectTransferPeer>[0]['createPeerConnection']>>,
        engine: { destination, onIncoming: () => { consents++; return true; } },
      }).then((peer) => { peers.push(peer); resolve(peer); }, reject);
    });
  });
  const factory = vi.fn(() => {
    if (mode === 'synchronous' || mode === 'preferred') throw new Error('WebRTC constructor blocked by browser');
    const pc = new WaitingRtc();
    if (mode === 'hung-offer') pc.createOffer = () => new Promise(() => {});
    return pc as unknown as ReturnType<NonNullable<Parameters<typeof connectTransferPeer>[0]['createPeerConnection']>>;
  });
  const errors: string[] = [];
  const before = performance.now();
  const sending = await connectTransferPeer({ signaling: sender, peerId: receiverId, sessionId: randomUUID(), initiator: true, createPeerConnection: factory,
    preferLocalTcp: mode === 'preferred', onTransportError: (reason) => errors.push(reason) });
  peers.push(sending);
  const elapsed = performance.now() - before;
  const incoming = await receiving;
  expect(sending.transportKind).toBe('lan-tcp'); expect(incoming.transportKind).toBe('lan-tcp');
  expect(receiverStarts).toBe(1);
  if (mode === 'preferred') { expect(factory).not.toHaveBeenCalled(); expect(errors).toEqual([]); expect(elapsed).toBeLessThan(1000); }
  else expect(errors.join(' ')).toMatch(mode === 'synchronous' ? /constructor blocked/u : /Timed out/u);
  if (mode === 'timeout' || mode === 'hung-offer') { expect(elapsed).toBeGreaterThanOrEqual(3900); expect(elapsed).toBeLessThan(6000); }
  const bytes = Uint8Array.from({ length: 310_000 }, (_, index) => index % 251);
  const tree = createSourceTree([{ kind: 'file', path: 'payload.bin', source: { id: 'memory', size: BigInt(bytes.length), async read(offset, size) { return bytes.slice(Number(offset), Number(offset) + size); }, async close() {} } }]);
  const result = await sending.engine.sendTree(tree);
  expect(await readFile(join(destination.rootPath, 'payload.bin'))).toEqual(Buffer.from(bytes));
  expect(result.receipts[0]?.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
  expect(consents).toBe(1);
  expect(sender.connectionStatus).toBe('online'); expect(receiver.connectionStatus).toBe('online');
}

describe('localhost to LAN TCP session integration', () => {
  it.each(['synchronous', 'timeout', 'hung-offer', 'preferred'] as const)('transfers with %s WebRTC setup over real WebSockets', transfer, 15_000);
});
