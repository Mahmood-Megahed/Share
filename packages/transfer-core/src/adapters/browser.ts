import { TransferError, throwIfAborted } from '../errors.js';
import { createSha256 } from '../hash.js';
import { normalizeRelativePath } from '../manifest.js';
import { createSourceTree } from '../source-tree.js';
import type { SourceTree } from '../source-tree.js';
import type { CommitReceipt, FileEntry, ReadableSource, SinkCapabilities, SinkOpenContext, WritableDestination, WritableSink } from '../types.js';
import { BoundedSerial, MAX_IO_BYTES, validateExpected, validateRead } from './shared.js';

export interface BlobLike { readonly size: number; slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> }; }
export interface BrowserFileLike extends BlobLike { readonly name: string; readonly type: string; readonly webkitRelativePath?: string; }

export class BlobSource implements ReadableSource {
  readonly size: bigint;
  private closed = false;
  private reads = 0;
  constructor(private readonly blob: BlobLike, readonly id: string) {
    if (!Number.isSafeInteger(blob.size) || blob.size < 0 || BigInt(blob.size) > (1n << 40n)) throw new TransferError('SOURCE_UNAVAILABLE', 'Invalid Blob size');
    this.size = BigInt(blob.size);
  }
  async read(offset: bigint, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array> {
    throwIfAborted(signal); const length = validateRead(offset, maxBytes, this.size);
    if (this.closed) throw new TransferError('SOURCE_UNAVAILABLE', 'Source closed');
    if (this.reads >= 2) throw new TransferError('FLOW_CONTROL', 'Too many source reads');
    if (length === 0) return new Uint8Array();
    this.reads++;
    try {
      const bytes = new Uint8Array(await this.blob.slice(Number(offset), Number(offset) + length).arrayBuffer());
      throwIfAborted(signal);
      if (this.closed) throw new TransferError('SOURCE_UNAVAILABLE', 'Source closed');
      if (bytes.byteLength !== length) throw new TransferError('SOURCE_CHANGED', 'Blob extent changed');
      return bytes;
    } finally { this.reads--; }
  }
  async close(): Promise<void> { this.closed = true; }
}
export { BlobSource as BrowserFileSource };
export function enumerateBrowserFiles(files: readonly BrowserFileLike[]): SourceTree {
  if (files.length > 4096) throw new TransferError('INVALID_MANIFEST', 'Source entry count exceeds limit');
  return createSourceTree(files.map((file, index) => ({ kind: 'file', path: file.webkitRelativePath || file.name, source: new BlobSource(file, `browser-file:${index}`), mime: file.type })));
}

/** Structural types keep this module usable without Node runtime or DOM type imports. */
export interface BrowserStreamWriter {
  write(bytes: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(reason?: unknown): Promise<void>;
  releaseLock(): void;
}
export interface BrowserFileTarget {
  id: string;
  stream: { getWriter(): BrowserStreamWriter };
  /** Called only after verified bytes and successful stream close. Must confirm final destination publication. */
  commit(expected: { size: bigint; sha256: string }, signal?: AbortSignal): Promise<CommitReceipt>;
  /** Removes only this owned temporary object; must work after close or failed writes. */
  delete(): Promise<void>;
}
export interface BrowserDestinationHooks {
  /** Actual provider guarantee, not a browser-name heuristic. */
  streamToDisk: boolean;
  openFile(entry: FileEntry, context: SinkOpenContext, signal?: AbortSignal): Promise<BrowserFileTarget>;
  createDirectory?(path: string, signal?: AbortSignal): Promise<void>;
}

export class BrowserWritableDestination implements WritableDestination {
  readonly capabilities: Readonly<SinkCapabilities>;
  constructor(private readonly hooks: BrowserDestinationHooks) {
    if (!hooks.streamToDisk) throw new TransferError('UNSUPPORTED_SINK', 'A streaming disk destination is required');
    this.capabilities = Object.freeze({ streamToDisk: true, commitReceipt: true, preserveDirectories: !!hooks.createDirectory, resume: false, durableCheckpoint: false });
  }
  async createDirectory(path: string, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal); const normalized = normalizeRelativePath(path);
    if (!this.hooks.createDirectory) throw new TransferError('UNSUPPORTED_SINK', 'Destination cannot preserve directories');
    await this.hooks.createDirectory(normalized, signal);
  }
  async openFile(entry: FileEntry, context: SinkOpenContext, signal?: AbortSignal): Promise<WritableSink> {
    throwIfAborted(signal); const path = normalizeRelativePath(entry.path);
    if (context.startOffset !== 0n || context.resume) throw new TransferError('UNSUPPORTED_SINK', 'Stream destination cannot resume');
    if (path.includes('/') && !this.capabilities.preserveDirectories) throw new TransferError('UNSUPPORTED_SINK', 'Destination cannot preserve directories');
    if (!/^(0|[1-9][0-9]{0,12})$/.test(entry.size) || BigInt(entry.size) > (1n << 40n)) throw new TransferError('INVALID_MANIFEST', 'Invalid file size');
    const target = await this.hooks.openFile({ ...entry, path }, context, signal);
    if (!target || !target.id || typeof target.commit !== 'function' || typeof target.delete !== 'function') throw new TransferError('UNSUPPORTED_SINK', 'Commit and delete hooks are required');
    const sink = new BrowserSink(target, BigInt(entry.size));
    if (signal?.aborted) { await sink.abort({ preserveCheckpoint: false }); throwIfAborted(signal); }
    return sink;
  }
}

class BrowserSink implements WritableSink {
  readonly id: string;
  private readonly writer: BrowserStreamWriter;
  private readonly serial = new BoundedSerial();
  private readonly hash = createSha256();
  private accepted = 0n;
  private written = 0n;
  private state: 'open' | 'closing' | 'committed' | 'aborted' | 'uncertain' = 'open';
  private cleanup: Promise<void> | undefined;
  private commitTask: Promise<CommitReceipt> | undefined;
  constructor(private readonly target: BrowserFileTarget, private readonly size: bigint) { this.id = target.id; this.writer = target.stream.getWriter(); }
  async write(offset: bigint, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    if (this.state !== 'open' || offset !== this.accepted || bytes.byteLength === 0 || bytes.byteLength > MAX_IO_BYTES || offset + BigInt(bytes.byteLength) > this.size) throw new TransferError('WRITE_FAILED', 'Invalid sequential bounded write');
    // Capacity is reserved synchronously before copying or accepting another offset.
    const result = this.serial.run(bytes.byteLength, async () => {
      throwIfAborted(signal); if (this.state === 'aborted') throw new TransferError('CANCELLED', 'Sink aborted');
      await this.writer.write(owned!); this.hash.update(owned!); this.written += BigInt(owned!.byteLength);
    });
    const owned = bytes.slice(); this.accepted += BigInt(bytes.byteLength); await result;
  }
  async commit(expected: { size: bigint; sha256: string }, signal?: AbortSignal): Promise<CommitReceipt> {
    throwIfAborted(signal); validateExpected(expected, this.size);
    if (this.state !== 'open') throw new TransferError('COMMIT_FAILED', 'Sink is not open');
    this.state = 'closing';
    this.commitTask = this.finishCommit(expected, signal);
    return this.commitTask;
  }
  private checkCancellation(signal?: AbortSignal): void {
    throwIfAborted(signal);
    if (this.state === 'aborted') throw new TransferError('CANCELLED', 'Sink aborted');
  }
  private async finishCommit(expected: { size: bigint; sha256: string }, signal?: AbortSignal): Promise<CommitReceipt> {
    try {
      await this.serial.drain(); this.checkCancellation(signal);
      if (this.written !== this.size || this.hash.digestHex() !== expected.sha256) throw new TransferError('HASH_MISMATCH', 'Stream size or hash mismatch');
      await this.writer.close(); this.writer.releaseLock(); this.checkCancellation(signal);
      // Once publication starts, failure requires reconciliation and cannot authorize deletion.
      this.state = 'uncertain';
      let receipt: CommitReceipt;
      try { receipt = await this.target.commit(expected, signal); }
      catch (cause) { throw new TransferError('COMMIT_UNCERTAIN', 'Provider publication could not be confirmed', { cause }); }
      if (receipt.size !== expected.size || receipt.sha256 !== expected.sha256 || !receipt.path) throw new TransferError('COMMIT_UNCERTAIN', 'Provider returned an invalid commit receipt');
      this.state = 'committed'; return receipt;
    } finally { this.hash.destroy(); }
  }
  async abort(_options: { preserveCheckpoint: boolean }): Promise<void> {
    if (this.state === 'committed') return;
    if (this.cleanup) return this.cleanup;
    if (this.state !== 'uncertain') this.state = 'aborted';
    this.cleanup = (async () => {
      await this.commitTask?.catch(() => undefined);
      if (this.state === 'committed') return;
      if (this.state === 'uncertain') throw new TransferError('COMMIT_UNCERTAIN', 'Provider publication requires reconciliation');
      await this.serial.drain(); this.hash.destroy();
      try { await this.writer.abort(); } catch { /* A closed/failed writer still requires owned-object deletion. */ }
      try { this.writer.releaseLock(); } catch { /* Already released on close. */ }
      try { await this.target.delete(); } catch (cause) { throw new TransferError('CLEANUP_FAILED', 'Failed to delete temporary stream output', { cause }); }
    })();
    return this.cleanup;
  }
}
