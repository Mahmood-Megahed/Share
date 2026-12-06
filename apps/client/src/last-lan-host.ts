import { nativeLanDiscovery as nativeProbe } from './native-lan-discovery';
import { nativeAndroid } from './server-url';
import { readPreference, savePreference } from './preferences';

const KEY = 'lastLanHost';
export function privateLanHost(value: string): string | undefined {
  try {
    // Validate the literal before URL parsing can normalize shorthand or hexadecimal IPs.
    const match = /^(?:http|ws):\/\/((?:\d{1,3}\.){3}\d{1,3}):8787(?:\/ws|\/)?$/u.exec(value);
    if (!match) return undefined;
    const parts = match[1]!.split('.').map(Number);
    if (parts.some((part) => part > 255) || !(parts[0] === 10 || parts[0] === 192 && parts[1] === 168 || parts[0] === 172 && parts[1]! >= 16 && parts[1]! <= 31)) return undefined;
    const url = new URL(value);
    if (url.hostname !== match[1]) return undefined;
    return `http://${url.hostname}:8787`;
  } catch { return undefined; }
}
export function rememberLanHost(endpoint: string): void {
  const host = privateLanHost(endpoint);
  if (host) savePreference(KEY, host);
}
export async function probeLastLanHost(signal: AbortSignal): Promise<string | undefined> {
  const host = privateLanHost(readPreference(KEY) ?? '');
  if (!host || signal.aborted) return undefined;
  try {
    if (nativeAndroid()) {
      const result = await nativeProbe.probeHost({ host });
      return result.healthy && !signal.aborted ? `${host.replace('http:', 'ws:')}/ws` : undefined;
    }
    const response = await fetch(`${host}/healthz`, { signal: AbortSignal.any([signal, AbortSignal.timeout(600)]), cache: 'no-store', redirect: 'error' });
    if (!response.ok || (await response.json() as { status?: string }).status !== 'ok' || signal.aborted) return undefined;
    return `${host.replace('http:', 'ws:')}/ws`;
  } catch { return undefined; }
}
export async function cachedLanDiscovery(signal: AbortSignal, discover: (signal: AbortSignal) => Promise<string | undefined>): Promise<string | undefined> {
  const controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal]);
  const usable = async (operation: Promise<string | undefined>) => { const value = await operation; if (!value) throw new Error('No LAN host'); return value; };
  try { return await Promise.any([usable(probeLastLanHost(combined)), usable(discover(combined))]); }
  catch { return undefined; }
  finally { controller.abort(); }
}
