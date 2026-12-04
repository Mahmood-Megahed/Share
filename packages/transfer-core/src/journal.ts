import { validateManifest } from './manifest.js';
import type { FileResumeRecord, ResumeJournal, TransferRecord } from './types.js';

export const RESUME_JOURNAL_MAX_RECORDS = 32;
export const RESUME_JOURNAL_TTL_MS = 24 * 60 * 60 * 1_000;

/** A persisted store must enumerate records so limits also hold after process restarts. */
export interface ResumeJournalStore extends ResumeJournal {
  list(): Promise<readonly TransferRecord[]>;
}

/** Adds expiry, structural validation, and the v1 32-transfer cap to a persistent adapter. */
export class BoundedResumeJournal implements ResumeJournal {
  constructor(
    private readonly store: ResumeJournalStore,
    private readonly now: () => number = Date.now,
  ) {}

  async load(transferId: string): Promise<TransferRecord | undefined> {
    await this.pruneExpired();
    const record = await this.store.load(transferId);
    if (!record) return undefined;
    validateRecord(record, this.now());
    return record;
  }

  async save(record: TransferRecord): Promise<void> {
    validateRecord(record, this.now());
    await this.pruneExpired();
    const existing = await this.store.list();
    if (!existing.some((candidate) => candidate.transferId === record.transferId) && existing.length >= RESUME_JOURNAL_MAX_RECORDS) {
      throw new RangeError('Resume journal is full');
    }
    await this.store.save({ ...record, files: [...record.files], updatedAt: this.now() });
  }

  async remove(transferId: string): Promise<void> {
    await this.store.remove(transferId);
  }

  private async pruneExpired(): Promise<void> {
    const records = await this.store.list();
    const cutoff = this.now() - RESUME_JOURNAL_TTL_MS;
    await Promise.all(records.filter((record) => !Number.isFinite(record.updatedAt) || record.updatedAt < cutoff).map((record) => this.store.remove(record.transferId)));
  }
}

function validateRecord(record: TransferRecord, now: number): void {
  if (!record || typeof record.transferId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(record.transferId)) throw new TypeError('Invalid journal transfer id');
  if (typeof record.peerIdentity !== 'string' || record.peerIdentity.length > 256 || !Number.isFinite(record.updatedAt) || record.updatedAt > now + 60_000 || record.updatedAt < now - RESUME_JOURNAL_TTL_MS) throw new TypeError('Invalid or expired journal record');
  const manifest = validateManifest(record.manifest.entries, record.manifest.hash);
  if (manifest.totalBytes !== record.manifest.totalBytes || manifest.fileCount !== record.manifest.fileCount || !Array.isArray(record.files) || record.files.length > manifest.fileCount) throw new TypeError('Invalid journal manifest or file list');
  const seen = new Set<number>();
  for (const file of record.files) {
    validateFile(file, manifest.fileCount);
    if (seen.has(file.fileIndex)) throw new TypeError('Duplicate journal file');
    seen.add(file.fileIndex);
    const entry = manifest.entries.find((candidate) => candidate.kind === 'file' && candidate.fileIndex === file.fileIndex);
    if (!entry || entry.kind !== 'file' || BigInt(entry.size) !== file.size) throw new TypeError('Journal file does not match manifest');
  }
}

function validateFile(file: FileResumeRecord, fileCount: number): void {
  if (!Number.isInteger(file.fileIndex) || file.fileIndex < 0 || file.fileIndex >= fileCount || !Number.isSafeInteger(file.attempt) || file.attempt < 0 || file.attempt > 0xffffffff || !Number.isInteger(file.mismatchRetries) || file.mismatchRetries < 0 || file.mismatchRetries > 2 || typeof file.sinkId !== 'string' || file.sinkId.length > 512) throw new TypeError('Invalid journal file record');
  if (file.size < 0n || file.offset < 0n || file.offset > file.size || (file.status === 'committed' && file.offset !== file.size)) throw new TypeError('Invalid journal file offset');
  if (file.status === 'partial' && file.sha256 !== null || file.status === 'committed' && !/^[0-9a-f]{64}$/.test(file.sha256 ?? '')) throw new TypeError('Invalid journal file digest');
  if (file.receipt && (file.receipt.size !== file.size || file.receipt.sha256 !== file.sha256 || typeof file.receipt.path !== 'string' || file.receipt.path.length > 1024)) throw new TypeError('Invalid journal commit receipt');
}
