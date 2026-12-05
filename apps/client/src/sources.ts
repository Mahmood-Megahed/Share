import { createSourceTree, type SourceTree, type ReadableSource, type SourceTreeEntry } from '@lantern/transfer-core';
import { BlobSource, enumerateBrowserFiles } from '@lantern/transfer-core/browser';
const previewBlobs = new WeakMap<ReadableSource, Blob>();
export function sourcePreview(source: ReadableSource): Blob | undefined { return previewBlobs.get(source); }
export function selectFiles(files: FileList | readonly File[]): SourceTree {
  const list = Array.from(files);
  const tree = enumerateBrowserFiles(list);
  for (const entry of tree.manifest.entries) if (entry.kind === 'file') {
    const file = list.find((file) => (file.webkitRelativePath || file.name) === entry.path);
    const source = tree.sources[entry.fileIndex];
    if (file && source) previewBlobs.set(source, file);
  }
  return tree;
}
export async function droppedFiles(items: DataTransferItemList, fallback: FileList): Promise<SourceTree> {
  const entries = Array.from(items).filter((item) => item.kind === 'file').map((item) => item.webkitGetAsEntry?.());
  if (!entries.some(Boolean)) return selectFiles(fallback);
  const output: SourceTreeEntry[] = [];
  const push = (entry: SourceTreeEntry) => { if (output.length >= 4096) throw new Error('SOURCE_LIMIT'); output.push(entry); };
  async function visit(entry: FileSystemEntry, parent: string): Promise<void> {
    const path = `${parent}${entry.name}`;
    if (path.split('/').length > 64) throw new Error('SOURCE_LIMIT');
    if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
      const source = new BlobSource(file, path);
      previewBlobs.set(source, file);
      push({ kind: 'file', path, source, mime: file.type });
    } else if (entry.isDirectory) {
      push({ kind: 'directory', path });
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      for (;;) {
        const children = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
        if (!children.length) break;
        for (const child of children) await visit(child, `${path}/`);
      }
    }
  }
  for (const entry of entries) if (entry) await visit(entry, '');
  return createSourceTree(output);
}
