import type { TaskbarProgress } from '../../client/src/taskbar-progress.js';

export function validateTaskbarProgress(input: unknown): TaskbarProgress {
  if (!input || typeof input !== 'object') throw new Error('Invalid taskbar progress');
  const { value, mode } = input as Record<string, unknown>;
  if (typeof value !== 'number' || !Number.isFinite(value) || !['normal', 'paused', 'error', 'none'].includes(String(mode)) ||
    (mode === 'none' ? value !== -1 : value < 0 || value > 1)) throw new Error('Invalid taskbar progress');
  return { value, mode: mode as TaskbarProgress['mode'] };
}

export class TransferQuitGuard {
  private pending = false;
  async request(active: boolean, confirm: () => Promise<boolean>, quit: () => void): Promise<void> {
    if (this.pending) return;
    this.pending = true;
    try { if (!active || await confirm()) quit(); }
    finally { this.pending = false; }
  }
}
