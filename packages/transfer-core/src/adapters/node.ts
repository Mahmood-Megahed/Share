import { constants } from 'node:fs';
import { lstat, open, opendir, mkdir, mkdtemp, link, unlink, rename } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { TransferError, throwIfAborted } from '../errors.js';
import { createSha256 } from '../hash.js';
import { normalizeRelativePath } from '../manifest.js';
import { createSourceTree } from '../source-tree.js';
import type { SourceTree, SourceTreeEntry } from '../source-tree.js';
import type { CommitReceipt, FileEntry, FileResumeRecord, ReadableSource, SinkCapabilities, SinkOpenContext, WritableDestination, WritableSink } from '../types.js';
import { BoundedSerial, MAX_IO_BYTES, validateExpected, validateRead } from './shared.js';

function identity(stat: BigIntStats): string { return `${stat.dev}:${stat.ino}`; }
function version(stat: BigIntStats): string { return `${identity(stat)}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`; }
function regular(stat: BigIntStats): void {
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > (1n << 40n)) throw new TransferError('SOURCE_UNAVAILABLE', 'A bounded regular file is required');
}
async function remove(path: string): Promise<void> {
  try { await unlink(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}
async function exists(path: string): Promise<boolean> {
  try { await lstat(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

/** Lazy-open snapshot: enumeration holds metadata, not one descriptor per file. */
export class FileSource implements ReadableSource {
  readonly id: string;
  readonly size: bigint;
  private closed = false;
  private reads = 0;
  private readonly serial = new BoundedSerial();
  private constructor(private readonly path: string, private readonly snapshot: string, stat: BigIntStats) { this.size = stat.size; this.id = `node-file:${snapshot}`; }
  static async open(path: string): Promise<FileSource> {
    const absolute = resolve(path); const stat = await lstat(absolute, { bigint: true }); regular(stat);
    return new FileSource(absolute, version(stat), stat);
  }
  async read(offset: bigint, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array> {
    throwIfAborted(signal); const length = validateRead(offset, maxBytes, this.size);
    if (this.closed) throw new TransferError('SOURCE_UNAVAILABLE', 'Source closed');
    if (this.reads >= 2) throw new TransferError('FLOW_CONTROL', 'Too many source reads');
    this.reads++;
    try { return await this.serial.run(maxBytes, async () => {
      throwIfAborted(signal);
      if (this.closed) throw new TransferError('SOURCE_UNAVAILABLE', 'Source closed');
      const before = await lstat(this.path, { bigint: true });
      if (before.isSymbolicLink() || version(before) !== this.snapshot) throw new TransferError('SOURCE_CHANGED', 'Source identity changed');
      const handle = await open(this.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        if (version(await handle.stat({ bigint: true })) !== this.snapshot) throw new TransferError('SOURCE_CHANGED', 'Source identity changed');
        const bytes = new Uint8Array(length); let read = 0;
        while (read < length) {
          throwIfAborted(signal); const result = await handle.read(bytes, read, length - read, Number(offset) + read);
          if (result.bytesRead === 0) throw new TransferError('SOURCE_CHANGED', 'Source ended early'); read += result.bytesRead;
        }
        const after = await lstat(this.path, { bigint: true });
        if (version(await handle.stat({ bigint: true })) !== this.snapshot || after.isSymbolicLink() || version(after) !== this.snapshot) throw new TransferError('SOURCE_CHANGED', 'Source changed during read');
        throwIfAborted(signal); return bytes;
      } finally { await handle.close(); }
    }); } finally { this.reads--; }
  }
  async close(): Promise<void> { this.closed = true; await this.serial.drain(); }
}
export { FileSource as NodeFileSource };

export async function enumerateNodeSources(paths: readonly string[], signal?: AbortSignal): Promise<SourceTree> {
  const entries: SourceTreeEntry[] = []; let metadataBytes = 0; let total = 0n;
  async function visit(absolute: string, relative: string): Promise<void> {
    throwIfAborted(signal); const path = normalizeRelativePath(relative);
    if (entries.length >= 4096) throw new TransferError('INVALID_MANIFEST', 'Source entry count exceeds limit');
    const stat = await lstat(absolute, { bigint: true });
    if (stat.isSymbolicLink()) throw new TransferError('SOURCE_UNAVAILABLE', 'Symlinks cannot be transferred');
    if (stat.isDirectory()) {
      metadataBytes += new TextEncoder().encode(JSON.stringify(['directory', path]) + '\n').byteLength;
      if (metadataBytes > 1048576) throw new TransferError('INVALID_MANIFEST', 'Source metadata limit exceeded');
      entries.push({ kind: 'directory', path });
      const directory = await opendir(absolute);
      for await (const child of directory) await visit(join(absolute, child.name), `${path}/${child.name}`);
      if (identity(await lstat(absolute, { bigint: true })) !== identity(stat)) throw new TransferError('SOURCE_CHANGED', 'Directory identity changed');
    } else {
      regular(stat); total += stat.size;
      metadataBytes += new TextEncoder().encode(JSON.stringify(['file', 4095, path, stat.size.toString(), '']) + '\n').byteLength;
      if (total > (16n << 40n) || metadataBytes > 1048576) throw new TransferError('INVALID_MANIFEST', 'Source metadata or size limit exceeded');
      const source = await FileSource.open(absolute);
      if (source.id !== `node-file:${version(stat)}`) throw new TransferError('SOURCE_CHANGED', 'Source changed during enumeration');
      entries.push({ kind: 'file', path, source });
    }
  }
  if (paths.length > 4096) throw new TransferError('INVALID_MANIFEST', 'Source entry count exceeds limit');
  for (const path of paths) { const absolute = resolve(path); await visit(absolute, basename(absolute)); }
  return createSourceTree(entries);
}

interface Checkpoint {
  version: 1; root: string; staging: string; temp: string; path: string; size: string;
  transferId: string; fileIndex: number; offset: string;
}

export class NodeDestination implements WritableDestination {
  readonly capabilities: Readonly<SinkCapabilities> = Object.freeze({ streamToDisk: true, commitReceipt: true, preserveDirectories: true, resume: true, durableCheckpoint: true });
  private readonly active = new Set<string>();
  private constructor(readonly rootPath: string, readonly stagingPath: string, private readonly rootIdentity: string, private readonly stagingIdentity: string) {}
  static async create(parent: string, name = 'Lantern'): Promise<NodeDestination> {
    const component = normalizeRelativePath(name);
    if (component.includes('/')) throw new TransferError('INVALID_MANIFEST', 'Transfer root must be one component');
    const root = await mkdtemp(join(resolve(parent), `${component}-`));
    try { const staging = await mkdtemp(join(resolve(parent), '.lantern-staging-')); return await NodeDestination.reopen(root, staging); }
    catch (error) { throw new TransferError('WRITE_FAILED', 'Unable to create transfer staging directory', { cause: error }); }
  }
  static async reopen(rootPath: string, stagingPath: string): Promise<NodeDestination> {
    const root = resolve(rootPath); const staging = resolve(stagingPath);
    if (root === staging || dirname(root) !== dirname(staging)) throw new TransferError('UNSUPPORTED_SINK', 'Destination and staging must be distinct siblings');
    const rootStat = await lstat(root, { bigint: true }); const stagingStat = await lstat(staging, { bigint: true });
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || !stagingStat.isDirectory() || stagingStat.isSymbolicLink() || rootStat.dev !== stagingStat.dev) throw new TransferError('UNSUPPORTED_SINK', 'Unsafe destination roots');
    return new NodeDestination(root, staging, identity(rootStat), identity(stagingStat));
  }
  async assertRoots(): Promise<void> {
    const root = await lstat(this.rootPath, { bigint: true }); const staging = await lstat(this.stagingPath, { bigint: true });
    if (root.isSymbolicLink() || staging.isSymbolicLink() || identity(root) !== this.rootIdentity || identity(staging) !== this.stagingIdentity) throw new TransferError('WRITE_FAILED', 'Destination identity changed');
  }
  async createDirectory(path: string, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal); await this.assertRoots(); let current = this.rootPath;
    for (const component of normalizeRelativePath(path).split('/')) {
      throwIfAborted(signal); current = join(current, component);
      try { await mkdir(current, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      const stat = await lstat(current, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new TransferError('WRITE_FAILED', 'Unsafe destination directory');
    }
  }
  private async finalPath(path: string, signal?: AbortSignal): Promise<string> {
    const normalized = normalizeRelativePath(path); const slash = normalized.lastIndexOf('/');
    if (slash >= 0) await this.createDirectory(normalized.slice(0, slash), signal); else await this.assertRoots();
    return join(this.rootPath, ...normalized.split('/'));
  }
  async openFile(entry: FileEntry, context: SinkOpenContext, signal?: AbortSignal): Promise<WritableSink> {
    throwIfAborted(signal); const path = normalizeRelativePath(entry.path);
    if (!/^(0|[1-9][0-9]{0,12})$/.test(entry.size) || BigInt(entry.size) > (1n << 40n)) throw new TransferError('INVALID_MANIFEST', 'Invalid file size');
    if (this.active.has(path.toUpperCase())) throw new TransferError('BUSY', 'File is already open');
    this.active.add(path.toUpperCase()); let handle: FileHandle | undefined;
    let token: string | undefined; let created = false;
    try {
      const final = await this.finalPath(path, signal);
      if (await exists(final)) throw new TransferError('WRITE_FAILED', 'Destination already exists');
      let checkpoint: Checkpoint | undefined;
      if (context.resume) {
        const record = context.resume;
        if (record.status !== 'partial' || record.fileIndex !== entry.fileIndex || record.size !== BigInt(entry.size) || record.offset !== context.startOffset || record.offset < 0n || record.offset > record.size || !/^node:[0-9a-f-]{36}$/.test(record.sinkId)) throw new TransferError('WRITE_FAILED', 'Invalid resume identity');
        token = record.sinkId.slice(5);
        const metadata = await open(join(this.stagingPath, `${token}.json`), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          const stat = await metadata.stat(); if (!stat.isFile() || stat.size > 8192) throw new TransferError('WRITE_FAILED', 'Invalid checkpoint metadata');
          const buffer = new Uint8Array(8193); let length = 0;
          while (length < buffer.byteLength) { const result = await metadata.read(buffer, length, buffer.byteLength - length, length); if (!result.bytesRead) break; length += result.bytesRead; }
          if (length > 8192) throw new TransferError('WRITE_FAILED', 'Checkpoint metadata exceeds limit');
          checkpoint = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length))) as Checkpoint;
        } finally { await metadata.close(); }
        if (checkpoint.version !== 1 || checkpoint.root !== this.rootIdentity || checkpoint.staging !== this.stagingIdentity || checkpoint.path !== path || checkpoint.size !== entry.size || checkpoint.transferId !== context.transferId || checkpoint.fileIndex !== entry.fileIndex || !/^(0|[1-9][0-9]{0,12})$/.test(checkpoint.offset) || BigInt(checkpoint.offset) < context.startOffset) throw new TransferError('WRITE_FAILED', 'Checkpoint does not authorize this file');
        const tempPath = join(this.stagingPath, `${token}.part`); const stat = await lstat(tempPath, { bigint: true }); regular(stat);
        if (identity(stat) !== checkpoint.temp || stat.size < context.startOffset || stat.nlink !== 1n) throw new TransferError('WRITE_FAILED', 'Checkpoint object identity changed');
        handle = await open(tempPath, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
        if (identity(await handle.stat({ bigint: true })) !== checkpoint.temp) throw new TransferError('WRITE_FAILED', 'Checkpoint object changed');
        await handle.truncate(Number(context.startOffset)); await handle.sync();
      } else {
        if (context.startOffset !== 0n) throw new TransferError('WRITE_FAILED', 'A checkpoint is required for resume');
        token = randomUUID(); handle = await open(join(this.stagingPath, `${token}.part`), 'wx+', 0o600); created = true;
      }
      throwIfAborted(signal);
      const stat = await handle.stat({ bigint: true });
      const metadata: Checkpoint = { version: 1, root: this.rootIdentity, staging: this.stagingIdentity, temp: identity(stat), path, size: entry.size, transferId: context.transferId, fileIndex: entry.fileIndex, offset: context.startOffset.toString() };
      return new NodeSink(`node:${token}`, handle, join(this.stagingPath, `${token}.part`), join(this.stagingPath, `${token}.json`), final, metadata, context.startOffset, checkpoint !== undefined, async () => { await this.finalPath(path); }, () => { this.active.delete(path.toUpperCase()); });
    } catch (error) {
      await handle?.close(); if (created && token) await remove(join(this.stagingPath, `${token}.part`)); this.active.delete(path.toUpperCase()); throw error;
    }
  }
  async verifyCommitted(record: FileResumeRecord, signal?: AbortSignal): Promise<boolean> {
    try {
      throwIfAborted(signal); if (record.status !== 'committed' || !record.receipt || record.sha256 !== record.receipt.sha256 || record.size !== record.receipt.size || record.offset !== record.size) return false;
      const path = normalizeRelativePath(record.receipt.path); const final = await this.finalPath(path, signal);
      const stat = await lstat(final, { bigint: true }); regular(stat); if (stat.size !== record.size) return false;
      const source = await FileSource.open(final); const hash = createSha256();
      try { for (let offset = 0n; offset < source.size;) { const bytes = await source.read(offset, MAX_IO_BYTES, signal); hash.update(bytes); offset += BigInt(bytes.byteLength); } return hash.digestHex() === record.sha256; }
      finally { hash.destroy(); await source.close(); }
    } catch { throwIfAborted(signal); return false; }
  }
}

class NodeSink implements WritableSink {
  private readonly serial = new BoundedSerial();
  private accepted: bigint;
  private written: bigint;
  private durable: bigint;
  private state: 'open' | 'closing' | 'committed' | 'aborted' = 'open';
  private closed = false;
  private cleanup: Promise<void> | undefined;
  private commitTask: Promise<CommitReceipt> | undefined;
  constructor(readonly id: string, private readonly handle: FileHandle, private readonly tempPath: string, private readonly checkpointPath: string, private readonly finalPath: string, private readonly metadata: Checkpoint, offset: bigint, recovered: boolean, private readonly assertDestination: () => Promise<void>, private readonly release: () => void) {
    this.accepted = this.written = offset; this.durable = recovered ? offset : 0n;
  }
  private async assertTemp(): Promise<void> {
    const stat = await lstat(this.tempPath, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || identity(stat) !== this.metadata.temp || stat.nlink !== 1n || (!this.closed && identity(await this.handle.stat({ bigint: true })) !== this.metadata.temp)) throw new TransferError('WRITE_FAILED', 'Temporary object identity changed');
  }
  async write(offset: bigint, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    if (this.state !== 'open' || offset !== this.accepted || bytes.byteLength === 0 || bytes.byteLength > MAX_IO_BYTES || offset + BigInt(bytes.byteLength) > BigInt(this.metadata.size)) throw new TransferError('WRITE_FAILED', 'Invalid sequential bounded write');
    const result = this.serial.run(bytes.byteLength, async () => {
      throwIfAborted(signal); if (this.state === 'aborted') throw new TransferError('CANCELLED', 'Sink aborted');
      await this.assertTemp(); let written = 0;
      while (written < owned!.byteLength) {
        throwIfAborted(signal); const result = await this.handle.write(owned!, written, owned!.byteLength - written, Number(offset) + written);
        if (!result.bytesWritten) throw new TransferError('WRITE_FAILED', 'Zero-length disk write'); written += result.bytesWritten;
      }
      this.written += BigInt(written);
    });
    const owned = bytes.slice(); this.accepted += BigInt(bytes.byteLength); await result;
  }
  async read(offset: bigint, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array> {
    throwIfAborted(signal);
    if (this.state !== 'open') throw new TransferError('WRITE_FAILED', 'Sink is not open');
    const length = validateRead(offset, maxBytes, this.accepted);
    return this.serial.run(maxBytes, async () => {
      throwIfAborted(signal); await this.assertTemp(); const bytes = new Uint8Array(length); let read = 0;
      while (read < length) {
        throwIfAborted(signal); const result = await this.handle.read(bytes, read, length - read, Number(offset) + read);
        if (!result.bytesRead) throw new TransferError('WRITE_FAILED', 'Checkpoint ended early'); read += result.bytesRead;
      }
      return bytes;
    });
  }
  private async persistCheckpoint(): Promise<bigint> {
    await this.assertTemp(); await this.handle.sync();
    const path = `${this.checkpointPath}.${randomUUID()}.new`; const metadata = { ...this.metadata, offset: this.written.toString() };
    const file = await open(path, 'wx', 0o600);
    try { await file.writeFile(JSON.stringify(metadata)); await file.sync(); } finally { await file.close(); }
    try { await rename(path, this.checkpointPath); } finally { await remove(path); }
    this.durable = this.written; return this.durable;
  }
  async checkpoint(): Promise<bigint> {
    if (this.state !== 'open') throw new TransferError('WRITE_FAILED', 'Sink is not open');
    return this.serial.run(0, async () => this.persistCheckpoint());
  }
  async truncate(offset: bigint): Promise<void> {
    if (this.state !== 'open' || offset < 0n || offset > this.accepted) throw new TransferError('WRITE_FAILED', 'Invalid truncation');
    this.accepted = offset;
    await this.serial.run(0, async () => {
      await this.assertTemp(); await this.handle.truncate(Number(offset)); this.written = offset;
      // Update the durable record before allowing a later interruption to retain it.
      await this.persistCheckpoint();
    });
  }
  private async closeHandle(): Promise<void> { if (!this.closed) { this.closed = true; await this.handle.close(); } }
  async commit(expected: { size: bigint; sha256: string }, signal?: AbortSignal): Promise<CommitReceipt> {
    throwIfAborted(signal); validateExpected(expected, BigInt(this.metadata.size));
    if (this.state !== 'open') throw new TransferError('COMMIT_FAILED', 'Sink is not open');
    this.state = 'closing';
    this.commitTask = this.finishCommit(expected, signal); return this.commitTask;
  }
  private checkCancellation(signal?: AbortSignal): void {
    throwIfAborted(signal); if (this.state === 'aborted') throw new TransferError('CANCELLED', 'Sink aborted');
  }
  private async finishCommit(expected: { size: bigint; sha256: string }, signal?: AbortSignal): Promise<CommitReceipt> {
    await this.serial.drain(); this.checkCancellation(signal); await this.assertTemp();
    const hash = createSha256();
    try {
      if (this.written !== expected.size || (await this.handle.stat({ bigint: true })).size !== expected.size) throw new TransferError('HASH_MISMATCH', 'Temporary file size mismatch');
      const buffer = new Uint8Array(MAX_IO_BYTES);
      for (let offset = 0n; offset < this.written;) {
        throwIfAborted(signal); const length = Number(this.written - offset < BigInt(MAX_IO_BYTES) ? this.written - offset : BigInt(MAX_IO_BYTES));
        const { bytesRead } = await this.handle.read(buffer, 0, length, Number(offset));
        if (!bytesRead) throw new TransferError('HASH_MISMATCH', 'Temporary file ended early'); hash.update(buffer.subarray(0, bytesRead)); offset += BigInt(bytesRead);
      }
      if (hash.digestHex() !== expected.sha256) throw new TransferError('HASH_MISMATCH', 'Temporary file hash mismatch');
      this.checkCancellation(signal); await this.handle.sync(); await this.assertTemp(); await this.assertDestination(); await this.closeHandle(); this.checkCancellation(signal);
      // Hard-link publication is atomic and fails if another file already owns the final path.
      await link(this.tempPath, this.finalPath); this.state = 'committed'; this.release();
      try { await remove(this.tempPath); await remove(this.checkpointPath); }
      catch (cause) { throw new TransferError('COMMIT_UNCERTAIN', 'File published but staging cleanup failed', { cause }); }
      return { path: this.metadata.path, size: expected.size, sha256: expected.sha256 };
    } finally { hash.destroy(); }
  }
  async abort(options: { preserveCheckpoint: boolean }): Promise<void> {
    if (this.state === 'committed') return;
    if (this.cleanup) return this.cleanup;
    this.state = 'aborted';
    this.cleanup = (async () => {
      await this.commitTask?.catch(() => undefined);
      if (this.state === 'committed') return;
      await this.serial.drain();
      try {
        if (options.preserveCheckpoint && !this.closed && await exists(this.checkpointPath)) {
          await this.assertTemp(); await this.handle.truncate(Number(this.durable)); await this.handle.sync(); await this.closeHandle();
        } else { if (await exists(this.tempPath)) await this.assertTemp(); await this.closeHandle(); await remove(this.tempPath); await remove(this.checkpointPath); }
      } catch (cause) { throw new TransferError('CLEANUP_FAILED', 'Failed to clean temporary file', { cause }); }
      finally { try { await this.closeHandle(); } finally { this.release(); } }
    })();
    return this.cleanup;
  }
}
