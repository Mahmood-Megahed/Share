import { looseBatchFolder } from '@lantern/protocol';
import { readPreference } from './preferences';
import type { HttpDownload } from './lan-stream';
import { checkAvailableStorage } from './transfer-presentation';
import { normalizeRelativePath, type CommitReceipt, type FileResumeRecord, type FileEntry, type IncomingTransfer, type ReadableSource, type SinkCapabilities, type SinkOpenContext, type WritableDestination, type WritableSink, createSourceTree, type SourceTree, type SourceTreeEntry } from '@lantern/transfer-core';
import { LanternStorage, type AndroidStoragePlugin, type NativeSourceEntry } from './android-plugins';

const MAX_CHUNK_BYTES = 262_144;
const RECEIVE_BATCH_BYTES = 524_288;
const RECEIVE_FLUSH_MS = 100;
const MAX_FILE_SIZE = 1n << 40n;

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 32_768) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + 32_768, bytes.length)));
  }
  return btoa(binary);
}

const nativeSources = new Set<string>();
export function nativeSourceHandle(source: ReadableSource): string | undefined { return nativeSources.has(source.id) ? source.id : undefined; }

class AndroidReadableSource implements ReadableSource {
  readonly size: bigint;
  private closed = false;

  constructor(readonly id: string, size: string, private readonly plugin: AndroidStoragePlugin) {
    if (!/^(0|[1-9][0-9]{0,12})$/u.test(size) || BigInt(size) > MAX_FILE_SIZE) throw new Error('Invalid native source size');
    this.size = BigInt(size); nativeSources.add(id);
  }

  async read(offset: bigint, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array> {
    throwIfAborted(signal);
    if (this.closed || offset < 0n || offset > this.size || !Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > MAX_CHUNK_BYTES) throw new Error('Invalid native source read');
    const length = Number(this.size - offset < BigInt(maxBytes) ? this.size - offset : BigInt(maxBytes));
    if (!length) return new Uint8Array();
    const { data } = await this.plugin.readChunk({ handle: this.id, offset: offset.toString(), length });
    throwIfAborted(signal);
    const bytes = fromBase64(data);
    if (bytes.byteLength !== length) throw new Error('Native source returned an incomplete chunk');
    return bytes;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true; nativeSources.delete(this.id);
    await this.plugin.releaseSource({ handle: this.id });
  }
}

export async function createNativeSourceTree(nativeEntries: NativeSourceEntry[], plugin: AndroidStoragePlugin = LanternStorage): Promise<SourceTree> {
  const entries: SourceTreeEntry[] = [];
  const handles: string[] = [];
  try {
    for (const entry of nativeEntries) {
      if (entry.kind === 'directory') entries.push({ kind: 'directory', path: normalizeRelativePath(entry.path) });
      else {
        if (!entry.handle || entry.size === undefined) throw new Error('Native source metadata is incomplete');
        handles.push(entry.handle);
        entries.push({ kind: 'file', path: normalizeRelativePath(entry.path), source: new AndroidReadableSource(entry.handle, entry.size, plugin), mime: entry.mime ?? '' });
      }
    }
    return createSourceTree(entries);
  } catch (error) {
    await Promise.allSettled(handles.map((handle) => plugin.releaseSource({ handle })));
    throw error;
  }
}

export async function pickNativeSources(kind: 'files' | 'folder', plugin: AndroidStoragePlugin = LanternStorage): Promise<SourceTree | null> {
  const result = kind === 'files' ? await plugin.pickFiles() : await plugin.pickFolder();
  return result.cancelled ? null : createNativeSourceTree(result.entries, plugin);
}

interface NativeDestination { handle: string; path: string; }

class AndroidWritableSink implements WritableSink {
  readonly id: string;
  private accepted: bigint;
  private pending: Uint8Array[] = [];
  private pendingBytes = 0;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private io: Promise<void> = Promise.resolve();
  private failure: Error | undefined;
  private state: 'open' | 'committing' | 'committed' | 'aborted' = 'open';
  private operation: Promise<CommitReceipt> | undefined;
  private closing: Promise<void> | undefined;

  constructor(target: NativeDestination, private readonly size: bigint, private readonly mime: string, private readonly plugin: AndroidStoragePlugin, private readonly receiptPath: string, private readonly onPublished: (file: { uri: string; mime: string; path: string }) => void, startOffset = 0n) {
    this.id = target.handle;
    this.accepted = startOffset;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.io.then(() => {
      if (this.failure) throw this.failure;
      return operation();
    });
    this.io = result.then(() => undefined, (error: unknown) => { this.failure ??= error instanceof Error ? error : new Error(String(error)); });
    return result;
  }

  private clearFlushTimer(): void {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
  }

  async write(offset: bigint, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    if (this.failure) throw this.failure;
    if (this.state !== 'open' || offset !== this.accepted || bytes.byteLength === 0 || bytes.byteLength > MAX_CHUNK_BYTES || offset + BigInt(bytes.byteLength) > this.size) throw new Error('Invalid native destination write');
    const flushing: Promise<void>[] = [];
    if (this.pendingBytes + bytes.byteLength > RECEIVE_BATCH_BYTES) flushing.push(this.flush());
    // The engine may reuse a chunk once write resolves; keep our own bounded copy.
    this.pending.push(bytes.slice());
    this.pendingBytes += bytes.byteLength;
    this.accepted += BigInt(bytes.byteLength);
    if (this.pendingBytes >= RECEIVE_BATCH_BYTES) flushing.push(this.flush());
    else if (this.flushTimer === undefined) {
      this.flushTimer = setTimeout(() => { void this.flush().catch(() => undefined); }, RECEIVE_FLUSH_MS);
    }
    await Promise.all(flushing);
    throwIfAborted(signal);
  }

  async flush(): Promise<void> {
    this.clearFlushTimer();
    if (!this.pendingBytes) {
      await this.io;
      if (this.failure) throw this.failure;
      return;
    }
    const bytes = new Uint8Array(this.pendingBytes);
    let position = 0;
    for (const chunk of this.pending) { bytes.set(chunk, position); position += chunk.byteLength; }
    const offset = this.accepted - BigInt(bytes.byteLength);
    this.pending = [];
    this.pendingBytes = 0;
    await this.enqueue(() => this.plugin.writeChunk({ handle: this.id, offset: offset.toString(), data: toBase64(bytes) }));
  }

  async read(offset: bigint, length: number, signal?: AbortSignal): Promise<Uint8Array> {
    throwIfAborted(signal);
    await this.flush();
    const result = await this.enqueue(() => this.plugin.readDestination({ handle: this.id, offset: offset.toString(), length }));
    throwIfAborted(signal);
    return fromBase64(result.data);
  }
  async checkpoint(): Promise<bigint> { return this.persistCheckpoint(false); }
  private async persistCheckpoint(close: boolean): Promise<bigint> {
    await this.flush();
    return this.enqueue(async () => {
      const options = close ? { handle: this.id, close: true } : { handle: this.id };
      const offset = BigInt((await this.plugin.checkpointDestination(options)).offset);
      if (offset !== this.accepted) throw new Error('Native destination returned an invalid checkpoint offset');
      return offset;
    });
  }
  async truncate(offset: bigint): Promise<void> {
    if (this.state !== 'open' || offset < 0n || offset > this.accepted) throw new Error('Invalid native destination truncate');
    await this.checkpoint();
    await this.enqueue(() => this.plugin.reopenDestination({ handle: this.id, offset: offset.toString() }));
    this.accepted = offset;
  }
  async commit(expected: { size: bigint; sha256: string }, signal?: AbortSignal): Promise<CommitReceipt> {
    throwIfAborted(signal);
    if (this.state !== 'open' || expected.size !== this.size || this.accepted !== this.size || !/^[0-9a-f]{64}$/u.test(expected.sha256)) throw new Error('Invalid native commit identity');
    this.state = 'committing';
    this.operation = (async () => {
      try {
        await this.flush();
        const receipt = await this.enqueue(() => this.plugin.commitDestination({ handle: this.id, size: expected.size.toString(), sha256: expected.sha256 }));
        throwIfAborted(signal);
        if (!receipt.path || receipt.size !== expected.size.toString() || receipt.sha256 !== expected.sha256) throw new Error('Native destination returned an invalid commit receipt');
        this.state = 'committed';
        if (receipt.uri) this.onPublished({ uri: receipt.uri, mime: this.mime, path: receipt.path });
        return { path: this.receiptPath, size: expected.size, sha256: expected.sha256 };
      } catch (error) {
        await this.plugin.abortDestination({ handle: this.id }).catch(() => undefined);
        this.state = 'aborted';
        throw error;
      }
    })();
    return this.operation;
  }

  async abort(options: { preserveCheckpoint: boolean }): Promise<void> {
    if (this.closing) return this.closing;
    if (this.state === 'committed' || this.state === 'aborted') return;
    this.closing = (async () => {
      if (this.operation) {
        await this.operation.catch(() => undefined);
        if (this.state === 'committed' || this.state === 'aborted') return;
      }
      this.state = 'aborted';
      this.clearFlushTimer();
      if (options.preserveCheckpoint) {
        try {
          await this.persistCheckpoint(true);
          return;
        } catch (error) {
          // A failed batch cannot become a valid resumable checkpoint. Drain
          // native work and release its handle even when preservation fails.
          this.pending = [];
          this.pendingBytes = 0;
          await this.io;
          await this.plugin.abortDestination({ handle: this.id });
          throw error;
        }
      }
      this.pending = [];
      this.pendingBytes = 0;
      await this.io;
      await this.plugin.abortDestination({ handle: this.id });
    })();
    return this.closing;
  }
}

export class AndroidStorageAdapter implements WritableDestination {
  readonly capabilities: Readonly<SinkCapabilities> = Object.freeze({
    streamToDisk: true, commitReceipt: true, preserveDirectories: true, resume: true, durableCheckpoint: true,
  });
  get destination(): WritableDestination { return this; }
  historyFile: { uri: string; mime: string } | undefined;
  readonly savedFiles: HttpDownload[] = [];
  private batchFolder: string | undefined;
  private acceptedFileIndices: ReadonlySet<number> | undefined;

  constructor(private readonly plugin: AndroidStoragePlugin = LanternStorage) {}

  async prepare(offer: IncomingTransfer, _automatic = false, acceptedFileIndices?: readonly number[]): Promise<void> {
    throwIfAborted(offer.signal);
    const files = offer.manifest.entries.filter((entry): entry is FileEntry => entry.kind === 'file');
    const selected = acceptedFileIndices === undefined ? undefined : new Set(acceptedFileIndices);
    if (selected && (!selected.size || selected.size !== acceptedFileIndices?.length || [...selected].some((index) => !Number.isSafeInteger(index) || !files.some((file) => file.fileIndex === index)))) throw new Error('Invalid native file selection');
    const required = selected ? files.reduce((total, file) => total + (selected.has(file.fileIndex) ? BigInt(file.size) : 0n), 0n) : offer.manifest.totalBytes;
    const { bytes } = await this.plugin.getAvailableStorageBytes();
    checkAvailableStorage(required * 2n, BigInt(bytes));
    throwIfAborted(offer.signal);
    const paths = files.filter((file) => !selected || selected.has(file.fileIndex)).map((file) => file.path);
    const requested = looseBatchFolder(paths, readPreference('groupLooseFiles') !== 'false');
    this.batchFolder = requested ? (await this.plugin.reserveReceiveFolder?.({ name: requested }))?.folder ?? requested : undefined;
    throwIfAborted(offer.signal);
    this.acceptedFileIndices = selected;
  }
  async verifyCommitted(record: FileResumeRecord): Promise<boolean> {
    return (await this.plugin.verifyDestination({ handle: record.sinkId, size: record.size.toString(), sha256: record.sha256 ?? '' })).verified;
  }

  async createDirectory(path: string, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    await this.plugin.registerDirectory({ path: normalizeRelativePath(path) });
    throwIfAborted(signal);
  }

  async openFile(entry: FileEntry, context: SinkOpenContext, signal?: AbortSignal): Promise<WritableSink> {
    throwIfAborted(signal);
    if (this.acceptedFileIndices && !this.acceptedFileIndices.has(entry.fileIndex)) throw new Error('Native file was not selected');
    const path = normalizeRelativePath(entry.path);
    const target = context.resume ? await this.plugin.reopenDestination({ handle: context.resume.sinkId, offset: context.startOffset.toString() }) : await this.plugin.createDestination({ path: this.batchFolder ? `${this.batchFolder}/${path}` : path, size: entry.size, mime: entry.mime });
    if (!target.handle || !target.path) throw new Error('Native destination handle is missing');
    const sink = new AndroidWritableSink(target, BigInt(entry.size), entry.mime, this.plugin, path, (file) => { this.historyFile ??= { uri: file.uri, mime: file.mime }; this.savedFiles.push({ fileIndex: entry.fileIndex, name: entry.path, size: entry.size, mime: entry.mime, savedPath: file.uri, folderPath: file.path.slice(0, file.path.lastIndexOf('/')), url: '', sha256: '' }); }, context.startOffset);
    if (signal?.aborted) {
      await sink.abort({ preserveCheckpoint: false });
      throwIfAborted(signal);
    }
    return sink;
  }
}
