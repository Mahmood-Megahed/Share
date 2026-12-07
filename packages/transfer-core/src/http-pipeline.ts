import type { HttpPauseController } from './http-pause.js';

const LARGE_FILE_BYTES = 16n * 1024n * 1024n;

export async function runHttpFiles<T extends { size: string }>(files: readonly T[], signal: AbortSignal, pause: HttpPauseController, operation: (file: T, signal: AbortSignal) => Promise<void>, concurrency: 1 | 4 = 4, onFailure?: (file: T, error: unknown) => void): Promise<void> {
  const failed = new AbortController();
  const combined = AbortSignal.any([signal, failed.signal]);
  let cursor = 0;
  while (cursor < files.length) {
    combined.throwIfAborted();
    const first = cursor;
    const large = BigInt(files[first]!.size) >= LARGE_FILE_BYTES;
    let end = first + 1;
    if (!large) while (end < files.length && BigInt(files[end]!.size) < LARGE_FILE_BYTES) end++;
    const worker = async () => {
      while (cursor < end) {
        await pause.wait(combined);
        if (cursor >= end) return;
        const file = files[cursor++]!;
        try { await operation(file, combined); }
        catch (error) {
          if (onFailure && !combined.aborted) onFailure(file, error);
          else { failed.abort(error); throw error; }
        }
      }
    };
    // Drain every sibling before disposing listeners, sources or destinations.
    await Promise.allSettled(Array.from({ length: large ? 1 : Math.min(concurrency, end - first) }, worker));
    combined.throwIfAborted();
  }
}

export class HttpFileProgress {
  private readonly bytes = new Map<number, bigint>();
  private readonly verified = new Set<number>();
  constructor(private readonly files: readonly { fileIndex: number; size: string }[]) {}
  update(fileIndex: number, value: bigint): bigint {
    const file = this.files.find((entry) => entry.fileIndex === fileIndex);
    if (file && value >= 0n && value <= BigInt(file.size)) this.bytes.set(fileIndex, value > (this.bytes.get(fileIndex) ?? 0n) ? value : this.bytes.get(fileIndex) ?? 0n);
    return this.transferredBytes;
  }
  get transferredBytes(): bigint { return [...this.bytes.values()].reduce((sum, bytes) => sum + bytes, 0n); }
  complete(fileIndex: number): bigint {
    this.verified.add(fileIndex);
    return this.update(fileIndex, BigInt(this.files.find((file) => file.fileIndex === fileIndex)?.size ?? '0'));
  }
  get verifiedFiles(): number { return this.verified.size; }
}
