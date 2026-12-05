import type { ProgressSnapshot } from '@lantern/transfer-core';

export function updateTransferTitle(active: { state: string; progress: ProgressSnapshot | null } | null): void {
  if (typeof document === 'undefined') return;
  const running = active && ['connecting', 'awaiting-consent', 'accepted', 'transferring', 'verifying', 'committing', 'completing'].includes(active.state);
  document.title = running && active.progress ? `${Math.floor(active.progress.completedPercent)}% • LanShare` : 'LanShare';
}

export class InsufficientStorageError extends Error {
  constructor(readonly required: bigint, readonly available: bigint) {
    super(`Not enough storage: required ${required} B, available ${available} B / مساحة غير كافية: المطلوب ${required} بايت، المتاح ${available} بايت`);
  }
}

export const STORAGE_RESERVE_BYTES = 50n * 1024n * 1024n;

export function checkAvailableStorage(total: bigint, available: bigint | undefined): void {
  const required = total + STORAGE_RESERVE_BYTES;
  if (available !== undefined && required > available) throw new InsufficientStorageError(required, available);
}
