import { expect, it } from 'vitest';
import { startDesktopServer } from '../src/server.js';

it('reports the desktop release version through healthz', async () => {
  const server = await startDesktopServer({ port: 0, disableMdns: true });
  try {
    const address = server.http.address();
    if (!address || typeof address === 'string') throw new Error('Missing server address');
    const response = await fetch(`http://127.0.0.1:${address.port}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok', version: '1.8.3', guestReceive: true });
  } finally { await server.close(); }
});
