import type { SourceTree } from '@lantern/transfer-core';
import { createNativeSourceTree } from './android-storage';
import type { AndroidStoragePlugin } from './android-plugins';
import { formatBytes, readPreference, savePreference, type Language } from './preferences';
import type { TransferHistoryEntry, TransferView } from './runtime';

export type HistoryFilter = 'all' | 'files' | 'text';
export function filterHistory(history: readonly TransferHistoryEntry[], filter: HistoryFilter, query: string): TransferHistoryEntry[] {
  const needle = query.trim().normalize('NFKC').toLocaleLowerCase();
  return history.filter((entry) => (filter === 'all' || (filter === 'text') === (entry.kind === 'text')) &&
    (!needle || [entry.primaryName, entry.peerName, entry.text ?? '', ...(entry.files?.map((file) => file.path) ?? [])].some((value) => value.normalize('NFKC').toLocaleLowerCase().includes(needle))));
}

export function canForwardHistory(entry: TransferHistoryEntry, android: boolean): boolean {
  if (entry.kind === 'text') return entry.text !== undefined && (entry.direction === 'send' || entry.status === 'complete' && entry.verified);
  return entry.direction === 'receive' && entry.status === 'complete' && entry.verified &&
    android && Boolean(entry.publishedUri?.startsWith('content://'));
}
export async function forwardHistory(entry: TransferHistoryEntry, storage?: AndroidStoragePlugin): Promise<{ kind: 'text'; text: string } | { kind: 'file'; tree: SourceTree }> {
  if (!canForwardHistory(entry, Boolean(storage))) throw new Error('History item unavailable');
  if (entry.kind === 'text' && entry.text !== undefined) return { kind: 'text', text: entry.text };
  if (!storage || !entry.publishedUri) throw new Error('File unavailable');
  const { entries } = await storage.registerSharedFiles({ uris: [entry.publishedUri] });
  if (!entries.length) throw new Error('File unavailable');
  return { kind: 'file', tree: await createNativeSourceTree(entries, storage) };
}

interface LanSavings { lanBytesSaved: string; completed: string[]; }
export function readLanSavings(): LanSavings {
  try {
    const value: unknown = JSON.parse(readPreference('lanBytesSaved') ?? 'null');
    if (value && typeof value === 'object' && 'lanBytesSaved' in value && typeof value.lanBytesSaved === 'string' && /^\d+$/u.test(value.lanBytesSaved) &&
      'completed' in value && Array.isArray(value.completed) && value.completed.every((id: unknown) => typeof id === 'string')) return { lanBytesSaved: value.lanBytesSaved, completed: value.completed };
  } catch { /* Ignore malformed or unavailable storage. */ }
  return { lanBytesSaved: '0', completed: [] };
}
export function recordCompletedLanTransfer(transfer: Pick<TransferView, 'id' | 'direction' | 'state' | 'verified' | 'totalBytes'>): string {
  const saved = readLanSavings();
  const key = `${transfer.direction}:${transfer.id}`;
  if (transfer.state !== 'complete' || !transfer.verified || !/^\d+$/u.test(transfer.totalBytes) || saved.completed.includes(key)) return saved.lanBytesSaved;
  saved.lanBytesSaved = (BigInt(saved.lanBytesSaved) + BigInt(transfer.totalBytes)).toString();
  saved.completed.push(key);
  // Save the total and receipt together so a reload cannot replay a completed transfer.
  savePreference('lanBytesSaved', JSON.stringify(saved));
  return saved.lanBytesSaved;
}
export function resetLanSavings(): string {
  const saved = readLanSavings();
  savePreference('lanBytesSaved', JSON.stringify({ ...saved, lanBytesSaved: '0' }));
  return '0';
}
export function formatLanSavings(bytes: string, language: Language): string {
  const size = formatBytes(BigInt(bytes));
  return language === 'ar' ? `تم نقل ${size} محليًا • 0 MB من الباقة` : `${size} transferred offline • 0 MB mobile data`;
}
