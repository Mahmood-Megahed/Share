// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildManifest, type IncomingTransfer, type ProgressSnapshot } from '@lantern/transfer-core';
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
    getBatteryOptimizationStatus: vi.fn(async () => ({ ignoring: false })),
    requestBatteryOptimizationExemption: vi.fn(async () => {}),
    checkDownloadsStorage: vi.fn(async () => ({ downloadsWritable: true, freeBytes: '1000000000' })),
    uploadHttp: vi.fn(async () => ({ size: '0', sha256: '0'.repeat(64) })),
    downloadHttp: vi.fn(async () => ({ uri: 'content://download/1', path: 'file', size: '0', sha256: '0'.repeat(64) })),
    setHttpPaused: vi.fn(async () => {}),
    cancelHttp: vi.fn(async () => {}),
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

  it('coalesces thirty-two 16 KiB chunks into one 512 KiB bridge write and owns buffered bytes', async () => {
    const plugin = storageBridge();
    const sink = await open(plugin, 524_288);
    const chunk = new Uint8Array(16_384).fill(7);
    await sink.write(0n, chunk);
    chunk.fill(9);
    for (let index = 1; index < 31; index++) await sink.write(BigInt(index * chunk.length), chunk);
    expect(plugin.writeChunk).not.toHaveBeenCalled();
    await sink.write(507_904n, chunk);
    expect(plugin.writeChunk).toHaveBeenCalledOnce();
    const [write] = vi.mocked(plugin.writeChunk).mock.calls[0]!;
    expect(write.offset).toBe('0');
    const decoded = atob(write.data);
    expect(decoded.length).toBe(524_288);
    expect(decoded.charCodeAt(0)).toBe(7);
    expect(decoded.charCodeAt(16_384)).toBe(9);
    expect(plugin.checkpointDestination).not.toHaveBeenCalled();
  });

  it('flushes a sparse tail after 100 ms and never leaves a repeated timer', async () => {
    vi.useFakeTimers();
    const plugin = storageBridge();
    const sink = await open(plugin, 3);
    await sink.write(0n, new Uint8Array([1, 2, 3]));
    await vi.advanceTimersByTimeAsync(99);
    expect(plugin.writeChunk).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(plugin.writeChunk).toHaveBeenCalledWith({ handle: 'sink-1', offset: '0', data: btoa('\x01\x02\x03') });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds uneven batches at 512 KiB and preserves sequential offsets', async () => {
    const plugin = storageBridge();
    const sink = await open(plugin, 589_824);
    await sink.write(0n, new Uint8Array(262_144).fill(1));
    await sink.write(262_144n, new Uint8Array(196_608).fill(2));
    await sink.write(458_752n, new Uint8Array(131_072).fill(3));
    await sink.flush?.();
    expect(vi.mocked(plugin.writeChunk).mock.calls.map(([write]) => [write.offset, atob(write.data).length])).toEqual([
      ['0', 458_752], ['458752', 131_072],
    ]);
    const first = atob(vi.mocked(plugin.writeChunk).mock.calls[0]![0].data);
    expect(first.charCodeAt(262_143)).toBe(1);
    expect(first.charCodeAt(262_144)).toBe(2);
    expect(atob(vi.mocked(plugin.writeChunk).mock.calls[1]![0].data).charCodeAt(0)).toBe(3);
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
    await vi.advanceTimersByTimeAsync(100);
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
    await vi.advanceTimersByTimeAsync(100);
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
    await vi.advanceTimersByTimeAsync(100);
    await expect(sink.checkpoint!()).rejects.toThrow('Disk full');
    await expect(sink.commit({ size: 3n, sha256: 'a'.repeat(64) })).rejects.toThrow('Disk full');
    expect(plugin.checkpointDestination).not.toHaveBeenCalled();
    expect(plugin.commitDestination).not.toHaveBeenCalled();
    expect(plugin.abortDestination).toHaveBeenCalledOnce();
  });

  it('keeps threshold write acknowledgement pending until native storage completes', async () => {
    let finishWrite!: () => void;
    let started!: () => void;
    const start = new Promise<void>((resolve) => { started = resolve; });
    const plugin = storageBridge({ writeChunk: vi.fn(async () => {
      started();
      await new Promise<void>((resolve) => { finishWrite = resolve; });
    }) });
    const sink = await open(plugin, 524_288);
    await sink.write(0n, new Uint8Array(262_144));
    let acknowledged = false;
    const write = sink.write(262_144n, new Uint8Array(262_144)).then(() => { acknowledged = true; });
    await start;
    expect(acknowledged).toBe(false);
    finishWrite();
    await write;
    expect(acknowledged).toBe(true);
  });

  it('flushes at 100 ms from the first buffered chunk even if more bytes arrive', async () => {
    vi.useFakeTimers();
    const plugin = storageBridge();
    const sink = await open(plugin, 2);
    await sink.write(0n, new Uint8Array([1]));
    await vi.advanceTimersByTimeAsync(99);
    await sink.write(1n, new Uint8Array([2]));
    expect(plugin.writeChunk).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(plugin.writeChunk).toHaveBeenCalledExactlyOnceWith({ handle: 'sink-1', offset: '0', data: btoa('\x01\x02') });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('serializes a timer batch and a following threshold batch with exact byte order', async () => {
    vi.useFakeTimers();
    let finishFirst!: () => void;
    const plugin = storageBridge({ writeChunk: vi.fn()
      .mockImplementationOnce(async () => new Promise<void>((resolve) => { finishFirst = resolve; }))
      .mockResolvedValue(undefined) });
    const sink = await open(plugin, 524_291);
    await sink.write(0n, new Uint8Array([1, 2, 3]));
    await vi.advanceTimersByTimeAsync(100);
    await sink.write(3n, new Uint8Array(262_144).fill(4));
    const second = sink.write(262_147n, new Uint8Array(262_144).fill(5));
    expect(plugin.writeChunk).toHaveBeenCalledOnce();
    finishFirst();
    await second;
    const writes = vi.mocked(plugin.writeChunk).mock.calls.map(([write]) => write);
    expect(writes.map((write) => [write.offset, atob(write.data).length])).toEqual([['0', 3], ['3', 524_288]]);
    const batch = atob(writes[1]!.data);
    expect(batch.charCodeAt(262_143)).toBe(4);
    expect(batch.charCodeAt(262_144)).toBe(5);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects a failed threshold batch and every later persistence barrier', async () => {
    const plugin = storageBridge({ writeChunk: vi.fn(async () => { throw new Error('Disk full'); }) });
    const sink = await open(plugin, 524_289);
    await sink.write(0n, new Uint8Array(262_144));
    await expect(sink.write(262_144n, new Uint8Array(262_144))).rejects.toThrow('Disk full');
    await expect(sink.write(524_288n, new Uint8Array([1]))).rejects.toThrow('Disk full');
    await expect(sink.flush!()).rejects.toThrow('Disk full');
    await expect(sink.checkpoint!()).rejects.toThrow('Disk full');
    expect(plugin.writeChunk).toHaveBeenCalledOnce();
    expect(plugin.checkpointDestination).not.toHaveBeenCalled();
    await sink.abort({ preserveCheckpoint: false });
    expect(plugin.abortDestination).toHaveBeenCalledOnce();
  });

  it('waits for an in-flight commit receipt before finishing abort cleanup', async () => {
    let finishCommit!: () => void;
    let commitStarted!: () => void;
    const started = new Promise<void>((resolve) => { commitStarted = resolve; });
    const plugin = storageBridge({ commitDestination: vi.fn(async ({ size, sha256 }) => {
      commitStarted();
      await new Promise<void>((resolve) => { finishCommit = resolve; });
      return { path: 'file.bin', uri: 'content://downloads/file', size, sha256 };
    }) });
    const sink = await open(plugin, 3);
    await sink.write(0n, new Uint8Array([1, 2, 3]));
    const commit = sink.commit({ size: 3n, sha256: 'a'.repeat(64) });
    await started;
    let aborted = false;
    const abort = sink.abort({ preserveCheckpoint: false }).then(() => { aborted = true; });
    await Promise.resolve();
    expect(aborted).toBe(false);
    finishCommit();
    await Promise.all([commit, abort]);
    expect(aborted).toBe(true);
    expect(plugin.abortDestination).not.toHaveBeenCalled();
    expect(plugin.checkpointDestination).not.toHaveBeenCalled();
  });

  it('closes failed preserved staging and shares the cleanup across repeated aborts', async () => {
    vi.useFakeTimers();
    let finishAbort!: () => void;
    let abortStarted!: () => void;
    const started = new Promise<void>((resolve) => { abortStarted = resolve; });
    const plugin = storageBridge({
      writeChunk: vi.fn(async () => { throw new Error('Disk full'); }),
      abortDestination: vi.fn(async () => {
        abortStarted();
        await new Promise<void>((resolve) => { finishAbort = resolve; });
      }),
    });
    const sink = await open(plugin, 3);
    await sink.write(0n, new Uint8Array([1, 2, 3]));
    await vi.advanceTimersByTimeAsync(100);
    const abort = sink.abort({ preserveCheckpoint: true });
    const failed = expect(abort).rejects.toThrow('Disk full');
    await started;
    const repeated = sink.abort({ preserveCheckpoint: true });
    const repeatedFailure = expect(repeated).rejects.toThrow('Disk full');
    expect(plugin.checkpointDestination).not.toHaveBeenCalled();
    expect(plugin.abortDestination).toHaveBeenCalledOnce();
    finishAbort();
    await Promise.all([failed, repeatedFailure]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits for an in-flight batch before abort deletes the staging file', async () => {
    let finishWrite!: () => void;
    const plugin = storageBridge({ writeChunk: vi.fn(async () => new Promise<void>((resolve) => { finishWrite = resolve; })) });
    const sink = await open(plugin, 524_288);
    await sink.write(0n, new Uint8Array(262_144));
    const write = sink.write(262_144n, new Uint8Array(262_144));
    await vi.waitFor(() => expect(plugin.writeChunk).toHaveBeenCalledOnce());
    const abort = sink.abort({ preserveCheckpoint: false });
    await Promise.resolve();
    expect(plugin.abortDestination).not.toHaveBeenCalled();
    finishWrite();
    await Promise.all([write, abort]);
    expect(plugin.abortDestination).toHaveBeenCalledOnce();
  });
});

describe('Android selected-file storage', () => {
  const entries = [
    { kind: 'file' as const, fileIndex: 0, path: 'large.bin', size: '1000', mime: '' },
    { kind: 'file' as const, fileIndex: 1, path: 'small.bin', size: '5', mime: '' },
  ];
  const context = { transferId: 'selected', attempt: 0, startOffset: 0n, resume: undefined };
  function offer(): IncomingTransfer {
    return { transferId: 'selected', manifest: buildManifest(entries), peerIdentity: 'peer', resume: false, signal: new AbortController().signal };
  }

  it('checks selected sizes with staging allowance and only opens selected original indices', async () => {
    const plugin = storageBridge({ getAvailableStorageBytes: vi.fn(async () => ({ bytes: '52428810' })) });
    const adapter = new AndroidStorageAdapter(plugin);
    const incoming = offer();
    await adapter.prepare(incoming, false, [1]);
    expect(plugin.createDestination).not.toHaveBeenCalled();
    await expect(adapter.openFile(entries[0]!, context)).rejects.toThrow('not selected');
    const selected = await adapter.openFile(entries[1]!, context);
    expect(plugin.createDestination).toHaveBeenCalledExactlyOnceWith({ path: 'small.bin', size: '5', mime: '' });
    expect(incoming.manifest.entries.filter((entry) => entry.kind === 'file').map((entry) => entry.fileIndex)).toEqual([0, 1]);
    await selected.abort({ preserveCheckpoint: false });
  });

  it('rejects insufficient selected space and still checks the full size when selection is omitted', async () => {
    const plugin = storageBridge({ getAvailableStorageBytes: vi.fn(async () => ({ bytes: '52428809' })) });
    const adapter = new AndroidStorageAdapter(plugin);
    await expect(adapter.prepare(offer(), false, [1])).rejects.toThrow();
    await expect(adapter.prepare(offer())).rejects.toThrow();
    expect(plugin.createDestination).not.toHaveBeenCalled();
  });

  it.each([[], [2], [1, 1], [-1], [0.5]].map((indices) => ({ indices })))('rejects invalid selection $indices before querying or allocating storage', async ({ indices }) => {
    const plugin = storageBridge();
    await expect(new AndroidStorageAdapter(plugin).prepare(offer(), false, indices)).rejects.toThrow('Invalid native file selection');
    expect(plugin.getAvailableStorageBytes).not.toHaveBeenCalled();
    expect(plugin.createDestination).not.toHaveBeenCalled();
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

  it.each(['stop', 'complete'] as const)('starts the next batch after delayed %s cleanup and keeps its cancellation listener', async (finish) => {
    let release: () => void = () => {};
    const removed = new Promise<void>((resolve) => { release = resolve; });
    const events: string[] = [];
    let cancel: (() => void) | undefined;
    let listeners = 0;
    const plugin: AndroidTransferServicePlugin = {
      requestNotificationPermission: async () => {},
      start: async () => { events.push('start'); },
      stop: async () => { events.push('stop'); },
      complete: async () => { events.push('complete'); },
      progress: async () => {},
      addListener: async (_event, callback) => { cancel = callback; const index = listeners++; return { remove: async () => { if (index === 0) await removed; } }; },
    };
    const adapter = new AndroidTransferServiceAdapter(plugin);
    await adapter.start(() => {});
    const closing = finish === 'stop' ? adapter.stop() : adapter.complete(1, 'first.bin');
    const nextCancel = vi.fn();
    const starting = adapter.start(nextCancel);
    release(); await Promise.all([closing, starting]);
    expect(events).toEqual(['start', finish, 'start']);
    cancel?.(); expect(nextCancel).toHaveBeenCalledOnce();
    await adapter.stop();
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
