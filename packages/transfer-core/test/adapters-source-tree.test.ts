import { describe, expect, it } from 'vitest';
import { createSourceTree } from '../src/source-tree.js';
import { BlobSource, enumerateBrowserFiles } from '../src/adapters/browser.js';

function source() { return new BlobSource(new Blob(['hello']), 'test'); }
describe('source tree abstraction', () => {
  it('creates canonical file indices, inferred parents and explicit empty directories', async () => {
    const tree = createSourceTree([{ kind: 'file', path: 'folder/z', source: source() }, { kind: 'directory', path: 'empty' }, { kind: 'file', path: 'a', source: source() }]);
    expect(tree.manifest.entries).toEqual([{ kind: 'file', fileIndex: 0, path: 'a', size: '5', mime: '' }, { kind: 'directory', path: 'empty' }, { kind: 'directory', path: 'folder' }, { kind: 'file', fileIndex: 1, path: 'folder/z', size: '5', mime: '' }]);
    expect(await tree.sources[1]!.read(0n, 2)).toEqual(new Uint8Array([104, 101])); await tree.close();
  });
  it('rejects aliases, file-directory collisions and excessive entry counts', () => {
    expect(() => createSourceTree([{ kind: 'file', path: 'A', source: source() }, { kind: 'file', path: 'a', source: source() }])).toThrow();
    expect(() => createSourceTree([{ kind: 'file', path: 'a', source: source() }, { kind: 'file', path: 'a/b', source: source() }])).toThrow();
    expect(() => createSourceTree(Array.from({ length: 4097 }, (_, i) => ({ kind: 'directory' as const, path: `folder${i}` })))).toThrow();
  });
  it('bounds browser file metadata before allocating source wrappers', () => {
    let reads = 0;
    const oversized = Array.from({ length: 4097 }, (_, i) => ({ get size() { reads++; return 1; }, name: `file${i}`, type: '', slice() { return { async arrayBuffer() { return new ArrayBuffer(1); } }; } }));
    expect(() => enumerateBrowserFiles(oversized)).toThrow(); expect(reads).toBe(0);
  });
});
