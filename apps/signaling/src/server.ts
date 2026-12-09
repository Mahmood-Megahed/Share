import { createServer, type IncomingMessage } from 'node:http';
import { hostname } from 'node:os';
import { extname } from 'node:path';
import type { Duplex } from 'node:stream';
import { Bonjour } from 'bonjour-service';
import { WebSocketServer } from 'ws';
import { MAX_MESSAGE_BYTES } from '@lantern/protocol';
import type { Config } from './config.js';
import { SignalingHub, RELAY_MAX_FRAME_BYTES } from './hub.js';
import { clientAddress } from './network.js';
import { RateLimiter } from './rate-limit.js';
import { hasClient, serveClient } from './static.js';
import { GuestDrops } from './drops.js';
import { GuestReceives } from './guest-receive.js';
import { LanSpeedTest } from './lan-speedtest.js';
import { rankedLanIpv4 } from './lan-addresses.js';
import { LanStreamManager } from './lan-stream.js';
import type { DuplicatePolicy, ReceiveOrganization } from './disk-storage.js';
import { cleanupTempFiles } from './temp-cleanup.js';

export function createSignalingServer(config: Config, options: { downloadsDirectory?: () => string; duplicatePolicy?: () => DuplicatePolicy; receiveOrganization?: () => ReceiveOrganization; groupLooseFiles?: () => boolean; healthVersion?: string; startupSweepDelayMs?: number; bytesPerSecond?: () => number; stallMs?: number } = {}) {
  const streams = new LanStreamManager(config, () => http.address(), (event) => hub.streamEvent(event), options.downloadsDirectory, options.duplicatePolicy, options.groupLooseFiles, options);
  const hub = new SignalingHub(config, streams);
  const admission = new RateLimiter(30, 60000);
  const httpLimits = new RateLimiter(120, 60000);
  let stopping = false;
  let bonjour: Bonjour | undefined;
  const staticAvailable = hasClient();
  let closed: Promise<void> | undefined;
  const drops: GuestDrops = new GuestDrops(config, () => http.address());
  const receives = new GuestReceives(config, () => http.address(), options);
  const speedTest = new LanSpeedTest(config, () => http.address(), (credential, remote) => hub.hasActiveLanSpeedTestCredential(credential, remote));
  const http = createServer({ maxHeaderSize: 8192, requestTimeout: 0, headersTimeout: 15_000 }, (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    const origin = request.headers.origin;
    let sameOrigin = false;
    try { sameOrigin = !!origin && new URL(origin).origin === origin && origin === `http://${request.headers.host}`; } catch { /* Malformed origins receive no CORS permission. */ }
    if (origin && (sameOrigin || config.allowedOrigins.has(origin) || ['http://localhost', 'https://localhost', 'capacitor://localhost'].includes(origin))) { response.setHeader('Access-Control-Allow-Origin', origin); response.setHeader('Vary', 'Origin'); }
    if (speedTest.handle(request, response) || receives.handle(request, response) || streams.handle(request, response) || drops.handle(request, response)) return;
    const staticRequest = (request.headers.accept ?? '').includes('text/html') || extname(request.url?.split('?')[0] ?? '') !== '';
    if (staticAvailable && staticRequest && request.url !== '/healthz' && request.url !== '/readyz' && request.url !== '/ws' && request.url?.split('?')[0] !== '/api/lan-info' && ['GET', 'HEAD'].includes(request.method ?? '')) {
      void serveClient(request, response); return;
    }
    const address = request.socket.remoteAddress ?? 'unknown';
    if (!httpLimits.take(address)) { response.writeHead(429, { 'Retry-After': '60' }); response.end('{"error":"rate_limited"}'); return; }
    if (!['GET', 'HEAD'].includes(request.method ?? '')) {
      response.writeHead(405, { Allow: 'GET, HEAD', Connection: 'close' }); response.end('{"error":"method_not_allowed"}'); return;
    }
    if (request.url?.split('?')[0] === '/api/lan-info') {
      const privateV4 = (value: string): boolean => /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/u.test(value);
      const remote = (request.socket.remoteAddress ?? '').replace(/^::ffff:/u, '');
      const endpoint = new URL(config.publicWsUrl);
      const local = config.discoveryMode === 'lan' && (privateV4(remote) || ['127.0.0.1', '::1'].includes(remote)) &&
        (privateV4(endpoint.hostname) || ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname));
      const bound = http.address();
      const addresses = rankedLanIpv4();
      const urls = local && bound && typeof bound !== 'string' ? [...new Set(addresses
        .filter((entry) => privateV4(entry) &&
          (['0.0.0.0', '::'].includes(bound.address) || entry === bound.address))
        .map((entry) => `http://${entry}:${bound.port}`))] : [];
      response.writeHead(200);
      response.end(request.method === 'HEAD' ? undefined : JSON.stringify({ urls })); return;
    }
    if (request.url !== '/healthz' && request.url !== '/readyz') { response.writeHead(404); response.end('{"error":"not_found"}'); return; }
    response.writeHead(stopping ? 503 : 200);
    response.end(request.method === 'HEAD' ? undefined : JSON.stringify({ status: stopping ? 'stopping' : 'ok', version: options.healthVersion ?? 1, guestReceive: receives.enabled }));
  });
  http.keepAliveTimeout = 10_000;
  http.maxRequestsPerSocket = 100;
  http.maxConnections = config.maxConnections + 128;
  const connections = new Set<Duplex>();
  http.on('connection', (socket) => {
    socket.setNoDelay(true);
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
  });
  const sockets = new WebSocketServer({
    noServer: true, maxPayload: Math.max(MAX_MESSAGE_BYTES, RELAY_MAX_FRAME_BYTES), perMessageDeflate: false, clientTracking: true,
  });

  function reject(socket: Duplex, status: 400 | 403 | 404 | 429 | 503): void {
    const labels = { 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found', 429: 'Too Many Requests', 503: 'Service Unavailable' };
    const deadline = setTimeout(() => socket.destroy(), 250);
    deadline.unref();
    socket.once('close', () => clearTimeout(deadline));
    socket.end(`HTTP/1.1 ${status} ${labels[status]}\r\nX-Content-Type-Options: nosniff\r\nX-Frame-Options: DENY\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
  }

  http.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    if (stopping) { reject(socket, 503); return; }
    if (request.method !== 'GET' || request.url !== '/ws') { reject(socket, 404); return; }
    const origin = request.headers.origin;
    let sameOrigin = false;
    if (origin && staticAvailable) {
      try { const page = new URL(origin); sameOrigin = ['http:', 'https:'].includes(page.protocol) && page.origin === origin && page.host === request.headers.host; } catch { /* Invalid origins are rejected below. */ }
    }
    if (origin === undefined ? !config.allowMissingOrigin : !config.allowedOrigins.has(origin) && !sameOrigin) { reject(socket, 403); return; }
    let address: string;
    try { address = clientAddress(request, config); } catch { reject(socket, 400); return; }
    if (!admission.take(address)) { reject(socket, 429); return; }
    if (hub.size >= config.maxConnections || hub.countAddress(address) >= config.maxConnectionsPerIp) { reject(socket, 503); return; }
    sockets.handleUpgrade(request, socket, head, (websocket) => { hub.attach(websocket, address, request.socket.localAddress); });
  });
  http.on('clientError', (_error, socket) => { if (socket.writable) reject(socket, 400); else socket.destroy(); });

  const sweep = setInterval(() => hub.sweep(), 100);
  sweep.unref();
  const prune = setInterval(() => { admission.sweep(); httpLimits.sweep(); }, 60000);
  prune.unref();

  const cleanTempFiles = () => cleanupTempFiles({ downloadsDirectories: options.downloadsDirectory ? [options.downloadsDirectory()] : [] });
  const cleanupFailed = (error: unknown): void => { if (config.logLevel !== 'silent') process.stderr.write(`${JSON.stringify({ event: 'temp_cleanup_failed', message: error instanceof Error ? error.message : String(error) })}
`); };
  let startupCleanup: ReturnType<typeof setTimeout> | undefined;
  let startupSweep: Promise<unknown> = Promise.resolve();
  const cleanupTimer = setInterval(() => { void cleanTempFiles().catch(cleanupFailed); }, 60 * 60 * 1000);
  cleanupTimer.unref();

  const refreshNetwork = (): string[] => {
    const addresses = rankedLanIpv4();
    const address = http.address();
    if (stopping || !address || typeof address === 'string' || config.disableMdns || config.nodeEnv === 'test') return addresses;
    const previous = bonjour; bonjour = undefined;
    if (previous) previous.unpublishAll(() => previous.destroy());
    const failed = (error: Error): void => { if (config.logLevel !== 'silent') process.stderr.write(JSON.stringify({ event: 'mdns_unavailable', message: error.message }) + '\n'); };
    try {
      bonjour = new Bonjour({}, failed);
      const service = bonjour.publish({ name: `LanShare on ${hostname()}`, type: 'lantern', protocol: 'tcp', port: address.port, txt: { path: '/ws', name: hostname(), addresses: addresses.join(','), hostRole: 'desktop', hubId: hostname(), protocolVersion: '1' } });
      service.on('error', failed);
    } catch (error) { failed(error instanceof Error ? error : new Error('mDNS unavailable')); bonjour?.destroy(); bonjour = undefined; }
    return addresses;
  };
  return {
    http, hub, streams, drops, cleanTempFiles, refreshNetwork,
    async listen(): Promise<{ host: string; port: number; url: string }> {
      await new Promise<void>((resolve, rejectListen) => {
        const onError = (error: Error): void => { rejectListen(error); };
        http.once('error', onError);
        http.listen(config.port, config.host, () => { http.off('error', onError); resolve(); });
      });
      if (options.startupSweepDelayMs === undefined) await cleanTempFiles().catch(cleanupFailed);
      else { startupCleanup = setTimeout(() => { startupSweep = cleanTempFiles().catch(() => undefined); }, options.startupSweepDelayMs); startupCleanup.unref(); }
      const address = http.address();
      if (address === null || typeof address === 'string') throw new Error('Expected a TCP listener');
      refreshNetwork();
      return { host: address.address, port: address.port, url: `ws://127.0.0.1:${address.port}/ws` };
    },
    close(): Promise<void> {
      if (closed !== undefined) return closed;
      stopping = true; clearTimeout(startupCleanup); clearInterval(cleanupTimer); clearInterval(sweep); clearInterval(prune); hub.shutdown();
      const advertisement = bonjour; bonjour = undefined;
      if (advertisement) {
        const deadline = setTimeout(() => advertisement.destroy(), 1000); deadline.unref();
        advertisement.unpublishAll(() => { clearTimeout(deadline); advertisement.destroy(); });
      }
      closed = new Promise<void>((resolve, rejectClose) => {
        const deadline = setTimeout(() => {
          for (const socket of sockets.clients) socket.terminate();
          http.closeAllConnections();
          for (const socket of connections) socket.destroy();
        }, 3000);
        deadline.unref();
        sockets.close(() => {
          http.close((error) => {
            clearTimeout(deadline);
            if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') rejectClose(error);
            else resolve();
          });
        });
      });
      closed = Promise.all([closed, startupSweep, drops.close(), receives.close(), streams.close()]).then(() => undefined);
      return closed;
    },
  };
}
