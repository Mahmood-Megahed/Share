import { HttpPauseController, HttpNetworkError, reconnectHttp, StallWatchdog } from '@lantern/transfer-core';
import { pacingTransform, type BytePacer } from '../../signaling/src/stream-pacing.js';
import { open, rm, stat } from 'node:fs/promises';
import { get, type IncomingMessage } from 'node:http';
import { isIPv4 } from 'node:net';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { type DownloadLayout, type DuplicatePolicy, createDownloadPart, hashDiskFile, publishDownload, releaseDownloadPart } from '../../signaling/src/disk-storage.js';

export interface DesktopDownload { operationId: string; url: string; path: string; size: string; sha256: string; }
export function validateStreamUrl(value: string): URL {
  const url = new URL(value);
  const host = url.hostname;
  if (url.protocol !== 'http:' || url.username || url.password || url.hash || !/^\/(?:api\/lan-stream|drop)\/[A-Za-z0-9_-]{32}$/u.test(url.pathname) || !(host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || isIPv4(host) && /^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/u.test(host))) throw new Error('Only token-protected LAN streams are allowed');
  return url;
}
export function reusableLocalFile(url: URL, activePort: number, lanIpv4: readonly string[], sha256: string, lookup: (token: string, fileIndex: number, sha256: string) => string | undefined): string | undefined {
  const host = url.hostname;
  const port = Number(url.port || 80);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(host) || lanIpv4.includes(host);
  const token = url.pathname.match(/^\/api\/lan-stream\/([A-Za-z0-9_-]{32})$/u)?.[1];
  const index = Number(url.searchParams.get('fileIndex'));
  if (!local || port !== activePort || !token || !Number.isSafeInteger(index) || index < 0 || !/^[0-9a-f]{64}$/u.test(sha256)) return undefined;
  return lookup(token, index, sha256);
}
export async function downloadToDisk(input: DesktopDownload, directory: string, signal: AbortSignal, progress: (bytes: number) => void = () => {}, layout?: DownloadLayout, pause = new HttpPauseController(), policy: DuplicatePolicy = 'auto-rename', reconnecting: (value: boolean) => void = () => {}, options: { stallMs?: number; bytesPerSecond?: number; pacer?: BytePacer } = {}): Promise<string> {
  const url = validateStreamUrl(input.url);
  if (!/^(0|[1-9][0-9]{0,12})$/u.test(input.size) || BigInt(input.size) > (1n << 40n) || !/^[0-9a-f]{64}$/u.test(input.sha256)) throw new Error('Invalid download metadata');
  const path = layout ? await layout.path(input.path) : input.path;
  const size = Number(input.size);
  const part = await createDownloadPart(directory, input.path);
  let received = 0; let created = false;
  try {
    await reconnectHttp(signal, pause, async (streamSignal) => {
      const offset = await stat(part).then((info) => info.size).catch(() => 0);
      if (offset === size && created) return;
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const request = get(url, { signal: streamSignal, headers: offset ? { Range: `bytes=${offset}-` } : {} }, resolve);
        request.on('socket', (socket) => socket.setNoDelay(true));
        request.setTimeout(60000, () => request.destroy(new HttpNetworkError('Download idle timeout. Check Wi-Fi and firewall.')));
        request.on('error', reject);
      });
      if ([408, 502, 503, 504].includes(response.statusCode ?? 0)) { response.destroy(); throw new HttpNetworkError('LAN host temporarily unavailable'); }
      if (response.statusCode === 507) { response.destroy(); throw new Error('Not enough storage: free some space and retry'); }
      if (response.statusCode !== (offset ? 206 : 200) || response.headers['content-length'] !== String(size - offset) || offset && response.headers['content-range'] !== `bytes ${offset}-${size - 1}/${size}`) { response.destroy(); throw new Error('Invalid resume response'); }
      received = offset;
      const output = await open(part, created ? 'a' : 'wx', 0o600); created = true;
      const watchdog = new StallWatchdog(() => response.destroy(new HttpNetworkError('LAN stream stalled')), options.stallMs);
      try {
        const write = (chunk: Buffer, callback: (error?: Error | null) => void) => {
          if (received + chunk.length > size) { callback(new Error('Download exceeds declared size')); return; }
          void output.writeFile(chunk).then(() => {
            received += chunk.length; watchdog.progress(received - offset); progress(received); callback();
          }, (error: Error) => callback(error));
        };
        const sink = new Writable({ highWaterMark: 256 * 1024,
          write(chunk: Buffer, _encoding, callback) { write(chunk, callback); },
          // A highWaterMark bounds queued bytes but does not combine writes.
          // Drain queued HTTP fragments together after the active disk write.
          writev(chunks, callback) { write(Buffer.concat(chunks.map(({ chunk }) => chunk as Buffer)), callback); },
        });
        const throttle = options.bytesPerSecond ? pacingTransform(options.bytesPerSecond, options.pacer) : undefined;
        if (throttle) await pipeline(response, throttle, sink, { signal: streamSignal });
        else await pipeline(response, sink, { signal: streamSignal });
      } finally { watchdog.dispose(); await output.close(); }
      if (received !== size) throw new HttpNetworkError('Incomplete download');
    }, reconnecting);
    await pause.wait(signal);
    if (await hashDiskFile(part, signal) !== input.sha256) throw new Error('Download SHA-256 mismatch');
    signal.throwIfAborted();
    return await publishDownload(part, directory, path, policy, { size: input.size, sha256: input.sha256 });
  } finally { await rm(part, { force: true }); await releaseDownloadPart(part); }
}
