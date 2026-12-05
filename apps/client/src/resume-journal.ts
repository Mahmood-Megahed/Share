import { BoundedResumeJournal, RESUME_JOURNAL_TTL_MS, type ResumeJournal, type TransferRecord } from '@lantern/transfer-core';
import { readPreference, savePreference } from './preferences';

interface Envelope { record: TransferRecord; expiresAt: number; role: 'send' | 'receive'; }
const KEY = 'resume-checkpoints';
const stringify = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) => typeof item === 'bigint' ? { bigint: item.toString() } : item);
function read(): Envelope[] {
  try {
    const parsed: unknown = JSON.parse(readPreference(KEY) || '[]', (_key, value: unknown) => {
      if (value && typeof value === 'object' && 'bigint' in value && typeof value.bigint === 'string' && /^\d+$/u.test(value.bigint)) return BigInt(value.bigint);
      return value;
    });
    return Array.isArray(parsed) ? parsed as Envelope[] : [];
  } catch { return []; }
}
export class ClientResumeJournal implements ResumeJournal {
  private role: 'send' | 'receive' = 'receive';
  private readonly bounded = new BoundedResumeJournal({
    load: async (id) => read().find((item) => item.record.transferId === id)?.record,
    list: async () => read().map((item) => item.record),
    save: async (record) => {
      const items = read();
      const previous = items.find((item) => item.record.transferId === record.transferId);
      // Repeated flow updates may carry the same checkpoint. Preserve immediate
      // writes for changed offsets/status and refresh unchanged records at 500 ms.
      if (previous?.role === this.role && record.updatedAt - previous.record.updatedAt < 500 &&
          stringify({ ...record, updatedAt: previous.record.updatedAt }) === stringify(previous.record)) return;
      const serialized = stringify([...items.filter((item) => item.record.transferId !== record.transferId), { record, role: this.role, expiresAt: record.updatedAt + RESUME_JOURNAL_TTL_MS }]);
      savePreference(KEY, serialized);
      if (readPreference(KEY) !== serialized) throw new Error('Unable to persist a durable resume checkpoint');
    },
    remove: async (id) => this.remove(id),
  });
  constructor(private readonly dispose: (record: TransferRecord) => Promise<void>) {}
  setRole(role: 'send' | 'receive'): void { this.role = role; }
  async load(id: string): Promise<TransferRecord | undefined> { await this.prune(); return this.bounded.load(id); }
  async save(record: TransferRecord): Promise<void> { await this.prune(); await this.bounded.save(record); }
  async remove(id: string): Promise<void> { savePreference(KEY, stringify(read().filter((item) => item.record.transferId !== id))); }
  async discard(id: string): Promise<void> {
    const item = read().find((item) => item.record.transferId === id);
    if (item?.role === 'receive') await this.dispose(item.record);
    await this.remove(id);
  }
  async prune(): Promise<void> {
    for (const item of read()) if (!Number.isFinite(item.expiresAt) || item.expiresAt <= Date.now()) await this.discard(item.record.transferId);
  }
  async recover(): Promise<TransferRecord | undefined> { await this.prune(); return read().find((item) => item.role === 'receive')?.record; }
}
