import { createSourceTree, type SourceTree, type SourceTreeEntry } from '@lantern/transfer-core';
import { BlobSource, enumerateBrowserFiles } from '@lantern/transfer-core/browser';
export function selectFiles(files: FileList | readonly File[]): SourceTree { return enumerateBrowserFiles(Array.from(files)); }
export async function droppedFiles(items: DataTransferItemList, fallback: FileList): Promise<SourceTree> {
  const entries = Array.from(items).filter((item) => item.kind === 'file').map((item) => item.webkitGetAsEntry());
  if (!entries.some(Boolean)) return selectFiles(fallback);
  const output: SourceTreeEntry[] = [];
  const push = (entry: SourceTreeEntry) => { if (output.length >= 4096) throw new Error('SOURCE_LIMIT'); output.push(entry); };
  async function visit(entry: FileSystemEntry, parent: string): Promise<void> {
    const path = `${parent}${entry.name}`;
    if (path.split('/').length > 64) throw new Error('SOURCE_LIMIT');
    if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
      push({ kind: 'file', path, source: new BlobSource(file, path), mime: file.type });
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
