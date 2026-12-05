import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm, statfs } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIPv4, type AddressInfo } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Config } from './config.js';

const STREAM_TTL_MS = 20 * 60 * 1000;
const MAX_FILE_BYTES = 1n << 40n;
export interface LanStreamFile { fileIndex: number; path: string; size: string; mime: string; }
interface FileState extends LanStreamFile { pathOnDisk: string; uploading: boolean; sha256?: string; received: boolean; }
interface StreamSession { token: string; senderId: string; receiverId: string; sessionId: string; transferId: string; directory: string; expiresAt: number; accepted?: Set<number>; files: Map<number, FileState>; controller: AbortController; }
export interface StreamEvent { sessionId: string; transferId: string; senderId: string; receiverId: string; fileIndex: number; bytes?: string; sha256?: string; }
const privateIpv4 = (value: string): boolean => {
  if (!isIPv4(value)) return false;
  const [first, second = 0] = value.split('.').map(Number);
  return first === 10 || first === 192 && second === 168 || first === 172 && second >= 16 && second <= 31;
};
function baseUrls(config: Config, bound: () => AddressInfo | string | null): string[] {
  const address = bound();
  if (!address || typeof address === 'string') return [];
  const endpoint = new URL(config.publicWsUrl);
  const hosts = [...new Set([endpoint.hostname, '127.0.0.1', ...Object.values(networkInterfaces()).flatMap((entries) => entries ?? []).filter((entry) => entry.family === 'IPv4' && !entry.internal && privateIpv4(entry.address)).map((entry) => entry.address)])];
  return hosts.filter((host) => host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || privateIpv4(host)).slice(0, 16).map((host) => `http://${host}:${address.port}`);
}
export class LanStreamManager {
  private readonly sessions = new Map<string, StreamSession>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly cleanup = new Set<Promise<unknown>>();
  private readonly timer: ReturnType<typeof setInterval>;
  private stopped = false;
  constructor(private readonly config: Config, private readonly bound: () => AddressInfo | string | null, private readonly notify: (event: StreamEvent) => void = () => undefined) {
    this.timer = setInterval(() => { void this.sweep().catch(() => undefined); }, 1000); this.timer.unref();
  }
  async prepare(senderId: string, receiverId: string, sessionId: string, transferId: string, files: readonly LanStreamFile[]): Promise<{ token: string; urls: string[] }> {
    if (this.stopped || this.config.discoveryMode !== 'lan' || !files.length || files.length > 4096 || this.sessions.size >= 64) throw new Error('Direct LAN streaming is unavailable');
    const clean = files.map((file) => {
      if (!Number.isSafeInteger(file.fileIndex) || file.fileIndex < 0 || !/^(0|[1-9][0-9]{0,12})$/u.test(file.size) || BigInt(file.size) > MAX_FILE_BYTES || !file.path || file.path.length > 4096 || /[\r\n]/u.test(file.mime) || file.mime.length > 127) throw new Error('Invalid direct stream metadata');
      return { ...file, pathOnDisk: '', uploading: false, received: false };
    });
    if (new Set(clean.map((file) => file.fileIndex)).size !== clean.length) throw new Error('Duplicate direct stream file index');
    const token = randomBytes(24).toString('base64url');
    const urls = baseUrls(this.config, this.bound).map((base) => `${base}/api/lan-stream/${token}`);
    if (!urls.length) throw new Error('No direct LAN address');
    const directory = await mkdtemp(join(tmpdir(), 'lantern-stream-'));
    if (this.stopped) { await rm(directory, { recursive: true, force: true }); throw new Error('Stopped'); }
    this.sessions.set(token, { token, senderId, receiverId, sessionId, transferId, directory, expiresAt: Date.now() + 60_000, files: new Map(clean.map((file) => [file.fileIndex, { ...file, pathOnDisk: join(directory, `file-${file.fileIndex}`) }])), controller: new AbortController() });
    return { token, urls };
  }
  respond(sessionId: string, receiverId: string, transferId: string, indices: readonly number[] | undefined): number[] {
    const session = [...this.sessions.values()].find((entry) => entry.sessionId === sessionId && entry.receiverId === receiverId && entry.transferId === transferId);
    if (!session || session.accepted) throw new Error('No pending stream');
    const selected = indices ?? [...session.files.keys()];
    if (!selected.length || new Set(selected).size !== selected.length || selected.some((index) => !session.files.has(index))) throw new Error('Invalid selection');
    session.accepted = new Set(selected); session.expiresAt = Date.now() + STREAM_TTL_MS;
    return [...selected];
  }
  publish(sessionId: string, senderId: string, transferId: string, index: number, sha256: string): boolean {
    const session = [...this.sessions.values()].find((entry) => entry.sessionId === sessionId && entry.senderId === senderId && entry.transferId === transferId);
    const file = session?.files.get(index);
    if (!session?.accepted?.has(index) || !file || file.uploading || file.sha256) return false;
    file.sha256 = sha256; file.uploading = true; session.expiresAt = Date.now() + STREAM_TTL_MS; return true;
  }
  received(sessionId: string, receiverId: string, transferId: string, fileIndex: number, sha256: string): boolean {
    const session = [...this.sessions.values()].find((entry) => entry.sessionId === sessionId && entry.receiverId === receiverId && entry.transferId === transferId);
    const file = session?.files.get(fileIndex);
    if (!session?.accepted?.has(fileIndex) || !file || !file.sha256 || file.sha256 !== sha256 || file.received) return false;
    file.received = true; return true;
  }
  handle(request: IncomingMessage, response: ServerResponse): boolean {
    if (!request.url?.split('?')[0]?.startsWith('/api/lan-stream/')) return false;
    const operation = this.route(request, response).catch(() => { if (!response.headersSent && !response.destroyed) this.json(response, 400, { error: 'stream_failed' }); else response.destroy(); });
    this.pending.add(operation); void operation.finally(() => this.pending.delete(operation)); return true;
  }
  private localRequest(request: IncomingMessage): boolean {
    const remote = (request.socket.remoteAddress ?? '').replace(/^::ffff:/u, '');
    if (this.stopped || this.config.discoveryMode !== 'lan' || !(privateIpv4(remote) || ['127.0.0.1', '::1'].includes(remote))) return false;
    return baseUrls(this.config, this.bound).some((base) => new URL(base).host === request.headers.host);
  }
  private json(response: ServerResponse, status: number, body: unknown): void {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); response.end(JSON.stringify(body));
  }
  private async route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!this.localRequest(request)) { this.json(response, 403, { error: 'lan_only' }); return; }
    const origin = request.headers.origin;
    if (origin && !this.config.allowedOrigins.has(origin) && !['http://localhost', 'https://localhost', 'capacitor://localhost', `http://${request.headers.host}`].includes(origin)) { this.json(response, 403, { error: 'origin_forbidden' }); return; }
    if (origin) { response.setHeader('Access-Control-Allow-Origin', origin); response.setHeader('Vary', 'Origin'); response.setHeader('Access-Control-Expose-Headers', 'X-LanShare-SHA256'); }
    if (request.method === 'OPTIONS') { response.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, X-LanShare-File-Index, X-LanShare-Peer, X-LanShare-Session, X-LanShare-SHA256' }); response.end(); return; }
    const url = new URL(request.url ?? '', 'http://localhost');
    const token = url.pathname.slice('/api/lan-stream/'.length);
    const index = request.headers['x-lanshare-file-index'] ?? url.searchParams.get('fileIndex');
    const peerId = request.headers['x-lanshare-peer'] ?? url.searchParams.get('peer');
    const sessionId = request.headers['x-lanshare-session'] ?? url.searchParams.get('sessionId');
    const session = this.sessions.get(token);
    const fileIndex = typeof index === 'string' && /^(0|[1-9][0-9]*)$/u.test(index) ? Number(index) : -1;
    const file = session?.files.get(fileIndex);
    if (!session || session.expiresAt <= Date.now() || session.sessionId !== sessionId || !file) { this.json(response, 404, { error: 'not_found' }); return; }
    if (!session.accepted?.has(fileIndex)) { this.json(response, 403, { error: 'not_accepted' }); return; }
    if (request.method === 'POST' && peerId === session.senderId) { await this.upload(request, response, session, file); return; }
    if (request.method === 'GET' && peerId === session.receiverId) { await this.download(response, session, file); return; }
    this.json(response, 403, { error: 'stream_forbidden' });
  }
  private async upload(request: IncomingMessage, response: ServerResponse, session: StreamSession, file: FileState): Promise<void> {
    if (file.uploading || file.sha256) { this.json(response, 409, { error: 'already_uploaded' }); return; }
    if (request.headers['content-type'] !== 'application/octet-stream' || request.headers['content-length'] !== file.size) { this.json(response, 400, { error: 'invalid_upload' }); return; }
    file.uploading = true;
    const space = await statfs(session.directory, { bigint: true });
    if (space.bavail * space.bsize < BigInt(file.size) + 16n * 1024n * 1024n) { await this.remove(session); this.json(response, 507, { error: 'insufficient_storage' }); return; }
    request.setTimeout(60_000, () => request.destroy(new Error('Upload idle timeout')));
    const hash = createHash('sha256'); let size = 0n; let lastProgress = 0;
    const digest = new Transform({ highWaterMark: 65536, transform: (chunk: Buffer, _encoding, callback) => {
      size += BigInt(chunk.length);
      if (size > BigInt(file.size)) { callback(new Error('Upload exceeds declared size')); return; }
      hash.update(chunk); session.expiresAt = Date.now() + STREAM_TTL_MS;
      if (Date.now() - lastProgress >= 250) { lastProgress = Date.now(); this.notify({ ...session, fileIndex: file.fileIndex, bytes: size.toString() }); }
      callback(null, chunk);
    } });
    try {
      await pipeline(request, digest, createWriteStream(file.pathOnDisk, { flags: 'wx', mode: 0o600, highWaterMark: 65536 }), { signal: session.controller.signal });
      if (size !== BigInt(file.size)) throw new Error('Upload size mismatch');
      const sha256 = hash.digest('hex');
      const expected = request.headers['x-lanshare-sha256'];
      if (expected !== undefined && expected !== sha256) throw new Error('Upload SHA-256 mismatch');
      file.sha256 = sha256; this.json(response, 201, { size: file.size, sha256 });
      this.notify({ ...session, fileIndex: file.fileIndex, sha256 });
    } catch { hash.destroy(); await this.remove(session); if (!response.destroyed && !response.headersSent) this.json(response, 400, { error: 'upload_failed' }); }
  }
  private async download(response: ServerResponse, session: StreamSession, file: FileState): Promise<void> {
    if (!file.sha256) { this.json(response, 409, { error: 'stream_not_ready' }); return; }
    const filename = Array.from(file.path.split('/').at(-1) ?? '').map((char) => char.charCodeAt(0) < 32 || [34, 59, 92, 127].includes(char.charCodeAt(0)) ? '_' : char).join('').slice(0, 180) || 'download';
    const fallback = filename.replace(/[^\x20-\x7e]/gu, '_');
    const encoded = encodeURIComponent(filename).replace(/['()*]/gu, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
    response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': file.size, 'Content-Disposition': `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`, 'X-LanShare-SHA256': file.sha256, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    await pipeline(createReadStream(file.pathOnDisk, { highWaterMark: 65536 }), response, { signal: session.controller.signal });
    session.expiresAt = Date.now() + STREAM_TTL_MS;
  }
  cancel(sessionId: string, preserveCompleted = false): void {
    for (const session of this.sessions.values()) if (session.sessionId === sessionId && !(preserveCompleted && session.accepted && [...session.accepted].every((index) => session.files.get(index)?.received))) {
      const operation = this.remove(session); this.cleanup.add(operation); void operation.finally(() => this.cleanup.delete(operation));
    }
  }
  private async remove(session: StreamSession): Promise<void> {
    if (this.sessions.get(session.token) !== session) return;
    this.sessions.delete(session.token); session.controller.abort();
    await rm(session.directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
  private async sweep(): Promise<void> {
    await Promise.all([...this.sessions.values()].filter((session) => session.expiresAt <= Date.now()).map((session) => this.remove(session)));
  }
  async close(): Promise<void> {
    this.stopped = true; clearInterval(this.timer);
    await Promise.all([...this.sessions.values()].map((session) => this.remove(session)));
    await Promise.all([...this.pending, ...this.cleanup]);
  }
}
