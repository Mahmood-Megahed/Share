import type { Manifest } from '@lantern/transfer-core';
import { desktopBridge } from './desktop-bridge';
import { LanternStorage } from './android-plugins';
import { nativeAndroid } from './server-url';
import { checkAvailableStorage } from './transfer-presentation';

export async function preflightNativeStorage(manifest: Manifest, indices?: readonly number[]): Promise<void> {
  const selected = indices && new Set(indices);
  const bytes = manifest.entries.reduce((total, file) => total + (file.kind === 'file' && (!selected || selected.has(file.fileIndex)) ? BigInt(file.size) : 0n), 0n);
  const desktop = desktopBridge();
  const result = desktop ? await desktop.getFreeSpaceBytes() : nativeAndroid() ? await LanternStorage.getAvailableStorageBytes() : undefined;
  if (result) checkAvailableStorage(bytes, BigInt(result.bytes));
}
