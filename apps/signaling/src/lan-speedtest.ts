import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIPv4, type AddressInfo } from 'node:net';
import { rankedLanIpv4 } from './lan-addresses.js';
import type { Config } from './config.js';

const CHUNK_BYTES = 1048576;
const MAX_TEST_BYTES = 64 * 1024 * 1024;
const ZERO_CHUNK = Buffer.alloc(CHUNK_BYTES);

function privateIpv4(address: string): boolean {
  if (!isIPv4(address)) return false;
  const [a, b = 0] = address.split('.').map(Number);
  return a === 10 || a === 192 && b === 168 || a === 172 && b >= 16 && b <= 31;
}

export class LanSpeedTest {
  constructor(private readonly config: Config, private readonly bound: () => AddressInfo | string | null, private readonly credentialActive: (value: string, address: string) => boolean) {}

  handle(request: IncomingMessage, response: ServerResponse): boolean {
    if (request.url?.split('?')[0] !== '/api/lan-speedtest') return false;
    void this.route(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500, { 'Cache-Control': 'no-store' }).end();
      else response.destroy();
    });
    return true;
  }

  private localRequest(request: IncomingMessage): boolean {
    const bound = this.bound();
    const remote = (request.socket.remoteAddress ?? '').replace(/^::ffff:/u, '');
    if (this.config.discoveryMode !== 'lan' || !(privateIpv4(remote) || ['127.0.0.1', '::1'].includes(remote)) || !bound || typeof bound === 'string') return false;
    try {
      const host = request.headers.host;
      if (!host) return false;
      const parsed = new URL(`http://${host}`);
      const hosts = new Set(['localhost', '127.0.0.1', '[::1]', ...rankedLanIpv4()]);
      return parsed.host === host && Number(parsed.port || 80) === bound.port && hosts.has(parsed.hostname);
    } catch { return false; }
  }

  private originAllowed(request: IncomingMessage): boolean {
    const origin = request.headers.origin;
    if (!origin) return request.headers['sec-fetch-site'] === 'same-origin';
    if (['https://localhost', 'http://localhost', 'capacitor://localhost'].includes(origin)) return true;
    try {
      const parsed = new URL(origin);
      if (parsed.origin !== origin || !['http:', 'https:'].includes(parsed.protocol)) return false;
      const localOrigin = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) || privateIpv4(parsed.hostname);
      return localOrigin && (origin === `http://${request.headers.host}` || origin === `https://${request.headers.host}` || this.config.allowedOrigins.has(origin));
    } catch { return false; }
  }

  private async route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const remote = (request.socket.remoteAddress ?? '').replace(/^::ffff:/u, '');
    if (!this.localRequest(request) || !this.originAllowed(request)) {
      response.writeHead(403, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }).end(); return;
    }
    if (request.headers.origin) response.setHeader('Access-Control-Allow-Origin', request.headers.origin);
    response.setHeader('Vary', 'Origin');
    if (request.method === 'OPTIONS') {
      const method = request.headers['access-control-request-method'];
      const headers = request.headers['access-control-request-headers'];
      if (method && method !== 'GET' || headers && (typeof headers !== 'string' || headers.split(',').some((header) => header.trim().toLowerCase() !== 'x-lanshare-credential'))) {
        response.writeHead(403, { 'Cache-Control': 'no-store' }).end(); return;
      }
      response.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'X-LanShare-Credential', 'Cache-Control': 'no-store' }).end(); return;
    }
    const supplied = request.headers['x-lanshare-credential'];
    if (request.method !== 'GET' || typeof supplied !== 'string' || !this.credentialActive(supplied, remote)) {
      const status = request.method === 'GET' ? 401 : 405;
      response.writeHead(status, { 'Allow': 'GET, OPTIONS', 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }).end(JSON.stringify({ error: status === 401 ? 'credential_expired' : 'method_not_allowed' })); return;
    }
    const url = new URL(request.url ?? '', 'http://localhost');
    const rawBytes = url.searchParams.get('bytes');
    if (!rawBytes || !/^(0|[1-9][0-9]{0,8})$/u.test(rawBytes) || Number(rawBytes) > MAX_TEST_BYTES) {
      response.writeHead(400, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }).end(); return;
    }
    const bytes = Number(rawBytes);
    request.socket.setNoDelay(true);
    response.socket?.setNoDelay(true);
    response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    let remaining = bytes;
    while (remaining > 0) {
      const chunk = remaining >= CHUNK_BYTES ? ZERO_CHUNK : ZERO_CHUNK.subarray(0, remaining);
      if (!response.write(chunk)) await new Promise<void>((resolve, reject) => {
        const cleanup = () => { response.off('drain', drained); response.off('error', failed); response.off('close', closed); };
        const drained = () => { cleanup(); resolve(); };
        const failed = (error: Error) => { cleanup(); reject(error); };
        const closed = () => failed(new Error('Client disconnected'));
        response.once('drain', drained); response.once('error', failed); response.once('close', closed);
      });
      remaining -= chunk.length;
    }
    response.end();
  }
}
