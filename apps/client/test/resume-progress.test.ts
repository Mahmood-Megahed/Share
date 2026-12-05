// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildManifest, RESUME_JOURNAL_TTL_MS, type TransferRecord, type ProgressSnapshot, type IncomingTransfer } from '@lantern/transfer-core';
import { ClientResumeJournal } from '../src/resume-journal';
import { checkAvailableStorage, InsufficientStorageError, updateTransferTitle } from '../src/transfer-presentation';
import { ReceiverStorage } from '../src/storage';

afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); vi.useRealTimers(); vi.unstubAllGlobals(); });
const id = 'd5b9fe19-6687-4c90-85e9-024cd020d9a7';
function record(): TransferRecord {
  return { transferId: id, peerIdentity: 'peer', manifest: buildManifest([{ kind: 'file', fileIndex: 0, path: 'file', size: '12', mime: '' }]), updatedAt: Date.now(),
    files: [{ fileIndex: 0, status: 'partial', offset: 4n, size: 12n, sha256: null, sinkId: 'staging/file', attempt: 0, mismatchRetries: 0 }] };
}
describe('receive checkpoint lifetime', () => {
  it('fails closed when checkpoint persistence is unavailable', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Quota exceeded'); });
    const journal = new ClientResumeJournal(async () => {});
    await expect(journal.save(record())).rejects.toThrow('Unable to persist a durable resume checkpoint');
  });
  it('survives a new runtime journal, then discards staging explicitly', async () => {
    const remove = vi.fn(async () => {}); const journal = new ClientResumeJournal(remove);
    await journal.save(record());
    const restored = new ClientResumeJournal(remove);
    expect((await restored.load(id))?.files[0]?.offset).toBe(4n);
    expect(remove).not.toHaveBeenCalled();
    await restored.discard(id);
    expect(remove).toHaveBeenCalledOnce(); expect(await restored.load(id)).toBeUndefined();
  });
  it('cleans staging at the 20 minute expiry boundary on boot/idle', async () => {
    vi.useFakeTimers(); const remove = vi.fn(async () => {}); const journal = new ClientResumeJournal(remove);
    await journal.save(record());
    vi.advanceTimersByTime(RESUME_JOURNAL_TTL_MS - 1); expect(await journal.load(id)).toBeDefined();
    vi.advanceTimersByTime(1); await journal.prune(); expect(remove).toHaveBeenCalledOnce(); expect(await journal.load(id)).toBeUndefined();
  });
});
describe('space guard', () => {
  it('includes a safety buffer and reports required and available space bilingually', () => {
    expect(() => checkAvailableStorage(100n, 100n)).toThrow(InsufficientStorageError);
    expect(() => checkAvailableStorage(100n, 100n)).toThrow('المطلوب 4196');
    expect(() => checkAvailableStorage(100n, undefined)).not.toThrow();
    expect(() => checkAvailableStorage(100n, 4196n)).not.toThrow();
  });
  it('blocks before creating or writing any receiver staging file', async () => {
    const getDirectory = vi.fn();
    vi.stubGlobal('navigator', { storage: { estimate: async () => ({ quota: 10, usage: 0 }), getDirectory } });
    const storage = new ReceiverStorage();
    const offer = { transferId: id, manifest: { totalBytes: 100n }, signal: new AbortController().signal } as IncomingTransfer;
    await expect(storage.prepare(offer, true)).rejects.toThrow('Not enough storage');
    expect(getDirectory).not.toHaveBeenCalled();
  });
});
describe('live tab progress', () => {
  it('shows active progress and restores the title for every terminal state and idle', () => {
    const progress = { completedPercent: 42.8 } as ProgressSnapshot;
    updateTransferTitle({ state: 'transferring', progress }); expect(document.title).toBe('42% • LanShare');
    for (const state of ['complete', 'cancelled', 'failed', 'interrupted', 'declined']) { updateTransferTitle({ state, progress }); expect(document.title).toBe('LanShare'); }
    updateTransferTitle(null); expect(document.title).toBe('LanShare');
  });
});
