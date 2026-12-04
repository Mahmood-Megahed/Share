export const TRANSFER_ERROR_CODES = [
  'UNSUPPORTED_VERSION', 'UNSUPPORTED_TRANSPORT', 'UNSUPPORTED_SINK',
  'INVALID_FRAME', 'INVALID_MANIFEST', 'UNEXPECTED_STATE', 'FLOW_CONTROL',
  'DECLINED', 'OFFER_TIMEOUT', 'BUSY', 'SOURCE_UNAVAILABLE', 'SOURCE_CHANGED',
  'PERMISSION_EXPIRED', 'DISK_FULL', 'WRITE_FAILED', 'PROVIDER_UNAVAILABLE',
  'HASH_MISMATCH', 'COMMIT_FAILED', 'COMMIT_UNCERTAIN', 'CLEANUP_FAILED',
  'LINK_INTERRUPTED', 'IO_TIMEOUT', 'SERVICE_TIMEOUT', 'CANCELLED',
  'CONNECTIVITY_FAILED', 'SIGNALING_UNAVAILABLE',
] as const;
export type TransferErrorCode = typeof TRANSFER_ERROR_CODES[number];

export class TransferError extends Error {
  readonly code: TransferErrorCode;
  readonly recoverable: boolean;
  constructor(code: TransferErrorCode, message: string, options?: { cause?: unknown; recoverable?: boolean }) {
    super(message, options);
    this.name = 'TransferError';
    this.code = code;
    this.recoverable = options?.recoverable ?? false;
  }
}

export function asTransferError(error: unknown, fallback: TransferErrorCode = 'UNEXPECTED_STATE'): TransferError {
  if (error instanceof TransferError) return error;
  return new TransferError(fallback, error instanceof Error ? error.message : 'Transfer failed', { cause: error });
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new TransferError('CANCELLED', 'Transfer cancelled', { cause: signal.reason });
}
