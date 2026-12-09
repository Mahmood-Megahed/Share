import { afterEach, expect, it, vi } from 'vitest';
import { measureLanSpeed } from '../src/lan-speedtest';
import { ClientRuntime } from '../src/runtime';

afterEach(() => vi.unstubAllGlobals());

it.each([401, 403, 500])('preserves HTTP %s as a diagnostic reason', async (status) => {
  vi.stubGlobal('fetch', async () => new Response(null, { status }));
  await expect(measureLanSpeed('ws://192.168.1.8:8787/ws', 'credential')).rejects.toMatchObject({ reason: 'http', status });
});
it('preserves a concise network failure detail for Diagnostics', async () => {
  vi.stubGlobal('fetch', async () => { throw new TypeError('Connection refused'); });
  await expect(measureLanSpeed('ws://192.168.1.8:8787/ws', 'credential')).rejects.toMatchObject({ reason: 'network', detail: 'Connection refused' });
});
it('reports the server rejection reason alongside HTTP status', async () => {
  vi.stubGlobal('fetch', async () => new Response('{"error":"credential_expired"}', { status: 401, headers: { 'Content-Type': 'application/json' } }));
  await expect(measureLanSpeed('ws://192.168.1.8:8787/ws', 'credential')).rejects.toMatchObject({ reason: 'http', status: 401, detail: 'credential_expired' });
});
it('distinguishes network failures from incomplete payloads', async () => {
  vi.stubGlobal('fetch', async () => { throw new TypeError('Failed to fetch'); });
  await expect(measureLanSpeed('ws://192.168.1.8:8787/ws', 'credential')).rejects.toMatchObject({ reason: 'network' });
  vi.stubGlobal('fetch', async () => new Response(new Uint8Array(1)));
  await expect(measureLanSpeed('ws://192.168.1.8:8787/ws', 'credential')).rejects.toMatchObject({ reason: 'incomplete' });
});
it.each([['localhost', false, 'local'], ['127.0.0.1', false, 'local'], ['192.168.1.8', true, 'local'], ['192.168.1.8', false, 'remote']] as const)('labels %s with local=%s as %s', async (host, local, target) => {
  vi.stubGlobal('fetch', async (input: URL, options: RequestInit) => {
    expect(options.headers).toEqual({ 'X-LanShare-Credential': 'credential' });
    return new Response(new Uint8Array(Number(input.searchParams.get('bytes'))));
  });
  await expect(measureLanSpeed(`ws://${host}:8787/ws`, 'credential', local)).resolves.toMatchObject({ target, megabytesPerSecond: expect.any(Number) });
});
it('reports that an offline runtime is not connected to a LAN host', async () => {
  const runtime = new ClientRuntime();
  await expect(runtime.testLanSpeed()).rejects.toMatchObject({ reason: 'notConnected' });
  runtime.stop();
});
