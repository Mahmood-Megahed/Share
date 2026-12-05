import { z } from 'zod';
import { TransferError } from './errors.js';
import { createSha256 } from './hash.js';
import type { Manifest, ManifestEntry } from './types.js';

const utf8 = new TextEncoder();
const MAX_FILE = 1n << 40n;
const MAX_TOTAL = 16n << 40n;
const MAX_METADATA = 1048576;
const uint32 = z.number().int().min(0).max(0xfffffffe);
const sizeSchema = z.string().max(13).regex(/^(0|[1-9][0-9]*)$/).refine((value) => /^(0|[1-9][0-9]*)$/.test(value) && BigInt(value) <= MAX_FILE);
const mimeSchema = z.string().max(127).regex(/^[\x20-\x7e]*$/);
const entrySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('directory'), path: z.string() }),
  z.strictObject({ kind: z.literal('file'), path: z.string(), fileIndex: uint32, size: sizeSchema, mime: mimeSchema }),
]);
function invalid(message: string): never { throw new TransferError('INVALID_MANIFEST', message); }

export function normalizeRelativePath(value: string): string {
  if (typeof value !== 'string' || value.length > 4096 || /[\uD800-\uDFFF]/u.test(value)) invalid('Path must contain Unicode scalar values');
  const path = value.normalize('NFC');
  if (!path || utf8.encode(path).byteLength > 1024 || /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\\:<>"|?*\u2044\u2215\u29f8\uff0f\uff3c]/u.test(path)) invalid('Unsafe relative path');
  const components = path.split('/');
  if (components.length > 32) invalid('Path depth exceeds limit');
  for (const component of components) {
    if (!component || component === '.' || component === '..' || /[. ]$/.test(component) || component.length > 180 || utf8.encode(component).byteLength > 255) invalid('Unsafe path component');
    const stem = component.split('.')[0] ?? '';
    if (/^(CON|PRN|AUX|NUL|CLOCK\$|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$/iu.test(stem)) invalid('Reserved path component');
  }
  return path;
}

function copyEntry(value: ManifestEntry, wire: boolean): ManifestEntry {
  const parsed = entrySchema.safeParse(value);
  if (!parsed.success) invalid('Invalid manifest entry schema');
  const path = normalizeRelativePath(parsed.data.path);
  if (wire && path !== parsed.data.path) invalid('Wire path is not NFC-normalized');
  return { ...parsed.data, path };
}
function compareBytes(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const diff = a[i]! - b[i]!; if (diff !== 0) return diff;
  }
  return a.length - b.length;
}
function canonicalLine(entry: ManifestEntry): Uint8Array {
  return utf8.encode(`${JSON.stringify(entry.kind === 'directory' ? ['directory', entry.path] : ['file', entry.fileIndex, entry.path, entry.size, entry.mime])}\n`);
}
function assemble(entries: ManifestEntry[], wire: boolean): Manifest {
  const aliases = new Set<string>(); const directories = new Set<string>();
  let fileCount = 0; let totalBytes = 0n; let canonicalBytes = 0; let previous: Uint8Array | undefined;
  const hash = createSha256();
  try {
    for (let i = 0; i < entries.length; i++) {
      let entry = entries[i]!;
      const pathBytes = utf8.encode(entry.path);
      if (previous && compareBytes(previous, pathBytes) >= 0) invalid('Manifest order is not canonical');
      previous = pathBytes;
      const alias = entry.path.toUpperCase().normalize('NFC');
      if (aliases.has(alias)) invalid('Duplicate or case-alias path');
      aliases.add(alias);
      const slash = entry.path.lastIndexOf('/');
      if (slash >= 0 && !directories.has(entry.path.slice(0, slash))) invalid('Missing explicit parent directory');
      if (entry.kind === 'directory') directories.add(entry.path);
      else {
        if (wire && entry.fileIndex !== fileCount) invalid('File indices are not canonical');
        entry = { ...entry, fileIndex: fileCount++ }; entries[i] = entry;
        totalBytes += BigInt(entry.size);
        if (totalBytes > MAX_TOTAL) invalid('Declared transfer total exceeds limit');
      }
      const line = canonicalLine(entry); canonicalBytes += line.byteLength;
      if (canonicalBytes > MAX_METADATA) invalid('Canonical manifest exceeds metadata limit');
      hash.update(line); Object.freeze(entry);
    }
    return Object.freeze({ entries: Object.freeze(entries), hash: hash.digestHex(), totalBytes, fileCount });
  } finally { hash.destroy(); }
}
function checkEntries(entries: readonly ManifestEntry[]): void {
  if (!Array.isArray(entries) || entries.length > 4096) invalid('Manifest entry count exceeds limit');
}

export function buildManifest(entries: readonly ManifestEntry[]): Manifest {
  checkEntries(entries);
  const ordered = entries.map((entry) => { const value = copyEntry(entry, false); return { value, bytes: utf8.encode(value.path) }; });
  ordered.sort((a, b) => compareBytes(a.bytes, b.bytes));
  return assemble(ordered.map((entry) => entry.value), false);
}

export function validateManifest(entries: readonly ManifestEntry[], expectedHash?: string): Manifest {
  checkEntries(entries);
  if (expectedHash !== undefined && !/^[0-9a-f]{64}$/.test(expectedHash)) invalid('Invalid manifest hash');
  const manifest = assemble(entries.map((entry) => copyEntry(entry, true)), true);
  if (expectedHash !== undefined && manifest.hash !== expectedHash) invalid('Manifest hash mismatch');
  return manifest;
}

export interface ManifestPage { page: number; pageCount: number; manifestHash: string; entries: ManifestEntry[]; }
export function pageManifest(manifest: Manifest, maxPayloadBytes: number): ManifestPage[] {
  if (!Number.isSafeInteger(maxPayloadBytes) || maxPayloadBytes <= 0 || maxPayloadBytes > 16384) invalid('Invalid control payload budget');
  const valid = validateManifest(manifest.entries, manifest.hash);
  let count = 1;
  for (;;) {
    const pages: ManifestPage[] = [];
    let page: ManifestPage = { page: 0, pageCount: count, manifestHash: valid.hash, entries: [] };
    if (utf8.encode(JSON.stringify(page)).byteLength > maxPayloadBytes) invalid('Control budget cannot fit manifest envelope');
    for (const entry of valid.entries) {
      page.entries.push(entry);
      if (utf8.encode(JSON.stringify(page)).byteLength <= maxPayloadBytes) continue;
      page.entries.pop();
      if (!page.entries.length) invalid('One manifest item exceeds control budget');
      pages.push(page);
      if (pages.length >= 1024) invalid('Manifest page count exceeds limit');
      page = { page: pages.length, pageCount: count, manifestHash: valid.hash, entries: [entry] };
      if (utf8.encode(JSON.stringify(page)).byteLength > maxPayloadBytes) invalid('One manifest item exceeds control budget');
    }
    pages.push(page);
    if (pages.length === count) return pages;
    count = pages.length;
  }
}

export function collisionName(original: string, index: number): string {
  if (!Number.isSafeInteger(index) || index < 0) invalid('Invalid collision index');
  const path = normalizeRelativePath(original);
  if (index === 0) return original;
  const slash = path.lastIndexOf('/'); const dot = path.lastIndexOf('.');
  const extension = dot > slash + 1 ? dot : path.length;
  return normalizeRelativePath(`${path.slice(0, extension)} (${index})${path.slice(extension)}`);
}
