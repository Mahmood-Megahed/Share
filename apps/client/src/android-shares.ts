import type { AndroidStoragePlugin } from './android-plugins';
import type { AndroidNativeUiPlugin, AndroidSharePlugin, SharedFileBatch } from './android-native-plugins';
import { MAX_TEXT_BYTES, type SourceTree } from '@lantern/transfer-core';
import { appendStaged } from './staging';
import { selectFiles } from './sources';
import { createNativeSourceTree } from './android-storage';

export interface AndroidClientBridge {
  share: AndroidSharePlugin;
  storage: AndroidStoragePlugin;
  ui: AndroidNativeUiPlugin;
}

export function watchForSharedFiles(
  bridge: AndroidClientBridge,
  onSelection: (tree: Awaited<ReturnType<typeof createNativeSourceTree>>) => void,
  onError: (reason?: 'text') => void,
  onText?: (text: string) => void,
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
      let tree: SourceTree | undefined;
      try {
        if (batch.error && !batch.files.length) throw new Error(batch.error);
        if (typeof batch.text === 'string' && !batch.files.length) {
          if (!onText || !batch.text.trim() || new TextEncoder().encode(batch.text).byteLength > MAX_TEXT_BYTES) throw new Error('Invalid shared text');
          await bridge.share.acknowledgeSharedFileBatch({ id: batch.id });
          if (!stopped) onText(batch.text);
          return;
        }
        const result = await bridge.storage.registerSharedFiles({ uris: batch.files.map((file) => file.uri) });
        tree = await createNativeSourceTree(result.entries, bridge.storage);
        if (batch.text?.trim() && new TextEncoder().encode(batch.text).byteLength <= MAX_TEXT_BYTES) tree = appendStaged(tree, selectFiles([new File([batch.text], 'text.txt', { type: 'text/plain' })]));
        await bridge.share.acknowledgeSharedFileBatch({ id: batch.id });
        if (stopped) await tree.close();
        else onSelection(tree);
        tree = undefined;
      } catch {
        await tree?.close().catch(() => undefined);
        await bridge.share.acknowledgeSharedFileBatch({ id: batch.id }).catch(() => undefined);
        if (typeof batch.text === 'string') {
          if (!stopped) onError('text');
        } else if (!stopped) onError();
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
