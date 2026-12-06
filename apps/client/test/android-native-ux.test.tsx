// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AndroidStoragePlugin } from '../src/android-plugins';
import type { AndroidClientBridge } from '../src/android-shares';
import type { AndroidNativeUiPlugin, AndroidSharePlugin, SharedFileBatch } from '../src/android-native-plugins';
import { createAndroidHistoryAdapter } from '../src/android-history';
import { App } from '../src/App';
import type { ClientModel, ClientSnapshot, TransferHistoryEntry } from '../src/runtime';

const device = { id: '12345678-1234-4123-8123-123456789012', name: 'Studio laptop', type: 'laptop' as const, os: 'Windows' };
const sharedBatch: SharedFileBatch = {
  id: 'share-1',
  files: [{ uri: 'content://provider/photo.jpg', name: 'photo.jpg', size: '5', mime: 'image/jpeg' }],
};

function runtime(history: TransferHistoryEntry[] = []): ClientModel {
  const snapshot: ClientSnapshot = {
    devices: [device], profile: { name: 'Phone', type: 'phone', os: 'Android' }, status: 'online', serverUrl: 'ws://localhost/ws',
    active: null, incoming: null, problem: null, pairTicket: null, pairRequest: null, pairPending: null, pairMessage: null,
    visibility: 'network', trustedPeers: [], history,
  };
  return {
    subscribe: () => () => {}, getSnapshot: () => snapshot, start: vi.fn(), stop: vi.fn(),
    send: vi.fn(async () => {}), accept: vi.fn(async () => {}), decline: vi.fn(), cancel: vi.fn(), rename: vi.fn(),
    setServerUrl: vi.fn(() => true), dismiss: vi.fn(), createPair: vi.fn(), joinPairCode: vi.fn(), joinPairQr: vi.fn(),
    respondPair: vi.fn(), cancelPair: vi.fn(), setVisibility: vi.fn(), forgetTrusted: vi.fn(), clearHistory: vi.fn(),
  };
}

function nativeBridge(pending: SharedFileBatch[] = []) {
  let onShare: ((batch: SharedFileBatch) => void) | undefined;
  let onBack: (() => void) | undefined;
  const listener = { remove: vi.fn(async () => {}) };
  const storage: AndroidStoragePlugin = {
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
    pickFiles: vi.fn(async () => ({ cancelled: true, entries: [] })),
    pickFolder: vi.fn(async () => ({ cancelled: true, entries: [] })),
    registerSharedFiles: vi.fn(async () => ({ entries: [{ kind: 'file' as const, handle: 'source-1', path: 'photo.jpg', size: '5', mime: 'image/jpeg' }] })),
    readChunk: vi.fn(async () => ({ data: btoa('hello') })), releaseSource: vi.fn(async () => {}), registerDirectory: vi.fn(async () => {}),
    createDestination: vi.fn(async ({ path }) => ({ handle: 'destination-1', path })), writeChunk: vi.fn(async () => {}),
    commitDestination: vi.fn(async ({ size, sha256 }) => ({ path: 'Downloads/Lantern/photo.jpg', size, sha256 })),
    abortDestination: vi.fn(async () => {}), openFile: vi.fn(async () => {}), showInDownloads: vi.fn(async () => {}),
  };
  const share: AndroidSharePlugin = {
    getPendingSharedFiles: vi.fn(async () => ({ batches: pending })),
    acknowledgeSharedFileBatch: vi.fn(async () => {}),
    addListener: vi.fn(async (_event, callback) => { onShare = callback; return listener; }),
  };
  const ui: AndroidNativeUiPlugin = {
    copyText: vi.fn(async () => {}), openLink: vi.fn(async () => {}),
    setBackHandlerEnabled: vi.fn(async () => {}), haptic: vi.fn(async () => {}),
    addListener: vi.fn(async (_event, callback) => { onBack = callback; return listener; }),
  };
  return { bridge: { share, storage, ui } satisfies AndroidClientBridge, share, storage, ui, emitShare: (batch: SharedFileBatch) => onShare?.(batch), pressBack: () => onBack?.() };
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); this.dispatchEvent(new Event('close')); };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('Android native client flows', () => {
  it('opens target selection from a cold-start share and sends on one device tap', async () => {
    const native = nativeBridge([sharedBatch]);
    const model = runtime();
    render(<App runtime={model} androidBridge={native.bridge} />);
    expect(await screen.findByRole('dialog', { name: 'Send to a device' }, { timeout: 10_000 })).toBeTruthy();
    expect(screen.getAllByText('5 B')).toHaveLength(2);
    expect(native.storage.pickFiles).not.toHaveBeenCalled();
    expect(native.storage.registerSharedFiles).toHaveBeenCalledWith({ uris: ['content://provider/photo.jpg'] });
    expect(native.share.acknowledgeSharedFileBatch).toHaveBeenCalledWith({ id: 'share-1' });
    await userEvent.click(screen.getByRole('button', { name: /Studio laptop/u }));
    await waitFor(() => expect(model.send).toHaveBeenCalledOnce());
    expect(native.ui.haptic).toHaveBeenCalledOnce();
  }, 20_000);

  it('opens target selection for a warm-start share event without another picker', async () => {
    const native = nativeBridge();
    render(<App runtime={runtime()} androidBridge={native.bridge} />);
    await waitFor(() => expect(native.share.addListener).toHaveBeenCalledOnce());
    act(() => native.emitShare(sharedBatch));
    expect(await screen.findByRole('dialog', { name: 'Send to a device' })).toBeTruthy();
    expect(native.storage.registerSharedFiles).toHaveBeenCalledOnce();
    expect(native.storage.pickFiles).not.toHaveBeenCalled();
  });

  it('unwinds an active settings sheet before returning to the root screen', async () => {
    const native = nativeBridge();
    render(<App runtime={runtime()} androidBridge={native.bridge} />);
    await userEvent.click(screen.getAllByRole('button', { name: 'Settings & privacy' })[0]!);
    expect(screen.getByRole('dialog', { name: 'Settings & privacy' })).toBeTruthy();
    await waitFor(() => expect(native.ui.setBackHandlerEnabled).toHaveBeenCalledWith({ enabled: true }));
    act(() => native.pressBack());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(native.ui.setBackHandlerEnabled).toHaveBeenLastCalledWith({ enabled: false });
  });

  it('routes the history Open File action to the native Android bridge', async () => {
    const entry: TransferHistoryEntry = {
      id: 'transfer-1', direction: 'receive', peerName: device.name, status: 'complete', verified: true,
      timestamp: Date.now(), fileCount: 1, folderCount: 0, primaryName: 'photo.jpg', totalBytes: '5',
      publishedUri: 'content://media/external/downloads/1', mimeType: 'image/jpeg',
    };
    const native = nativeBridge();
    const historyAdapter = createAndroidHistoryAdapter('android', native.storage);
    render(<App runtime={runtime([entry])} {...(historyAdapter ? { platformAdapter: historyAdapter } : {})} androidBridge={native.bridge} />);
    await userEvent.click(screen.getByRole('button', { name: 'Open file' }));
    expect(native.storage.openFile).toHaveBeenCalledWith({ uri: entry.publishedUri, mime: entry.mimeType });
  });
});

it('preserves a mixed caption and thirty native files in one selection and releases every source on dismissal', async () => {
  const files = Array.from({ length: 30 }, (_, index) => ({ uri: `content://provider/document:${index}`, name: `صورة (${index + 1}).jpg`, size: '5', mime: 'image/jpeg' }));
  const native = nativeBridge([{ id: 'mixed', files, text: 'Shared caption مرحبا' }]);
  vi.mocked(native.storage.registerSharedFiles).mockResolvedValue({ entries: files.map((file, index) => ({ kind: 'file', handle: `source-${index}`, path: file.name, size: '5', mime: file.mime })) });
  render(<App runtime={runtime()} androidBridge={native.bridge} />);
  const dialog = await screen.findByRole('dialog', { name: 'Send to a device' });
  expect(dialog.textContent).toContain('31 files'); expect(screen.getByText('text.txt')).toBeTruthy();
  expect(native.share.acknowledgeSharedFileBatch).toHaveBeenCalledWith({ id: 'mixed' });
  await userEvent.click(screen.getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(native.storage.releaseSource).toHaveBeenCalledTimes(30));
});
it('releases successfully staged native sources if acknowledging the grant batch fails', async () => {
  const native = nativeBridge([sharedBatch]);
  vi.mocked(native.share.acknowledgeSharedFileBatch).mockRejectedValue(new Error('Bridge closed'));
  render(<App runtime={runtime()} androidBridge={native.bridge} />);
  await waitFor(() => expect(native.storage.releaseSource).toHaveBeenCalledWith({ handle: 'source-1' }));
  expect(screen.queryByRole('dialog', { name: 'Send to a device' })).toBeNull();
});
