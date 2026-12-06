import { HttpPauseController } from '@lantern/transfer-core';
import { open, rm, stat } from 'node:fs/promises';
import { get, type IncomingMessage } from 'node:http';
import { isIPv4 } from 'node:net';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { type DownloadLayout, type DuplicatePolicy, createDownloadPart, hashDiskFile, publishDownload, releaseDownloadPart } from '../../signaling/src/disk-storage.js';

export interface DesktopDownload { operationId: string; url: string; path: string; size: string; sha256: string; }
export function validateStreamUrl(value: string): URL {
  const url = new URL(value);
  const host = url.hostname;
  if (url.protocol !== 'http:' || url.username || url.password || url.hash || !/^\/(api\/lan-stream|drop)\/[A-Za-z0-9_-]{32}$/u.test(url.pathname) || !(host === '127.0.0.1' || isIPv4(host) && /^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/u.test(host))) throw new Error('Only token-protected LAN streams are allowed');
  return url;
}
export async function downloadToDisk(input: DesktopDownload, directory: string, signal: AbortSignal, progress: (bytes: number) => void = () => {}, layout?: DownloadLayout, pause = new HttpPauseController(), policy: DuplicatePolicy = 'auto-rename'): Promise<string> {
  const url = validateStreamUrl(input.url);
  if (!/^(0|[1-9][0-9]{0,12})$/u.test(input.size) || BigInt(input.size) > (1n << 40n) || !/^[0-9a-f]{64}$/u.test(input.sha256)) throw new Error('Invalid download metadata');
  const path = layout ? await layout.path(input.path) : input.path;
  const size = Number(input.size);
  const part = await createDownloadPart(directory, input.path);
  let received = 0; let created = false;
  try {
    await pause.run(signal, async (streamSignal) => {
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted();
        const offset = await stat(part).then((info) => info.size).catch(() => 0);
        if (offset === size && created) break;
        try {
          const response = await new Promise<IncomingMessage>((resolve, reject) => {
            const request = get(url, { signal: streamSignal, headers: offset ? { Range: `bytes=${offset}-` } : {} }, resolve);
            request.on('socket', (socket) => socket.setNoDelay(true));
            request.setTimeout(60000, () => request.destroy(new Error('Download idle timeout')));
            request.on('error', reject);
          });
          if (response.statusCode !== (offset ? 206 : 200) || response.headers['content-length'] !== String(size - offset) || offset && response.headers['content-range'] !== `bytes ${offset}-${size - 1}/${size}`) { response.destroy(); throw new Error('Invalid resume response'); }
          received = offset;
          const output = await open(part, created ? 'a' : 'wx', 0o600); created = true;
          try {
            const sink = new Writable({ highWaterMark: 256 * 1024, write(chunk: Buffer, _encoding, callback) {
              if (received + chunk.length > size) { callback(new Error('Download exceeds declared size')); return; }
              void output.writeFile(chunk).then(() => {
                received += chunk.length; progress(received); callback();
              }, (error: Error) => callback(error));
            } });
            await pipeline(response, sink, { signal: streamSignal });
          } finally { await output.close(); }
          if (received !== size) throw new Error('Incomplete download');
          break;
        } catch (error) {
          streamSignal.throwIfAborted();
          if (attempt >= 5) throw error;
          await delay(Math.min(250 * 2 ** attempt, 4000), undefined, { signal: streamSignal });
        }
      }
    });
    await pause.wait(signal);
    if (await hashDiskFile(part, signal) !== input.sha256) throw new Error('Download SHA-256 mismatch');
    signal.throwIfAborted();
    return await publishDownload(part, directory, path, policy, { size: input.size, sha256: input.sha256 });
  } finally { await rm(part, { force: true }); await releaseDownloadPart(part); }
}
