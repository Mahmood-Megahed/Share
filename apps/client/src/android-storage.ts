import { checkAvailableStorage } from './transfer-presentation';
import { normalizeRelativePath, type CommitReceipt, type FileResumeRecord, type FileEntry, type IncomingTransfer, type ReadableSource, type SinkCapabilities, type SinkOpenContext, type WritableDestination, type WritableSink, createSourceTree, type SourceTree, type SourceTreeEntry } from '@lantern/transfer-core';
import { LanternStorage, type AndroidStoragePlugin, type NativeSourceEntry } from './android-plugins';

const MAX_CHUNK_BYTES = 262_144;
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

class AndroidReadableSource implements ReadableSource {
  readonly size: bigint;
  private closed = false;

  constructor(readonly id: string, size: string, private readonly plugin: AndroidStoragePlugin) {
    if (!/^(0|[1-9][0-9]{0,12})$/u.test(size) || BigInt(size) > MAX_FILE_SIZE) throw new Error('Invalid native source size');
    this.size = BigInt(size);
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
    this.closed = true;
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
  private accepted = 0n;
  private state: 'open' | 'committing' | 'committed' | 'aborted' = 'open';
  private operation: Promise<CommitReceipt> | undefined;

  constructor(target: NativeDestination, private readonly size: bigint, private readonly mime: string, private readonly plugin: AndroidStoragePlugin, private readonly receiptPath: string, private readonly onPublished: (file: { uri: string; mime: string }) => void) {
    this.id = target.handle;
  }

  async write(offset: bigint, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    if (this.state !== 'open' || offset !== this.accepted || bytes.byteLength === 0 || bytes.byteLength > MAX_CHUNK_BYTES || offset + BigInt(bytes.byteLength) > this.size) throw new Error('Invalid native destination write');
    this.accepted += BigInt(bytes.byteLength);
    await this.plugin.writeChunk({ handle: this.id, offset: offset.toString(), data: toBase64(bytes) });
    throwIfAborted(signal);
  }

  async read(offset: bigint, length: number, signal?: AbortSignal): Promise<Uint8Array> {
    throwIfAborted(signal);
    return fromBase64((await this.plugin.readDestination({ handle: this.id, offset: offset.toString(), length })).data);
  }
  async checkpoint(): Promise<bigint> { return BigInt((await this.plugin.checkpointDestination({ handle: this.id })).offset); }
  async truncate(offset: bigint): Promise<void> {
    await this.plugin.reopenDestination({ handle: this.id, offset: offset.toString() }); this.accepted = offset;
  }
  async commit(expected: { size: bigint; sha256: string }, signal?: AbortSignal): Promise<CommitReceipt> {
    throwIfAborted(signal);
    if (this.state !== 'open' || expected.size !== this.size || this.accepted !== this.size || !/^[0-9a-f]{64}$/u.test(expected.sha256)) throw new Error('Invalid native commit identity');
    this.state = 'committing';
    this.operation = (async () => {
      try {
        const receipt = await this.plugin.commitDestination({ handle: this.id, size: expected.size.toString(), sha256: expected.sha256 });
        throwIfAborted(signal);
        if (!receipt.path || receipt.size !== expected.size.toString() || receipt.sha256 !== expected.sha256) throw new Error('Native destination returned an invalid commit receipt');
        this.state = 'committed';
        if (receipt.uri) this.onPublished({ uri: receipt.uri, mime: this.mime });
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
    if (this.state === 'committed' || this.state === 'aborted') return;
    if (options.preserveCheckpoint) { await this.checkpoint(); return; }
    this.state = 'aborted';
    await this.operation?.catch(() => undefined);
    await this.plugin.abortDestination({ handle: this.id });
  }
}

export class AndroidStorageAdapter implements WritableDestination {
  readonly capabilities: Readonly<SinkCapabilities> = Object.freeze({
    streamToDisk: true, commitReceipt: true, preserveDirectories: true, resume: true, durableCheckpoint: true,
  });
  get destination(): WritableDestination { return this; }
  historyFile: { uri: string; mime: string } | undefined;

  constructor(private readonly plugin: AndroidStoragePlugin = LanternStorage) {}

  async prepare(offer: IncomingTransfer, _automatic = false): Promise<void> {
    throwIfAborted(offer.signal);
    const { bytes } = await this.plugin.getAvailableStorageBytes();
    checkAvailableStorage(offer.manifest.totalBytes * 2n, BigInt(bytes));
    throwIfAborted(offer.signal);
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
    const path = normalizeRelativePath(entry.path);
    const target = context.resume ? await this.plugin.reopenDestination({ handle: context.resume.sinkId, offset: context.startOffset.toString() }) : await this.plugin.createDestination({ path, size: entry.size, mime: entry.mime });
    if (!target.handle || !target.path) throw new Error('Native destination handle is missing');
    const sink = new AndroidWritableSink(target, BigInt(entry.size), entry.mime, this.plugin, path, (file) => { this.historyFile ??= file; });
    if (context.resume) await sink.truncate(context.startOffset);
    if (signal?.aborted) {
      await sink.abort({ preserveCheckpoint: false });
      throwIfAborted(signal);
    }
    return sink;
  }
}
