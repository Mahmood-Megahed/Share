import type { TransferChannel } from './types.js';

export const HEADER_BYTES = 48;
export const MAX_FRAME_BYTES = 65_536;
export const FALLBACK_FRAME_BYTES = 65_536;

export function maxFrameSize(sctpMax: number | undefined, peerMax?: number): number {
  const usableSctp = sctpMax === undefined ? FALLBACK_FRAME_BYTES : sctpMax === 0 ? MAX_FRAME_BYTES : sctpMax;
  if (!Number.isSafeInteger(usableSctp) || usableSctp < HEADER_BYTES + 1) throw new RangeError('SCTP message size cannot carry a transfer frame');
  if (peerMax !== undefined && (!Number.isSafeInteger(peerMax) || peerMax < HEADER_BYTES + 1)) throw new RangeError('Peer frame size cannot carry a transfer frame');
  return Math.min(usableSctp, peerMax ?? MAX_FRAME_BYTES, MAX_FRAME_BYTES);
}

export class AdaptiveChunkSizer {
  private maximum: number;
  private target: number;
  private cleanDrains = 0;

  constructor(maxPayloadBytes: number) {
    this.maximum = validatePayloadLimit(maxPayloadBytes);
    this.target = Math.min(65_536, this.maximum);
  }

  setMaximum(maxPayloadBytes: number): void {
    this.maximum = validatePayloadLimit(maxPayloadBytes);
    this.target = Math.min(this.target, this.maximum);
  }

  nextSize(remaining: bigint, creditBytes = Number.MAX_SAFE_INTEGER): number {
    if (remaining <= 0n || !Number.isFinite(creditBytes) || creditBytes <= 0) return 0;
    const credit = Math.floor(creditBytes);
    const remainingNumber = remaining > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(remaining);
    const candidate = Math.min(this.target, this.maximum, credit, remainingNumber);
    if (remaining <= BigInt(candidate)) return candidate;
    if (credit < 1_024) return 0;
    if (candidate < 1_024) return 0;
    return candidate;
  }

  observe(sample: { bufferedAmount: number; waitedMs: number; creditStalled?: boolean }): void {
    const pressure = sample.creditStalled === true || sample.waitedMs >= 100 || sample.bufferedAmount >= 1_500 * 1024;
    if (pressure) {
      this.target = Math.max(Math.min(16_384, this.maximum), Math.floor(this.target / 2));
      this.target = Math.min(this.target, this.maximum);
      this.cleanDrains = 0;
      return;
    }
    if (sample.bufferedAmount < 256 * 1024 && sample.waitedMs <= 25) {
      this.cleanDrains++;
      if (this.cleanDrains >= 8) {
        const preference = this.target < 65_536 ? 65_536 : this.target < 131_072 ? 131_072 : 262_096;
        this.target = Math.min(preference, this.maximum);
        this.cleanDrains = 0;
      }
    } else this.cleanDrains = 0;
  }
}

export interface CapacityWaitOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  highWaterMark?: number;
  lowWaterMark?: number;
}

export async function waitForCapacity(channel: TransferChannel, frameBytes: number, options: CapacityWaitOptions = {}): Promise<number> {
  if (!Number.isSafeInteger(frameBytes) || frameBytes < 0) throw new RangeError('Frame size must be a nonnegative safe integer');
    const high = options.highWaterMark ?? 2 * 1024 * 1024;
    const low = options.lowWaterMark ?? 512 * 1024;
  const timeout = options.timeoutMs ?? 30_000;
  if (!Number.isSafeInteger(high) || !Number.isSafeInteger(low) || low < 0 || high <= low || frameBytes > high) throw new RangeError('Invalid backpressure watermarks or frame size');
  if (!Number.isFinite(timeout) || timeout <= 0) throw new RangeError('Wait timeout must be positive');
  if (options.signal?.aborted) throw abortError(options.signal.reason);
  const started = Date.now();
  const canSend = () => channel.readyState === 'open' && channel.bufferedAmount + frameBytes <= high;
  if (channel.readyState !== 'open') throw new Error('Data channel is not open');
  if (canSend()) return 0;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      channel.removeEventListener('bufferedamountlow', onLow);
      channel.removeEventListener('close', onClose);
      channel.removeEventListener('error', onError);
      options.signal?.removeEventListener('abort', onAbort);
      clearTimeout(timer);
      clearInterval(poll);
    };
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const check = () => {
      if (channel.readyState !== 'open') return finish(new Error('Data channel closed while waiting for capacity'));
      if (canSend()) finish();
    };
    const onLow = () => check();
    const onClose = () => finish(new Error('Data channel closed while waiting for capacity'));
    const onError = () => finish(new Error('Data channel errored while waiting for capacity'));
    const onAbort = () => finish(abortError(options.signal?.reason));
    const timer = setTimeout(() => finish(new Error('Timed out waiting for data channel capacity')), timeout);
    const poll = setInterval(check, 50);
    channel.bufferedAmountLowThreshold = Math.min(low, high - frameBytes);
    channel.addEventListener('bufferedamountlow', onLow);
    channel.addEventListener('close', onClose);
    channel.addEventListener('error', onError);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    check();
  });
  return Date.now() - started;
}

export async function sendWithBackpressure(channel: TransferChannel, frame: ArrayBuffer, options: CapacityWaitOptions = {}): Promise<number> {
  let waitedMs = await waitForCapacity(channel, frame.byteLength, options);
  try {
    channel.send(frame);
  } catch (error) {
    if (!isCapacityError(error)) throw error;
    waitedMs += await waitForCapacity(channel, frame.byteLength, options);
    channel.send(frame);
  }
  return waitedMs;
}

function validatePayloadLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1_024 || value > MAX_FRAME_BYTES - HEADER_BYTES) throw new RangeError('Payload limit must be between 1 KiB and the maximum frame payload');
  return value;
}
function abortError(reason: unknown): Error {
  const error = new Error('Operation aborted');
  error.name = 'AbortError';
  if (reason !== undefined) Object.assign(error, { cause: reason });
  return error;
}
function isCapacityError(error: unknown): boolean {
  return error instanceof TypeError || (error instanceof DOMException && error.name === 'OperationError');
}
