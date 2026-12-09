import { LanternStorage } from './android-plugins';
import { nativeAndroid } from './server-url';

export interface LanSpeedResult { megabytesPerSecond: number; latencyMs: number; target?: 'local' | 'remote'; streamCount?: number; }
export type LanSpeedFailure = 'http' | 'network' | 'timeout' | 'notConnected' | 'busy' | 'incomplete';
export class LanSpeedTestError extends Error {
  constructor(readonly reason: LanSpeedFailure, readonly status?: number, readonly detail?: string) { super(detail || (status ? `HTTP ${status}` : reason)); }
}

export async function measureLanSpeed(endpoint: string, credential: string, local = false): Promise<LanSpeedResult> {
  const url = new URL('/api/lan-speedtest', endpoint.replace(/^ws/u, 'http'));
  const target = local || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ? 'local' : 'remote';
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new DOMException('LAN speed test timed out', 'TimeoutError')), 30_000);
  const signal = controller.signal;
  const streamCount = 6;
  const request = async (bytes: number): Promise<number> => {
    const probeUrl = new URL(url);
    probeUrl.searchParams.set('bytes', String(bytes));
    const response = await fetch(probeUrl, { cache: 'no-store', credentials: 'omit', headers: { 'X-LanShare-Credential': credential }, signal });
    if (!response.ok) {
      let detail: string | undefined;
      if (response.headers.get('content-type')?.includes('application/json')) {
        const body: unknown = await response.json().catch(() => undefined);
        if (body && typeof body === 'object' && 'error' in body && typeof body.error === 'string') detail = body.error.replace(/[\r\n\t]/gu, ' ').slice(0, 160);
      }
      throw new LanSpeedTestError('http', response.status, detail);
    }
    if (!response.body) throw new LanSpeedTestError('incomplete');
    const reader = response.body.getReader();
    let received = 0;
    try { for (;;) { const chunk = await reader.read(); if (chunk.done) break; received += chunk.value.byteLength; } }
    finally { reader.releaseLock(); }
    if (received !== bytes) throw new LanSpeedTestError('incomplete');
    return received;
  };
  try {
    if (nativeAndroid()) {
      // Never retry native failures through the WebView or copy test payloads over the bridge.
      if (!LanternStorage.testLanSpeed) throw new LanSpeedTestError('network');
      const result = await LanternStorage.testLanSpeed({ url: url.href, credential, streamCount });
      const bytes = Number(result.bytes);
      if (!Number.isSafeInteger(bytes) || bytes <= 0 || !Number.isFinite(result.elapsedMs) || result.elapsedMs <= 0 || !Number.isFinite(result.rttMs) || result.rttMs < 0 || result.streamCount !== undefined && result.streamCount !== streamCount) throw new LanSpeedTestError('incomplete');
      return { megabytesPerSecond: bytes / 1000 / result.elapsedMs, latencyMs: result.rttMs, target, streamCount };
    }
    const pingStart = performance.now();
    await request(0);
    const latencyMs = performance.now() - pingStart;
    const started = performance.now();
    const probes = await Promise.all(Array.from({ length: streamCount }, () => request(8 * 1024 * 1024)));
    const bytes = probes.reduce((total, received) => total + received, 0);
    return { megabytesPerSecond: bytes / 1000 / Math.max(0.001, performance.now() - started), latencyMs, target, streamCount };
  } catch (error) {
    if (error instanceof LanSpeedTestError) throw error;
    throw new LanSpeedTestError(signal.aborted ? 'timeout' : 'network', undefined, error instanceof Error ? error.message.replace(/[\r\n\t]/gu, ' ').slice(0, 160) : undefined);
  } finally { clearTimeout(timeout); controller.abort(); }
}
