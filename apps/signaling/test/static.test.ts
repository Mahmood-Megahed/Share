import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { serveClient } from '../src/static.js';

const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  })));
});

async function startStaticServer(): Promise<string> {
  const server = createServer((request: IncomingMessage, response: ServerResponse) => { void serveClient(request, response); });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP listener');
  return `http://127.0.0.1:${address.port}`;
}

describe('static client file server', () => {
  it.each(['/../README.md', '/%2e%2e/README.md', '/..%2fREADME.md', '/%5c..%5cREADME.md', '/a%00b', '/%E0%A4%A'])('rejects unsafe or malformed path %s with security headers', async (path) => {
    const base = new URL(await startStaticServer());
    const response = await new Promise<{ status: number | undefined; headers: IncomingHttpHeaders }>((resolve, reject) => {
      const request = httpRequest({ hostname: base.hostname, port: base.port, path }, (incoming) => {
        incoming.resume(); incoming.once('end', () => resolve({ status: incoming.statusCode, headers: incoming.headers }));
      });
      request.once('error', reject); request.end();
    });
    expect(response.status).toBe(404);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['x-frame-options']).toBe('DENY');
    expect(response.headers['referrer-policy']).toBe('no-referrer');
  });
});
