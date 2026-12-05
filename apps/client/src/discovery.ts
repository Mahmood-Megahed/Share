import { registerPlugin } from '@capacitor/core';
import { connectionRoute, validateServerUrl } from './server-url';

interface DiscoveryPlugin {
  scan(options: { timeoutMs: number; excludeUrls: string[] }): Promise<{ urls: string[] }>;
  cancel(): Promise<void>;
}
const LanternDiscovery = registerPlugin<DiscoveryPlugin>('LanternDiscovery');
export async function discoverLan(signal: AbortSignal, excludeUrls: string[] = []): Promise<string | undefined> {
  if (signal.aborted) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort = (): void => {};
  const fallback = new Promise<{ urls: string[] }>((resolve) => {
    abort = () => { void LanternDiscovery.cancel().catch(() => undefined); resolve({ urls: [] }); };
    signal.addEventListener('abort', abort, { once: true });
    timer = setTimeout(abort, 1900);
  });
  try {
    const result = await Promise.race([LanternDiscovery.scan({ timeoutMs: 1800, excludeUrls }), fallback]);
    if (signal.aborted) return undefined;
    for (const value of result.urls) {
      try { const url = validateServerUrl(value); if (connectionRoute(url) === 'lan') return url; } catch { /* Ignore unusable advertisements. */ }
    }
  } catch { /* The connection manager can fall back to cloud. */ }
  finally { if (timer) clearTimeout(timer); signal.removeEventListener('abort', abort); }
  return undefined;
}
