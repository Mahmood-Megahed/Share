import { transferSpeedLimit } from './preferences';
import { LanternStorage } from './android-plugins';
import type { SourceTree } from '@lantern/transfer-core';
import { sourcePreview } from './sources';
export interface GuestDrop { ownerToken?: string; sha256?: string; token: string; urls: string[]; expiresAt: number; downloads?: number; running?: boolean; }
const native = LanternStorage as unknown as { startGuestDrop(options: { handle: string; oneTime: boolean; bytesPerSecond?: number }): Promise<GuestDrop>; getGuestDropStatus(options: { token: string }): Promise<GuestDrop>; stopGuestDrop(options: { token: string }): Promise<void> };
export interface DropSession extends GuestDrop { status(): Promise<Partial<GuestDrop>>; stop(): Promise<void>; }
export async function createGuestDrop(tree: SourceTree, android: boolean, oneTime: boolean): Promise<DropSession> {
  const entry = tree.manifest.entries.find((entry) => entry.kind === 'file');
  const source = entry?.kind === 'file' ? tree.sources[entry.fileIndex] : undefined;
  if (!source || !entry || tree.manifest.fileCount !== 1) throw new Error('Select one file');
  let drop: GuestDrop;
  if (android) {
    const handle = 'id' in source && typeof source.id === 'string' ? source.id : undefined;
    if (!handle) throw new Error('Native source unavailable');
    drop = await native.startGuestDrop({ handle, oneTime, bytesPerSecond: transferSpeedLimit() });
  } else {
    const blob = sourcePreview(source);
    if (!blob || blob.size > 512 * 1024 * 1024) throw new Error('File exceeds 512 MiB');
    const response = await fetch('/api/drops', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(entry.path.split('/').pop() ?? 'download'), 'X-One-Time': String(oneTime) }, body: blob, credentials: 'same-origin' });
    if (!response.ok) throw new Error('Could not share file');
    drop = await response.json() as GuestDrop;
  }
  if (!drop.urls.length) throw new Error('No Wi-Fi address');
  return { ...drop, status: async () => {
    if (android) return native.getGuestDropStatus({ token: drop.token });
    const response = await fetch(`/api/drops/${drop.token}`, { cache: 'no-store', credentials: 'same-origin', headers: { 'X-LanShare-Owner': drop.ownerToken ?? '' } });
    if (response.status === 404) return { running: false };
    if (!response.ok) throw new Error('Status unavailable');
    return response.json() as Promise<GuestDrop>;
  }, stop: async () => {
    if (android) await native.stopGuestDrop({ token: drop.token });
    else { const response = await fetch(`/api/drops/${drop.token}`, { method: 'DELETE', credentials: 'same-origin', headers: { 'X-LanShare-Owner': drop.ownerToken ?? '' } }); if (!response.ok && response.status !== 404) throw new Error('Could not stop sharing'); }
  } };
}
