import { afterEach, expect, it, vi } from 'vitest';
import { buildManifest } from '@lantern/transfer-core';
import type { ServerMessage, SignalingClient } from '@lantern/client-sdk';
import { LanternStorage } from '../src/android-plugins';
import { createNativeSourceTree } from '../src/android-storage';
import { receiveLanHttp, sendLanHttp, type LanStreamOffer } from '../src/lan-stream';
import type { TransferTimingSummary } from '../src/transfer-timing';

vi.mock('../src/server-url', () => ({ nativeAndroid: () => true }));
vi.mock('../src/android-plugins', () => ({ LanternStorage: {
  getAvailableStorageBytes: vi.fn(async () => ({ bytes: '1000000000' })),
  downloadHttp: vi.fn(), uploadHttp: vi.fn(), readChunk: vi.fn(), writeChunk: vi.fn(),
  releaseSource: vi.fn(async () => {}), cancelHttp: vi.fn(async () => {}), setHttpPaused: vi.fn(async () => {}),
  addListener: vi.fn(async () => ({ remove: async () => {} })),
} }));
afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); });
const sha256 = 'a'.repeat(64);
const manifest = buildManifest([{ kind: 'file', fileIndex: 0, path: 'file.bin', size: '8388608', mime: 'application/octet-stream' }]);
const offer = { version: 1, type: 'lan-stream.offer', from: 'peer', sessionId: 'session', transferId: 'transfer', token: 'a'.repeat(32), urls: [`http://192.168.100.12:8787/api/lan-stream/${'a'.repeat(32)}`], entries: [...manifest.entries], manifestHash: manifest.hash } satisfies LanStreamOffer;
function client() {
  const listeners = new Set<(message: ServerMessage) => void>();
  const emit = (message: ServerMessage) => { for (const listener of listeners) listener(message); };
  const complete = () => emit({ version: 1, type: 'lan-stream.complete', from: 'peer', sessionId: 'session', transferId: 'transfer', fileIndex: 0, sha256 });
  const value = {
    currentDevice: { id: 'self' }, currentDevices: [{ id: 'peer', os: 'Windows' }],
    onMessage: (listener: (message: ServerMessage) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    onStatus: () => () => {},
    respondLanStream: () => queueMicrotask(complete), confirmLanStream: vi.fn(), failLanStream: vi.fn(),
    createLanStream: () => queueMicrotask(() => {
      emit(offer);
      emit({ version: 1, type: 'lan-stream.response', from: 'peer', sessionId: 'session', transferId: 'transfer', accept: true, acceptedFileIndices: [0] });
    }),
  };
  return { value: value as unknown as SignalingClient, emit };
}

it.each([1, 4])('retains native %i-stream download telemetry without WebView or per-chunk bridge fallback', async (streams) => {
  vi.stubGlobal('window', {});
  const fetch = vi.fn(() => { throw new Error('Unexpected WebView fetch'); }); vi.stubGlobal('fetch', fetch);
  const timing = { networkTransferMs: 700, hashAndPublishMs: 80, execution: { path: streams === 4 ? 'kotlin-range-download' : 'kotlin-download', streams, bufferBytes: 262144, networkReadMs: 650, diskWriteMs: 60, bytesPerSecond: 0 } } as const;
  vi.mocked(LanternStorage.downloadHttp).mockResolvedValue({ uri: 'content://downloads/1', path: 'file.bin', size: '8388608', sha256, timing });
  const peer = client(); let summary: TransferTimingSummary | undefined;
  await receiveLanHttp(peer.value, offer, manifest, 'ws://192.168.100.12:8787/ws', new AbortController().signal, async () => [0], () => {}, () => {}, undefined, (value) => { summary = value; });
  expect(LanternStorage.downloadHttp).toHaveBeenCalledOnce();
  expect(summary).toMatchObject({ status: 'complete', networkTransferMs: 700, hashAndPublishMs: 80, executions: [timing.execution] });
  expect(fetch).not.toHaveBeenCalled(); expect(LanternStorage.readChunk).not.toHaveBeenCalled(); expect(LanternStorage.writeChunk).not.toHaveBeenCalled();
});

it('reports local desktop reuse without claiming a network stream', async () => {
  const execution = { path: 'desktop-local-reuse', streams: 0 } as const;
  vi.stubGlobal('window', { lanternDesktop: {
    getFreeSpaceBytes: async () => ({ bytes: '1000000000' }),
    onProgress: () => () => {}, cancel: async () => {}, setHttpPaused: async () => {},
    download: async () => ({ savedPath: 'Downloads/file.bin', execution }),
  } });
  let summary: TransferTimingSummary | undefined;
  await receiveLanHttp(client().value, offer, manifest, 'ws://192.168.100.12:8787/ws', new AbortController().signal, async () => [0], () => {}, () => {}, undefined, (value) => { summary = value; });
  expect(summary).toMatchObject({ status: 'complete', executions: [execution] });
  expect(LanternStorage.downloadHttp).not.toHaveBeenCalled();
});

it('retains native upload timings and reads the entire file through one native HTTP operation', async () => {
  vi.stubGlobal('window', {});
  const peer = client();
  const timing = { networkTransferMs: 700, hashAndPublishMs: 80, execution: { path: 'kotlin-upload', streams: 1, bufferBytes: 262144, networkWriteMs: 650, diskReadMs: 60, bytesPerSecond: 0 } } as const;
  vi.mocked(LanternStorage.uploadHttp).mockImplementation(async () => {
    queueMicrotask(() => peer.emit({ version: 1, type: 'lan-stream.received', from: 'peer', sessionId: 'session', transferId: 'transfer', fileIndex: 0, sha256 }));
    return { size: '8388608', sha256, timing };
  });
  const tree = await createNativeSourceTree([{ kind: 'file', handle: 'source', path: 'file.bin', size: '8388608', mime: 'application/octet-stream' }]);
  let summary: TransferTimingSummary | undefined;
  try {
    await sendLanHttp(peer.value, tree, 'peer', 'transfer', 'session', 'ws://192.168.100.12:8787/ws', new AbortController().signal, { progress: () => {}, state: () => {}, timing: (value) => { summary = value; } });
    expect(LanternStorage.uploadHttp).toHaveBeenCalledOnce();
    expect(LanternStorage.readChunk).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ status: 'complete', hashAndPublishMs: 80, executions: [timing.execution] });
    expect(summary!.networkTransferMs).toBeGreaterThanOrEqual(700);
  } finally { await tree.close(); }
});
