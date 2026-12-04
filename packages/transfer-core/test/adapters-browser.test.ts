import { describe, expect, it } from 'vitest';
import { WritableStream } from 'node:stream/web';
import type { FileEntry, SinkOpenContext } from '../src/types.js';
import { sha256Hex } from '../src/hash.js';
const bytes = new TextEncoder().encode('hello');
const entry: FileEntry = { kind: 'file', path: 'hello.txt', fileIndex: 0, size: '5', mime: '' };
const context: SinkOpenContext = { transferId: 'transfer-1', attempt: 0, startOffset: 0n, resume: undefined };

describe('browser adapters', () => {
  it('reads bounded Blob slices without invoking whole-blob arrayBuffer', async () => {
    const { BlobSource } = await import('../src/adapters/browser.js');
    class SliceOnlyBlob extends Blob { override arrayBuffer(): Promise<ArrayBuffer> { throw new Error('Whole Blob read'); } }
    const source = new BlobSource(new SliceOnlyBlob([bytes]), 'blob-1');
    expect(await source.read(1n, 2)).toEqual(new Uint8Array([101, 108])); expect(source.size).toBe(5n);
    await expect(source.read(0n, 262145)).rejects.toThrow(); await expect(source.read(0n, 2, AbortSignal.abort())).rejects.toMatchObject({ code: 'CANCELLED' });
    await source.close(); await expect(source.read(0n, 2)).rejects.toThrow();
  });
  it('waits for stream close and explicit publication before issuing a receipt', async () => {
    const { BrowserWritableDestination } = await import('../src/adapters/browser.js'); const output: number[] = []; const events: string[] = [];
    const destination = new BrowserWritableDestination({
      streamToDisk: true,
      async openFile() { return { id: 'browser-1', stream: new WritableStream<Uint8Array>({ write(chunk) { output.push(...chunk); }, close() { events.push('close'); } }),
        async commit(expected) { events.push('publish'); return { path: entry.path, ...expected }; }, async delete() { events.push('delete'); } }; },
    });
    expect(destination.capabilities).toEqual({ streamToDisk: true, commitReceipt: true, preserveDirectories: false, resume: false, durableCheckpoint: false });
    await expect(destination.createDirectory('folder')).rejects.toMatchObject({ code: 'UNSUPPORTED_SINK' });
    const sink = await destination.openFile(entry, context); await sink.write(0n, bytes);
    expect(events).toEqual([]); const receipt = await sink.commit({ size: 5n, sha256: sha256Hex(bytes) });
    expect(receipt.size).toBe(5n); expect(events).toEqual(['close', 'publish']); expect(output).toEqual([104, 101, 108, 108, 111]);
    await sink.abort({ preserveCheckpoint: false }); expect(events).toEqual(['close', 'publish']);
  });
  it('bounds queued bytes and prevents cancellation from deleting an in-flight successful commit', async () => {
    const { BrowserWritableDestination } = await import('../src/adapters/browser.js'); let release!: () => void; let publishing!: () => void;
    const publishingStarted = new Promise<void>((resolve) => { publishing = resolve; }); let deleted = false;
    const destination = new BrowserWritableDestination({ streamToDisk: true, async openFile() { return {
      id: 'browser-race', stream: new WritableStream<Uint8Array>(),
      async commit(expected) { publishing(); await new Promise<void>((resolve) => { release = resolve; }); return { path: entry.path, ...expected }; },
      async delete() { deleted = true; },
    }; } });
    const sink = await destination.openFile(entry, context); await sink.write(0n, bytes);
    const commit = sink.commit({ size: 5n, sha256: sha256Hex(bytes) }); await publishingStarted;
    const aborted = sink.abort({ preserveCheckpoint: false }); release(); await commit; await aborted;
    expect(deleted).toBe(false);
  });
  it('does not publish after a stream close fails, and surfaces failed deletion', async () => {
    const { BrowserWritableDestination } = await import('../src/adapters/browser.js'); let published = false;
    const destination = new BrowserWritableDestination({ streamToDisk: true, async openFile() { return {
      id: 'browser-failure', stream: new WritableStream<Uint8Array>({ close() { throw new Error('disk failure'); } }),
      async commit(expected) { published = true; return { path: entry.path, ...expected }; }, async delete() { throw new Error('cannot delete'); },
    }; } });
    const sink = await destination.openFile(entry, context); await sink.write(0n, bytes);
    await expect(sink.commit({ size: 5n, sha256: sha256Hex(bytes) })).rejects.toThrow('disk failure');
    expect(published).toBe(false); await expect(sink.abort({ preserveCheckpoint: false })).rejects.toMatchObject({ code: 'CLEANUP_FAILED' });
  });
  it('rejects excess queued bytes before retaining a chunk or advancing its offset', async () => {
    const { BrowserWritableDestination } = await import('../src/adapters/browser.js'); let release!: () => void; let written = 0;
    const destination = new BrowserWritableDestination({ streamToDisk: true, async openFile() { return {
      id: 'browser-bounded', stream: new WritableStream<Uint8Array>({ async write(chunk) { if (!written) await new Promise<void>((resolve) => { release = resolve; }); written += chunk.byteLength; } }),
      async commit(expected) { return { path: entry.path, ...expected }; }, async delete() {},
    }; } });
    const sink = await destination.openFile({ ...entry, size: '1048577' }, context); const chunk = new Uint8Array(262144);
    const writes = [0n, 262144n, 524288n, 786432n].map((offset) => sink.write(offset, chunk));
    await expect(sink.write(1048576n, new Uint8Array(1))).rejects.toMatchObject({ code: 'FLOW_CONTROL' });
    await new Promise<void>((resolve) => setImmediate(resolve)); release(); await Promise.all(writes);
    await sink.write(1048576n, new Uint8Array(1)); expect(written).toBe(1048577); await sink.abort({ preserveCheckpoint: false });
  });
  it('does not delete potentially published output when the commit hook fails', async () => {
    const { BrowserWritableDestination } = await import('../src/adapters/browser.js'); let deleted = false;
    const destination = new BrowserWritableDestination({ streamToDisk: true, async openFile() { return {
      id: 'browser-uncertain', stream: new WritableStream<Uint8Array>(), async commit() { throw new Error('publication uncertain'); }, async delete() { deleted = true; },
    }; } });
    const sink = await destination.openFile(entry, context); await sink.write(0n, bytes);
    await expect(sink.commit({ size: 5n, sha256: sha256Hex(bytes) })).rejects.toMatchObject({ code: 'COMMIT_UNCERTAIN' });
    await expect(sink.abort({ preserveCheckpoint: false })).rejects.toMatchObject({ code: 'COMMIT_UNCERTAIN' }); expect(deleted).toBe(false);
  });
  it('deletes a temporary target if cancellation arrives during opening', async () => {
    const { BrowserWritableDestination } = await import('../src/adapters/browser.js'); const controller = new AbortController(); let deleted = false;
    const destination = new BrowserWritableDestination({ streamToDisk: true, async openFile() { controller.abort(); return {
      id: 'browser-opening', stream: new WritableStream<Uint8Array>(), async commit(expected) { return { path: entry.path, ...expected }; }, async delete() { deleted = true; },
    }; } });
    await expect(destination.openFile(entry, context, controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' }); expect(deleted).toBe(true);
  });
  it('deletes mismatched data, rejects resume and enforces bounded queued writes', async () => {
    const { BrowserWritableDestination } = await import('../src/adapters/browser.js'); let deleted = false; let release!: () => void;
    const destination = new BrowserWritableDestination({ streamToDisk: true, async openFile() { return {
      id: 'browser-2', stream: new WritableStream<Uint8Array>({ async write() { await new Promise<void>((resolve) => { release = resolve; }); } }),
      async commit(expected) { return { path: entry.path, ...expected }; }, async delete() { deleted = true; },
    }; } });
    await expect(destination.openFile(entry, { ...context, startOffset: 1n })).rejects.toThrow();
    const sink = await destination.openFile(entry, context); const pending = sink.write(0n, bytes);
    await expect(sink.write(5n, new Uint8Array(262145))).rejects.toThrow();
    await new Promise<void>((resolve) => setImmediate(resolve)); release(); await pending;
    await expect(sink.commit({ size: 5n, sha256: '0'.repeat(64) })).rejects.toMatchObject({ code: 'HASH_MISMATCH' });
    await sink.abort({ preserveCheckpoint: false }); expect(deleted).toBe(true);
  });
});
