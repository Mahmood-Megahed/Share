import { safeHttpLink } from '@lantern/protocol';
import { desktopBridge } from './desktop-bridge';
import { LanternNativeUi } from './android-native-plugins';
import { nativeAndroid, type ConnectionMode, type ConnectionRoute } from './server-url';
import { shouldAutoAcceptTrusted, type TrustedDevice } from './trusted-devices';
export { safeHttpLink };

export async function copyText(text: string): Promise<void> {
  const desktop = desktopBridge();
  if (desktop?.copyText) return desktop.copyText(text);
  if (nativeAndroid()) return LanternNativeUi.copyText({ text });
  if (navigator.clipboard?.writeText) { try { await navigator.clipboard.writeText(text); return; } catch { /* Older browsers can copy through a selection. */ } }
  const input = document.createElement('textarea'); input.value = text; input.className = 'copy-buffer';
  const parent = document.querySelector('dialog[open]') ?? document.body;
  parent.append(input); input.select();
  try { if (!document.execCommand('copy')) throw new Error('Copy unavailable'); } finally { input.remove(); }
}
export async function openReceivedLink(text: string): Promise<void> {
  const url = safeHttpLink(text);
  if (!url) throw new Error('Only HTTP(S) links are allowed');
  const desktop = desktopBridge();
  if (desktop) return desktop.openLink(url);
  if (nativeAndroid()) return LanternNativeUi.openLink({ url });
  window.open(url, '_blank', 'noopener,noreferrer');
}
export async function autoCopyReceivedText(text: string, enabled: boolean | undefined, deviceId: string, trusted: readonly TrustedDevice[], mode: ConnectionMode | undefined, route: ConnectionRoute | null | undefined, write: (text: string) => Promise<void> = copyText): Promise<boolean> {
  if (!shouldAutoAcceptTrusted(enabled, deviceId, trusted, mode, route)) return false;
  await write(text); return true;
}
