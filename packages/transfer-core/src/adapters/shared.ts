import { TransferError } from '../errors.js';

export const MAX_IO_BYTES = 262144;
export function validateRead(offset: bigint, maxBytes: number, size: bigint): number {
  if (typeof offset !== 'bigint' || offset < 0n || offset > size || !Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > MAX_IO_BYTES) {
    throw new TransferError('UNEXPECTED_STATE', 'Invalid bounded read');
  }
  return Number(size - offset < BigInt(maxBytes) ? size - offset : BigInt(maxBytes));
}
export function validateExpected(expected: { size: bigint; sha256: string }, size: bigint): void {
  if (expected.size !== size || !/^[0-9a-f]{64}$/.test(expected.sha256)) throw new TransferError('COMMIT_FAILED', 'Invalid commit identity');
}

/** Limits both retained bytes and pending operations, including non-write barriers. */
export class BoundedSerial {
  private tail: Promise<void> = Promise.resolve();
  private queuedBytes = 0;
  private queuedOperations = 0;
  private failure: unknown;
  run<T>(bytes: number, operation: () => Promise<T>, ignoreFailure = false): Promise<T> {
    if (bytes > MAX_IO_BYTES || this.queuedBytes + bytes > 1048576 || this.queuedOperations >= 64) {
      throw new TransferError('FLOW_CONTROL', 'Adapter queue limit exceeded');
    }
    this.queuedBytes += bytes; this.queuedOperations++;
    const result = this.tail.then(async () => {
      if (this.failure && !ignoreFailure) throw this.failure;
      try { return await operation(); } catch (error) { if (!ignoreFailure) this.failure = error; throw error; }
    });
    this.tail = result.then(() => undefined, () => undefined).finally(() => { this.queuedBytes -= bytes; this.queuedOperations--; });
    return result;
  }
  async drain(): Promise<void> { await this.tail; }
}
