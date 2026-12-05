import { URL } from 'node:url';
import { readFile } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildManifest, type IncomingTransfer } from '@lantern/transfer-core';
import { ReceiverStorage } from '../src/storage';

afterEach(() => vi.unstubAllGlobals());

function storageFixture(quota = 50 * 1024 * 1024 + 10000) {
  const getFile = vi.fn(async () => new File(['image'], 'photo.png'));
  const getFileHandle = vi.fn(async () => ({ getFile }));
  const directory = { getFileHandle, getDirectoryHandle: vi.fn(), removeEntry: vi.fn(async () => {}) };
  directory.getDirectoryHandle.mockResolvedValue(directory);
  vi.stubGlobal('navigator', {
    storage: { estimate: async () => ({ quota, usage: 0 }), getDirectory: async () => directory },
    serviceWorker: { register: async () => ({}), ready: Promise.resolve(), controller: {} },
  });
  vi.stubGlobal('window', {});
  const manifest = buildManifest([
    { kind: 'file', fileIndex: 0, path: 'large.bin', size: '1000', mime: 'application/octet-stream' },
    { kind: 'file', fileIndex: 1, path: 'photo.png', size: '5', mime: 'image/png' },
  ]);
  const offer: IncomingTransfer = { transferId: 'storage', manifest, peerIdentity: 'peer', resume: false, signal: new AbortController().signal };
  return { storage: new ReceiverStorage(), offer, getFile, getFileHandle };
}

describe('selected browser storage', () => {
  it('checks quota against selected bytes and exports only selected original indices with MIME', async () => {
    const { storage, offer, getFileHandle } = storageFixture(50 * 1024 * 1024 + 5);
    await storage.prepare(offer, false, [1]);
    const files = await storage.completedFiles();
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ fileIndex: 1, path: 'photo.png', name: 'photo.png', size: 5, mime: 'image/png' });
    expect(files[0]?.file.type).toBe('image/png');
    expect(files[0]?.file.size).toBe(5);
    expect(getFileHandle).toHaveBeenCalledExactlyOnceWith('photo.png', { create: false });
  });
  it('rejects storage that cannot hold the selected file', async () => {
    const { storage, offer } = storageFixture(4);
    await expect(storage.prepare(offer, false, [1])).rejects.toThrow();
  });
  it.each([{ indices: [] }, { indices: [2] }, { indices: [1, 1] }])('rejects invalid file selection $indices before allocating storage', async ({ indices }) => {
    const { storage, offer, getFileHandle } = storageFixture();
    await expect(storage.prepare(offer, false, indices)).rejects.toThrow();
    expect(getFileHandle).not.toHaveBeenCalled();
  });
});

describe('browser download staging directory', () => {
  it('uses the receiver staging prefix recognized by the ZIP download worker', async () => {
    const storageSource = await readFile(new URL('../src/storage.ts', import.meta.url), 'utf8');
    const workerSource = await readFile(new URL('../public/download-worker.js', import.meta.url), 'utf8');
    expect(storageSource).toContain('this.rootName = `LanShare-${offer.transferId}`');
    expect(workerSource).toContain('(?:LanShare|Lantern)-');
  });
});
