import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { measureLanSpeed } from './lan-speedtest';
import { LanternStorage } from './android-plugins';
import { nativeAndroid } from './server-url';
import { formatSpeed } from './preferences';

vi.mock('./server-url', () => ({ nativeAndroid: vi.fn(() => false) }));
vi.mock('./android-plugins', () => ({ LanternStorage: { testLanSpeed: vi.fn() } }));
beforeEach(() => { vi.mocked(nativeAndroid).mockReturnValue(false); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('runs six concurrent remote probes and divides their combined bytes by shared elapsed time', async () => {
  let active = 0, peak = 0, requests = 0;
  const releases: Array<() => void> = [];
  vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValueOnce(12).mockReturnValueOnce(20).mockReturnValue(2020);
  vi.stubGlobal('fetch', async (input: URL, options: RequestInit) => {
    const url = new URL(input);
    expect(url.origin).toBe('http://192.168.1.8:8787');
    expect(options.headers).toEqual({ 'X-LanShare-Credential': 'credential' });
    const bytes = Number(url.searchParams.get('bytes'));
    if (!bytes) return new Response(new Uint8Array());
    requests++; active++; peak = Math.max(peak, active);
    await new Promise<void>((resolve) => { releases.push(resolve); });
    active--;
    return new Response(new Uint8Array(bytes));
  });
  const pending = measureLanSpeed('ws://192.168.1.8:8787/ws', 'credential');
  // Release after all six can start; a serial/single probe cannot satisfy this.
  await vi.waitFor(() => expect(requests).toBeGreaterThan(0));
  const observedPeak = peak;
  releases.forEach((resolve) => resolve());
  const result = await pending;
  expect(observedPeak).toBe(6);
  expect(result).toMatchObject({ target: 'remote', latencyMs: 12, megabytesPerSecond: 25.165824, streamCount: 6 });
});

it('uses one Kotlin speed operation on Android and reports aggregate native throughput and RTT', async () => {
  vi.mocked(nativeAndroid).mockReturnValue(true);
  const fetch = vi.fn(() => { throw new Error('WebView fetch forbidden'); }); vi.stubGlobal('fetch', fetch);
  vi.mocked(LanternStorage.testLanSpeed!).mockResolvedValue({ bytes: '48000000', elapsedMs: 2000, rttMs: 4, streamCount: 6 });
  await expect(measureLanSpeed('ws://192.168.1.8:8787/ws', 'credential')).resolves.toMatchObject({ megabytesPerSecond: 24, latencyMs: 4, streamCount: 6, target: 'remote' });
  expect(LanternStorage.testLanSpeed).toHaveBeenCalledWith({ url: 'http://192.168.1.8:8787/api/lan-speedtest', credential: 'credential', streamCount: 6 });
  expect(fetch).not.toHaveBeenCalled();
});

it('never falls back to WebView after a native speed failure', async () => {
  vi.mocked(nativeAndroid).mockReturnValue(true);
  vi.mocked(LanternStorage.testLanSpeed!).mockRejectedValue(new Error('Native connection failed'));
  const fetch = vi.fn(async () => new Response(new Uint8Array())); vi.stubGlobal('fetch', fetch);
  await expect(measureLanSpeed('ws://192.168.1.8:8787/ws', 'credential')).rejects.toMatchObject({ reason: 'network' });
  expect(fetch).not.toHaveBeenCalled();
});

it.each([{ bytes: 0, elapsedMs: 1, rttMs: 1 }, { bytes: 48_000_000, elapsedMs: 0, rttMs: 1 }, { bytes: 48_000_000, elapsedMs: 1000, rttMs: -1 }, { bytes: 48_000_000, elapsedMs: 1000, rttMs: 1, streamCount: 1 }])('rejects invalid native aggregate measurements %j', async (receipt) => {
  vi.mocked(nativeAndroid).mockReturnValue(true);
  vi.mocked(LanternStorage.testLanSpeed!).mockResolvedValue(receipt);
  vi.stubGlobal('fetch', async () => new Response(new Uint8Array()));
  await expect(measureLanSpeed('ws://192.168.1.8:8787/ws', 'credential')).rejects.toMatchObject({ reason: 'incomplete' });
});

it('does not display a zero transfer rate while bytes have not moved', () => {
  expect(formatSpeed(0)).toBe('—');
  expect(formatSpeed(0, 'ar')).toBe('—');
  expect(formatSpeed(2_000_000)).toBe('2.00 MB/s');
});
