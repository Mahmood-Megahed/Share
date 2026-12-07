import type { HttpPauseController } from './http-pause.js';

export class HttpNetworkError extends Error {}
export function transientHttpError(error: unknown): boolean {
  if (error instanceof HttpNetworkError) return true;
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  return typeof code === 'string' && ['ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN', 'EAI_AGAIN', 'ERR_STREAM_PREMATURE_CLOSE'].includes(code);
}
export async function reconnectHttp<T>(signal: AbortSignal, pause: HttpPauseController, operation: (signal: AbortSignal) => Promise<T>, reconnecting: (value: boolean) => void = () => {}): Promise<T> {
  let failures = 0;
  try {
    return await pause.run(signal, async (streamSignal) => {
      for (;;) {
        streamSignal.throwIfAborted();
        try { return await operation(streamSignal); }
        catch (error) {
          streamSignal.throwIfAborted();
          if (!transientHttpError(error) || failures >= 4) throw error;
          reconnecting(true);
          const delay = [1000, 2000, 4000, 6000][failures++]!;
          await new Promise<void>((resolve, reject) => {
            const abort = () => { clearTimeout(timer); streamSignal.removeEventListener('abort', abort); reject(streamSignal.reason); };
            const timer = setTimeout(() => { streamSignal.removeEventListener('abort', abort); resolve(); }, delay);
            streamSignal.addEventListener('abort', abort, { once: true });
            if (streamSignal.aborted) abort();
          });
        }
      }
    });
  } finally { reconnecting(false); }
}
