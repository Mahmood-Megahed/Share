import { electLanHub, type LanHubCandidate } from './lan-hub-election';
import { nativeLanDiscovery as LanternDiscovery } from './native-lan-discovery';
import { connectionRoute, validateServerUrl } from './server-url';

export async function discoverLanHub(signal: AbortSignal, excludeUrls: string[] = []): Promise<LanHubCandidate | undefined> {
  if (signal.aborted) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort = (): void => {};
  const fallback = new Promise<{ urls: string[]; hubs?: LanHubCandidate[] }>((resolve) => {
    abort = () => { void LanternDiscovery.cancel().catch(() => undefined); resolve({ urls: [] }); };
    signal.addEventListener('abort', abort, { once: true });
    timer = setTimeout(abort, 2300);
  });
  try {
    const result = await Promise.race([LanternDiscovery.scan({ timeoutMs: 2200, excludeUrls }), fallback]);
    if (signal.aborted) return undefined;
    const candidates = (result.hubs ?? result.urls.map((url) => ({ url, role: 'desktop' as const })))
      .flatMap((candidate) => {
        try { const url = validateServerUrl(candidate.url); return connectionRoute(url) === 'lan' ? [{ ...candidate, url }] : []; }
        catch { return []; }
      });
    return electLanHub(candidates, undefined, false);
  } catch { /* The connection manager can fall back to cloud. */ }
  finally { if (timer) clearTimeout(timer); signal.removeEventListener('abort', abort); }
  return undefined;
}

export async function discoverLan(signal: AbortSignal, excludeUrls: string[] = []): Promise<string | undefined> {
  return (await discoverLanHub(signal, excludeUrls))?.url;
}
