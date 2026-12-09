import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { ServerResponse, type IncomingMessage } from 'node:http';
import { isIPv4, type AddressInfo } from 'node:net';
import { rankedLanIpv4 } from './lan-addresses.js';
import { byteRange } from './http-range.js';
import { join, extname } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import type { Config } from './config.js';
import { createStagingDirectory, safeDownloadName } from './disk-storage.js';

export const MAX_DROP_BYTES = 512 * 1024 * 1024;
export const DROP_TTL_MS = 10 * 60 * 1000;
export function privateIpv4(address: string): boolean {
  if (!isIPv4(address)) return false;
  const [a, b = 0] = address.split('.').map(Number);
  return a === 10 || a === 192 && b === 168 || a === 172 && b >= 16 && b <= 31;
}
function localHost(host: string): boolean {
  return privateIpv4(host) || ['localhost', '127.0.0.1', '[::1]'].includes(host);
}
interface Drop {
  token: string; ownerToken: string; filename: string; directory: string; path: string; size: number;
  expiresAt: number; downloads: number; running: number; available: boolean; streams: Set<Readable | ServerResponse>;
}
class TooLarge extends Error {}

export class GuestDrops {
  private readonly entries = new Map<string, Drop>();
  private readonly directories = new Set<string>();
  private readonly active = new Set<Readable | ServerResponse>();
  private readonly pending = new Set<Promise<void>>();
  private readonly timer: ReturnType<typeof setInterval>;
  private stopped = false;
  constructor(private readonly config: Config, private readonly bound: () => AddressInfo | string | null,
    private readonly options: { now?: () => number; maxBytes?: number } = {}) {
    this.timer = setInterval(() => { void this.sweep().catch(() => undefined); }, 1000);
    this.timer.unref();
  }
  private now(): number { return this.options.now?.() ?? Date.now(); }
  urls(): string[] {
    const bound = this.bound();
    if (this.stopped || this.config.discoveryMode !== 'lan' || !localHost(new URL(this.config.publicWsUrl).hostname) || !bound || typeof bound === 'string') return [];
    return rankedLanIpv4().filter((address) => ['0.0.0.0', '::'].includes(bound.address) || address === bound.address)
      .map((address) => `http://${address}:${bound.port}`);
  }
  private localRequest(request: IncomingMessage): boolean {
    const bound = this.bound();
    const remote = (request.socket.remoteAddress ?? '').replace(/^::ffff:/u, '');
    if (this.stopped || this.config.discoveryMode !== 'lan' || !localHost(new URL(this.config.publicWsUrl).hostname) ||
      !(privateIpv4(remote) || ['127.0.0.1', '::1'].includes(remote)) || !bound || typeof bound === 'string') return false;
    try {
      const host = request.headers.host;
      if (!host) return false;
      const url = new URL(`http://${host}`);
      const hosts = new Set(['localhost', '127.0.0.1', '[::1]', ...this.urls().map((value) => new URL(value).hostname)]);
      return url.host === host && url.origin === `http://${host}` && Number(url.port || 80) === bound.port && hosts.has(url.hostname);
    } catch { return false; }
  }
  private originAllowed(request: IncomingMessage, required: boolean): boolean {
    const origin = request.headers.origin;
    if (origin === undefined) return !required;
    try {
      const url = new URL(origin);
      return ['http:', 'https:'].includes(url.protocol) && url.origin === origin && localHost(url.hostname) &&
        (origin === `http://${request.headers.host}` || this.config.allowedOrigins.has(origin));
    } catch { return false; }
  }
  handle(request: IncomingMessage, response: ServerResponse): boolean {
    const path = request.url?.split('?')[0] ?? '';
    if (path !== '/api/drops' && !path.startsWith('/api/drops/') && !path.startsWith('/drop/')) return false;
    const task = this.route(request, response).catch(() => {
      if (!response.headersSent) this.json(response, 500, { error: 'drop_failed' });
      else response.destroy();
    });
    this.pending.add(task);
    void task.finally(() => this.pending.delete(task));
    return true;
  }
  private json(response: ServerResponse, status: number, value: unknown): void {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' });
    response.end(JSON.stringify(value));
  }
  private status(drop: Drop) {
    return { token: drop.token, expiresAt: drop.expiresAt, downloads: drop.downloads, running: drop.available, activeDownloads: drop.running };
  }
  private async remove(drop: Drop): Promise<void> {
    drop.available = false;
    const streams = [...drop.streams];
    // A finished response may still own a keep-alive socket until its finish listener runs.
    for (const stream of streams) if (!(stream instanceof ServerResponse && stream.writableEnded)) stream.destroy();
    await Promise.allSettled(streams.map((stream) => finished(stream)));
    await rm(drop.directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    this.directories.delete(drop.directory);
  }
  async sweep(): Promise<void> {
    await Promise.all([...this.entries.values()].filter((drop) => drop.expiresAt <= this.now()).map(async (drop) => {
      this.entries.delete(drop.token);
      await this.remove(drop);
    }));
  }
  private async route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const path = request.url?.split('?')[0] ?? '';
    const download = path.startsWith('/drop/');
    if (!this.localRequest(request)) { this.json(response, 403, { error: 'lan_only' }); return; }
    const origin = request.headers.origin;
    if (!this.originAllowed(request, !download && request.method !== 'GET') || (!download && request.headers['sec-fetch-site'] === 'cross-site' && !this.config.allowedOrigins.has(origin ?? ''))) { this.json(response, 403, { error: 'invalid_origin' }); return; }
    if (origin) { response.setHeader('Access-Control-Allow-Origin', origin); response.setHeader('Vary', 'Origin'); }
    if (request.method === 'OPTIONS') {
      response.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, HEAD, POST, DELETE', 'Access-Control-Allow-Headers': 'Content-Type, X-Filename, X-LanShare-Owner' }); response.end(); return;
    }
    if (path === '/api/drops') {
      if (request.method === 'POST') await this.upload(request, response);
      else { response.setHeader('Allow', 'POST'); this.json(response, 405, { error: 'method_not_allowed' }); }
      return;
    }
    const token = path.slice(download ? '/drop/'.length : '/api/drops/'.length);
    if (!/^[A-Za-z0-9_-]{32}$/u.test(token)) { this.json(response, 404, { error: 'not_found' }); return; }
    const drop = this.entries.get(token);
    if (!drop || drop.expiresAt <= this.now()) { await this.sweep(); this.json(response, 404, { error: 'not_found' }); return; }
    if (!download && request.headers['x-lanshare-owner'] !== drop.ownerToken) { this.json(response, 403, { error: 'owner_required' }); return; }
    if (!download && request.method === 'GET') { this.json(response, 200, this.status(drop)); return; }
    if (!download && request.method === 'DELETE') {
      this.entries.delete(token); await this.remove(drop); this.json(response, 200, { revoked: true }); return;
    }
    if (download && ['GET', 'HEAD'].includes(request.method ?? '')) { await this.download(drop, request, response); return; }
    response.setHeader('Allow', download ? 'GET' : 'GET, DELETE');
    this.json(response, 405, { error: 'method_not_allowed' });
  }
  private async upload(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const urls = this.urls();
    if (this.entries.size >= 64) { this.json(response, 429, { error: 'too_many_drops' }); return; }
    if (!urls.length) { this.json(response, 503, { error: 'no_lan_address' }); return; }
    let filename: string;
    try {
      const raw = request.headers['x-filename'];
      if (typeof raw !== 'string' || raw.length > 4096) throw new Error();
      filename = decodeURIComponent(raw);
      if (filename.includes('/') || filename.includes(String.fromCharCode(92))) throw new Error();
      filename = safeDownloadName(filename);
    } catch { this.json(response, 400, { error: 'invalid_filename' }); return; }
    if (request.headers['content-type'] !== 'application/octet-stream') {
      this.json(response, 400, { error: 'invalid_upload' }); return;
    }
    const max = this.options.maxBytes ?? MAX_DROP_BYTES;
    const length = request.headers['content-length'];
    if (length !== undefined && Number(length) > max) { response.setHeader('Connection', 'close'); this.json(response, 413, { error: 'too_large' }); return; }
    const directory = await createStagingDirectory('lantern-drop-');
    this.directories.add(directory);
    const path = join(directory, 'payload');
    let size = 0;
    const limiter = new Transform({ transform(chunk: Buffer, _encoding, callback) {
      size += chunk.length;
      callback(size > max ? new TooLarge() : null, size > max ? undefined : chunk);
    } });
    const aborted = (): void => { limiter.destroy(new Error('Upload aborted')); };
    request.once('aborted', aborted);
    this.active.add(request); this.active.add(limiter);
    try {
      if (this.stopped || request.aborted) throw new Error('Stopped');
      request.pipe(limiter);
      await pipeline(limiter, createWriteStream(path, { flags: 'wx', mode: 0o600 }));
      if (this.stopped) throw new Error('Stopped');
      const token = randomBytes(24).toString('base64url');
      const drop: Drop = { token, ownerToken: randomBytes(24).toString('base64url'), filename, directory, path, size, expiresAt: this.now() + DROP_TTL_MS,
        downloads: 0, running: 0, available: true, streams: new Set() };
      this.entries.set(token, drop);
      this.json(response, 201, { ...this.status(drop), ownerToken: drop.ownerToken, url: `${urls[0]}/drop/${token}`, urls: urls.map((url) => `${url}/drop/${token}`) });
    } catch (error) {
      request.unpipe(limiter); request.resume();
      await rm(directory, { recursive: true, force: true }); this.directories.delete(directory);
      if (!response.destroyed) { response.setHeader('Connection', 'close'); this.json(response, error instanceof TooLarge ? 413 : 400, { error: error instanceof TooLarge ? 'too_large' : 'upload_failed' }); }
    } finally { request.off('aborted', aborted); this.active.delete(request); this.active.delete(limiter); }
  }
  private async download(drop: Drop, request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!drop.available) { this.json(response, 404, { error: 'not_found' }); return; }
    request.socket.setNoDelay(true);
    const range = byteRange(request.headers.range, drop.size);
    if (range === null) { response.writeHead(416, { 'Content-Range': `bytes */${drop.size}`, 'Content-Length': '0', 'Accept-Ranges': 'bytes' }); response.end(); return; }
    const fallback = drop.filename.replace(/[^\x20-\x7e]|["\\;]/gu, '_');
    const encoded = encodeURIComponent(drop.filename).replace(/['()*]/gu, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
    const length = range ? range.end - range.start + 1 : drop.size;
    response.writeHead(range ? 206 : 200, { 'Accept-Ranges': 'bytes', ...(range ? { 'Content-Range': `bytes ${range.start}-${range.end}/${drop.size}` } : {}), 'Content-Type': extname(drop.filename).toLowerCase() === '.apk' ? 'application/vnd.android.package-archive' : 'application/octet-stream', 'Content-Length': length,
      'Content-Disposition': `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`,
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' });
    if (request.method === 'HEAD') { response.end(); return; }
    drop.running += 1;
    const source = createReadStream(drop.path, { ...(range ? { start: range.start, end: range.end } : {}), highWaterMark: 256 * 1024 });
    this.active.add(source); this.active.add(response); drop.streams.add(source); drop.streams.add(response);
    let sent = 0, released = false;
    const release = () => {
      if (released) return;
      released = true; drop.running -= 1;
      if (response.writableFinished && sent === length && (!range || range.end === drop.size - 1)) drop.downloads += 1;
      this.active.delete(response); drop.streams.delete(response);
      source.unpipe(response); source.destroy();
    };
    const failed = () => { if (!response.writableEnded) response.destroy(); };
    response.once('finish', release); response.once('close', release); source.once('error', failed);
    try {
      const done = finished(response);
      source.pipe(response);
      source.on('data', (chunk) => {
        sent += Buffer.byteLength(chunk);
        if (sent === length) response.end();
      });
      if (length === 0) response.end();
      await done;
    } catch { /* An aborted GET leaves the link available until its TTL expires. */ }
    finally {
      release();
      await Promise.allSettled([finished(source)]);
      source.off('error', failed); response.off('finish', release); response.off('close', release);
      this.active.delete(source); drop.streams.delete(source);
    }
  }
  async close(): Promise<void> {
    this.stopped = true; clearInterval(this.timer);
    for (const stream of this.active) if (!(stream instanceof ServerResponse && stream.writableEnded)) stream.destroy();
    await Promise.allSettled([...this.pending]);
    this.entries.clear();
    await Promise.all([...this.directories].map((directory) => rm(directory, { recursive: true, force: true })));
    this.directories.clear();
  }
}
