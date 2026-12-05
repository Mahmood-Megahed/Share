import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { buildManifest, collisionName, normalizeRelativePath, pageManifest, validateManifest } from '../src/manifest.js';
import type { ManifestEntry } from '../src/types.js';
const file = (path: string, size = '3', fileIndex = 99): ManifestEntry => ({ kind: 'file', path, size, fileIndex, mime: 'text/plain' });
const directory = (path: string): ManifestEntry => ({ kind: 'directory', path });

describe('safe relative paths', () => {
  it('normalizes NFC while preserving Arabic and literal percent text', () => {
    expect(normalizeRelativePath('مجلد/cafe\u0301.txt')).toBe('مجلد/café.txt');
    expect(normalizeRelativePath('%2e%2e.txt')).toBe('%2e%2e.txt');
  });
  it.each(['', '/', '/a', '../a', 'a/../b', './a', 'a//b', 'a/', 'C:/a', '\\a', 'a\\b', 'a:b', 'a\u0000', 'a\u001f', 'a\u007f', 'a\u0085', 'a\u202eb', 'a\u2066b', '\ud800', 'CON', 'nul.txt', 'com1.log', 'LPT9', 'a.', 'a ', 'a/..', 'a\u2215b', 'a\uff0fb', 'a\uff3cb'])('rejects dangerous path %j', (path) => {
    expect(() => normalizeRelativePath(path)).toThrowError(expect.objectContaining({ code: 'INVALID_MANIFEST' }));
  });
  it('enforces the 180-character segment cap, path-byte and depth bounds', () => {
    expect(normalizeRelativePath('a'.repeat(180))).toHaveLength(180);
    for (const path of ['a'.repeat(181), 'é'.repeat(128), Array(33).fill('a').join('/'), Array(8).fill('a'.repeat(128)).join('/')]) expect(() => normalizeRelativePath(path)).toThrow();
  });
  it.each(['a?b', 'a*b', 'a<b', 'a>b', 'a|b', 'a"b'])('rejects reserved filename characters in %j', (path) => {
    expect(() => normalizeRelativePath(path)).toThrowError(expect.objectContaining({ code: 'INVALID_MANIFEST' }));
  });
});

describe('canonical manifests', () => {
  it('sorts UTF-8 paths, assigns contiguous file indices and hashes canonical line arrays', () => {
    const entries = [file('é.txt'), file('z.txt'), file('a/x.txt'), directory('a'), directory('empty')];
    const result = buildManifest(entries);
    expect(result.entries).toEqual([directory('a'), file('a/x.txt', '3', 0), directory('empty'), file('z.txt', '3', 1), file('é.txt', '3', 2)]);
    const canonical = '["directory","a"]\n["file",0,"a/x.txt","3","text/plain"]\n["directory","empty"]\n["file",1,"z.txt","3","text/plain"]\n["file",2,"é.txt","3","text/plain"]\n';
    expect(result.hash).toBe(createHash('sha256').update(canonical).digest('hex'));
    expect(result.totalBytes).toBe(9n); expect(result.fileCount).toBe(3);
    expect(entries[0]).toEqual(file('é.txt'));
    expect(validateManifest(result.entries, result.hash)).toEqual(result);
  });
  it('handles empty selections deterministically', () => {
    const manifest = buildManifest([]); expect(manifest.hash).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(pageManifest(manifest, 200)).toEqual([{ page: 0, pageCount: 1, manifestHash: manifest.hash, entries: [] }]);
  });
  it('rejects wire entries whose order, indices, normalization or expected hash differ', () => {
    const entries = [file('a', '3', 0), file('b', '3', 1)];
    for (const bad of [[...entries].reverse(), [file('a', '3', 1)], [file('e\u0301', '3', 0)]]) expect(() => validateManifest(bad)).toThrow();
    expect(() => validateManifest(entries, '0'.repeat(64))).toThrow();
    expect(() => validateManifest(entries, 'A'.repeat(64))).toThrow();
  });
  it('requires explicit parent directories and rejects normalized/case aliases', () => {
    for (const bad of [[file('a/b')], [file('a'), directory('a')], [file('A'), file('a')], [file('é'), file('e\u0301')], [directory('A'), file('a/x')]]) expect(() => buildManifest(bad)).toThrow();
  });
  it('bounds sizes, entry count, MIME and canonical metadata', () => {
    for (const size of ['-1', '01', '1\n', '1.0', '1e3', ' 1', '1099511627777']) expect(() => buildManifest([file('a', size)])).toThrowError(expect.objectContaining({ code: 'INVALID_MANIFEST' }));
    expect(buildManifest([file('a', '1099511627776')]).totalBytes).toBe(1n << 40n);
    expect(() => buildManifest(Array.from({ length: 17 }, (_, i) => file(String(i), '1099511627776')))).toThrow();
    expect(() => buildManifest(Array.from({ length: 4097 }, (_, i) => file(String(i))))).toThrow();
    expect(() => buildManifest([{ ...file('a'), mime: 'é' } as ManifestEntry])).toThrow();
    expect(() => buildManifest(Array.from({ length: 4096 }, (_, i) => file(`${String(i).padStart(4, '0')}${'x'.repeat(240)}`)))).toThrow();
  });
  it('pages by actual encoded payload bytes including final page-count digits', () => {
    const manifest = buildManifest(Array.from({ length: 24 }, (_, i) => file(`${String(i).padStart(2, '0')}-مستند.txt`)));
    const pages = pageManifest(manifest, 250);
    expect(pages.length).toBeGreaterThan(9);
    expect(pages.flatMap((p) => p.entries)).toEqual(manifest.entries);
    for (const [page, payload] of pages.entries()) {
      expect(payload.page).toBe(page); expect(payload.pageCount).toBe(pages.length);
      expect(new TextEncoder().encode(JSON.stringify(payload)).length).toBeLessThanOrEqual(250);
    }
    expect(() => pageManifest(manifest, 100)).toThrow();
  });
  it('inserts collision counters before the last extension', () => {
    expect(collisionName('file.ext', 0)).toBe('file.ext'); expect(collisionName('file.ext', 1)).toBe('file (1).ext');
    expect(collisionName('archive.tar.gz', 2)).toBe('archive.tar (2).gz');
    expect(collisionName('.env', 1)).toBe('.env (1)'); expect(collisionName('dir/file', 1)).toBe('dir/file (1)');
    expect(() => collisionName('a', -1)).toThrow();
  });
});
