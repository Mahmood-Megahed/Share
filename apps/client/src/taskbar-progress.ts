import type { TransferState } from '@lantern/transfer-core';

export type TaskbarProgress = { value: number; mode: 'normal' | 'paused' | 'error' | 'none' };
export interface TaskbarTransfer { state: TransferState | 'connecting'; paused?: boolean; progress: { completedPercent: number } | null; }
export function taskbarProgress(transfer: TaskbarTransfer | null): TaskbarProgress {
  if (!transfer || ['complete', 'cancelled', 'declined'].includes(transfer.state)) return { value: -1, mode: 'none' };
  const percent = transfer.progress?.completedPercent ?? 0;
  const value = Number.isFinite(percent) ? Math.min(1, Math.max(0, percent / 100)) : 0;
  if (['failed', 'interrupted', 'partial-failure'].includes(transfer.state)) return { value, mode: 'error' };
  return { value, mode: transfer.paused ? 'paused' : 'normal' };
}
