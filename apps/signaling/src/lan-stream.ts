import { BytePacer, pacingTransform, transferRate } from './stream-pacing.js';
import { StallWatchdog, safeRelativePath, type ServerMessage } from '@lantern/protocol';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { rm, stat, statfs } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIPv4, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DownloadLayout, createDownloadPart, createStagingDirectory, hashDiskFile, publishDownload, releaseDownloadPart, safeDownloadName, identicalDownload, type ReceiveOrganization, type DuplicatePolicy } from './disk-storage.js';
import { rankedLanIpv4 } from './lan-addresses.js';
import type { Config } from './config.js';

const STREAM_TTL_MS = 20 * 60 * 1000;
const MAX_FILE_BYTES = 1n << 40n;
export interface LanStreamFile { fileIndex: number; path: string; size: string; mime: string; }
interface FileState extends LanStreamFile { uploadHash?: { hash: ReturnType<typeof createHash>; bytes: bigint }; failed?: boolean; sourceUrl?: string; pathOnDisk: string; uploading: boolean; sha256?: string; received: boolean; external?: boolean; saveDirectory?: string; savedPath?: string; skipped?: boolean; savePath?: string; }
interface StreamSession { senderName: string; diskOnly: boolean; paused?: boolean; layout?: DownloadLayout; token: string; senderId: string; receiverId: string; sessionId: string; transferId: string; directory: string; expiresAt: number; accepted?: Set<number>; files: Map<number, FileState>; controller: AbortController; }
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
  const hosts = [...new Set([endpoint.hostname, '127.0.0.1', ...rankedLanIpv4()])];
  return hosts.filter((host) => host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || privateIpv4(host)).slice(0, 16).map((host) => `http://${host}:${address.port}`);
}
export class LanStreamManager {
  private readonly sessions = new Map<string, StreamSession>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly cleanup = new Set<Promise<unknown>>();
  private readonly timer: ReturnType<typeof setInterval>;
  private stopped = false;
  private readonly watchdogs = new Map<string, Set<StallWatchdog>>();
  private readonly pacers = new Map<number, BytePacer>();
  private throttle(request: IncomingMessage) {
    const local = transferRate(this.options.bytesPerSecond?.());
    const requested = transferRate(Number(request.headers['x-lanshare-speed-limit']));
    const rate = local && requested ? Math.min(local, requested) : local || requested;
    if (!rate) return undefined;
    let pacer = this.pacers.get(rate);
    if (!pacer) { pacer = new BytePacer(rate); this.pacers.set(rate, pacer); }
    return pacingTransform(rate, pacer);
  }
  private watch(session: StreamSession, stalled: () => void): StallWatchdog {
    const watchdog = new StallWatchdog(stalled, this.options.stallMs);
    watchdog.setPaused(session.paused === true);
    let active = this.watchdogs.get(session.sessionId);
    if (!active) { active = new Set(); this.watchdogs.set(session.sessionId, active); }
    active.add(watchdog); return watchdog;
  }
  private unwatch(session: StreamSession, watchdog: StallWatchdog): void {
    watchdog.dispose(); const active = this.watchdogs.get(session.sessionId); active?.delete(watchdog);
    if (!active?.size) this.watchdogs.delete(session.sessionId);
  }
  constructor(private readonly config: Config, private readonly bound: () => AddressInfo | string | null, private readonly notify: (event: StreamEvent) => void = () => undefined, private readonly downloadsDirectory?: () => string, private readonly duplicatePolicy: () => DuplicatePolicy = () => 'auto-rename', private readonly groupLooseFiles: () => boolean = () => true, private readonly options: { stallMs?: number; bytesPerSecond?: () => number; receiveOrganization?: () => ReceiveOrganization } = {}) {
    this.timer = setInterval(() => { void this.sweep().catch(() => undefined); }, 1000); this.timer.unref();
  }
  async prepare(senderId: string, receiverId: string, sessionId: string, transferId: string, files: readonly LanStreamFile[], diskOnly = false, senderName = ''): Promise<{ token: string; urls: string[] }> {
    if (this.stopped || this.config.discoveryMode !== 'lan' || !files.length || files.length > 4096 || this.sessions.size >= 64) throw new Error('Direct LAN streaming is unavailable');
    const clean = files.map((file) => {
      if (!Number.isSafeInteger(file.fileIndex) || file.fileIndex < 0 || !/^(0|[1-9][0-9]{0,12})$/u.test(file.size) || BigInt(file.size) > MAX_FILE_BYTES || !file.path || file.path.length > 4096 || /[\r\n]/u.test(file.mime) || file.mime.length > 127) throw new Error('Invalid direct stream metadata');
      return { ...file, path: safeRelativePath(file.path), pathOnDisk: '', uploading: false, received: false };
    });
    if (new Set(clean.map((file) => file.fileIndex)).size !== clean.length) throw new Error('Duplicate direct stream file index');
    const token = randomBytes(24).toString('base64url');
    const urls = baseUrls(this.config, this.bound).map((base) => `${base}/api/lan-stream/${token}`);
    if (!urls.length) throw new Error('No direct LAN address');
    const directory = diskOnly ? '' : await createStagingDirectory('lantern-stream-');
    if (this.stopped) { if (directory) await rm(directory, { recursive: true, force: true }); throw new Error('Stopped'); }
    this.sessions.set(token, { diskOnly, senderName, token, senderId, receiverId, sessionId, transferId, directory, expiresAt: Date.now() + 60_000, files: new Map(clean.map((file) => [file.fileIndex, { ...file, pathOnDisk: join(directory, `file-${file.fileIndex}`) }])), controller: new AbortController() });
    return { token, urls };
  }
  async registerDisk(token: string, sessionId: string, senderId: string, fileIndex: number, path: string, expectedSha256?: string): Promise<string> {
    const session = this.sessions.get(token);
    const file = session?.files.get(fileIndex);
    if (!session || session.sessionId !== sessionId || session.senderId !== senderId || !session.accepted?.has(fileIndex) || !file || file.uploading || file.sha256) throw new Error('Disk stream unavailable');
    file.uploading = true;
    try {
      const info = await stat(path);
      if (!info.isFile() || info.size.toString() !== file.size) throw new Error('Disk source size changed');
      if (expectedSha256 !== undefined && !/^[0-9a-f]{64}$/u.test(expectedSha256)) throw new Error('Invalid disk source SHA-256');
      // Existing callers need the digest before publishing the source URL.
      const sha256 = expectedSha256 ?? await hashDiskFile(path, session.controller.signal);
      file.pathOnDisk = path; file.external = true; file.sha256 = sha256;
      session.expiresAt = Date.now() + STREAM_TTL_MS;
      this.notify({ ...session, fileIndex, sha256 });
      return sha256;
    } finally { file.uploading = false; }
  }
  diskSource(value: string, senderId: string, receiverId: string, fileIndex: number, sha256: string): boolean {
    const url = new URL(value);
    const token = url.pathname.split('/').at(-1) ?? '';
    const session = this.sessions.get(token); const file = session?.files.get(fileIndex);
    return baseUrls(this.config, this.bound).includes(url.origin) && privateIpv4(url.hostname) && !url.username && !url.password && !url.hash &&
      url.pathname === `/api/lan-stream/${token}` && session?.senderId === senderId && session.receiverId === receiverId &&
      url.searchParams.get('sessionId') === session.sessionId && url.searchParams.get('peer') === receiverId && url.searchParams.get('fileIndex') === String(fileIndex) &&
      session.accepted?.has(fileIndex) === true && file?.external === true && file.sha256 === sha256 && session.expiresAt > Date.now();
  }
  savedFile(token: string, fileIndex: number, sha256: string): string | undefined {
    const file = this.sessions.get(token)?.files.get(fileIndex);
    return file?.sha256 === sha256 ? file.savedPath : undefined;
  }
  wasSkipped(token: string, fileIndex: number): boolean { return this.sessions.get(token)?.files.get(fileIndex)?.skipped === true; }
  respond(sessionId: string, receiverId: string, transferId: string, indices: readonly number[] | undefined): number[] {
    const session = [...this.sessions.values()].find((entry) => entry.sessionId === sessionId && entry.receiverId === receiverId && entry.transferId === transferId);
    if (!session || session.accepted) throw new Error('No pending stream');
    const selected = indices ?? [...session.files.keys()];
    if (!selected.length || new Set(selected).size !== selected.length || selected.some((index) => !session.files.has(index))) throw new Error('Invalid selection');
    session.accepted = new Set(selected); session.expiresAt = Date.now() + STREAM_TTL_MS;
    return [...selected];
  }
  publish(sessionId: string, senderId: string, transferId: string, index: number, sha256: string, sourceUrl?: string): boolean {
    const session = [...this.sessions.values()].find((entry) => entry.sessionId === sessionId && entry.senderId === senderId && entry.transferId === transferId);
    const file = session?.files.get(index);
    if (!session?.accepted?.has(index) || !file || file.uploading || file.sha256) return false;
    if (sourceUrl) file.sourceUrl = sourceUrl;
    file.sha256 = sha256; file.uploading = true; session.expiresAt = Date.now() + STREAM_TTL_MS; return true;
  }
  fail(sessionId: string, peerId: string, transferId: string, fileIndex: number): boolean {
    const session = [...this.sessions.values()].find((entry) => entry.sessionId === sessionId && entry.transferId === transferId);
    const file = session?.files.get(fileIndex);
    if (!session || !file || ![session.senderId, session.receiverId].includes(peerId) || !session.accepted?.has(fileIndex) || file.received) return false;
    file.failed = true; return true;
  }
  received(sessionId: string, receiverId: string, transferId: string, fileIndex: number, sha256: string): boolean {
    const session = [...this.sessions.values()].find((entry) => entry.sessionId === sessionId && entry.receiverId === receiverId && entry.transferId === transferId);
    const file = session?.files.get(fileIndex);
    if (!session?.accepted?.has(fileIndex) || !file || !file.sha256 || file.sha256 !== sha256 || file.received) return false;
    file.received = true; return true;
  }
  replay(peerId: string): ServerMessage[] {
    const messages: ServerMessage[] = [];
    for (const session of this.sessions.values()) {
      if (![session.senderId, session.receiverId].includes(peerId)) continue;
      const from = peerId === session.senderId ? session.receiverId : session.senderId;
      for (const file of session.files.values()) {
        const base = { version: 1 as const, from, sessionId: session.sessionId, transferId: session.transferId, fileIndex: file.fileIndex };
        if (file.failed) messages.push({ ...base, type: 'lan-stream.failed' });
        else if (file.sha256 && peerId === session.receiverId && !file.received) messages.push({ ...base, type: 'lan-stream.complete', sha256: file.sha256, ...(file.sourceUrl ? { sourceUrl: file.sourceUrl } : {}) });
        else if (file.sha256 && peerId === session.senderId && file.received) messages.push({ ...base, type: 'lan-stream.received', sha256: file.sha256 });
      }
    }
    return messages;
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
    if (origin) { response.setHeader('Access-Control-Allow-Origin', origin); response.setHeader('Vary', 'Origin'); response.setHeader('Access-Control-Expose-Headers', 'X-LanShare-SHA256, Content-Range, Accept-Ranges, Upload-Offset, Upload-In-Progress'); }
    if (request.method === 'OPTIONS') { response.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, X-LanShare-File-Index, X-LanShare-Peer, X-LanShare-Session, X-LanShare-SHA256, Upload-Offset, Range, X-LanShare-Speed-Limit' }); response.end(); return; }
    const url = new URL(request.url ?? '', 'http://localhost');
    const token = url.pathname.slice('/api/lan-stream/'.length);
    const index = request.headers['x-lanshare-file-index'] ?? url.searchParams.get('fileIndex');
    const peerId = request.headers['x-lanshare-peer'] ?? url.searchParams.get('peer');
    const sessionId = request.headers['x-lanshare-session'] ?? url.searchParams.get('sessionId');
    const session = this.sessions.get(token);
    const fileIndex = typeof index === 'string' && /^(0|[1-9][0-9]*)$/u.test(index) ? Number(index) : -1;
    const file = session?.files.get(fileIndex);
    if (!session || !session.paused && session.expiresAt <= Date.now() || session.sessionId !== sessionId || !file) { this.json(response, 404, { error: 'not_found' }); return; }
    if (!session.accepted?.has(fileIndex)) { this.json(response, 403, { error: 'not_accepted' }); return; }
    request.socket.setNoDelay(true);
    response.socket?.setNoDelay(true);
    if (request.method === 'HEAD' && peerId === session.senderId) {
      response.setHeader('Upload-In-Progress', String(file.uploading && !file.sha256));
      const offset = file.sha256 ? file.size : String(await stat(file.pathOnDisk).then((value) => value.size).catch(() => 0));
      response.writeHead(200, { 'Upload-Offset': offset, ...(file.sha256 ? { 'X-LanShare-SHA256': file.sha256 } : {}) }); response.end(); return;
    }
    if (request.method === 'POST' && peerId === session.senderId && !session.diskOnly) { await this.upload(request, response, session, file); return; }
    if ((request.method === 'GET' || request.method === 'HEAD') && peerId === session.receiverId) { await this.download(request, response, session, file); return; }
    this.json(response, 403, { error: 'stream_forbidden' });
  }
  private async upload(request: IncomingMessage, response: ServerResponse, session: StreamSession, file: FileState): Promise<void> {
    if (file.uploading || file.sha256) { this.json(response, 409, { error: 'already_uploaded' }); return; }
    const rawOffset = request.headers['upload-offset'] ?? '0';
    const offset = typeof rawOffset === 'string' && /^(0|[1-9][0-9]*)$/u.test(rawOffset) ? BigInt(rawOffset) : -1n;
    if (offset < 0n || offset > BigInt(file.size) || request.headers['content-type'] !== 'application/octet-stream' || request.headers['content-length'] !== (BigInt(file.size) - offset).toString()) { this.json(response, 400, { error: 'invalid_upload' }); return; }
    file.uploading = true;
    let hash: ReturnType<typeof createHash> | undefined;
    let watchdog: StallWatchdog | undefined;
    try {
      if (!file.saveDirectory && this.downloadsDirectory && offset === 0n) {
        file.saveDirectory = this.downloadsDirectory();
        session.layout ??= new DownloadLayout(file.saveDirectory, this.duplicatePolicy(), { paths: [...session.files.values()].filter((entry) => session.accepted?.has(entry.fileIndex)).map((entry) => entry.path), enabled: this.groupLooseFiles(), organization: this.options.receiveOrganization?.() ?? 'off', senderName: session.senderName });
        file.savePath = await session.layout.path(file.path);
        file.pathOnDisk = await createDownloadPart(file.saveDirectory, file.path);
      }
      const existing = BigInt(await stat(file.pathOnDisk).then((info) => info.size).catch(() => 0));
      if (offset !== existing) { response.setHeader('Upload-Offset', existing.toString()); this.json(response, 409, { error: 'offset_mismatch' }); return; }
      const space = await statfs(file.saveDirectory ?? session.directory, { bigint: true });
      if (space.bavail * space.bsize < BigInt(file.size) - offset + 16n * 1024n * 1024n) { this.json(response, 507, { error: 'insufficient_storage' }); return; }
      const retained = file.uploadHash;
      file.uploadHash = undefined;
      hash = retained?.bytes === offset ? retained.hash : createHash('sha256');
      if (retained?.bytes !== offset) {
        retained?.hash.destroy();
        if (offset) for await (const chunk of createReadStream(file.pathOnDisk, { highWaterMark: 1048576, signal: session.controller.signal })) hash.update(chunk as Buffer);
      }
      file.uploadHash = { hash, bytes: offset };
      watchdog = this.watch(session, () => request.destroy(new Error('LAN upload stalled')));
      const digestHash = hash; let size = offset; let lastProgress = 0;
      const digest = new Transform({ highWaterMark: 1048576, writableHighWaterMark: 1048576, readableHighWaterMark: 1048576, transform: (chunk: Buffer, _encoding, callback) => {
        size += BigInt(chunk.length);
        if (size > BigInt(file.size)) { callback(new Error('Upload exceeds declared size')); return; }
        watchdog?.progress(Number(size - offset));
        digestHash.update(chunk); file.uploadHash = { hash: digestHash, bytes: size }; session.expiresAt = Date.now() + STREAM_TTL_MS;
        if (Date.now() - lastProgress >= 250) { lastProgress = Date.now(); this.notify({ ...session, fileIndex: file.fileIndex, bytes: size.toString() }); }
        callback(null, chunk);
      } });
      const output = createWriteStream(file.pathOnDisk, { flags: offset ? 'a' : 'w', mode: 0o600, highWaterMark: 1048576 });
      const throttle = this.throttle(request);
      if (throttle) await pipeline(request, throttle, digest, output, { signal: session.controller.signal });
      else await pipeline(request, digest, output, { signal: session.controller.signal });
      this.unwatch(session, watchdog); watchdog = undefined;
      if (size !== BigInt(file.size)) throw new Error('Upload size mismatch');
      file.uploadHash = undefined;
      const sha256 = hash.digest('hex');
      const expected = request.headers['x-lanshare-sha256'];
      if (expected !== undefined && expected !== sha256) { await rm(file.pathOnDisk, { force: true }); throw new Error('Upload SHA-256 mismatch'); }
      if (file.saveDirectory && this.duplicatePolicy() === 'skip-identical') file.skipped = Boolean(await identicalDownload(file.saveDirectory, file.savePath ?? file.path, file.size, sha256));
      if (file.saveDirectory) { file.savedPath = await publishDownload(file.pathOnDisk, file.saveDirectory, file.savePath ?? file.path, this.duplicatePolicy(), { size: file.size, sha256 }); file.pathOnDisk = file.savedPath; }
      file.sha256 = sha256; session.expiresAt = Date.now() + STREAM_TTL_MS;
      this.json(response, 201, { size: file.size, sha256 });
      this.notify({ ...session, fileIndex: file.fileIndex, sha256 });
    } catch {
      const savedBytes = await stat(file.pathOnDisk).then((info) => BigInt(info.size)).catch(() => -1n);
      // A failed write can leave the digest ahead of disk; only reuse an exact prefix.
      if (!file.uploadHash || file.uploadHash.hash !== hash || file.uploadHash.bytes !== savedBytes) {
        hash?.destroy(); file.uploadHash = undefined;
      }
      session.expiresAt = Date.now() + STREAM_TTL_MS;
      if (!response.destroyed && !response.headersSent) this.json(response, 400, { error: 'upload_failed' });
    } finally { if (watchdog) this.unwatch(session, watchdog); file.uploading = false; }
  }
  private async download(request: IncomingMessage, response: ServerResponse, session: StreamSession, file: FileState): Promise<void> {
    if (!file.sha256) { this.json(response, 409, { error: 'stream_not_ready' }); return; }
    const filename = safeDownloadName(file.path);
    const fallback = filename.replace(/[^\x20-\x7e]/gu, '_');
    const encoded = encodeURIComponent(filename).replace(/['()*]/gu, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
    // Empty files have no byte range; accept a conventional zero-offset request.
    const range = file.size === '0' && request.headers.range === 'bytes=0-' ? undefined : request.headers.range;
    const match = range?.match(/^bytes=(0|[1-9][0-9]*)-((?:0|[1-9][0-9]*)?)$/u);
    const offset = match ? Number(match[1]) : 0;
    const requestedEnd = match?.[2] ? Number(match[2]) : Number(file.size) - 1;
    if (range && (!match || !Number.isSafeInteger(offset) || !Number.isSafeInteger(requestedEnd) || offset >= Number(file.size) || requestedEnd < offset)) { response.writeHead(416, { 'Content-Range': `bytes */${file.size}` }); response.end(); return; }
    const end = Math.min(requestedEnd, Number(file.size) - 1);
    response.writeHead(range ? 206 : 200, { 'Accept-Ranges': 'bytes', ...(range ? { 'Content-Range': `bytes ${offset}-${end}/${file.size}` } : {}), 'Content-Type': 'application/octet-stream', 'Content-Length': String(range ? end - offset + 1 : file.size), 'Content-Disposition': `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`, 'X-LanShare-SHA256': file.sha256, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    if (request.method === 'HEAD') { response.end(); session.expiresAt = Date.now() + STREAM_TTL_MS; return; }
    const source = createReadStream(file.pathOnDisk, { start: offset, ...(range ? { end } : {}), highWaterMark: 1048576 });
    const watchdog = this.watch(session, () => response.destroy(new Error('LAN download stalled')));
    let bytes = 0;
    const advanced = (chunk: Buffer | string) => { bytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length; watchdog.progress(bytes); };
    source.on('data', advanced);
    try {
      const throttle = this.throttle(request);
      if (throttle) await pipeline(source, throttle, response, { signal: session.controller.signal });
      else await pipeline(source, response, { signal: session.controller.signal });
    } finally { source.off('data', advanced); this.unwatch(session, watchdog); }
    session.expiresAt = Date.now() + STREAM_TTL_MS;
  }
  setPaused(sessionId: string, paused: boolean): void {
    for (const watchdog of this.watchdogs.get(sessionId) ?? []) watchdog.setPaused(paused);
    for (const session of this.sessions.values()) if (session.sessionId === sessionId) { session.paused = paused; session.expiresAt = Date.now() + STREAM_TTL_MS; }
  }
  cancel(sessionId: string, preserveCompleted = false): void {
    for (const session of this.sessions.values()) if (session.sessionId === sessionId && !(preserveCompleted && session.accepted && [...session.accepted].every((index) => session.files.get(index)?.received))) {
      const operation = this.remove(session); this.cleanup.add(operation); void operation.finally(() => this.cleanup.delete(operation));
    }
  }
  private async remove(session: StreamSession): Promise<void> {
    if (this.sessions.get(session.token) !== session) return;
    this.sessions.delete(session.token); session.controller.abort();
    for (const file of session.files.values()) { file.uploadHash?.hash.destroy(); file.uploadHash = undefined; }
    await Promise.all([...session.files.values()].filter((file) => file.saveDirectory && !file.savedPath && !file.external).map(async (file) => { await rm(file.pathOnDisk, { force: true, maxRetries: 10, retryDelay: 50 }); await releaseDownloadPart(file.pathOnDisk); }));
    if (session.directory) await rm(session.directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
  private async sweep(): Promise<void> {
    await Promise.all([...this.sessions.values()].filter((session) => !session.paused && session.expiresAt <= Date.now()).map((session) => this.remove(session)));
  }
  get activeSessions(): number { return this.sessions.size; }
  async settle(): Promise<void> { await Promise.allSettled([...this.pending, ...this.cleanup]); }
  async close(): Promise<void> {
    this.stopped = true; clearInterval(this.timer);
    await Promise.all([...this.sessions.values()].map((session) => this.remove(session)));
    await Promise.all([...this.pending, ...this.cleanup]);
  }
}
