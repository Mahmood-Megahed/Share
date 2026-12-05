import { createServer, type IncomingMessage } from 'node:http';
import { hostname } from 'node:os';
import type { Duplex } from 'node:stream';
import { Bonjour } from 'bonjour-service';
import { WebSocketServer } from 'ws';
import { MAX_MESSAGE_BYTES } from '@lantern/protocol';
import type { Config } from './config.js';
import { SignalingHub } from './hub.js';
import { clientAddress } from './network.js';
import { RateLimiter } from './rate-limit.js';
import { hasClient, serveClient } from './static.js';

export function createSignalingServer(config: Config) {
  const hub = new SignalingHub(config);
  const admission = new RateLimiter(30, 60000);
  const httpLimits = new RateLimiter(120, 60000);
  let stopping = false;
  let bonjour: Bonjour | undefined;
  const staticAvailable = hasClient();
  let closed: Promise<void> | undefined;
  const http = createServer({ maxHeaderSize: 8192, requestTimeout: 10000, headersTimeout: 5000 }, (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (staticAvailable && request.url !== '/healthz' && request.url !== '/readyz' && request.url !== '/ws' && ['GET', 'HEAD'].includes(request.method ?? '')) {
      void serveClient(request, response); return;
    }
    const address = request.socket.remoteAddress ?? 'unknown';
    if (!httpLimits.take(address)) { response.writeHead(429, { 'Retry-After': '60' }); response.end('{"error":"rate_limited"}'); return; }
    if (!['GET', 'HEAD'].includes(request.method ?? '')) {
      response.writeHead(405, { Allow: 'GET, HEAD', Connection: 'close' }); response.end('{"error":"method_not_allowed"}'); return;
    }
    if (request.url !== '/healthz' && request.url !== '/readyz') { response.writeHead(404); response.end('{"error":"not_found"}'); return; }
    response.writeHead(stopping ? 503 : 200);
    response.end(request.method === 'HEAD' ? undefined : JSON.stringify({ status: stopping ? 'stopping' : 'ok', version: 1 }));
  });
  http.keepAliveTimeout = 5000;
  http.maxRequestsPerSocket = 100;
  http.maxConnections = config.maxConnections + 128;
  const connections = new Set<Duplex>();
  http.on('connection', (socket) => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
  });
  const sockets = new WebSocketServer({
    noServer: true, maxPayload: MAX_MESSAGE_BYTES, perMessageDeflate: false, clientTracking: true,
  });

  function reject(socket: Duplex, status: 400 | 403 | 404 | 429 | 503): void {
    const labels = { 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found', 429: 'Too Many Requests', 503: 'Service Unavailable' };
    const deadline = setTimeout(() => socket.destroy(), 250);
    deadline.unref();
    socket.once('close', () => clearTimeout(deadline));
    socket.end(`HTTP/1.1 ${status} ${labels[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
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
    sockets.handleUpgrade(request, socket, head, (websocket) => { hub.attach(websocket, address); });
  });
  http.on('clientError', (_error, socket) => { if (socket.writable) reject(socket, 400); else socket.destroy(); });

  const sweep = setInterval(() => hub.sweep(), 100);
  sweep.unref();
  const prune = setInterval(() => { admission.sweep(); httpLimits.sweep(); }, 60000);
  prune.unref();

  return {
    http, hub,
    async listen(): Promise<{ host: string; port: number; url: string }> {
      await new Promise<void>((resolve, rejectListen) => {
        const onError = (error: Error): void => { rejectListen(error); };
        http.once('error', onError);
        http.listen(config.port, config.host, () => { http.off('error', onError); resolve(); });
      });
      const address = http.address();
      if (address === null || typeof address === 'string') throw new Error('Expected a TCP listener');
      if (!config.disableMdns && config.nodeEnv !== 'test') {
        const failed = (error: Error): void => { if (config.logLevel !== 'silent') process.stderr.write(JSON.stringify({ level: 'error', event: 'mdns_unavailable', message: error.message }) + '\\n'); };
        try {
          bonjour = new Bonjour({}, failed);
          const service = bonjour.publish({ name: `Lantern on ${hostname()}`, type: 'lantern', protocol: 'tcp', port: address.port, txt: { path: '/ws', name: hostname() } });
          service.on('error', failed);
        } catch (error) { failed(error instanceof Error ? error : new Error('mDNS unavailable')); bonjour?.destroy(); bonjour = undefined; }
      }
      return { host: address.address, port: address.port, url: `ws://127.0.0.1:${address.port}/ws` };
    },
    close(): Promise<void> {
      if (closed !== undefined) return closed;
      stopping = true; clearInterval(sweep); clearInterval(prune); hub.shutdown();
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
      return closed;
    },
  };
}
