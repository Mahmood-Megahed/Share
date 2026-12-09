import { HttpPauseController, HttpNetworkError, reconnectHttp, StallWatchdog } from '@lantern/transfer-core';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { request, type IncomingMessage } from 'node:http';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pacingTransform, type BytePacer } from '../../signaling/src/stream-pacing.js';
import { validateStreamUrl } from './downloads.js';

export interface DesktopUpload { url: string; sessionId: string; peerId: string; fileIndex: number; size: string; }
const BUFFER_BYTES = 256 * 1024;
export async function uploadFromDisk(input: DesktopUpload, path: string, signal: AbortSignal, progress: (bytes: number) => void = () => {}, pause = new HttpPauseController(), reconnecting: (value: boolean) => void = () => {}, options: { bytesPerSecond?: number; pacer?: BytePacer; stallMs?: number } = {}): Promise<{ size: string; sha256: string }> {
  const url = validateStreamUrl(input.url);
  if (!/^(0|[1-9][0-9]{0,12})$/u.test(input.size) || BigInt(input.size) > (1n << 40n) || !Number.isSafeInteger(input.fileIndex) || input.fileIndex < 0 || [input.sessionId, input.peerId].some((value) => !value || /[\r\n]/u.test(value))) throw new Error('Invalid upload metadata');
  if ((await stat(path)).size.toString() !== input.size) throw new Error('Disk source size changed');
  const headers = { 'X-LanShare-Peer': input.peerId, 'X-LanShare-Session': input.sessionId, 'X-LanShare-File-Index': String(input.fileIndex) };
  let retry = false;
  const open = (method: string, streamSignal: AbortSignal, extra: Record<string, string> = {}) => {
    let outgoing: ReturnType<typeof request>;
    const response = new Promise<IncomingMessage>((resolve, reject) => {
      outgoing = request(url, { method, signal: streamSignal, headers: { ...headers, ...extra } }, resolve);
      outgoing.on('socket', (socket) => socket.setNoDelay(true));
      outgoing.setTimeout(60_000, () => outgoing.destroy(new HttpNetworkError('LAN upload idle timeout')));
      outgoing.on('error', (error: NodeJS.ErrnoException) => reject(streamSignal.aborted ? error : new HttpNetworkError(error.message)));
    });
    void response.catch(() => undefined);
    return { outgoing: outgoing!, response };
  };
  return reconnectHttp(signal, pause, async (streamSignal) => {
    let offset = 0; let completedHash: string | undefined;
    if (retry) {
      const head = open('HEAD', streamSignal); head.outgoing.end();
      const response = await head.response; response.resume();
      if (response.statusCode !== 200 || response.headers['upload-in-progress'] === 'true') throw new HttpNetworkError('Upload offset unavailable');
      const raw = response.headers['upload-offset'];
      if (typeof raw !== 'string' || !/^(0|[1-9][0-9]*)$/u.test(raw) || BigInt(raw) > BigInt(input.size)) throw new Error('Invalid upload offset');
      offset = Number(raw);
      const hash = response.headers['x-lanshare-sha256']; if (typeof hash === 'string') completedHash = hash;
    }
    retry = true;
    const digest = createHash('sha256');
    try {
      if (offset) for await (const chunk of createReadStream(path, { start: 0, end: offset - 1, highWaterMark: BUFFER_BYTES, signal: streamSignal })) digest.update(chunk as Buffer);
      if (completedHash) {
        const sha256 = digest.digest('hex');
        if (offset !== Number(input.size) || completedHash !== sha256) throw new Error('Upload SHA-256 mismatch');
        return { size: input.size, sha256 };
      }
      const post = open('POST', streamSignal, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(Number(input.size) - offset), 'Upload-Offset': String(offset) });
      let sent = offset, lastProgress = 0;
      const watchdog = new StallWatchdog(() => post.outgoing.destroy(new HttpNetworkError('LAN upload stalled')), options.stallMs);
      try {
        const meter = new Transform({ highWaterMark: BUFFER_BYTES, transform(chunk: Buffer, _encoding, callback) {
          sent += chunk.length;
          if (sent > Number(input.size)) { callback(new Error('Disk source size changed')); return; }
          digest.update(chunk); watchdog.progress(sent - offset);
          if (Date.now() - lastProgress >= 250) { lastProgress = Date.now(); progress(sent); }
          callback(null, chunk);
        } });
        const source = createReadStream(path, { start: offset, highWaterMark: BUFFER_BYTES, signal: streamSignal });
        const throttle = options.bytesPerSecond ? pacingTransform(options.bytesPerSecond, options.pacer) : undefined;
        try {
          if (throttle) await pipeline(source, throttle, meter, post.outgoing, { signal: streamSignal });
          else await pipeline(source, meter, post.outgoing, { signal: streamSignal });
        } catch (error) {
          streamSignal.throwIfAborted();
          const code = (error as NodeJS.ErrnoException).code;
          if (['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH'].includes(code ?? '')) throw new HttpNetworkError('LAN upload disconnected');
          throw error;
        }
        const response = await post.response;
        if ([408, 502, 503, 504].includes(response.statusCode ?? 0)) { response.resume(); throw new HttpNetworkError('LAN receiver temporarily unavailable'); }
        if (response.statusCode !== 201) { response.resume(); throw new Error(response.statusCode === 507 ? 'Not enough storage: free some space and retry' : `HTTP ${response.statusCode}: upload rejected`); }
        let body = '';
        for await (const chunk of response) { body += String(chunk); if (body.length > 4096) { response.destroy(); throw new Error('Oversized upload receipt'); } }
        const receipt = JSON.parse(body) as { size?: string; sha256?: string };
        const sha256 = digest.digest('hex');
        if (sent !== Number(input.size) || receipt.size !== input.size || receipt.sha256 !== sha256) throw new Error('Upload SHA-256 mismatch');
        progress(sent);
        return { size: input.size, sha256 };
      } finally { watchdog.dispose(); post.outgoing.destroy(); }
    } finally { digest.destroy(); }
  }, reconnecting);
}
