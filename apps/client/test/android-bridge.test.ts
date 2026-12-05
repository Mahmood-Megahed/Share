// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProgressSnapshot } from '@lantern/transfer-core';
import { AndroidStorageAdapter, pickNativeSources } from '../src/android-storage';
import type { AndroidStoragePlugin, AndroidTransferServicePlugin } from '../src/android-plugins';
import { AndroidTransferServiceAdapter } from '../src/android-transfer-service';
import { createStorageAdapter } from '../src/platform';
import { saveServerUrl, validateServerUrl } from '../src/server-url';
import { ReceiverStorage } from '../src/storage';

const originalUrl = localStorage.getItem('lantern.serverUrl');
afterEach(() => {
  if (originalUrl === null) localStorage.removeItem('lantern.serverUrl');
  else localStorage.setItem('lantern.serverUrl', originalUrl);
});

function storageBridge(overrides: Partial<AndroidStoragePlugin> = {}): AndroidStoragePlugin {
  return {
    getAvailableStorageBytes: vi.fn(async () => ({ bytes: '1000000000' })),
    checkpointDestination: vi.fn(async () => ({ offset: '0' })),
    readDestination: vi.fn(async () => ({ data: '' })),
    reopenDestination: vi.fn(async () => ({ handle: 'sink-1', path: 'file' })),
    verifyDestination: vi.fn(async () => ({ verified: true })),
    pickFiles: vi.fn(async () => ({ cancelled: false, entries: [] })),
    pickFolder: vi.fn(async () => ({ cancelled: false, entries: [] })),
    readChunk: vi.fn(async ({ length }) => ({ data: btoa('\x01'.repeat(length)) })),
    releaseSource: vi.fn(async () => {}), registerSharedFiles: vi.fn(async () => ({ entries: [] })), registerDirectory: vi.fn(async () => {}),
    createDestination: vi.fn(async ({ path }) => ({ handle: 'sink-1', path })),
    writeChunk: vi.fn(async () => {}),
    commitDestination: vi.fn(async ({ size, sha256 }) => ({ path: 'folder/file.txt', size, sha256 })),
    abortDestination: vi.fn(async () => {}), openFile: vi.fn(async () => {}), showInDownloads: vi.fn(async () => {}),
    ...overrides,
  };
}

describe('Android platform bridge', () => {
  it('selects browser storage on web and native storage on Android', () => {
    expect(createStorageAdapter('web')).toBeInstanceOf(ReceiverStorage);
    expect(createStorageAdapter('android', storageBridge())).toBeInstanceOf(AndroidStorageAdapter);
  });

  it('reads selected files in bounded chunks and releases URI handles', async () => {
    const plugin = storageBridge({
      pickFiles: vi.fn(async () => ({ cancelled: false, entries: [{ kind: 'file' as const, handle: 'source-1', path: 'small.bin', size: '3', mime: 'application/octet-stream' }] })),
      readChunk: vi.fn(async () => ({ data: btoa('\x01\x02\x03') })),
    });
    const tree = await pickNativeSources('files', plugin);
    expect(tree?.manifest.fileCount).toBe(1);
    expect(await tree!.sources[0]!.read(0n, 3)).toEqual(new Uint8Array([1, 2, 3]));
    await tree!.close();
    expect(plugin.readChunk).toHaveBeenCalledWith({ handle: 'source-1', offset: '0', length: 3 });
    expect(plugin.releaseSource).toHaveBeenCalledWith({ handle: 'source-1' });
  });

  it('keeps destination publication behind commit and deletes on abort', async () => {
    const plugin = storageBridge();
    const adapter = new AndroidStorageAdapter(plugin);
    const entry = { kind: 'file' as const, path: 'folder/file.txt', fileIndex: 0, size: '3', mime: 'text/plain' };
    const context = { transferId: 'transfer-1', attempt: 0, startOffset: 0n, resume: undefined };
    const sink = await adapter.openFile(entry, context);
    await sink.write(0n, new Uint8Array([1, 2, 3]));
    expect(plugin.commitDestination).not.toHaveBeenCalled();
    const receipt = await sink.commit({ size: 3n, sha256: 'a'.repeat(64) });
    expect(receipt).toEqual({ path: 'folder/file.txt', size: 3n, sha256: 'a'.repeat(64) });
    expect(plugin.commitDestination).toHaveBeenCalledOnce();

    const aborted = await adapter.openFile(entry, context);
    await aborted.write(0n, new Uint8Array([1, 2, 3]));
    await aborted.abort({ preserveCheckpoint: false });
    expect(plugin.abortDestination).toHaveBeenCalledWith({ handle: 'sink-1' });
  });

  it('starts, reports progress, propagates cancellation, and stops the native service', async () => {
    let cancel: (() => void) | undefined;
    const listener = { remove: vi.fn(async () => {}) };
    const plugin: AndroidTransferServicePlugin = {
      requestNotificationPermission: vi.fn(async () => {}), start: vi.fn(async () => {}),
      complete: vi.fn(async () => {}), progress: vi.fn(async () => {}), stop: vi.fn(async () => {}),
      addListener: vi.fn(async (_event, callback) => { cancel = callback; return listener; }),
    };
    const onCancel = vi.fn();
    const adapter = new AndroidTransferServiceAdapter(plugin);
    await adapter.start(onCancel);
    const snapshot = { bytesTransferred: 10n, totalBytes: 20n, speedBytesPerSec: 5 } as ProgressSnapshot;
    await adapter.progress(snapshot);
    cancel?.();
    await adapter.stop();
    expect(plugin.requestNotificationPermission).toHaveBeenCalledOnce();
    expect(plugin.start).toHaveBeenCalledOnce();
    expect(plugin.progress).toHaveBeenCalledWith({ transferred: '10', total: '20', speedBytesPerSec: 5 });
    expect(onCancel).toHaveBeenCalledOnce();
    expect(listener.remove).toHaveBeenCalledOnce();
    expect(plugin.stop).toHaveBeenCalledOnce();
  });

  it('validates and persists trusted signaling endpoints', () => {
    expect(validateServerUrl(' wss://lan.example/ws ')).toBe('wss://lan.example/ws');
    expect(validateServerUrl('ws://192.168.1.20/ws')).toBe('ws://192.168.1.20/ws');
    expect(() => validateServerUrl('wss://lan.example/other')).toThrow();
    expect(saveServerUrl('wss://lan.example/ws')).toBe('wss://lan.example/ws');
    expect(localStorage.getItem('lantern.serverUrl')).toBe('wss://lan.example/ws');
  });
});
