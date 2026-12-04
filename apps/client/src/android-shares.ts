import type { AndroidStoragePlugin } from './android-plugins';
import type { AndroidNativeUiPlugin, AndroidSharePlugin, SharedFileBatch } from './android-native-plugins';
import { createNativeSourceTree } from './android-storage';

export interface AndroidClientBridge {
  share: AndroidSharePlugin;
  storage: AndroidStoragePlugin;
  ui: AndroidNativeUiPlugin;
}

export function watchForSharedFiles(
  bridge: AndroidClientBridge,
  onSelection: (tree: Awaited<ReturnType<typeof createNativeSourceTree>>) => void,
  onError: () => void,
): () => void {
  const seen = new Set<string>();
  let stopped = false;
  let listener: { remove(): Promise<void> } | undefined;
  let pending = Promise.resolve();

  const receive = (batch: SharedFileBatch): void => {
    if (stopped || seen.has(batch.id)) return;
    seen.add(batch.id);
    pending = pending.then(async () => {
      if (stopped) return;
      try {
        const result = await bridge.storage.registerSharedFiles({ uris: batch.files.map((file) => file.uri) });
        const tree = await createNativeSourceTree(result.entries, bridge.storage);
        if (stopped) await tree.close();
        else {
          await bridge.share.acknowledgeSharedFileBatch({ id: batch.id });
          if (!stopped) onSelection(tree);
          else await tree.close();
        }
      } catch {
        if (!stopped) onError();
      }
    });
  };

  void bridge.share.addListener('shareReceived', receive).then((handle) => {
    if (stopped) void handle.remove();
    else listener = handle;
  }).catch(() => onError());
  void bridge.share.getPendingSharedFiles().then(({ batches }) => batches.forEach(receive)).catch(() => onError());

  return () => {
    stopped = true;
    void listener?.remove();
  };
}
