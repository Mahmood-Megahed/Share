import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIPv4, type AddressInfo } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Config } from './config.js';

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
  token: string; filename: string; directory: string; path: string; size: number;
  expiresAt: number; oneTime: boolean; downloads: number; running: number; available: boolean; streams: Set<Readable | ServerResponse>;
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
    return [...new Set(Object.values(networkInterfaces()).flatMap((list) => list ?? [])
      .filter((entry) => !entry.internal && entry.family === 'IPv4' && privateIpv4(entry.address) &&
        (['0.0.0.0', '::'].includes(bound.address) || entry.address === bound.address))
      .map((entry) => `http://${entry.address}:${bound.port}`))];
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
    return { token: drop.token, expiresAt: drop.expiresAt, oneTime: drop.oneTime, downloads: drop.downloads, running: drop.available, activeDownloads: drop.running };
  }
  private async remove(drop: Drop): Promise<void> {
    drop.available = false;
    for (const stream of drop.streams) stream.destroy();
    await rm(drop.directory, { recursive: true, force: true });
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
    if (!this.originAllowed(request, !download && request.method !== 'GET') || (!download && request.headers['sec-fetch-site'] === 'cross-site')) { this.json(response, 403, { error: 'invalid_origin' }); return; }
    if (path === '/api/drops') {
      if (request.method === 'POST') await this.upload(request, response);
      else { response.setHeader('Allow', 'POST'); this.json(response, 405, { error: 'method_not_allowed' }); }
      return;
    }
    const token = path.slice(download ? '/drop/'.length : '/api/drops/'.length);
    if (!/^[A-Za-z0-9_-]{32}$/u.test(token)) { this.json(response, 404, { error: 'not_found' }); return; }
    const drop = this.entries.get(token);
    if (!drop || drop.expiresAt <= this.now()) { await this.sweep(); this.json(response, 404, { error: 'not_found' }); return; }
    if (!download && request.method === 'GET') { this.json(response, 200, this.status(drop)); return; }
    if (!download && request.method === 'DELETE') {
      this.entries.delete(token); await this.remove(drop); this.json(response, 200, { revoked: true }); return;
    }
    if (download && request.method === 'GET') { await this.download(drop, response); return; }
    response.setHeader('Allow', download ? 'GET' : 'GET, DELETE');
    this.json(response, 405, { error: 'method_not_allowed' });
  }
  private async upload(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const urls = this.urls();
    if (!urls.length) { this.json(response, 503, { error: 'no_lan_address' }); return; }
    let filename: string;
    try {
      const raw = request.headers['x-filename'];
      if (typeof raw !== 'string' || raw.length > 4096) throw new Error();
      filename = decodeURIComponent(raw);
      if (!filename || filename === '.' || filename === '..' || Buffer.byteLength(filename) > 255 || Array.from(filename).some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127 || character === '/' || character.charCodeAt(0) === 92)) throw new Error();
    } catch { this.json(response, 400, { error: 'invalid_filename' }); return; }
    const once = request.headers['x-one-time'];
    if (once !== undefined && once !== 'true' && once !== 'false' || request.headers['content-type'] !== 'application/octet-stream') {
      this.json(response, 400, { error: 'invalid_upload' }); return;
    }
    const max = this.options.maxBytes ?? MAX_DROP_BYTES;
    const length = request.headers['content-length'];
    if (length !== undefined && Number(length) > max) { response.setHeader('Connection', 'close'); this.json(response, 413, { error: 'too_large' }); return; }
    const directory = await mkdtemp(join(tmpdir(), 'lantern-drop-'));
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
      const drop: Drop = { token, filename, directory, path, size, expiresAt: this.now() + DROP_TTL_MS,
        oneTime: once === 'true', downloads: 0, running: 0, available: true, streams: new Set() };
      this.entries.set(token, drop);
      this.json(response, 201, { ...this.status(drop), url: `${urls[0]}/drop/${token}`, urls: urls.map((url) => `${url}/drop/${token}`) });
    } catch (error) {
      request.unpipe(limiter); request.resume();
      await rm(directory, { recursive: true, force: true }); this.directories.delete(directory);
      if (!response.destroyed) { response.setHeader('Connection', 'close'); this.json(response, error instanceof TooLarge ? 413 : 400, { error: error instanceof TooLarge ? 'too_large' : 'upload_failed' }); }
    } finally { request.off('aborted', aborted); this.active.delete(request); this.active.delete(limiter); }
  }
  private async download(drop: Drop, response: ServerResponse): Promise<void> {
    if (!drop.available || drop.oneTime && drop.running > 0) { this.json(response, 404, { error: 'not_found' }); return; }
    drop.running += 1;
    const source = createReadStream(drop.path);
    this.active.add(source); this.active.add(response); drop.streams.add(source); drop.streams.add(response);
    const fallback = drop.filename.replace(/[^\x20-\x7e]|["\\;]/gu, '_');
    const encoded = encodeURIComponent(drop.filename).replace(/['()*]/gu, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
    response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': drop.size,
      'Content-Disposition': `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`,
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' });
    try {
      await pipeline(source, response);
      if (response.writableFinished) { drop.downloads += 1; if (drop.oneTime) await this.remove(drop); }
    } catch { /* Aborted downloads do not consume a one-time link. */ }
    finally { drop.running -= 1; this.active.delete(source); this.active.delete(response); drop.streams.delete(source); drop.streams.delete(response); }
  }
  async close(): Promise<void> {
    this.stopped = true; clearInterval(this.timer);
    for (const stream of this.active) stream.destroy();
    await Promise.allSettled([...this.pending]);
    this.entries.clear();
    await Promise.all([...this.directories].map((directory) => rm(directory, { recursive: true, force: true })));
    this.directories.clear();
  }
}
