// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildManifest, type IncomingTransfer } from '@lantern/transfer-core';
import { ReceiverStorage } from '../src/storage';
import { ClientRuntime } from '../src/runtime';
afterEach(() => vi.unstubAllGlobals());
function fixture() {
  const removeEntry = vi.fn(async () => {});
  const inbox = { removeEntry, getDirectoryHandle: vi.fn(async () => ({})) };
  vi.stubGlobal('navigator', {
    storage: { estimate: async () => ({ quota: 50 * 1024 * 1024 + 10000 }), getDirectory: async () => ({ getDirectoryHandle: async () => inbox }) },
    serviceWorker: { register: async () => ({}), ready: Promise.resolve(), controller: {} },
  });
  const controller = new AbortController();
  const offer: IncomingTransfer = { transferId: 'test-transfer', manifest: buildManifest([{ kind: 'file', fileIndex: 0, path: 'test.bin', size: '20', mime: 'application/octet-stream' }]), peerIdentity: 'peer', resume: false, signal: controller.signal };
  return { storage: new ReceiverStorage(), offer, removeEntry, controller, inbox };
}
describe('incomplete receive cleanup', () => {
  it.each(['cancel', 'write error', 'disconnect'])('removes OPFS staging after %s', async () => {
    const { storage, offer, controller, removeEntry } = fixture();
    await storage.prepare(offer, true); controller.abort();
    await Promise.all([storage.cleanup(), storage.cleanup()]);
    expect(removeEntry).toHaveBeenCalledExactlyOnceWith('LanShare-test-transfer', { recursive: true });
  });
  it('cleans a directory created during cancellation', async () => {
    const { storage, offer, controller, removeEntry, inbox } = fixture();
    inbox.getDirectoryHandle.mockImplementation(async () => { controller.abort(); return {}; });
    await expect(storage.prepare(offer, true)).rejects.toThrow();
    expect(removeEntry).toHaveBeenCalledOnce();
  });
  it('retries failed removal', async () => {
    const { storage, offer, removeEntry } = fixture(); await storage.prepare(offer, true);
    removeEntry.mockRejectedValueOnce(new Error('disk busy'));
    await expect(storage.cleanup()).rejects.toThrow('disk busy');
    await storage.cleanup(); expect(removeEntry).toHaveBeenCalledTimes(2);
  });
});

it.each(['cancel', 'fail'] as const)('runtime %s waits for receiver shutdown before removing OPFS', async (action) => {
  const { storage, offer, removeEntry } = fixture(); await storage.prepare(offer, true);
  const runtime = new ClientRuntime();
  let finish: (() => void) | undefined;
  const closed = new Promise<void>((resolve) => { finish = resolve; });
  const active = { id: 'cleanup', direction: 'receive', state: 'transferring', progress: null, verified: false, fileCount: 1, folderCount: 0, primaryName: 'file', totalBytes: '20', peer: { id: 'peer', name: 'Phone', type: 'phone', os: 'Android' } };
  Object.assign(runtime, { storage, peer: { close: () => closed }, snapshot: { ...runtime.getSnapshot(), active } });
  const lifecycle = runtime as unknown as { cancel(): void; fail(): void };
  lifecycle[action](); expect(removeEntry).not.toHaveBeenCalled();
  finish?.(); await vi.waitFor(() => expect(removeEntry).toHaveBeenCalledOnce());
  runtime.stop();
});
