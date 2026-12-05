import { describe, expect, it, vi } from 'vitest';
import { decodeFrame, FrameType } from '../src/framing.js';
import type { ResumeJournal, TransferRecord } from '../src/types.js';
import { TransferEngine } from '../src/engine.js';
import { buildManifest } from '../src/manifest.js';
import { createSha256 } from '../src/hash.js';
import type { CommitReceipt, ReadableSource, TransferChannel, TransferTransport, WritableDestination, WritableSink } from '../src/types.js';

const MiB = 1024 * 1024;
const capabilities = { streamToDisk: true, commitReceipt: true, preserveDirectories: true, resume: false, durableCheckpoint: false } as const;

class LinkChannel extends EventTarget implements TransferChannel {
  readyState: TransferChannel['readyState'] = 'open';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  peer?: LinkChannel;
  maxSentFrame = 0;
  corruptNextPayload = false;
  send(data: ArrayBuffer): void {
    if (this.readyState !== 'open' || !this.peer || this.peer.readyState !== 'open') throw new Error('channel closed');
    this.maxSentFrame = Math.max(this.maxSentFrame, data.byteLength);
    const copy = data.slice(0);
    if (this.corruptNextPayload && copy.byteLength > 48) {
      const frameBytes = new Uint8Array(copy);
      frameBytes[48] = frameBytes[48]! ^ 1;
      this.corruptNextPayload = false;
    }
    queueMicrotask(() => this.peer?.dispatchEvent(Object.assign(new Event('message'), { data: copy })));
  }
  close(): void { this.readyState = 'closed'; this.dispatchEvent(new Event('close')); }
}

function pairedTransports(maxMessageSize = 256 * 1024): [TransferTransport, TransferTransport] {
  const aControl = new LinkChannel(); const bControl = new LinkChannel();
  const aData = new LinkChannel(); const bData = new LinkChannel();
  aControl.peer = bControl; bControl.peer = aControl; aData.peer = bData; bData.peer = aData;
  const make = (control: LinkChannel, data: LinkChannel): TransferTransport => ({
    control, data, getMaxMessageSize: () => maxMessageSize,
    close() { control.close(); data.close(); },
  });
  return [make(aControl, aData), make(bControl, bData)];
}

function syntheticSource(size: bigint): { source: ReadableSource; maxConcurrent: () => number; readCalls: () => number } {
  let current = 0; let maximum = 0; let calls = 0;
  const source: ReadableSource = {
    id: 'synthetic-source', size,
    async read(offset, maxBytes, signal) {
      if (signal?.aborted) throw signal.reason;
      calls++;
      current++; maximum = Math.max(maximum, current);
      try {
        const length = Number(size - offset > BigInt(maxBytes) ? BigInt(maxBytes) : size - offset);
        const bytes = new Uint8Array(length);
        for (let i = 0; i < length; i++) bytes[i] = Number((offset + BigInt(i)) % 251n);
        await Promise.resolve();
        return bytes;
      } finally { current--; }
    },
    async close() {},
  };
  return { source, maxConcurrent: () => maximum, readCalls: () => calls };
}

function expectedHash(size: bigint): string {
  const hash = createSha256();
  try {
    const step = 64 * 1024;
    for (let offset = 0n; offset < size; offset += BigInt(step)) {
      const length = Number(size - offset > BigInt(step) ? BigInt(step) : size - offset);
      const bytes = new Uint8Array(length);
      for (let i = 0; i < length; i++) bytes[i] = Number((offset + BigInt(i)) % 251n);
      hash.update(bytes);
    }
    return hash.digestHex();
  } finally { hash.destroy(); }
}

function memoryDestination(expectedSize: bigint, expectedDigest: string, writeDelay = 0): WritableDestination & { written: bigint; commitCount: number; maxWrite: number; openCount: number; abortCount: number } {
  const state = { written: 0n, commitCount: 0, maxWrite: 0, openCount: 0, abortCount: 0 };
  const destination: WritableDestination = {
    capabilities,
    async createDirectory() {},
    async openFile(entry) {
      state.openCount++;
      expect(BigInt(entry.size)).toBe(expectedSize);
      const hash = createSha256();
      let offset = 0n;
      const sink: WritableSink = {
        id: 'synthetic-sink',
        async write(at, bytes) {
          expect(at).toBe(offset);
          if (writeDelay) await new Promise((resolve) => setTimeout(resolve, writeDelay));
          hash.update(bytes);
          offset += BigInt(bytes.byteLength);
          state.written = offset;
          state.maxWrite = Math.max(state.maxWrite, bytes.byteLength);
        },
        async commit(expected) {
          const actual = hash.digestHex();
          expect(actual).toBe(expected.sha256);
          expect(actual).toBe(expectedDigest);
          expect(expected.size).toBe(expectedSize);
          state.commitCount++;
          return { path: entry.path, size: expected.size, sha256: actual } satisfies CommitReceipt;
        },
        async abort() { state.abortCount++; hash.destroy(); },
      };
      return sink;
    },
  };
  return Object.defineProperties(destination, {
    written: { get: () => state.written },
    commitCount: { get: () => state.commitCount },
    maxWrite: { get: () => state.maxWrite },
    openCount: { get: () => state.openCount },
    abortCount: { get: () => state.abortCount },
  }) as WritableDestination & typeof state;
}

function makeManifest(size: bigint) {
  return buildManifest([{ kind: 'file', fileIndex: 0, path: 'large.bin', size: size.toString(), mime: 'application/octet-stream' }]);
}

describe('TransferEngine integration', () => {
  it('completes strict handshake, consent, file commit and transfer barrier before resolving send', async () => {
    const size = 311_007n;
    const digest = expectedHash(size);
    const manifest = makeManifest(size);
    const [senderTransport, receiverTransport] = pairedTransports(300 * 1024);
    const destination = memoryDestination(size, digest, 1);
    const sender = new TransferEngine({ transport: senderTransport, peerIdentity: 'peer-b' });
    const receiver = new TransferEngine({ transport: receiverTransport, peerIdentity: 'peer-a', destination, onIncoming: () => true });
    const events: string[] = [];
    const unsubscribe = receiver.subscribe((event) => events.push(event.type));
    try {
      const result = await sender.send(manifest, new Map([[0, syntheticSource(size).source]]));
      expect(result.manifestHash).toBe(manifest.hash);
      expect(result.receipts).toHaveLength(1);
      expect(destination.commitCount).toBe(1);
      expect(destination.written).toBe(size);
      expect(events).toContain('result');
      expect(sender.state).toBe('complete');
      expect(receiver.state).toBe('complete');
    } finally {
      unsubscribe();
      await Promise.all([sender.close(), receiver.close()]);
    }
  }, 20_000);

  it('retries a corrupted attempt once from offset zero and commits only the verified retry', async () => {
    const size = 80_000n;
    const digest = expectedHash(size);
    const [senderTransport, receiverTransport] = pairedTransports();
    (senderTransport.data as LinkChannel).corruptNextPayload = true;
    const destination = memoryDestination(size, digest);
    const sender = new TransferEngine({ transport: senderTransport });
    const receiver = new TransferEngine({ transport: receiverTransport, destination, onIncoming: () => true });
    try {
      const result = await sender.send(makeManifest(size), new Map([[0, syntheticSource(size).source]]));
      expect(result.receipts[0]?.sha256).toBe(digest);
      expect(destination.openCount).toBe(2);
      expect(destination.abortCount).toBe(1);
      expect(destination.commitCount).toBe(1);
    } finally {
      await Promise.all([sender.close(), receiver.close()]);
    }
  }, 20_000);

  it('cancels while consent is pending and cleans up without opening a destination file', async () => {
    const size = 2_048n;
    const [senderTransport, receiverTransport] = pairedTransports();
    let releaseConsent!: (accepted: boolean) => void;
    const destination = memoryDestination(size, expectedHash(size));
    const receiver = new TransferEngine({ transport: receiverTransport, destination, onIncoming: () => new Promise((resolve) => { releaseConsent = resolve; }) });
    const sender = new TransferEngine({ transport: senderTransport });
    try {
      const pending = sender.send(makeManifest(size), new Map([[0, syntheticSource(size).source]]));
      await viWaitFor(() => releaseConsent !== undefined);
      await sender.cancel();
      releaseConsent(false);
      await expect(pending).rejects.toThrow();
      expect(destination.openCount).toBe(0);
      expect(sender.state).toBe('cancelled');
    } finally {
      await Promise.all([sender.close(), receiver.close()]);
    }
  }, 20_000);

  it('streams a synthetic file larger than 100 MiB with bounded reads, frames and writes', async () => {
    const size = 100n * BigInt(MiB) + 37n;
    const digest = expectedHash(size);
    const manifest = makeManifest(size);
    const [senderTransport, receiverTransport] = pairedTransports(900_000);
    const sourceInfo = syntheticSource(size);
    const destination = memoryDestination(size, digest, 0);
    const sender = new TransferEngine({ transport: senderTransport });
    const receiver = new TransferEngine({ transport: receiverTransport, destination, onIncoming: () => true });
    try {
      const result = await sender.send(manifest, new Map([[0, sourceInfo.source]]));
      expect(result.receipts[0]?.sha256).toBe(digest);
      expect(destination.written).toBe(size);
      expect(destination.maxWrite).toBeLessThanOrEqual(256 * 1024);
      expect(sourceInfo.maxConcurrent()).toBeLessThanOrEqual(2);
      expect(sourceInfo.readCalls()).toBeLessThan(2_000);
      expect((senderTransport.data as LinkChannel).maxSentFrame).toBeLessThanOrEqual(256 * 1024 + 48);
      expect((receiverTransport.data as LinkChannel).maxSentFrame).toBe(0);
    } finally {
      await Promise.all([sender.close(), receiver.close()]);
    }
  }, 120_000);

  it('rejects a second outgoing transfer while one is pending and exposes incoming results by subscription', async () => {
    const size = 1_024n;
    const digest = expectedHash(size);
    const manifest = makeManifest(size);
    const [senderTransport, receiverTransport] = pairedTransports();
    let releaseConsent!: (accepted: boolean) => void;
    const receiver = new TransferEngine({ transport: receiverTransport, destination: memoryDestination(size, digest), onIncoming: () => new Promise((resolve) => { releaseConsent = resolve; }) });
    const sender = new TransferEngine({ transport: senderTransport });
    const received: string[] = [];
    const unsubscribe = receiver.subscribe((event) => received.push(event.type));
    try {
      const pending = sender.send(manifest, new Map([[0, syntheticSource(size).source]]));
      await viWaitFor(() => releaseConsent !== undefined);
      await expect(sender.send(manifest, new Map([[0, syntheticSource(size).source]]))).rejects.toThrow();
      releaseConsent(true);
      await expect(pending).resolves.toMatchObject({ manifestHash: manifest.hash });
      expect(received).toContain('incoming');
      expect(received).toContain('result');
    } finally {
      unsubscribe();
      await Promise.all([sender.close(), receiver.close()]);
    }
  }, 20_000);
  it.each([
    ['selective consent transmits original indices 0 and 2 only', { acceptedFileIndices: [0, 2] }, [0, 2], 60n],
    ['legacy boolean consent still accepts every manifest file', true, [0, 1, 2], 90n],
  ] as const)('%s', async (_label, consent, selectedIndices, selectedBytes) => {
    const files = [
      { kind: 'file' as const, fileIndex: 0, path: 'a-zero.bin', size: '20', mime: '' },
      { kind: 'file' as const, fileIndex: 1, path: 'b-one.bin', size: '30', mime: '' },
      { kind: 'file' as const, fileIndex: 2, path: 'c-two.bin', size: '40', mime: '' },
    ];
    const manifest = buildManifest(files);
    const sources = new Map<number, ReadableSource>();
    const reads = new Map<number, number>();
    for (const file of files) {
      const data = Uint8Array.from({ length: Number(file.size) }, (_, index) => (index + file.fileIndex * 7) % 251);
      let offset = 0;
      sources.set(file.fileIndex, { id: `source-${file.fileIndex}`, size: BigInt(file.size), async read(at, max) { reads.set(file.fileIndex, (reads.get(file.fileIndex) ?? 0) + 1); offset = Number(at); const bytes = data.slice(offset, offset + max); offset += bytes.length; return bytes; }, async close() {} });
    }
    const opened: string[] = [];
    const destination: WritableDestination = {
      capabilities, async createDirectory() {},
      async openFile(entry) {
        opened.push(entry.path);
        let written = 0n;
        const hash = createSha256();
        return {
          id: `sink-${entry.fileIndex}`,
          async write(at, bytes) { expect(at).toBe(written); hash.update(bytes); written += BigInt(bytes.byteLength); },
          async commit(expected) { expect(written).toBe(expected.size); const digest = hash.digestHex(); expect(digest).toBe(expected.sha256); return { path: entry.path, size: expected.size, sha256: digest }; },
          async abort() { hash.destroy(); },
        };
      },
    };
    const [senderTransport, receiverTransport] = pairedTransports();
    const sentIndices: number[] = [];
    const originalSend = senderTransport.data.send.bind(senderTransport.data);
    senderTransport.data.send = (buffer) => { const frame = decodeFrame(new Uint8Array(buffer), 'data'); if (frame.type === FrameType.CHUNK) sentIndices.push(frame.fileIndex); originalSend(buffer); };
    const progress: Array<{ bytesTransferred: bigint; totalBytes: bigint; totalFiles: number }> = [];
    const sender = new TransferEngine({ transport: senderTransport, onProgress(snapshot) { progress.push(snapshot); } });
    const receiver = new TransferEngine({ transport: receiverTransport, destination, onIncoming: () => consent as never });
    try {
      const result = await sender.send(manifest, sources);
      expect(result.receipts.map((receipt) => receipt.path)).toEqual(selectedIndices.map((index) => files[index]!.path));
      expect(sentIndices.length).toBeGreaterThan(0);
      expect(new Set(sentIndices)).toEqual(new Set(selectedIndices));
      expect(opened).toEqual(selectedIndices.map((index) => files[index]!.path));
      expect(reads.has(1)).toBe((selectedIndices as readonly number[]).includes(1));
      expect(progress.at(-1)).toMatchObject({ bytesTransferred: selectedBytes, totalBytes: selectedBytes, totalFiles: selectedIndices.length });
    } finally { await Promise.all([sender.close(), receiver.close()]); }
  });

  it('accepts a pending incoming offer through the explicit API', async () => {
    const manifest = buildManifest([
      { kind: 'file', fileIndex: 0, path: 'a-selected.bin', size: '1', mime: '' },
      { kind: 'file', fileIndex: 1, path: 'b-skipped.bin', size: '1', mime: '' },
    ]);
    const [senderTransport, receiverTransport] = pairedTransports();
    const receiver = new TransferEngine({ transport: receiverTransport, destination: memoryDestination(1n, expectedHash(1n)) });
    const sender = new TransferEngine({ transport: senderTransport });
    let consentResult: Promise<void> | undefined;
    receiver.subscribe((event) => {
      if (event.type === 'incoming') consentResult = receiver.acceptIncomingOffer(event.offer.transferId, [0]);
    });
    try {
      const result = await sender.send(manifest, new Map([[0, syntheticSource(1n).source], [1, syntheticSource(1n).source]]));
      await consentResult;
      expect(result.receipts.map((receipt) => receipt.path)).toEqual(['a-selected.bin']);
    } finally { await Promise.all([sender.close(), receiver.close()]); }
  });

  it('declines a consent selection containing an index outside the manifest', async () => {
    const manifest = buildManifest([
      { kind: 'file', fileIndex: 0, path: 'a-zero.bin', size: '1', mime: '' },
      { kind: 'file', fileIndex: 1, path: 'c-two.bin', size: '1', mime: '' },
    ]);
    const [senderTransport, receiverTransport] = pairedTransports();
    const destination = memoryDestination(1n, expectedHash(1n));
    const sender = new TransferEngine({ transport: senderTransport, timeoutMs: 1_000 });
    const receiver = new TransferEngine({ transport: receiverTransport, destination, onIncoming: () => ({ acceptedFileIndices: [2] }) as never, consentTimeoutMs: 1_000 });
    try {
      await expect(sender.send(manifest, new Map([[0, syntheticSource(1n).source], [1, syntheticSource(1n).source]]))).rejects.toThrow();
      expect(destination.openCount).toBe(0);
      await vi.waitFor(() => expect(receiver.state).toBe('declined'));
    } finally { await Promise.all([sender.close(), receiver.close()]); }
  });
});

async function viWaitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for test condition');
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}


describe('durable exact-offset recovery', () => {
  function journal(onSave?: (record: TransferRecord) => void): ResumeJournal & { records: Map<string, TransferRecord> } {
    const records = new Map<string, TransferRecord>();
    return { records, async load(id) { return structuredClone(records.get(id)); }, async save(record) { records.set(record.transferId, structuredClone(record)); onSave?.(record); }, async remove(id) { records.delete(id); } };
  }
  function durable(size: number) {
    const bytes = new Uint8Array(size); let length = 0; let deleted = false; let preserved = false;
    const destination: WritableDestination = {
      capabilities: { ...capabilities, resume: true, durableCheckpoint: true },
      async createDirectory() {},
      async openFile() {
        return { id: 'durable-file', async write(offset, chunk) { expect(Number(offset)).toBe(length); bytes.set(chunk, length); length += chunk.length; },
          async read(offset, count) { return bytes.slice(Number(offset), Number(offset) + count); },
          async truncate(offset) { length = Number(offset); }, async checkpoint() { return BigInt(length); },
          async commit(expected) { const hash = createSha256(); hash.update(bytes.subarray(0, length)); expect(hash.digestHex()).toBe(expected.sha256); hash.destroy(); return { path: 'file.bin', ...expected }; },
          async abort({ preserveCheckpoint }) { preserved = preserveCheckpoint; if (!preserveCheckpoint) { length = 0; deleted = true; } },
        };
      },
    };
    return { destination, bytes, length: () => length, deleted: () => deleted, preserved: () => preserved };
  }

  it('retains a dropped prefix, seeks to its exact offset, and sends only remaining bytes with full integrity', async () => {
    const size = 2 * 1024 * 1024;
    const source = syntheticSource(BigInt(size)).source;
    const close = vi.spyOn(source, 'close');
    const manifest = buildManifest([{ kind: 'file', fileIndex: 0, path: 'file.bin', size: String(size), mime: '' }]);
    const storage = durable(size);
    const [firstSend, firstReceive] = pairedTransports();
    let dropped = false;
    const senderJournal = journal();
    const receiverJournal = journal((record) => {
      if (!dropped && record.files.some((file) => file.status === 'partial' && file.offset > 0n)) {
        dropped = true; firstSend.close(); firstReceive.close();
      }
    });
    const sender = new TransferEngine({ transport: firstSend, journal: senderJournal, peerIdentity: 'receiver', timeoutMs: 1000 });
    const receiver = new TransferEngine({ transport: firstReceive, journal: receiverJournal, peerIdentity: 'sender', destination: storage.destination, onIncoming: () => true, timeoutMs: 1000 });
    const id = '2d84d19d-e217-4b28-bcc5-b87e28179390';
    await expect(sender.send(manifest, new Map([[0, source]]), { transferId: id })).rejects.toThrow();
    await vi.waitFor(() => expect(storage.preserved()).toBe(true));
    expect(storage.deleted()).toBe(false);
    expect(close).not.toHaveBeenCalled();
    const checkpoint = await receiverJournal.load(id);
    const offset = checkpoint?.files[0]?.offset ?? 0n;
    expect(offset).toBeGreaterThan(0n); expect(offset).toBeLessThan(BigInt(size));
    expect(offset).toBe(BigInt(storage.length()));
    await sender.close(); await receiver.close();
    const [nextSend, nextReceive] = pairedTransports(24 * 1024 + 48);
    const offsets: bigint[] = []; let payloadBytes = 0;
    const originalSend = nextSend.data.send.bind(nextSend.data);
    nextSend.data.send = (buffer) => { const frame = decodeFrame(new Uint8Array(buffer), 'data'); if (frame.type === FrameType.CHUNK) { offsets.push(frame.offset); payloadBytes += frame.payload.length; } originalSend(buffer); };
    const resumedSender = new TransferEngine({ transport: nextSend, journal: senderJournal, peerIdentity: 'receiver', timeoutMs: 1000 });
    const resumedReceiver = new TransferEngine({ transport: nextReceive, journal: receiverJournal, peerIdentity: 'sender', destination: storage.destination, onIncoming: (offer) => offer.resume, timeoutMs: 1000 });
    const result = await resumedSender.send(manifest, new Map([[0, source]]), { transferId: id, resume: true });
    expect(offsets[0]).toBe(offset);
    expect(payloadBytes).toBe(size - Number(offset));
    expect(result.receipts[0]?.sha256).toBe(expectedHash(BigInt(size)));
    await resumedSender.close(); await resumedReceiver.close();
  });

  it('explicit cancel deletes staging and removes the checkpoint immediately', async () => {
    const size = 512 * 1024; const storage = durable(size);
    const [a, b] = pairedTransports(); const saved = journal();
    let cancellation: Promise<void> | undefined;
    const receiverJournal = journal((record) => { if (!cancellation && record.files.some((file) => file.offset > 0n)) cancellation = Promise.resolve().then(() => receiver.cancel()); });
    const sender = new TransferEngine({ transport: a, journal: saved, timeoutMs: 1000 });
    const receiver = new TransferEngine({ transport: b, journal: receiverJournal, destination: storage.destination, onIncoming: () => true, timeoutMs: 1000 });
    const manifest = buildManifest([{ kind: 'file', fileIndex: 0, path: 'file.bin', size: String(size), mime: '' }]);
    await expect(sender.send(manifest, new Map([[0, syntheticSource(BigInt(size)).source]]))).rejects.toThrow();
    await cancellation;
    expect(storage.deleted()).toBe(true); expect(receiverJournal.records.size).toBe(0);
    await sender.close(); await receiver.close();
  });
});
