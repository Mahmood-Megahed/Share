import { normalizeRelativePath, type IncomingTransfer } from '@lantern/transfer-core';
import { BrowserWritableDestination, type BrowserFileTarget } from '@lantern/transfer-core/browser';

type PickerWindow = Window & { showDirectoryPicker?: (options: { mode: 'readwrite' }) => Promise<FileSystemDirectoryHandle> };

export class ReceiverStorage {
  private root: FileSystemDirectoryHandle | undefined;
  private browser = false;
  private rootName = '';
  readonly destination = new BrowserWritableDestination({
    streamToDisk: true,
    createDirectory: async (path, signal) => { signal?.throwIfAborted(); await this.directory(path); },
    openFile: async (entry, _context, signal): Promise<BrowserFileTarget> => {
      signal?.throwIfAborted();
      const segments = normalizeRelativePath(entry.path).split('/');
      const name = segments.pop()!;
      const parent = await this.directory(segments.join('/'));
      signal?.throwIfAborted();
      const handle = await parent.getFileHandle(name, { create: true });
      const stream = await handle.createWritable();
      return {
        id: `${this.rootName}/${entry.path}`, stream,
        commit: async (expected, commitSignal) => {
          commitSignal?.throwIfAborted();
          const file = await handle.getFile();
          if (BigInt(file.size) !== expected.size) throw new Error('Destination size mismatch');
          return { path: entry.path, ...expected };
        },
        delete: () => parent.removeEntry(name),
      };
    },
  });

  async prepare(offer: IncomingTransfer): Promise<void> {
    // Call the picker before the first await to retain the Accept button gesture.
    const picker = (window as PickerWindow).showDirectoryPicker;
    const picked = picker?.call(window, { mode: 'readwrite' });
    this.rootName = `Lantern-${offer.transferId}`;
    if (picked) {
      const directory = await picked;
      offer.signal.throwIfAborted();
      this.root = await directory.getDirectoryHandle(this.rootName, { create: true });
      this.browser = false;
    } else {
      if (!navigator.storage?.getDirectory || !('serviceWorker' in navigator)) throw new Error('UNSUPPORTED_STORAGE');
      const estimate = await navigator.storage.estimate();
      if (estimate.quota !== undefined && Number(offer.manifest.totalBytes) > estimate.quota - (estimate.usage ?? 0)) throw new Error('Not enough browser disk space');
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
      this.root = await inbox.getDirectoryHandle(this.rootName, { create: true });
      this.browser = true;
    }
    offer.signal.throwIfAborted();
  }

  get downloadUrl(): string | undefined { return this.browser ? `/__lantern_download/${this.rootName}` : undefined; }

  private async directory(path: string): Promise<FileSystemDirectoryHandle> {
    if (!this.root) throw new Error('Destination not authorized');
    let parent = this.root;
    if (path) for (const part of normalizeRelativePath(path).split('/')) parent = await parent.getDirectoryHandle(part, { create: true });
    return parent;
  }
}
