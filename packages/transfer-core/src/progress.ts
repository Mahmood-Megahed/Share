import type { ProgressSnapshot, TransferState } from './types.js';

export interface ProgressTrackerOptions {
  transferId: string;
  totalBytes: bigint;
  totalFiles: number;
  acceptedFileIndices?: number[];
  intervalMs?: number;
  onProgress: (snapshot: ProgressSnapshot) => void;
  now?: () => number;
}

export interface ProgressUpdate {
  bytesTransferred: bigint;
  currentFileIndex: number;
  currentFileName: string;
  state: TransferState;
  verifiedFiles: number;
}

export class ProgressTracker {
  private readonly intervalMs: number;
  private readonly now: () => number;
  private readonly samples: Array<{ at: number; bytes: bigint }> = [];
  private readonly acceptedFileIndices: number[] | undefined;
  private baseline: { at: number; bytes: bigint } | undefined;
  private completedSpeed: number | undefined;
  private lastEmitAt = Number.NEGATIVE_INFINITY;
  private disposed = false;

  constructor(private readonly options: ProgressTrackerOptions) {
    if (options.totalBytes < 0n) throw new RangeError('Total bytes cannot be negative');
    if (!Number.isSafeInteger(options.totalFiles) || options.totalFiles < 0) throw new RangeError('Total file count must be a nonnegative integer');
    if (options.intervalMs !== undefined && (!Number.isFinite(options.intervalMs) || options.intervalMs < 0)) throw new RangeError('Progress interval must be nonnegative and finite');
    const indices = options.acceptedFileIndices;
    if (indices && (indices.length !== options.totalFiles || new Set(indices).size !== indices.length || indices.some((index) => !Number.isSafeInteger(index) || index < 0))) throw new RangeError('Invalid progress file selection');
    this.acceptedFileIndices = indices?.slice();
    this.intervalMs = Math.max(100, options.intervalMs ?? 100);
    this.now = options.now ?? Date.now;
  }

  update(data: ProgressUpdate, force = false): void {
    if (this.disposed) return;
    const at = this.now();
    const bytes = clampBigInt(data.bytesTransferred, this.options.totalBytes);
    if (data.state === 'transferring') this.baseline ??= { at, bytes };
    const total = this.options.totalBytes;
    const reachedEnd = total > 0n && bytes === total && this.completedSpeed === undefined;
    if (reachedEnd) {
      // Capture arrival before throttling; verification must not dilute throughput.
      const baseline = this.baseline;
      const elapsedMs = baseline ? at - baseline.at : 0;
      this.completedSpeed = baseline && elapsedMs > 0 ? safeRatio(bytes - baseline.bytes, elapsedMs) * 1_000 : this.speed();
    }
    const final = data.state === 'complete';
    if (!force && !final && !reachedEnd && at - this.lastEmitAt < this.intervalMs) return;
    this.samples.push({ at, bytes });
    while (this.samples.length > 21 || this.samples.length > 2 && at - this.samples[1]!.at > 2_000) this.samples.shift();
    const completedPercent = total === 0n ? (final ? 100 : 0) : boundedRatio(bytes, total) * 100;
    const remainingBytes = total - bytes;
    const speedBytesPerSec = this.completedSpeed ?? this.speed();
    const etaSeconds = speedBytesPerSec > 0 && remainingBytes > 0n
      ? safeRatio(remainingBytes, speedBytesPerSec)
      : null;
    const snapshot: ProgressSnapshot = {
      transferId: this.options.transferId,
      bytesTransferred: bytes,
      totalBytes: total,
      completedPercent: Math.min(100, Math.max(0, completedPercent)),
      remainingPercent: Math.max(0, 100 - completedPercent),
      speedBytesPerSec,
      etaSeconds: etaSeconds !== null && Number.isFinite(etaSeconds) ? etaSeconds : null,
      currentFileIndex: this.acceptedFileIndices
        ? this.acceptedFileIndices.includes(data.currentFileIndex) ? data.currentFileIndex : -1
        : clampInteger(data.currentFileIndex, -1, this.options.totalFiles - 1, -1),
      totalFiles: this.options.totalFiles,
      ...(this.acceptedFileIndices ? { acceptedFileIndices: this.acceptedFileIndices.slice() } : {}),
      currentFileName: data.currentFileName,
      state: data.state,
      verifiedFiles: clampInteger(data.verifiedFiles, 0, this.options.totalFiles, 0),
    };
    this.lastEmitAt = at;
    this.options.onProgress(snapshot);
  }

  dispose(): void {
    this.disposed = true;
    this.samples.length = 0;
  }

  private speed(): number {
    if (this.samples.length < 2) return 0;
    const first = this.samples[0]!;
    const last = this.samples[this.samples.length - 1]!;
    const elapsedMs = last.at - first.at;
    if (elapsedMs <= 0 || last.bytes <= first.bytes) return 0;
    return safeRatio(last.bytes - first.bytes, elapsedMs) * 1_000;
  }
}

function clampInteger(value: number, min: number, max: number, fallback: number): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback;
}
function clampBigInt(value: bigint, max: bigint): bigint {
  if (value < 0n) return 0n;
  return value > max ? max : value;
}
function boundedRatio(numerator: bigint, denominator: bigint): number {
  if (denominator <= 0n || numerator <= 0n) return 0;
  if (numerator >= denominator) return 1;
  const scale = 1_000_000_000n;
  return Number((numerator * scale) / denominator) / Number(scale);
}
function safeRatio(numerator: bigint, divisor: number): number {
  if (numerator <= 0n || divisor <= 0) return 0;
  const capped = numerator > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(numerator);
  return capped / divisor;
}
