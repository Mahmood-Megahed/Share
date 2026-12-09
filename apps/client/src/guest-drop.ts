import { guestReceiveBase } from './guest-receive';
import { transferSpeedLimit } from './preferences';
import { LanternStorage } from './android-plugins';
import type { SourceTree } from '@lantern/transfer-core';
import { sourcePreview } from './sources';
export interface GuestDrop { ownerToken?: string; sha256?: string; token: string; urls: string[]; expiresAt: number; downloads?: number; running?: boolean; }
const native = LanternStorage as unknown as { startGuestDrop(options: { handle: string; bytesPerSecond?: number }): Promise<GuestDrop>; getGuestDropStatus(options: { token: string }): Promise<GuestDrop>; stopGuestDrop(options: { token: string }): Promise<void> };
export interface DropSession extends GuestDrop { status(): Promise<Partial<GuestDrop>>; stop(): Promise<void>; }
export async function createGuestDrop(tree: SourceTree, android: boolean, serverUrl = ''): Promise<DropSession> {
  const base = guestReceiveBase(serverUrl);
  const entry = tree.manifest.entries.find((entry) => entry.kind === 'file');
  const source = entry?.kind === 'file' ? tree.sources[entry.fileIndex] : undefined;
  if (!source || !entry || tree.manifest.fileCount !== 1) throw new Error('Select one file');
  let drop: GuestDrop;
  if (android) {
    const handle = 'id' in source && typeof source.id === 'string' ? source.id : undefined;
    if (!handle) throw new Error('Native source unavailable');
    drop = await native.startGuestDrop({ handle, bytesPerSecond: transferSpeedLimit() });
  } else {
    if (source.size > 512n * 1024n * 1024n) throw new Error('File exceeds 512 MiB');
    let blob = sourcePreview(source);
    if (!blob) {
      const chunks: ArrayBuffer[] = [];
      for (let offset = 0n; offset < source.size;) {
        const length = Number(source.size - offset < 524288n ? source.size - offset : 524288n);
        const chunk = await source.read(offset, length);
        if (!chunk.byteLength || chunk.byteLength > length) throw new Error('Could not read file');
        chunks.push(Uint8Array.from(chunk).buffer); offset += BigInt(chunk.byteLength);
      }
      blob = new Blob(chunks, { type: 'application/octet-stream' });
    }
    const response = await fetch(`${base}/api/drops`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(entry.path.split('/').pop() ?? 'download') }, body: blob, credentials: 'same-origin' });
    if (!response.ok) throw new Error('Could not share file');
    drop = await response.json() as GuestDrop;
  }
  if (!drop.urls.length) throw new Error('No Wi-Fi address');
  return { ...drop, status: async () => {
    if (android) return native.getGuestDropStatus({ token: drop.token });
    const response = await fetch(`${base}/api/drops/${drop.token}`, { cache: 'no-store', credentials: 'same-origin', headers: { 'X-LanShare-Owner': drop.ownerToken ?? '' } });
    if (response.status === 404) return { running: false };
    if (!response.ok) throw new Error('Status unavailable');
    return response.json() as Promise<GuestDrop>;
  }, stop: async () => {
    if (android) await native.stopGuestDrop({ token: drop.token });
    else { const response = await fetch(`${base}/api/drops/${drop.token}`, { method: 'DELETE', credentials: 'same-origin', headers: { 'X-LanShare-Owner': drop.ownerToken ?? '' } }); if (!response.ok && response.status !== 404) throw new Error('Could not stop sharing'); }
  } };
}
