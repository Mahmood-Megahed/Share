import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildManifest } from '@lantern/transfer-core';
import type { ServerMessage, SignalingClient } from '@lantern/client-sdk';
import { LanternStorage } from './android-plugins';
import { createNativeSourceTree } from './android-storage';
import { receiveLanHttp, sendLanHttp, type LanStreamOffer } from './lan-stream';
import { selectFiles } from './sources';
import { nativeAndroid } from './server-url';

vi.mock('./server-url', () => ({ nativeAndroid: vi.fn(() => true) }));
vi.mock('./android-plugins', () => ({ LanternStorage: {
  getAvailableStorageBytes: vi.fn(async () => ({ bytes: '1000000000' })),
  uploadHttp: vi.fn(), downloadHttp: vi.fn(), readChunk: vi.fn(), writeChunk: vi.fn(),
  releaseSource: vi.fn(async () => {}), cancelHttp: vi.fn(async () => {}), setHttpPaused: vi.fn(async () => {}),
  addListener: vi.fn(async () => ({ remove: async () => {} })),
} }));
beforeEach(() => { vi.mocked(nativeAndroid).mockReturnValue(true); });
afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); });
const sha256 = 'a'.repeat(64);
function fixture(size: number, receiverPush = false) {
  const manifest = buildManifest([{ kind: 'file', fileIndex: 0, path: 'file.bin', size: String(size), mime: 'application/octet-stream' }]);
  const offer: LanStreamOffer = { version: 1, type: 'lan-stream.offer', from: 'peer', sessionId: 'session', transferId: 'transfer', token: 'a'.repeat(32), urls: [`http://192.168.1.8:8787/api/lan-stream/${'a'.repeat(32)}`], entries: [...manifest.entries], manifestHash: manifest.hash };
  const listeners = new Set<(message: ServerMessage) => void>();
  const emit = (message: ServerMessage) => { for (const listener of listeners) listener(message); };
  const value = {
    currentDevice: { id: 'self' }, currentDevices: [{ id: 'peer', os: 'Windows' }],
    onMessage: (listener: (message: ServerMessage) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    onStatus: () => () => {},
    createLanStream: () => queueMicrotask(() => { emit(offer); emit({ version: 1, type: 'lan-stream.response', from: 'peer', sessionId: 'session', transferId: 'transfer', accept: true, acceptedFileIndices: [0], ...(receiverPush ? { receiverPush } : {}) }); }),
    respondLanStream: () => queueMicrotask(() => emit({ version: 1, type: 'lan-stream.complete', from: 'peer', sessionId: 'session', transferId: 'transfer', fileIndex: 0, sha256 })),
    confirmLanStream: vi.fn(), failLanStream: vi.fn(),
  };
  const received = () => emit({ version: 1, type: 'lan-stream.received', from: 'peer', sessionId: 'session', transferId: 'transfer', fileIndex: 0, sha256 });
  return { manifest, offer, client: value as unknown as SignalingClient, received };
}
const hooks = { progress: () => {}, state: () => {} };
function forbidWebView() {
  vi.stubGlobal('window', {});
  const fetch = vi.fn(() => { throw new Error('WebView fetch forbidden'); }); vi.stubGlobal('fetch', fetch);
  const xhr = vi.fn(() => { throw new Error('WebView XHR forbidden'); }); vi.stubGlobal('XMLHttpRequest', xhr);
  return { fetch, xhr };
}

it.each([262144, 262145, 8388608])('uploads %i bytes using one native operation with no chunk loop', async (size) => {
  const { fetch, xhr } = forbidWebView(); const peer = fixture(size);
  const tree = await createNativeSourceTree([{ kind: 'file', handle: 'source', path: 'file.bin', size: String(size), mime: 'application/octet-stream' }]);
  vi.mocked(LanternStorage.uploadHttp).mockImplementation(async () => { peer.received(); return { size: String(size), sha256 }; });
  try {
    await sendLanHttp(peer.client, tree, 'peer', 'transfer', 'session', 'ws://192.168.1.8:8787/ws', new AbortController().signal, hooks);
    expect(LanternStorage.uploadHttp).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled(); expect(xhr).not.toHaveBeenCalled(); expect(LanternStorage.readChunk).not.toHaveBeenCalled();
  } finally { await tree.close(); }
});

it('rejects an Android upload at 256 KiB without a native handle before hashing or WebView networking', async () => {
  const { fetch, xhr } = forbidWebView(); const peer = fixture(262144);
  const tree = selectFiles([new File([new Uint8Array(262144)], 'file.bin', { type: 'application/octet-stream' })]);
  const read = vi.spyOn(tree.sources[0]!, 'read');
  await expect(sendLanHttp(peer.client, tree, 'peer', 'transfer', 'session', 'ws://192.168.1.8:8787/ws', new AbortController().signal, hooks)).rejects.toThrow(/native Android file picker/u);
  expect(read).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled(); expect(xhr).not.toHaveBeenCalled();
});

it('does not fall back after native upload fails', async () => {
  const { fetch, xhr } = forbidWebView(); const peer = fixture(262144);
  const tree = await createNativeSourceTree([{ kind: 'file', handle: 'source', path: 'file.bin', size: '262144', mime: 'application/octet-stream' }]);
  vi.mocked(LanternStorage.uploadHttp).mockRejectedValue(new Error('Native upload unavailable'));
  try {
    await expect(sendLanHttp(peer.client, tree, 'peer', 'transfer', 'session', 'ws://192.168.1.8:8787/ws', new AbortController().signal, hooks)).rejects.toThrow('Native upload unavailable');
    expect(fetch).not.toHaveBeenCalled(); expect(xhr).not.toHaveBeenCalled(); expect(LanternStorage.readChunk).not.toHaveBeenCalled();
  } finally { await tree.close(); }
});

it.each([262144, 8388608])('downloads %i bytes natively without WebView or bridge chunk loops', async (size) => {
  const { fetch, xhr } = forbidWebView(); const peer = fixture(size);
  vi.mocked(LanternStorage.downloadHttp).mockResolvedValue({ uri: 'content://downloads/1', path: 'file.bin', size: String(size), sha256 });
  const ready = vi.fn();
  await receiveLanHttp(peer.client, peer.offer, peer.manifest, 'ws://192.168.1.8:8787/ws', new AbortController().signal, async () => [0], () => {}, ready);
  expect(ready).toHaveBeenCalledWith([expect.objectContaining({ savedPath: 'content://downloads/1' })], { uri: 'content://downloads/1', mime: 'application/octet-stream' });
  expect(LanternStorage.downloadHttp).toHaveBeenCalledOnce(); expect(fetch).not.toHaveBeenCalled(); expect(xhr).not.toHaveBeenCalled();
  expect(LanternStorage.readChunk).not.toHaveBeenCalled(); expect(LanternStorage.writeChunk).not.toHaveBeenCalled();
});

it('requests receiver push only when Android hosts the LAN endpoint', async () => {
  forbidWebView(); const peer = fixture(8);
  vi.mocked(LanternStorage.downloadHttp).mockResolvedValue({ uri: 'content://downloads/1', path: 'file.bin', size: '8', sha256 });
  const respond = vi.spyOn(peer.client, 'respondLanStream');
  await receiveLanHttp(peer.client, peer.offer, peer.manifest, 'ws://127.0.0.1:8787/ws', new AbortController().signal, async () => [0], () => {}, () => {});
  expect(respond).toHaveBeenCalledWith('peer', 'session', 'transfer', true, [0], true);
});

it('does not advertise inbound HTTP for an Android receiver connected to a remote host', async () => {
  forbidWebView(); const peer = fixture(8);
  vi.mocked(LanternStorage.downloadHttp).mockResolvedValue({ uri: 'content://downloads/1', path: 'file.bin', size: '8', sha256 });
  const respond = vi.spyOn(peer.client, 'respondLanStream');
  await receiveLanHttp(peer.client, peer.offer, peer.manifest, 'ws://192.168.1.8:8787/ws', new AbortController().signal, async () => [0], () => {}, () => {});
  expect(respond).toHaveBeenCalledWith('peer', 'session', 'transfer', true, [0], false);
});
it('pushes an Android native source to a hosted Android receiver instead of publishing a pull URL', async () => {
  forbidWebView(); const peer = fixture(262144, true);
  Object.assign(peer.client, { currentDevices: [{ id: 'peer', os: 'Android' }] });
  const tree = await createNativeSourceTree([{ kind: 'file', handle: 'source', path: 'file.bin', size: '262144', mime: 'application/octet-stream' }]);
  vi.mocked(LanternStorage.uploadHttp).mockImplementation(async () => { peer.received(); return { size: '262144', sha256 }; });
  try {
    await sendLanHttp(peer.client, tree, 'peer', 'transfer', 'session', 'ws://192.168.1.8:8787/ws', new AbortController().signal, hooks);
    expect(LanternStorage.uploadHttp).toHaveBeenCalledWith(expect.objectContaining({ url: peer.offer.urls[0], handle: 'source' }));
  } finally { await tree.close(); }
});
it('pushes a desktop disk source natively when the receiver accepts inbound HTTP', async () => {
  const { fetch, xhr } = forbidWebView(); vi.mocked(nativeAndroid).mockReturnValue(false);
  const peer = fixture(8, true);
  const uploadSource = vi.fn(async () => { peer.received(); return { size: '8', sha256 }; });
  const registerSource = vi.fn(() => { throw new Error('Pull registration forbidden'); });
  vi.stubGlobal('window', { lanternDesktop: { hasDiskPath: () => true, uploadSource, registerSource, cancel: async () => {}, setHttpPaused: async () => {} } });
  const tree = selectFiles([new File([new Uint8Array(8)], 'file.bin', { type: 'application/octet-stream' })]);
  await sendLanHttp(peer.client, tree, 'peer', 'transfer', 'session', 'ws://192.168.1.8:8787/ws', new AbortController().signal, hooks);
  expect(uploadSource).toHaveBeenCalledWith(expect.any(File), expect.objectContaining({ url: peer.offer.urls[0], size: '8' }));
  expect(registerSource).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled(); expect(xhr).not.toHaveBeenCalled();
});
