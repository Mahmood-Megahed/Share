import { createSourceTree, type ReadableSource, type SourceTree } from '@lantern/transfer-core';
import { desktopBridge, type DesktopBridge, type DesktopLaunchFile } from './desktop-bridge';

const handles = new WeakMap<ReadableSource, string>();
export function desktopSourceId(source: ReadableSource): string | undefined { return handles.get(source); }
export function desktopSourceTree(files: readonly DesktopLaunchFile[], desktop: DesktopBridge): SourceTree {
  return createSourceTree(files.map((file) => {
    let closed = false;
    const size = BigInt(file.size);
    const source: ReadableSource = {
      id: file.id,
      size,
      async read(offset, length, signal) {
        signal?.throwIfAborted();
        if (closed || offset < 0n || !Number.isSafeInteger(length) || length < 1 || length > 512 * 1024 || offset > size) throw new Error('Invalid desktop source read');
        if (offset === size) return new Uint8Array();
        const result = await desktop.readSource(file.id, offset.toString(), Number(size - offset < BigInt(length) ? size - offset : BigInt(length)));
        signal?.throwIfAborted();
        return Uint8Array.from(atob(result.data), (character) => character.charCodeAt(0));
      },
      async close() { if (!closed) { closed = true; await desktop.releaseSource(file.id); } },
    };
    handles.set(source, file.id);
    return { kind: 'file' as const, path: file.name, source, mime: file.mime };
  }));
}
export function watchDesktopLaunchFiles(stage: (tree: SourceTree) => void, error: () => void): (() => void) | undefined {
  const desktop = desktopBridge();
  return desktop?.onLaunchFiles((files) => {
    try { stage(desktopSourceTree(files, desktop)); }
    catch { for (const file of files) void desktop.releaseSource(file.id).catch(() => undefined); error(); }
  });
}
