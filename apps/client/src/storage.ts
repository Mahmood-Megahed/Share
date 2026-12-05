import { desktopBridge } from './desktop-bridge';
import { preflightNativeStorage } from './storage-preflight';
import { normalizeRelativePath, createSha256, type FileEntry, type IncomingTransfer, type WritableDestination, type WritableSink } from '@lantern/transfer-core';
import { checkAvailableStorage } from './transfer-presentation';

export interface ReceivedFile { fileIndex: number; path: string; name: string; size: number; mime: string; file: File; }

type PickerWindow = Window & { showDirectoryPicker?: (options: { mode: 'readwrite' }) => Promise<FileSystemDirectoryHandle> };

export class ReceiverStorage {
  private root: FileSystemDirectoryHandle | undefined;
  private browser = false;
  private rootName = '';
  private parent: FileSystemDirectoryHandle | undefined;
  private preparing: Promise<void> | undefined;
  private cleanupTask: Promise<void> | undefined;
  private selectedFiles: readonly FileEntry[] = [];
  readonly destination: WritableDestination = {
    capabilities: { streamToDisk: true, commitReceipt: true, preserveDirectories: true, resume: true, durableCheckpoint: true },
    createDirectory: async (path, signal) => { signal?.throwIfAborted(); await this.directory(path); },
    verifyCommitted: async (record, signal) => {
      signal?.throwIfAborted();
      const handle = await this.fileHandle(record.sinkId.slice(this.rootName.length + 1));
      return this.verifyFile(handle, record.size, record.sha256 ?? '', signal);
    },
    openFile: async (entry, context, signal): Promise<WritableSink> => {
      signal?.throwIfAborted();
      const path = normalizeRelativePath(entry.path);
      const handle = await this.fileHandle(path, !context.resume);
      const id = `${this.rootName}/${path}`;
      if (context.resume && context.resume.sinkId !== id) throw new Error('Checkpoint destination mismatch');
      let written = context.startOffset;
      let committed = false;
      let aborted = false;
      return {
        id,
        write: async (offset, bytes, writeSignal) => {
          writeSignal?.throwIfAborted();
          if (aborted || committed || offset !== written || offset + BigInt(bytes.length) > BigInt(entry.size)) throw new Error('Invalid staging offset');
          const stream = await handle.createWritable({ keepExistingData: true });
          try { await stream.seek(Number(offset)); await stream.write(bytes.slice().buffer); await stream.close(); }
          catch (error) { await stream.abort().catch(() => undefined); throw error; }
          written += BigInt(bytes.length);
        },
        read: async (offset, length, readSignal) => { readSignal?.throwIfAborted(); return new Uint8Array(await (await handle.getFile()).slice(Number(offset), Number(offset) + length).arrayBuffer()); },
        checkpoint: async () => written,
        truncate: async (offset) => {
          const stream = await handle.createWritable({ keepExistingData: true });
          try { await stream.truncate(Number(offset)); await stream.close(); written = offset; }
          catch (error) { await stream.abort().catch(() => undefined); throw error; }
        },
        commit: async (expected, commitSignal) => {
          if (!await this.verifyFile(handle, expected.size, expected.sha256, commitSignal)) throw new Error('Staging integrity mismatch');
          committed = true;
          return { path, ...expected };
        },
        abort: async ({ preserveCheckpoint }) => {
          aborted = true;
          if (!committed && !preserveCheckpoint) {
            const segments = path.split('/'); const name = segments.pop();
            if (name) await (await this.directory(segments.join('/'))).removeEntry(name);
          }
        },
      };
    },
  };

  private async verifyFile(handle: FileSystemFileHandle, size: bigint, digest: string, signal?: AbortSignal): Promise<boolean> {
    const file = await handle.getFile(); const hash = createSha256();
    try {
      for (let offset = 0; offset < file.size; offset += 65536) { signal?.throwIfAborted(); hash.update(new Uint8Array(await file.slice(offset, offset + 65536).arrayBuffer())); }
      signal?.throwIfAborted();
      return BigInt(file.size) === size && hash.digestHex() === digest;
    } finally { hash.destroy(); }
  }
  private async fileHandle(path: string, create = false): Promise<FileSystemFileHandle> {
    const segments = normalizeRelativePath(path).split('/'); const name = segments.pop();
    if (!name) throw new Error('Missing destination name');
    return (await this.directory(segments.join('/'))).getFileHandle(name, { create });
  }

  async prepare(offer: IncomingTransfer, automatic = false, acceptedFileIndices: readonly number[] | undefined = offer.acceptedFileIndices): Promise<void> {
    const files = offer.manifest.entries.filter((entry): entry is FileEntry => entry.kind === 'file');
    if (acceptedFileIndices && (!acceptedFileIndices.length || new Set(acceptedFileIndices).size !== acceptedFileIndices.length || acceptedFileIndices.some((index) => !files.some((file) => file.fileIndex === index)))) throw new Error('Invalid accepted file indices');
    this.selectedFiles = acceptedFileIndices ? files.filter((file) => acceptedFileIndices.includes(file.fileIndex)) : files;
    if (desktopBridge()) await preflightNativeStorage(offer.manifest, acceptedFileIndices);
    this.preparing = this.prepareDestination(offer, automatic);
    try { await this.preparing; }
    catch (error) { await this.cleanup(); throw error; }
  }

  private async prepareDestination(offer: IncomingTransfer, automatic: boolean): Promise<void> {
    // Call the picker before the first await to retain the Accept button gesture.
    const picker = (window as PickerWindow).showDirectoryPicker;
    const picked = automatic || offer.resume || typeof navigator.storage?.getDirectory === 'function' ? undefined : picker?.call(window, { mode: 'readwrite' });
    const authorized = offer.resume && this.root !== undefined;
    this.rootName = `LanShare-${offer.transferId}`;
    const estimate = await navigator.storage?.estimate?.().catch(() => undefined);
    const available = estimate?.quota === undefined || !Number.isFinite(estimate.quota) || !Number.isFinite(estimate.usage ?? 0) ? undefined : BigInt(Math.max(0, Math.floor(estimate.quota - (estimate.usage ?? 0))));
    const retained = offer.resume ? await this.stagedBytes() : 0n;
    const totalBytes = this.selectedFiles.reduce((total, file) => total + BigInt(file.size), 0n);
    checkAvailableStorage(totalBytes > retained ? totalBytes - retained : 0n, available);
    if (authorized) { offer.signal.throwIfAborted(); return; }
    if (picked) {
      const directory = await picked;
      offer.signal.throwIfAborted();
      this.parent = directory;
      this.root = await directory.getDirectoryHandle(this.rootName, { create: true });
      this.browser = false;
    } else {
      if (!navigator.storage?.getDirectory || !('serviceWorker' in navigator)) throw new Error('UNSUPPORTED_STORAGE');
      const registration = await navigator.serviceWorker.register('/download-worker.js', { scope: '/' });
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => { navigator.serviceWorker.removeEventListener('controllerchange', changed); reject(new Error('Download worker did not activate')); }, 5000);
          function changed() { clearTimeout(timer); navigator.serviceWorker.removeEventListener('controllerchange', changed); resolve(); }
          navigator.serviceWorker.addEventListener('controllerchange', changed);
          registration.active?.postMessage('claim');
        });
      }
      offer.signal.throwIfAborted();
      const root = await navigator.storage.getDirectory();
      const inbox = await root.getDirectoryHandle('lantern-inbox', { create: true });
      this.parent = inbox;
      offer.signal.throwIfAborted();
      this.root = await inbox.getDirectoryHandle(this.rootName, { create: true });
      this.browser = true;
    }
    offer.signal.throwIfAborted();
  }

  private async stagedBytes(): Promise<bigint> {
    try {
      const root = this.root ?? await (await (await navigator.storage.getDirectory()).getDirectoryHandle('lantern-inbox')).getDirectoryHandle(this.rootName);
      const count = async (directory: FileSystemDirectoryHandle): Promise<bigint> => {
        let bytes = 0n;
        const iterable = directory as FileSystemDirectoryHandle & { values(): AsyncIterableIterator<FileSystemHandle> };
        for await (const handle of iterable.values()) bytes += handle.kind === 'file' ? BigInt((await (handle as FileSystemFileHandle).getFile()).size) : await count(handle as FileSystemDirectoryHandle);
        return bytes;
      };
      return await count(root);
    } catch { return 0n; }
  }

  async cleanup(): Promise<void> {
    if (this.cleanupTask) return this.cleanupTask;
    this.cleanupTask = (async () => {
      await this.preparing?.catch(() => undefined);
      if (!this.parent || !this.root) return;
      try { await this.parent.removeEntry(this.rootName, { recursive: true }); }
      catch (error) { if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error; }
      this.root = undefined;
    })();
    try { await this.cleanupTask; }
    catch (error) { this.cleanupTask = undefined; throw error; }
  }

  async completedFiles(): Promise<ReceivedFile[]> {
    if (!this.browser) return [];
    return Promise.all(this.selectedFiles.map(async (entry) => {
      const stored = await (await this.fileHandle(entry.path)).getFile();
      const name = entry.path.split('/').at(-1) ?? entry.path;
      // Wrapping the disk-backed File preserves lazy reads and restores the sender's MIME.
      const file = new File([stored], name, { type: entry.mime, lastModified: stored.lastModified });
      return { fileIndex: entry.fileIndex, path: entry.path, name, size: file.size, mime: file.type, file };
    }));
  }

  get downloadUrl(): string | undefined { return this.browser ? `/__lantern_download/${this.rootName}` : undefined; }

  private async directory(path: string): Promise<FileSystemDirectoryHandle> {
    if (!this.root) throw new Error('Destination not authorized');
    let parent = this.root;
    if (path) for (const part of normalizeRelativePath(path).split('/')) parent = await parent.getDirectoryHandle(part, { create: true });
    return parent;
  }
}
