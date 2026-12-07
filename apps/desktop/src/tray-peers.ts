import { words, type Language } from '../../client/src/preferences.js';
import type { DesktopPeer, DesktopClipboardPayload } from '../../client/src/desktop-bridge.js';

export function sanitizeTrayPeers(value: unknown): DesktopPeer[] {
  if (!Array.isArray(value)) return [];
  const peers: DesktopPeer[] = []; const seen = new Set<string>();
  for (const item of value.slice(0, 256)) {
    if (!item || typeof item !== 'object') continue;
    const { deviceId, name } = item as Record<string, unknown>;
    if (typeof deviceId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/u.test(deviceId) || typeof name !== 'string' || seen.has(deviceId)) continue;
    const clean = name.replace(/[&\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 80);
    if (!clean) continue;
    seen.add(deviceId); peers.push({ deviceId, name: clean });
    if (peers.length === 6) break;
  }
  return peers;
}
export function buildPeerClipboardMenu(value: unknown, language: Language, select: (deviceId: string) => void): Array<{ label: string; enabled?: boolean; click?: () => void }> {
  const peers = sanitizeTrayPeers(value);
  return peers.length ? peers.map((peer) => ({ label: peer.name, click: () => select(peer.deviceId) })) : [{ label: words[language].noNearbyDevices, enabled: false }];
}
export async function dispatchPeerClipboard(deviceId: string, peers: () => readonly DesktopPeer[], read: () => Promise<DesktopClipboardPayload | undefined>, focus: () => void, deliver: (payload: DesktopClipboardPayload) => void): Promise<void> {
  if (!peers().some((peer) => peer.deviceId === deviceId)) throw new Error('Peer offline');
  const payload = await read();
  if (!payload?.png && !payload?.text?.trim()) throw new Error('Clipboard empty');
  if (!peers().some((peer) => peer.deviceId === deviceId)) throw new Error('Peer offline');
  focus(); deliver({ ...payload, targetPeerId: deviceId });
}
