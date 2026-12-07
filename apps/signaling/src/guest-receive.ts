import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rm, statfs } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Config } from './config.js';
import { privateIpv4, DROP_TTL_MS } from './drops.js';
import { rankedLanIpv4 } from './lan-addresses.js';
import { createDownloadPart, DownloadLayout, publishDownload, releaseDownloadPart, safeDownloadName, type ReceiveOrganization, type DuplicatePolicy } from './disk-storage.js';
import { guestReceivePage } from './guest-receive-page.js';
import { RateLimiter } from './rate-limit.js';

interface GuestFile { name: string; size: number; receivedBytes: number; sha256?: string; savedPath?: string; }
interface Offer {
  offerId: string; uploadSecret: string; senderLabel: string; files: GuestFile[]; totalBytes: number;
  state: 'pending' | 'approved' | 'uploading' | 'completed' | 'declined' | 'failed';
  insufficientStorage?: boolean; availableBytes?: string; requiredBytes?: string; deciding?: boolean;
  reservedBytes?: bigint;
  directory?: string; layout?: DownloadLayout; policy?: DuplicatePolicy; controller: AbortController; upload?: Promise<void>;
}
interface Session { token: string; ownerSecret: string; language: 'en' | 'ar'; expiresAt: number; offers: Map<string, Offer>; }
const secret = () => randomBytes(24).toString('base64url');
const reserve = 50n * 1024n * 1024n;
function local(address: string): boolean { return privateIpv4(address) || ['localhost', '127.0.0.1', '::1', '[::1]'].includes(address); }
async function availableSpace(directory: string): Promise<bigint> {
  try { const space = await statfs(directory, { bigint: true }); return space.bavail * space.bsize; }
  catch (error) { const parent = dirname(directory); if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === directory) throw error; return availableSpace(parent); }
}
async function jsonBody(request: IncomingMessage): Promise<{ ttlMs?: unknown; language?: unknown; files?: unknown; senderLabel?: unknown; accept?: unknown }> {
  if (request.headers['content-type'] !== 'application/json') throw new Error('Invalid JSON content type');
  request.setTimeout(15_000, () => request.destroy());
  const chunks: Buffer[] = []; let bytes = 0;
  for await (const chunk of request) { bytes += Buffer.byteLength(chunk); if (bytes > 1024 * 1024) throw new Error('Manifest too large'); chunks.push(Buffer.from(chunk)); }
  request.setTimeout(0);
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString());
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid object');
  return value as Record<string, unknown>;
}
export class GuestReceives {
  private readonly sessions = new Map<string, Session>();
  private readonly pending = new Set<Promise<void>>();
  private readonly limits = new RateLimiter(120, 60_000);
  private readonly timer: ReturnType<typeof setInterval>;
  private stopped = false;
  constructor(private readonly config: Config, private readonly bound: () => AddressInfo | string | null,
    private readonly options: { downloadsDirectory?: () => string; duplicatePolicy?: () => DuplicatePolicy; receiveOrganization?: () => ReceiveOrganization; groupLooseFiles?: () => boolean } = {}) {
    this.timer = setInterval(() => { void this.sweep(); this.limits.sweep(); }, 1000); this.timer.unref();
  }
  get enabled(): boolean { return !this.stopped && this.config.discoveryMode === 'lan' && local(new URL(this.config.publicWsUrl).hostname); }
  private urls(): string[] {
    const bound = this.bound();
    return !this.enabled || !bound || typeof bound === 'string' ? [] : rankedLanIpv4().filter((address) => ['0.0.0.0', '::'].includes(bound.address) || address === bound.address).map((address) => `http://${address}:${bound.port}`);
  }
  private validRequest(request: IncomingMessage): boolean {
    if (!this.enabled || !local((request.socket.remoteAddress ?? '').replace(/^::ffff:/u, ''))) return false;
    const bound = this.bound(); if (!bound || typeof bound === 'string') return false;
    try {
      const host = new URL(`http://${request.headers.host}`);
      const hosts = new Set(['localhost', '127.0.0.1', '[::1]', ...this.urls().map((url) => new URL(url).hostname)]);
      if (host.host !== request.headers.host || !hosts.has(host.hostname) || Number(host.port || 80) !== bound.port) return false;
      const origin = request.headers.origin;
      if (request.headers['sec-fetch-site'] === 'cross-site' && !this.config.allowedOrigins.has(origin ?? '')) return false;
      if (!origin) return ['GET', 'HEAD'].includes(request.method ?? '');
      const url = new URL(origin);
      return url.origin === origin && ['http:', 'https:', 'capacitor:'].includes(url.protocol) && local(url.hostname) &&
        (origin === host.origin || this.config.allowedOrigins.has(origin) || ['http://localhost', 'https://localhost', 'capacitor://localhost'].includes(origin));
    } catch { return false; }
  }
  handle(request: IncomingMessage, response: ServerResponse): boolean {
    const path = request.url?.split('?')[0] ?? '';
    if (path !== '/api/guest-receive' && !path.startsWith('/api/guest-receive/') && !path.startsWith('/guest-receive/')) return false;
    const task = this.route(request, response).catch(() => { if (!response.headersSent && !response.destroyed) this.json(response, 400, { error: 'invalid_request' }); else if (!response.writableEnded) response.destroy(); });
    this.pending.add(task); void task.finally(() => this.pending.delete(task)); return true;
  }
  private json(response: ServerResponse, status: number, value: unknown): void {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); response.end(JSON.stringify(value));
  }
  private live(session: Session): boolean { return !this.stopped && this.sessions.get(session.token) === session && session.expiresAt > Date.now(); }
  private view(offer: Offer, owner = false) {
    return { offerId: offer.offerId, state: offer.state, totalBytes: offer.totalBytes, receivedBytes: offer.files.reduce((sum, file) => sum + file.receivedBytes, 0),
      ...(owner ? { senderLabel: offer.senderLabel, insufficientStorage: offer.insufficientStorage, availableBytes: offer.availableBytes, requiredBytes: offer.requiredBytes,
        files: offer.files.map(({ name, size, receivedBytes, sha256, savedPath }) => ({ name, size, receivedBytes, sha256, savedPath })) } : {}) };
  }
  private reserved(): bigint {
    let bytes = 0n;
    for (const session of this.sessions.values()) for (const offer of session.offers.values()) bytes += offer.reservedBytes ?? 0n;
    return bytes;
  }
  private async space(offer: Offer, directory: string, reserveSpace = false): Promise<boolean> {
    const available = await availableSpace(directory); const required = BigInt(offer.totalBytes) + reserve + this.reserved();
    offer.availableBytes = available.toString(); offer.requiredBytes = required.toString(); offer.insufficientStorage = available < required;
    if (reserveSpace && !offer.insufficientStorage) offer.reservedBytes = BigInt(offer.totalBytes);
    return !offer.insufficientStorage;
  }
  private async route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!this.validRequest(request)) { this.json(response, 403, { error: 'lan_only' }); return; }
    const origin = request.headers.origin;
    if (origin) { response.setHeader('Access-Control-Allow-Origin', origin); response.setHeader('Vary', 'Origin'); }
    if (request.method === 'OPTIONS') {
      response.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE', 'Access-Control-Allow-Headers': 'Content-Type, X-LanShare-Owner, X-LanShare-Offer' }); response.end(); return;
    }
    const path = request.url?.split('?')[0] ?? '';
    if ((path === '/api/guest-receive' || path.endsWith('/offer')) && !this.limits.take(request.socket.remoteAddress ?? '')) { this.json(response, 429, { error: 'rate_limited' }); return; }
    if (path === '/api/guest-receive' && request.method === 'POST') {
      const remote = (request.socket.remoteAddress ?? '').replace(/^::ffff:/u, '');
      if (!['127.0.0.1', '::1', ...rankedLanIpv4()].includes(remote)) { this.json(response, 403, { error: 'host_required' }); return; }
      const urls = this.urls(); if (!urls.length) { this.json(response, 503, { error: 'no_lan_address' }); return; }
      if (this.sessions.size >= 16) { this.json(response, 429, { error: 'session_limit' }); return; }
      const body = await jsonBody(request); const ttl = body.ttlMs ?? DROP_TTL_MS;
      if (!Number.isInteger(ttl) || Number(ttl) < 1000 || Number(ttl) > DROP_TTL_MS || body.language !== undefined && !['en', 'ar'].includes(String(body.language))) throw new Error('Invalid session');
      const session: Session = { token: secret(), ownerSecret: secret(), language: body.language === 'ar' ? 'ar' : 'en', expiresAt: Date.now() + Number(ttl), offers: new Map() };
      this.sessions.set(session.token, session); this.json(response, 201, { token: session.token, ownerSecret: session.ownerSecret, url: `${urls[0]}/guest-receive/${session.token}`, expiresAt: session.expiresAt }); return;
    }
    const page = path.match(/^\/guest-receive\/([A-Za-z0-9_-]{32})$/u);
    const match = path.match(/^\/api\/guest-receive\/([A-Za-z0-9_-]{32})(?:\/(.*))?$/u);
    const token = page?.[1] ?? match?.[1]; const session = token ? this.sessions.get(token) : undefined;
    if (!session || !this.live(session)) { if (session) await this.remove(session); this.json(response, 404, { error: 'expired_or_revoked' }); return; }
    if (page && request.method === 'GET') {
      const nonce = secret();
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'` });
      response.end(guestReceivePage(session.token, session.language, session.expiresAt, nonce)); return;
    }
    const action = match?.[2] ?? '';
    const owner = action === 'status' || action === '' || action.endsWith('/decision');
    if (owner && request.headers['x-lanshare-owner'] !== session.ownerSecret) { this.json(response, 403, { error: 'owner_required' }); return; }
    if (action === '' && request.method === 'DELETE') { await this.remove(session); this.json(response, 200, { revoked: true }); return; }
    if (action === 'status' && request.method === 'GET') {
      const directory = this.options.downloadsDirectory?.() ?? join(homedir(), 'Downloads', 'LanShare');
      for (const offer of session.offers.values()) if (offer.state === 'pending') await this.space(offer, directory);
      this.json(response, 200, { expiresAt: session.expiresAt, offers: [...session.offers.values()].map((offer) => this.view(offer, true)) }); return;
    }
    if (action === 'offer' && request.method === 'POST') {
      if (session.offers.size >= 16) { this.json(response, 429, { error: 'offer_limit' }); return; }
      const body = await jsonBody(request);
      if (!Array.isArray(body.files) || body.files.length < 1 || body.files.length > 4096) throw new Error('Invalid files');
      const files: GuestFile[] = body.files.map((file: unknown) => {
        if (!file || typeof file !== 'object' || !('name' in file) || typeof file.name !== 'string' || /[/\\]/u.test(file.name) || !('size' in file) || !Number.isSafeInteger(file.size) || Number(file.size) < 0) throw new Error('Invalid file');
        return { name: safeDownloadName(file.name), size: Number(file.size), receivedBytes: 0 };
      });
      const totalBytes = files.reduce((sum, file) => sum + file.size, 0); if (!Number.isSafeInteger(totalBytes)) throw new Error('Invalid size');
      if (body.senderLabel !== undefined && (typeof body.senderLabel !== 'string' || body.senderLabel.length > 160 || [...body.senderLabel].some((character) => { const code = character.charCodeAt(0); return code < 32 || code === 127 || code >= 0x202a && code <= 0x202e || code >= 0x2066 && code <= 0x2069; }))) throw new Error('Invalid sender');
      const offer: Offer = { offerId: secret(), uploadSecret: secret(), senderLabel: String(body.senderLabel ?? '').trim(), files, totalBytes, state: 'pending', controller: new AbortController() };
      if (!this.live(session)) { this.json(response, 404, { error: 'expired_or_revoked' }); return; }
      session.offers.set(offer.offerId, offer); this.json(response, 201, { offerId: offer.offerId, uploadSecret: offer.uploadSecret, state: offer.state }); return;
    }
    const route = action.match(/^offers\/([A-Za-z0-9_-]{32})(?:\/(decision|files\/(0|[1-9]\d*)))?$/u);
    const offer = route?.[1] ? session.offers.get(route[1]) : undefined;
    if (!offer) { this.json(response, 404, { error: 'not_found' }); return; }
    if (route?.[2] === 'decision' && request.method === 'POST') {
      const body = await jsonBody(request);
      if (typeof body.accept !== 'boolean') throw new Error('Invalid decision');
      if (offer.state !== 'pending' || offer.deciding) { this.json(response, 409, { error: 'already_decided' }); return; }
      offer.deciding = true;
      try {
        if (!body.accept) offer.state = 'declined';
        else {
          const directory = this.options.downloadsDirectory?.() ?? join(homedir(), 'Downloads', 'LanShare');
          if (!await this.space(offer, directory, true)) { this.json(response, 507, { error: 'insufficient_storage', requiredBytes: offer.requiredBytes, availableBytes: offer.availableBytes }); return; }
          if (!this.live(session)) { this.json(response, 404, { error: 'expired_or_revoked' }); return; }
          offer.directory = directory; offer.policy = this.options.duplicatePolicy?.() ?? 'auto-rename';
          offer.layout = new DownloadLayout(directory, offer.policy, { paths: offer.files.map((file) => file.name), enabled: this.options.groupLooseFiles?.() ?? true, organization: this.options.receiveOrganization?.() ?? 'off', senderName: offer.senderLabel });
          offer.state = 'approved';
        }
        this.json(response, 200, this.view(offer));
      } finally { offer.deciding = false; }
      return;
    }
    if (request.headers['x-lanshare-offer'] !== offer.uploadSecret) { this.json(response, 403, { error: 'guest_required' }); return; }
    if (!route?.[2] && request.method === 'GET') { this.json(response, 200, this.view(offer)); return; }
    if (route?.[3] !== undefined && request.method === 'PUT') {
      if (!['approved', 'uploading'].includes(offer.state)) { this.json(response, 403, { error: 'approval_required' }); return; }
      const index = Number(route[3]); const file = offer.files[index];
      if (!file || offer.upload || file.sha256 || offer.files.slice(0, index).some((entry) => !entry.sha256)) { this.json(response, 409, { error: 'sequential_upload_required' }); return; }
      const length = request.headers['content-length'];
      if (request.headers['content-type'] !== 'application/octet-stream' || length !== undefined && length !== String(file.size)) { this.json(response, 400, { error: 'size_mismatch' }); return; }
      const uploading = this.upload(request, response, session, offer, file); offer.upload = uploading;
      try { await uploading; } finally { delete offer.upload; } return;
    }
    this.json(response, 405, { error: 'method_not_allowed' });
  }
  private async upload(request: IncomingMessage, response: ServerResponse, session: Session, offer: Offer, file: GuestFile): Promise<void> {
    let part: string | undefined;
    try {
      const directory = offer.directory; if (!directory || !offer.layout) throw new Error('No destination');
      await mkdir(directory, { recursive: true });
      part = await createDownloadPart(directory, file.name);
      if (!this.live(session) || offer.controller.signal.aborted) throw new Error('Session ended');
      offer.state = 'uploading'; const hash = createHash('sha256');
      const digest = new Transform({ highWaterMark: 256 * 1024, transform: (chunk: Buffer, _encoding, callback) => {
        if (file.receivedBytes + chunk.length > file.size || !this.live(session)) { callback(new Error('Upload size or expiry mismatch')); return; }
        file.receivedBytes += chunk.length; hash.update(chunk); callback(null, chunk);
      } });
      request.setTimeout(60_000, () => digest.destroy(new Error('Upload idle timeout')));
      const aborted = () => digest.destroy(new Error('Upload aborted'));
      request.once('aborted', aborted);
      try {
        request.pipe(digest);
        await pipeline(digest, createWriteStream(part, { flags: 'wx', mode: 0o600, highWaterMark: 256 * 1024 }), { signal: offer.controller.signal });
      } finally { request.unpipe(digest); request.off('aborted', aborted); request.setTimeout(0); }
      if (file.receivedBytes !== file.size || !this.live(session) || offer.controller.signal.aborted) throw new Error('Upload incomplete');
      const sha256 = hash.digest('hex'); const target = await offer.layout.path(file.name);
      if (!this.live(session) || offer.controller.signal.aborted) throw new Error('Session ended');
      file.savedPath = await publishDownload(part, directory, target, offer.policy, { size: String(file.size), sha256 });
      part = undefined; file.sha256 = sha256;
      offer.reservedBytes = (offer.reservedBytes ?? 0n) - BigInt(file.size);
      offer.state = offer.files.every((entry) => entry.sha256) ? 'completed' : 'approved';
      this.json(response, 201, { size: file.size, sha256 });
    } catch {
      offer.state = 'failed'; delete offer.reservedBytes; request.resume();
      if (!response.destroyed && !response.headersSent) { response.setHeader('Connection', 'close'); this.json(response, 400, { error: 'upload_failed' }); }
    } finally {
      if (part) { await rm(part, { force: true, maxRetries: 10, retryDelay: 50 }); await releaseDownloadPart(part); }
    }
  }
  private async remove(session: Session): Promise<void> {
    this.sessions.delete(session.token);
    for (const offer of session.offers.values()) offer.controller.abort();
    await Promise.allSettled([...session.offers.values()].flatMap((offer) => offer.upload ? [offer.upload] : []));
  }
  private async sweep(): Promise<void> { await Promise.all([...this.sessions.values()].filter((session) => session.expiresAt <= Date.now()).map((session) => this.remove(session))); }
  async close(): Promise<void> { this.stopped = true; clearInterval(this.timer); await Promise.all([...this.sessions.values()].map((session) => this.remove(session))); await Promise.allSettled([...this.pending]); }
}
