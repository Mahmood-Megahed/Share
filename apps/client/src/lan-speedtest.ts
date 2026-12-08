export interface LanSpeedResult { megabytesPerSecond: number; latencyMs: number; target?: 'local' | 'remote'; }
export type LanSpeedFailure = 'http' | 'network' | 'timeout' | 'notConnected' | 'busy' | 'incomplete';
export class LanSpeedTestError extends Error {
  constructor(readonly reason: LanSpeedFailure, readonly status?: number) { super(status ? `HTTP ${status}` : reason); }
}

export async function measureLanSpeed(endpoint: string, credential: string, local = false): Promise<LanSpeedResult> {
  const url = new URL('/api/lan-speedtest', endpoint.replace(/^ws/u, 'http'));
  const target = local || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ? 'local' : 'remote';
  const signal = AbortSignal.timeout(30_000);
  const request = async (bytes: number): Promise<number> => {
    url.searchParams.set('bytes', String(bytes));
    const response = await fetch(url, { cache: 'no-store', credentials: 'omit', headers: { 'X-LanShare-Credential': credential }, signal });
    if (!response.ok) throw new LanSpeedTestError('http', response.status);
    if (!response.body) throw new LanSpeedTestError('incomplete');
    const reader = response.body.getReader();
    let received = 0;
    try { for (;;) { const chunk = await reader.read(); if (chunk.done) break; received += chunk.value.byteLength; } }
    finally { reader.releaseLock(); }
    if (received !== bytes) throw new LanSpeedTestError('incomplete');
    return received;
  };
  try {
    const pingStart = performance.now();
    await request(0);
    const latencyMs = performance.now() - pingStart;
    const started = performance.now();
    const bytes = await request(8 * 1024 * 1024);
    return { megabytesPerSecond: bytes / 1_000_000 / (Math.max(0.001, performance.now() - started) / 1000), latencyMs, target };
  } catch (error) {
    if (error instanceof LanSpeedTestError) throw error;
    throw new LanSpeedTestError(signal.aborted ? 'timeout' : 'network');
  }
}
