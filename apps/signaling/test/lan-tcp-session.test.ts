import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SignalingClient, MemoryTrustedPeerStore, type SocketLike } from '@lantern/client-sdk';
import { connectTransferPeer, createSourceTree, decodeFrame, FrameType, type IncomingTransfer, type TransferEngineOptions, type WritableDestination, type ResumeJournal, type TransferRecord } from '@lantern/transfer-core';
import { NodeDestination } from '@lantern/transfer-core/node';
import { createSignalingServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { sdp } from './helpers.js';

type Peer = Awaited<ReturnType<typeof connectTransferPeer>>;
type AndroidStorageAdapterModule = {
  AndroidStorageAdapter: new (plugin: object) => {
    destination: WritableDestination;
    prepare(offer: IncomingTransfer, automatic?: boolean, acceptedFileIndices?: readonly number[]): Promise<void>;
  };
};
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

async function transfer(mode: 'synchronous' | 'timeout' | 'hung-offer' | 'preferred' | 'diagnostic') {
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
    if (mode === 'synchronous' || mode === 'preferred' || mode === 'diagnostic') throw new Error('WebRTC constructor blocked by browser');
    const pc = new WaitingRtc();
    if (mode === 'hung-offer') pc.createOffer = () => new Promise(() => {});
    return pc as unknown as ReturnType<NonNullable<Parameters<typeof connectTransferPeer>[0]['createPeerConnection']>>;
  });
  const errors: string[] = [];
  const before = performance.now();
  const sending = await connectTransferPeer({ signaling: sender, peerId: receiverId, sessionId: randomUUID(), initiator: true, createPeerConnection: factory,
    preferLocalTcp: mode === 'preferred', onTransportError: (reason) => { errors.push(reason); if (mode === 'diagnostic') throw new Error('Diagnostic consumer failed'); } });
  peers.push(sending);
  const elapsed = performance.now() - before;
  const incoming = await receiving;
  expect(sending.transportKind).toBe('lan-tcp'); expect(incoming.transportKind).toBe('lan-tcp');
  expect(receiverStarts).toBe(1);
  if (mode === 'preferred') { expect(factory).not.toHaveBeenCalled(); expect(errors).toEqual([]); expect(elapsed).toBeLessThan(1000); }
  else expect(errors.join(' ')).toMatch(mode === 'synchronous' || mode === 'diagnostic' ? /constructor blocked/u : /Timed out/u);
  if (mode === 'timeout' || mode === 'hung-offer') { expect(elapsed).toBeGreaterThanOrEqual(3900); expect(elapsed).toBeLessThan(6000); }
  const bytes = Uint8Array.from({ length: 310_000 }, (_, index) => index % 251);
  const tree = createSourceTree([{ kind: 'file', path: 'payload.bin', source: { id: 'memory', size: BigInt(bytes.length), async read(offset, size) { return bytes.slice(Number(offset), Number(offset) + size); }, async close() {} } }]);
  const result = await sending.engine.sendTree(tree);
  expect(await readFile(join(destination.rootPath, 'payload.bin'))).toEqual(Buffer.from(bytes));
  expect(result.receipts[0]?.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
  expect(consents).toBe(1);
  expect(sender.connectionStatus).toBe('online'); expect(receiver.connectionStatus).toBe('online');
}

const KiB = 1024;
function journal(onSave?: (record: TransferRecord) => void): ResumeJournal {
  const records = new Map<string, TransferRecord>();
  return {
    async load(id) { return structuredClone(records.get(id)); },
    async save(record) { records.set(record.transferId, structuredClone(record)); onSave?.(record); },
    async remove(id) { records.delete(id); },
  };
}
function sourceTree(bytes: Uint8Array, onRead?: (end: number) => void) {
  return createSourceTree([{ kind: 'file', path: 'payload.bin', source: {
    id: 'slow-memory', size: BigInt(bytes.length),
    async read(offset, size) { const end = Math.min(Number(offset) + size, bytes.length); onRead?.(end); return bytes.slice(Number(offset), end); },
    async close() {},
  } }]);
}

async function tcpFixture(destination: WritableDestination, senderOptions: Partial<TransferEngineOptions> = {}, receiverOptions: Partial<TransferEngineOptions> = {}) {
  const server = createSignalingServer(loadConfig({ NODE_ENV: 'test', HOST: '0.0.0.0', PORT: '0', LOG_LEVEL: 'silent', DISABLE_MDNS: 'true' }));
  servers.push(server);
  const port = new URL((await server.listen()).url).port;
  const sender = await register(`ws://localhost:${port}/ws`, 'TCP sender');
  const receiver = await register(`ws://${lanAddress}:${port}/ws`, 'Slow TCP receiver');
  const senderId = sender.currentDevice?.id, receiverId = receiver.currentDevice?.id;
  if (!senderId || !receiverId) throw new Error('Missing registered peer identities');
  await vi.waitFor(() => expect(sender.currentDevices.some((peer) => peer.id === receiverId)).toBe(true));
  const diagnostics: string[] = [];
  for (const [name, client] of [['sender', sender], ['receiver', receiver]] as const) client.subscribe((message) => {
    if (message.type === 'error') diagnostics.push(`${name}: ${message.code}: ${message.message}`);
  });
  const connect = async () => {
    const receiving = new Promise<Peer>((resolve, reject) => {
      const off = receiver.subscribe((message) => {
        if (message.type !== 'relay.open') return;
        off();
        void connectTransferPeer({ signaling: receiver, peerId: senderId, sessionId: message.sessionId, initiator: false, preferLocalTcp: true,
          engine: { destination, onIncoming: () => true, timeoutMs: 1500, ...receiverOptions },
        }).then((peer) => { peers.push(peer); resolve(peer); }, reject);
      });
    });
    const sending = await connectTransferPeer({ signaling: sender, peerId: receiverId, sessionId: randomUUID(), initiator: true, preferLocalTcp: true,
      engine: { timeoutMs: 1500, ...senderOptions } }).catch((error: unknown) => { throw new Error(`TCP setup failed: ${diagnostics.join('; ')}`, { cause: error }); });
    peers.push(sending);
    return { sending, incoming: await receiving };
  };
  return { connect, sender, receiver };
}

function slowDestination(destination: NodeDestination) {
  let written = 0, maxPending = 0, flushes = 0, pendingBytes = 0, queuedBytes = 0;
  const opens: bigint[] = [];
  const value: WritableDestination = {
    capabilities: destination.capabilities,
    createDirectory: destination.createDirectory.bind(destination),
    verifyCommitted: destination.verifyCommitted.bind(destination),
    async openFile(entry, context, signal) {
      opens.push(context.startOffset);
      written = Number(context.startOffset);
      const sink = await destination.openFile(entry, context, signal);
      const read = sink.read?.bind(sink), truncate = sink.truncate?.bind(sink), checkpoint = sink.checkpoint?.bind(sink);
      if (!read || !truncate || !checkpoint) throw new Error('Node destination must support durable resume');
      let pending: Array<{ offset: bigint; bytes: Uint8Array }> = [];
      const flush = async () => {
        const batch = pending; pending = [];
        if (!batch.length) return;
        const batchBytes = batch.reduce((sum, item) => sum + item.bytes.length, 0);
        queuedBytes -= batchBytes;
        await new Promise((resolve) => setTimeout(resolve, 150));
        for (const item of batch) { await sink.write(item.offset, item.bytes); written = Number(item.offset) + item.bytes.length; }
        pendingBytes -= batchBytes;
        flushes++;
      };
      return {
        id: sink.id,
        async write(offset, bytes) { pending.push({ offset, bytes: bytes.slice() }); pendingBytes += bytes.length; queuedBytes += bytes.length; maxPending = Math.max(maxPending, queuedBytes); },
        flush,
        read, truncate,
        async checkpoint() { await flush(); return checkpoint(); },
        async commit(expected, abort) { await flush(); return sink.commit(expected, abort); },
        async abort(options) { if (options.preserveCheckpoint) await flush(); else pending = []; await sink.abort(options); },
      };
    },
  };
  return { destination: value, opens, written: () => written, pendingBytes: () => pendingBytes, maxPending: () => maxPending, flushes: () => flushes };
}

describe('localhost to LAN TCP session integration', () => {
  it.each(['synchronous', 'timeout', 'hung-offer', 'preferred', 'diagnostic'] as const)('transfers with %s WebRTC setup over real WebSockets', transfer, 15_000);

  it('paces a real TCP transfer by 150ms receiver write batches with bounded credit and ACK progress', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'lan-tcp-slow-')); directories.push(parent);
    const disk = await NodeDestination.create(parent, 'received');
    const slow = slowDestination(disk);
    const progress: bigint[] = [];
    const fixture = await tcpFixture(slow.destination, { timeoutMs: 1000, progressIntervalMs: 1, onProgress(snapshot) {
      progress.push(snapshot.bytesTransferred);
      expect(snapshot.bytesTransferred).toBeLessThanOrEqual(BigInt(slow.written() + slow.pendingBytes()));
    } });
    const { sending, incoming } = await fixture.connect();
    const acks: bigint[] = [];
    const sendControl = incoming.connection.transport.control.send.bind(incoming.connection.transport.control);
    incoming.connection.transport.control.send = (buffer) => {
      const frame = decodeFrame(new Uint8Array(buffer), 'control');
      if (frame.type === FrameType.FLOW_ACK) { expect(frame.offset).toBeLessThanOrEqual(BigInt(slow.written() + slow.pendingBytes())); acks.push(frame.offset); }
      sendControl(buffer);
    };
    const bytes = Uint8Array.from({ length: 2 * 1024 * KiB + 137 }, (_, index) => index % 251);
    let maxLead = 0;
    const tree = sourceTree(bytes, (end) => { maxLead = Math.max(maxLead, end - slow.written() - slow.pendingBytes()); });
    const started = performance.now();
    const result = await sending.engine.sendTree(tree);
    expect(performance.now() - started).toBeGreaterThan(500); // Multiple delayed receiver flush batches overall.
    expect(maxLead).toBeLessThanOrEqual(256 * KiB);
    expect(slow.maxPending()).toBeLessThanOrEqual(512 * KiB + 65_536);
    expect(slow.flushes()).toBeGreaterThanOrEqual(4);
    expect(slow.flushes()).toBeLessThan(16); // Coalesced batches, not one bridge call per CHUNK.
    expect(acks.at(-1)).toBe(BigInt(bytes.length));
    expect(progress.some((offset) => offset > 0n && offset < BigInt(bytes.length))).toBe(true);
    expect(await readFile(join(disk.rootPath, 'payload.bin'))).toEqual(Buffer.from(bytes));
    expect(result.receipts[0]?.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(fixture.sender.connectionStatus).toBe('online'); expect(fixture.receiver.connectionStatus).toBe('online');
  }, 15_000);

  it('pipelines a selected 2.5 MiB Android-adapter transfer through the real LAN relay with bounded 512 KiB writes', async () => {
    const { AndroidStorageAdapter } = await vi.importActual('../../client/src/android-storage.ts') as AndroidStorageAdapterModule;
    const parent = await mkdtemp(join(tmpdir(), 'lan-tcp-android-')); directories.push(parent);
    const stored = new Map<string, { path: string; size: number; bytes: Buffer }>();
    const writeBatches: Array<{ path: string; size: number }> = [];
    let nextHandle = 0;
    const plugin = {
      async getAvailableStorageBytes() { return { bytes: '10000000000' }; },
      async checkpointDestination({ handle }: { handle: string }) { const item = stored.get(handle); return { offset: String(item?.bytes.length ?? 0) }; },
      async readDestination({ handle, offset, length }: { handle: string; offset: string; length: number }) { const item = stored.get(handle); if (!item) throw new Error('missing destination'); return { data: item.bytes.subarray(Number(offset), Number(offset) + length).toString('base64') }; },
      async reopenDestination({ handle, offset }: { handle: string; offset: string }) { const item = stored.get(handle); if (!item || item.bytes.length !== Number(offset)) throw new Error('invalid reopen'); return { handle, path: item.path }; },
      async verifyDestination() { return { verified: true }; },
      async pickFiles() { return { cancelled: true, entries: [] }; }, async pickFolder() { return { cancelled: true, entries: [] }; },
      async readChunk() { throw new Error('not used'); }, async releaseSource() {}, async registerSharedFiles() { return { entries: [] }; },
      async registerDirectory() {},
      async createDestination({ path, size }: { path: string; size: string }) { const handle = `native-${nextHandle++}`; stored.set(handle, { path, size: Number(size), bytes: Buffer.alloc(0) }); return { handle, path }; },
      async writeChunk({ handle, offset, data }: { handle: string; offset: string; data: string }) {
        const item = stored.get(handle); if (!item) throw new Error('missing destination');
        const bytes = Buffer.from(data, 'base64');
        if (item.bytes.length !== Number(offset) || item.bytes.length + bytes.length > item.size) throw new Error('native write offset out of order');
        item.bytes = Buffer.concat([item.bytes, bytes]); totalWrittenBytes += bytes.length; writeBatches.push({ path: item.path, size: bytes.length });
      },
      async commitDestination({ handle, size, sha256 }: { handle: string; size: string; sha256: string }) {
        const item = stored.get(handle); if (!item || item.bytes.length !== Number(size)) throw new Error('native destination size mismatch');
        const actual = createHash('sha256').update(item.bytes).digest('hex');
        if (actual !== sha256) throw new Error('native destination SHA-256 mismatch');
        return { path: item.path, size, sha256: actual, uri: `content://${handle}` };
      },
      async abortDestination({ handle }: { handle: string }) { stored.delete(handle); }, async openFile() {}, async showInDownloads() {},
    };
    const adapter = new AndroidStorageAdapter(plugin);
    const sizes = [2 * 1024 * KiB, 333 * KiB, 512 * KiB + 37];
    const names = ['a-selected.bin', 'b-skipped.bin', 'c-selected.bin'];
    const sourceReads = new Map<number, number>();
    let totalReadBytes = 0, totalWrittenBytes = 0, maxReadLead = 0;
    const tree = createSourceTree(names.map((path, fileIndex) => ({ kind: 'file' as const, path, mime: '', source: {
      id: `android-pipeline-${fileIndex}`, size: BigInt(sizes[fileIndex]!),
      async read(offset, max) {
        sourceReads.set(fileIndex, (sourceReads.get(fileIndex) ?? 0) + max);
        const start = Number(offset), end = Math.min(Number(offset) + max, sizes[fileIndex]!);
        totalReadBytes += end - start;
        maxReadLead = Math.max(maxReadLead, totalReadBytes - totalWrittenBytes);
        return Uint8Array.from({ length: end - start }, (_, index) => ((start + index) * 7 + fileIndex * 13) % 251);
      },
      async close() {},
    } })));
    const progress: Array<{ bytesTransferred: bigint; totalBytes: bigint; totalFiles: number; speedBytesPerSec: number; state: string }> = [];
    const fixture = await tcpFixture(adapter.destination, { receiveWindowBytes: 2 * 1024 * KiB }, {
      receiveWindowBytes: 2 * 1024 * KiB, progressIntervalMs: 1,
      onProgress(snapshot) { progress.push(snapshot); },
      onIncoming: async (offer) => { await adapter.prepare(offer, false, [0, 2]); return { acceptedFileIndices: [0, 2] }; },
    });
    const { sending, incoming } = await fixture.connect();
    const rawChunks = new Map<number, number>();
    const sendData = sending.connection.transport.data.send.bind(sending.connection.transport.data);
    sending.connection.transport.data.send = (buffer) => {
      const frame = decodeFrame(new Uint8Array(buffer), 'data');
      if (frame.type === FrameType.CHUNK) rawChunks.set(frame.fileIndex, (rawChunks.get(frame.fileIndex) ?? 0) + 1);
      sendData(buffer);
    };
    try {
      const result = await sending.engine.sendTree(tree);
      const selectedBytes = BigInt(sizes[0]! + sizes[2]!);
      expect(result.receipts.map((receipt) => receipt.path)).toEqual([names[0], names[2]]);
      expect(sourceReads.has(1)).toBe(false);
      expect(stored.get('native-0')?.bytes).toHaveLength(sizes[0]!);
      expect(stored.get('native-1')?.bytes).toHaveLength(sizes[2]!);
      for (const [fileIndex, handle] of [[0, 'native-0'], [2, 'native-1']] as const) {
        const expected = Buffer.from(Uint8Array.from({ length: sizes[fileIndex]! }, (_, index) => (index * 7 + fileIndex * 13) % 251));
        const batches = writeBatches.filter((batch) => batch.path === names[fileIndex]);
        expect(stored.get(handle)?.bytes).toEqual(expected);
        expect(batches.reduce((total, batch) => total + batch.size, 0)).toBe(sizes[fileIndex]);
        expect(batches.every((batch) => batch.size <= 512 * KiB)).toBe(true);
        expect(batches.length).toBeLessThan(rawChunks.get(fileIndex) ?? 0);
        expect(result.receipts.find((receipt) => receipt.path === names[fileIndex])?.sha256).toBe(createHash('sha256').update(expected).digest('hex'));
      }
      expect(maxReadLead).toBeGreaterThan(256 * KiB);
      expect(maxReadLead).toBeLessThanOrEqual(2 * 1024 * KiB + 512 * KiB);
      expect(progress.at(-1)).toMatchObject({ bytesTransferred: selectedBytes, totalBytes: selectedBytes, totalFiles: 2 });
      const verifying = progress.find((snapshot) => snapshot.state === 'verifying' && snapshot.bytesTransferred === selectedBytes);
      const complete = progress.findLast((snapshot) => snapshot.state === 'complete');
      expect(verifying?.speedBytesPerSec).toBeGreaterThan(0);
      expect(complete?.speedBytesPerSec).toBe(verifying?.speedBytesPerSec);
      expect(sending.transportKind).toBe('lan-tcp'); expect(incoming.transportKind).toBe('lan-tcp');
    } finally { await Promise.all([sending.close(), incoming.close()]); }
  }, 30_000);

  it('resumes a real TCP disconnect from the durable offset and verifies the complete SHA-256', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'lan-tcp-resume-')); directories.push(parent);
    const disk = await NodeDestination.create(parent, 'received');
    const slow = slowDestination(disk);
    const senderJournal = journal();
    let dropped = false;
    const receiverJournal = journal((record) => {
      if (!dropped && record.files.some((file) => file.status === 'partial' && file.offset >= 512n * 1024n)) {
        dropped = true;
        first?.sending.connection.close();
      }
    });
    const fixture = await tcpFixture(slow.destination, { journal: senderJournal }, { journal: receiverJournal });
    const first: { sending: Peer; incoming: Peer } = await fixture.connect();
    const bytes = Uint8Array.from({ length: 2 * 1024 * KiB + 713 }, (_, index) => (index * 7) % 251);
    const transferId = randomUUID();
    const interrupted = new Promise<void>((resolve) => {
      const off = first.incoming.engine.subscribe(() => {
        if (first.incoming.engine.state === 'interrupted') { off(); resolve(); }
      });
    });
    await expect(first.sending.engine.sendTree(sourceTree(bytes), { transferId })).rejects.toThrow();
    await interrupted;
    expect(first.incoming.engine.state).toBe('interrupted');
    const saved = await receiverJournal.load(transferId);
    const offset = saved?.files[0]?.offset ?? 0n;
    expect(offset).toBeGreaterThan(0n); expect(offset).toBeLessThan(BigInt(bytes.length));
    await first.sending.close(); await first.incoming.close();
    const next = await fixture.connect();
    const offsets: bigint[] = []; let payloadBytes = 0;
    const sendData = next.sending.connection.transport.data.send.bind(next.sending.connection.transport.data);
    next.sending.connection.transport.data.send = (buffer) => {
      const frame = decodeFrame(new Uint8Array(buffer), 'data'); offsets.push(frame.offset); payloadBytes += frame.payload.length; sendData(buffer);
    };
    const result = await next.sending.engine.sendTree(sourceTree(bytes), { transferId, resume: true });
    expect(offsets[0]).toBe(offset);
    expect(slow.opens).toEqual([0n, offset]);
    expect(payloadBytes).toBe(bytes.length - Number(offset));
    expect(result.receipts[0]?.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(await readFile(join(disk.rootPath, 'payload.bin'))).toEqual(Buffer.from(bytes));
    expect(fixture.sender.connectionStatus).toBe('online'); expect(fixture.receiver.connectionStatus).toBe('online');
  }, 15_000);
});
