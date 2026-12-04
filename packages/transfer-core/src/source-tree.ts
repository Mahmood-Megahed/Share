import { buildManifest, normalizeRelativePath } from './manifest.js';
import { TransferError } from './errors.js';
import type { Manifest, ManifestEntry, ReadableSource } from './types.js';

export type SourceTreeEntry = { kind: 'directory'; path: string } | { kind: 'file'; path: string; source: ReadableSource; mime?: string };
export interface SourceTree {
  readonly manifest: Manifest;
  /** Same ordering as canonical manifest fileIndex. */
  readonly sources: readonly ReadableSource[];
  close(): Promise<void>;
}

/** Explicit directories preserve empty folders; missing file parents are added. */
export function createSourceTree(input: readonly SourceTreeEntry[]): SourceTree {
  if (input.length > 4096) throw new TransferError('INVALID_MANIFEST', 'Source entry count exceeds limit');
  const entries: ManifestEntry[] = []; const sources = new Map<string, ReadableSource>(); const aliases = new Set<string>();
  const directories = new Set<string>();
  for (const item of input) {
    const path = normalizeRelativePath(item.path); const alias = path.toUpperCase().normalize('NFC');
    if (aliases.has(alias)) throw new TransferError('INVALID_MANIFEST', 'Duplicate source path');
    aliases.add(alias);
    const components = path.split('/');
    for (let i = 1; i < components.length; i++) directories.add(components.slice(0, i).join('/'));
    if (item.kind === 'directory') directories.add(path);
    else {
      entries.push({ kind: 'file', path, fileIndex: 0, size: item.source.size.toString(), mime: item.mime ?? '' });
      sources.set(path, item.source);
    }
    if (entries.length + directories.size > 4096) throw new TransferError('INVALID_MANIFEST', 'Source entry count exceeds limit');
  }
  for (const path of directories) entries.push({ kind: 'directory', path });
  const manifest = buildManifest(entries);
  const ordered = Object.freeze(manifest.entries.filter((entry) => entry.kind === 'file').map((entry) => sources.get(entry.path)!));
  return Object.freeze({ manifest, sources: ordered, async close() {
    const results = await Promise.allSettled(ordered.map((source) => source.close()));
    const failure = results.find((result) => result.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
  } });
}
