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
  it('deduplicates unchanged checkpoints within 500 ms but persists advancing offsets immediately', async () => {
    vi.useFakeTimers();
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const journal = new ClientResumeJournal(async () => {});
    const checkpoint = record();
    await journal.save(checkpoint);
    await journal.save(checkpoint);
    await vi.advanceTimersByTimeAsync(499);
    await journal.save({ ...checkpoint, updatedAt: Date.now() });
    expect(setItem).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await journal.save({ ...checkpoint, updatedAt: Date.now() });
    expect(setItem).toHaveBeenCalledTimes(2);
    checkpoint.files[0]!.offset = 8n;
    await journal.save({ ...checkpoint, updatedAt: Date.now() });
    expect(setItem).toHaveBeenCalledTimes(3);
    expect((await new ClientResumeJournal(async () => {}).load(id))?.files[0]?.offset).toBe(8n);
  });
  it('persists file completion and role changes even inside the deduplication window', async () => {
    vi.useFakeTimers();
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const dispose = vi.fn(async () => {});
    const journal = new ClientResumeJournal(dispose);
    const checkpoint = record();
    await journal.save(checkpoint);
    const file = checkpoint.files[0]!;
    file.status = 'committed'; file.offset = file.size; file.sha256 = 'a'.repeat(64);
    file.receipt = { path: 'file', size: file.size, sha256: file.sha256 };
    await journal.save(checkpoint);
    expect(setItem).toHaveBeenCalledTimes(2);
    expect((await new ClientResumeJournal(dispose).load(id))?.files[0]?.status).toBe('committed');
    journal.setRole('send');
    await journal.save(checkpoint);
    expect(setItem).toHaveBeenCalledTimes(3);
    await journal.discard(id);
    expect(dispose).not.toHaveBeenCalled();
  });
  it('does not suppress a changed checkpoint when persistence fails', async () => {
    const journal = new ClientResumeJournal(async () => {});
    const checkpoint = record();
    await journal.save(checkpoint);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Quota exceeded'); });
    checkpoint.files[0]!.offset = 8n;
    await expect(journal.save(checkpoint)).rejects.toThrow('Unable to persist a durable resume checkpoint');
    expect((await new ClientResumeJournal(async () => {}).load(id))?.files[0]?.offset).toBe(4n);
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
  it('includes a safety buffer and exposes required and available space for localized UI', () => {
    expect(() => checkAvailableStorage(100n, 100n)).toThrow(InsufficientStorageError);
    expect(() => checkAvailableStorage(100n, 100n)).toThrow('required 52428900 B, available 100 B');
    expect(() => checkAvailableStorage(100n, undefined)).not.toThrow();
    expect(() => checkAvailableStorage(100n, 52428900n)).not.toThrow();
  });
  it('blocks before creating or writing any receiver staging file', async () => {
    const getDirectory = vi.fn();
    vi.stubGlobal('navigator', { storage: { estimate: async () => ({ quota: 10, usage: 0 }), getDirectory } });
    const storage = new ReceiverStorage();
    const offer: IncomingTransfer = { transferId: id, manifest: buildManifest([{ kind: 'file', fileIndex: 0, path: 'file', size: '100', mime: '' }]), peerIdentity: 'peer', resume: false, signal: new AbortController().signal };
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
