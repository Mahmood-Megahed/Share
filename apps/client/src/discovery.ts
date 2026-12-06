import { cachedLanDiscovery } from './last-lan-host';
import { nativeLanDiscovery as LanternDiscovery } from './native-lan-discovery';
import { connectionRoute, validateServerUrl } from './server-url';

export async function discoverLan(signal: AbortSignal, excludeUrls: string[] = []): Promise<string | undefined> {
  return excludeUrls.length ? scanLan(signal, excludeUrls) : cachedLanDiscovery(signal, (scanSignal) => scanLan(scanSignal, excludeUrls));
}
async function scanLan(signal: AbortSignal, excludeUrls: string[]): Promise<string | undefined> {
  if (signal.aborted) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort = (): void => {};
  const fallback = new Promise<{ urls: string[] }>((resolve) => {
    abort = () => { void LanternDiscovery.cancel().catch(() => undefined); resolve({ urls: [] }); };
    signal.addEventListener('abort', abort, { once: true });
    timer = setTimeout(abort, 3100);
  });
  try {
    const result = await Promise.race([LanternDiscovery.scan({ timeoutMs: 3000, excludeUrls }), fallback]);
    if (signal.aborted) return undefined;
    for (const value of result.urls) {
      try { const url = validateServerUrl(value); if (connectionRoute(url) === 'lan') return url; } catch { /* Ignore unusable advertisements. */ }
    }
  } catch { /* The connection manager can fall back to cloud. */ }
  finally { if (timer) clearTimeout(timer); signal.removeEventListener('abort', abort); }
  return undefined;
}
