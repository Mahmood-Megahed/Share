import { createSourceTree, type SourceTree, type SourceTreeEntry } from '@lantern/transfer-core';
function entries(tree: SourceTree): SourceTreeEntry[] {
  return tree.manifest.entries.map((entry) => {
    if (entry.kind === 'directory') return { kind: 'directory', path: entry.path };
    const source = tree.sources[entry.fileIndex];
    if (!source) throw new Error('Missing staged source');
    return { kind: 'file', path: entry.path, mime: entry.mime, source };
  });
}
export function appendStaged(previous: SourceTree | null, added: SourceTree): SourceTree {
  if (!previous) return added;
  const old = entries(previous);
  const names = new Set(old.map((entry) => entry.path.toUpperCase()));
  const incoming = entries(added);
  let prefix = '';
  for (let batch = 2; incoming.some((entry) => names.has((prefix + entry.path).toUpperCase())); batch++) prefix = `Batch ${batch}/`;
  return createSourceTree([...old, ...incoming.map((entry) => ({ ...entry, path: prefix + entry.path }))]);
}
export function removeStaged(tree: SourceTree, path: string): SourceTree | null {
  const all = entries(tree);
  const removed = (entry: SourceTreeEntry) => entry.path === path || entry.path.startsWith(path + '/');
  const kept = all.filter((entry) => !removed(entry));
  const next = kept.length ? createSourceTree(kept) : null;
  for (const entry of all.filter(removed)) if (entry.kind === 'file') void entry.source.close().catch(() => undefined);
  return next;
}
export class ThumbnailUrls {
  private readonly urls = new Set<string>();
  create(blob: Blob): string | undefined {
    try { const url = URL.createObjectURL(blob); this.urls.add(url); return url; } catch { return undefined; }
  }
  remove(url: string): void { if (this.urls.delete(url)) URL.revokeObjectURL(url); }
  clear(): void { for (const url of [...this.urls]) this.remove(url); }
}
