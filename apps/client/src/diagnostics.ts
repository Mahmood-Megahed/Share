import type { ClientSnapshot } from './runtime';
export { localHost as diagnosticHost } from './runtime';
export function safeDiagnosticUrl(value: string): string {
  try {
    const url = new URL(value);
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) return '';
    // Paths, credentials, queries and fragments may contain private tokens.
    return `${url.protocol}//${url.host}${url.protocol.startsWith('ws') ? '/ws' : '/'}`;
  } catch { return ''; }
}
export function diagnosticSummary(state: ClientSnapshot, urls: readonly string[], webRtc: boolean, nativeIPs: readonly string[] = []) {
  return {
    version: 'LanShare v1.9.1', status: state.status,
    preferLocalTcp: state.preferLocalTcp === true, lanRelayAvailable: state.lanRelayAvailable === true,
    transport: state.active?.transportKind === 'lan-http' ? 'Direct LAN HTTP' : state.active?.transportKind === 'lan-tcp' ? 'LAN TCP' : state.active?.transportKind === 'p2p' ? 'P2P' : '—',
    lastTransferTiming: state.lastTransferTiming ?? null,
    lastTransportError: state.lastTransportError ?? null,
    route: state.hostingOffline ? 'Hosting Offline' : state.connectionRoute === 'lan' ? 'LAN Local' : state.connectionRoute === 'cloud' ? 'Cloud Signaling' : '—',
    websocket: safeDiagnosticUrl(state.serverUrl),
    lanUrls: [...new Set(urls.map(safeDiagnosticUrl).filter(Boolean))],
    localIPs: [...new Set([...nativeIPs.filter((ip) => /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)[\d.]+$/u.test(ip)), ...urls.flatMap((value) => { try { return [new URL(safeDiagnosticUrl(value)).hostname]; } catch { return []; } })])],
    peers: state.devices.length, webRtc,
  };
}
export function diagnosticsPayload(summary: ReturnType<typeof diagnosticSummary>): string { return JSON.stringify(summary, null, 2); }
