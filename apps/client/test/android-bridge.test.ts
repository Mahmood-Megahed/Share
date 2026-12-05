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
  vi.useRealTimers();
  vi.restoreAllMocks();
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

describe('Android receive batching', () => {
  const context = { transferId: 'transfer-1', attempt: 0, startOffset: 0n, resume: undefined };
  function open(plugin: AndroidStoragePlugin, size: number) {
    return new AndroidStorageAdapter(plugin).openFile({ kind: 'file', path: 'file.bin', fileIndex: 0, size: String(size), mime: 'application/octet-stream' }, context);
  }

  it('coalesces sixteen 16 KiB chunks into one 256 KiB bridge write and owns buffered bytes', async () => {
    const plugin = storageBridge();
    const sink = await open(plugin, 262_144);
    const chunk = new Uint8Array(16_384).fill(7);
    await sink.write(0n, chunk);
    chunk.fill(9);
    for (let index = 1; index < 16; index++) await sink.write(BigInt(index * chunk.length), chunk);
    expect(plugin.writeChunk).toHaveBeenCalledOnce();
    const [write] = vi.mocked(plugin.writeChunk).mock.calls[0]!;
    expect(write.offset).toBe('0');
    const decoded = atob(write.data);
    expect(decoded.length).toBe(262_144);
    expect(decoded.charCodeAt(0)).toBe(7);
    expect(decoded.charCodeAt(16_384)).toBe(9);
    expect(plugin.checkpointDestination).not.toHaveBeenCalled();
  });

  it('flushes a sparse tail after 150 ms and never leaves a repeated timer', async () => {
    vi.useFakeTimers();
    const plugin = storageBridge();
    const sink = await open(plugin, 3);
    await sink.write(0n, new Uint8Array([1, 2, 3]));
    await vi.advanceTimersByTimeAsync(149);
    expect(plugin.writeChunk).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(plugin.writeChunk).toHaveBeenCalledWith({ handle: 'sink-1', offset: '0', data: btoa('\x01\x02\x03') });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds uneven batches at 256 KiB and preserves sequential offsets', async () => {
    const plugin = storageBridge();
    const sink = await open(plugin, 327_680);
    await sink.write(0n, new Uint8Array(196_608));
    await sink.write(196_608n, new Uint8Array(131_072));
    await sink.flush?.();
    expect(vi.mocked(plugin.writeChunk).mock.calls.map(([write]) => [write.offset, atob(write.data).length])).toEqual([
      ['0', 196_608], ['196608', 131_072],
    ]);
  });

  it('keeps explicit flush and checkpoint behind outstanding native writes', async () => {
    let finishWrite!: () => void;
    const events: string[] = [];
    const plugin = storageBridge({
      writeChunk: vi.fn(async () => { events.push('write'); await new Promise<void>((resolve) => { finishWrite = resolve; }); }),
      checkpointDestination: vi.fn(async () => { events.push('checkpoint'); return { offset: '3' }; }),
    });
    const sink = await open(plugin, 3);
    await sink.write(0n, new Uint8Array([1, 2, 3]));
    let flushed = false;
    const flush = sink.flush!().then(() => { flushed = true; });
    const checkpoint = sink.checkpoint!();
    await vi.waitFor(() => expect(events).toEqual(['write']));
    expect(flushed).toBe(false);
    expect(plugin.checkpointDestination).not.toHaveBeenCalled();
    finishWrite();
    await flush;
    expect(await checkpoint).toBe(3n);
    expect(events).toEqual(['write', 'checkpoint']);
  });

  it('flushes the tail before commit and publishes only after its receipt', async () => {
    const events: string[] = [];
    const plugin = storageBridge({
      writeChunk: vi.fn(async () => { events.push('write'); }),
      commitDestination: vi.fn(async ({ size, sha256 }) => { events.push('commit'); return { path: 'file.bin', uri: 'content://downloads/file', size, sha256 }; }),
    });
    const adapter = new AndroidStorageAdapter(plugin);
    const sink = await adapter.openFile({ kind: 'file', path: 'file.bin', fileIndex: 0, size: '3', mime: 'test/mime' }, context);
    await sink.write(0n, new Uint8Array([1, 2, 3]));
    expect(adapter.historyFile).toBeUndefined();
    await sink.commit({ size: 3n, sha256: 'a'.repeat(64) });
    expect(events).toEqual(['write', 'commit']);
    expect(adapter.historyFile).toEqual({ uri: 'content://downloads/file', mime: 'test/mime' });
  });

  it('discards queued bytes on abort and never writes after deletion', async () => {
    vi.useFakeTimers();
    const plugin = storageBridge();
    const sink = await open(plugin, 3);
    await sink.write(0n, new Uint8Array([1, 2, 3]));
    await sink.abort({ preserveCheckpoint: false });
    await vi.advanceTimersByTimeAsync(150);
    expect(plugin.writeChunk).not.toHaveBeenCalled();
    expect(plugin.abortDestination).toHaveBeenCalledOnce();
    await expect(sink.write(3n, new Uint8Array([4]))).rejects.toThrow('Invalid native destination write');
  });

  it('flushes and checkpoints interrupted bytes then syncs/closes without deleting staging', async () => {
    vi.useFakeTimers();
    const events: string[] = [];
    const plugin = storageBridge({
      writeChunk: vi.fn(async () => { events.push('write'); }),
      checkpointDestination: vi.fn(async ({ close }) => { events.push(close ? 'close' : 'checkpoint'); return { offset: '3' }; }),
    });
    const sink = await open(plugin, 9);
    await sink.write(0n, new Uint8Array([1, 2, 3]));
    await sink.abort({ preserveCheckpoint: true });
    expect(events).toEqual(['write', 'close']);
    expect(plugin.abortDestination).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reopens a resumed sink once at the saved offset and appends from that offset', async () => {
    const plugin = storageBridge({ checkpointDestination: vi.fn(async () => ({ offset: '6' })) });
    const sink = await new AndroidStorageAdapter(plugin).openFile({ kind: 'file', path: 'file.bin', fileIndex: 0, size: '6', mime: '' }, {
      ...context, startOffset: 3n,
      resume: { fileIndex: 0, status: 'partial', offset: 3n, size: 6n, sinkId: 'sink-1', sha256: null, attempt: 0, mismatchRetries: 0 },
    });
    expect(plugin.reopenDestination).toHaveBeenCalledExactlyOnceWith({ handle: 'sink-1', offset: '3' });
    await sink.write(3n, new Uint8Array([4, 5, 6]));
    expect(await sink.checkpoint!()).toBe(6n);
    expect(plugin.writeChunk).toHaveBeenCalledWith({ handle: 'sink-1', offset: '3', data: btoa('\x04\x05\x06') });
  });

  it('flushes before reading and resets the sequential offset after truncation', async () => {
    const events: string[] = [];
    const plugin = storageBridge({
      writeChunk: vi.fn(async ({ offset }) => { events.push(`write:${offset}`); }),
      readDestination: vi.fn(async () => { events.push('read'); return { data: btoa('\x01\x02\x03') }; }),
      checkpointDestination: vi.fn(async () => { events.push('checkpoint'); return { offset: '3' }; }),
      reopenDestination: vi.fn(async ({ offset }) => { events.push(`truncate:${offset}`); return { handle: 'sink-1', path: 'file.bin' }; }),
    });
    const sink = await open(plugin, 6);
    await sink.write(0n, new Uint8Array([1, 2, 3]));
    expect(await sink.read!(0n, 3)).toEqual(new Uint8Array([1, 2, 3]));
    await sink.truncate!(1n);
    await expect(sink.write(3n, new Uint8Array([4]))).rejects.toThrow('Invalid native destination write');
    await sink.write(1n, new Uint8Array([7, 8]));
    await sink.flush!();
    expect(events).toEqual(['write:0', 'read', 'checkpoint', 'truncate:1', 'write:1']);
  });

  it('does not enqueue aborted, nonsequential, oversized, or beyond-end writes', async () => {
    vi.useFakeTimers();
    const plugin = storageBridge();
    const sink = await open(plugin, 3);
    const controller = new AbortController();
    controller.abort();
    await expect(sink.write(0n, new Uint8Array([1]), controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    await expect(sink.write(1n, new Uint8Array([1]))).rejects.toThrow('Invalid native destination write');
    await expect(sink.write(0n, new Uint8Array(262_145))).rejects.toThrow('Invalid native destination write');
    await expect(sink.write(0n, new Uint8Array(4))).rejects.toThrow('Invalid native destination write');
    await vi.advanceTimersByTimeAsync(150);
    expect(plugin.writeChunk).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects native checkpoints that overstate or understate the flushed offset', async () => {
    for (const offset of ['2', '4']) {
      const sink = await open(storageBridge({ checkpointDestination: vi.fn(async () => ({ offset })) }), 3);
      await sink.write(0n, new Uint8Array([1, 2, 3]));
      await expect(sink.checkpoint!()).rejects.toThrow('invalid checkpoint offset');
      await sink.abort({ preserveCheckpoint: false });
    }
  });

  it('surfaces timed bridge failures at the next barrier without publishing or advancing a checkpoint', async () => {
    vi.useFakeTimers();
    const plugin = storageBridge({ writeChunk: vi.fn(async () => { throw new Error('Disk full'); }) });
    const sink = await open(plugin, 3);
    await sink.write(0n, new Uint8Array([1, 2, 3]));
    await vi.advanceTimersByTimeAsync(150);
    await expect(sink.checkpoint!()).rejects.toThrow('Disk full');
    await expect(sink.commit({ size: 3n, sha256: 'a'.repeat(64) })).rejects.toThrow('Disk full');
    expect(plugin.checkpointDestination).not.toHaveBeenCalled();
    expect(plugin.commitDestination).not.toHaveBeenCalled();
    expect(plugin.abortDestination).toHaveBeenCalledOnce();
  });

  it('waits for an in-flight batch before abort deletes the staging file', async () => {
    let finishWrite!: () => void;
    const plugin = storageBridge({ writeChunk: vi.fn(async () => new Promise<void>((resolve) => { finishWrite = resolve; })) });
    const sink = await open(plugin, 262_144);
    const write = sink.write(0n, new Uint8Array(262_144));
    await vi.waitFor(() => expect(plugin.writeChunk).toHaveBeenCalledOnce());
    const abort = sink.abort({ preserveCheckpoint: false });
    await Promise.resolve();
    expect(plugin.abortDestination).not.toHaveBeenCalled();
    finishWrite();
    await Promise.all([write, abort]);
    expect(plugin.abortDestination).toHaveBeenCalledOnce();
  });
});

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

  it('starts the foreground service without waiting for the notification permission dialog', async () => {
    const plugin: AndroidTransferServicePlugin = {
      requestNotificationPermission: vi.fn(() => new Promise<void>(() => {})), start: vi.fn(async () => {}),
      complete: vi.fn(async () => {}), progress: vi.fn(async () => {}), stop: vi.fn(async () => {}),
      addListener: vi.fn(async () => ({ remove: vi.fn(async () => {}) })),
    };
    const adapter = new AndroidTransferServiceAdapter(plugin);
    await adapter.start(() => {});
    expect(plugin.start).toHaveBeenCalledOnce();
    await adapter.stop();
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
