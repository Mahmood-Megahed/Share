import type { TransferHistoryEntry, PlatformAdapter } from './runtime';
import { currentPlatform } from './platform';
import { LanternStorage, type AndroidStoragePlugin } from './android-plugins';

export function createAndroidHistoryAdapter(
  platform: 'web' | 'android' = currentPlatform(),
  plugin: AndroidStoragePlugin = LanternStorage,
): PlatformAdapter | undefined {
  if (platform !== 'android') return undefined;
  return {
    async openFile(entry: TransferHistoryEntry) {
      if (entry.publishedUri) {
        if (plugin.openSavedFile) await plugin.openSavedFile({ uriOrPath: entry.publishedUri, mimeType: entry.mimeType ?? 'application/octet-stream' });
        else await plugin.openFile({ uri: entry.publishedUri, mime: entry.mimeType ?? 'application/octet-stream' });
      }
    },
    async showInFolder(entry: TransferHistoryEntry) {
      if (entry.publishedUri) await plugin.showInDownloads({ uri: entry.publishedUri });
    },
  };
}
