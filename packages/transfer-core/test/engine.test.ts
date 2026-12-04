import { describe, expect, it } from 'vitest';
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
});

async function viWaitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for test condition');
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}
