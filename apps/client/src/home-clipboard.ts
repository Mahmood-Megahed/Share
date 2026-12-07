import type { Device } from '@lantern/client-sdk';
import { desktopBridge } from './desktop-bridge';
import type { ClientSnapshot } from './runtime';

export async function readHomeClipboard(): Promise<{ text?: string; png?: string } | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        const desktop = desktopBridge();
        if (desktop?.readClipboard) return desktop.readClipboard();
        const clipboard = navigator.clipboard;
        if (!clipboard) throw new Error('Clipboard unavailable');
        if (clipboard.read) {
          try {
            const items = await clipboard.read();
            const image = items.find((item) => item.types.includes('image/png'));
            if (image) {
              const blob = await image.getType('image/png');
              if (blob.size > 32 * 1024 * 1024) throw new Error('Clipboard image too large');
              const bytes = new Uint8Array(await blob.arrayBuffer());
              let binary = '';
              for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
              return { png: btoa(binary) };
            }
          } catch { /* Some browsers allow text reads but not image reads. */ }
        }
        const text = await clipboard.readText();
        if (new TextEncoder().encode(text).byteLength > 65536) throw new Error('Clipboard text too large');
        return text.trim() ? { text } : undefined;
      })(),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Clipboard timed out')), 5000); }),
    ]);
  } finally { clearTimeout(timer); }
}
export function preferredClipboardPeer(state: ClientSnapshot): Device | undefined {
  if (state.status !== 'online' || state.connectionRoute !== 'lan' || state.connectionMode === 'cloud') return undefined;
  const peers = state.devices.filter((peer) => state.trustedDevices?.some((trusted) => trusted.deviceId === peer.id));
  if (peers.length === 1) return peers[0];
  const recent = [...state.history].filter((entry) => entry.direction === 'send').sort((a, b) => b.timestamp - a.timestamp);
  for (const entry of recent) {
    const matches = peers.filter((peer) => peer.name === entry.peerName);
    if (matches.length === 1) return matches[0];
  }
  return undefined;
}
