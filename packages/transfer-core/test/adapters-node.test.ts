import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256Hex } from '../src/hash.js';
import type { FileEntry, FileResumeRecord, SinkOpenContext } from '../src/types.js';

const roots: string[] = [];
async function fixture() { const root = await mkdtemp(join(tmpdir(), 'lantern-adapter-test-')); roots.push(root); return root; }
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
const bytes = new TextEncoder().encode('hello');
const entry: FileEntry = { kind: 'file', path: 'nested/hello.txt', fileIndex: 0, size: '5', mime: '' };
const context: SinkOpenContext = { transferId: 'transfer-1', attempt: 0, startOffset: 0n, resume: undefined };
async function node() { return import('../src/adapters/node.js'); }

describe('Node sources and trees', () => {
  it('enumerates nested and empty folders in canonical order with bounded reads', async () => {
    const root = await fixture(); const folder = join(root, 'tree'); await mkdir(join(folder, 'empty'), { recursive: true });
    await mkdir(join(folder, 'nested')); await writeFile(join(folder, 'nested', 'hello.txt'), bytes);
    const { enumerateNodeSources } = await node(); const tree = await enumerateNodeSources([folder]);
    expect(tree.manifest.entries.map((item) => item.path)).toEqual(['tree', 'tree/empty', 'tree/nested', 'tree/nested/hello.txt']);
    expect(tree.manifest.totalBytes).toBe(5n); expect(tree.sources).toHaveLength(1);
    expect(await tree.sources[0]!.read(1n, 2)).toEqual(new Uint8Array([101, 108]));
    expect(await tree.sources[0]!.read(5n, 2)).toHaveLength(0); await tree.close();
    await expect(tree.sources[0]!.read(0n, 1)).rejects.toThrow();
  });
  it('rejects changing files and invalid read bounds', async () => {
    const root = await fixture(); const file = join(root, 'file'); await writeFile(file, bytes);
    const { FileSource } = await node(); const source = await FileSource.open(file);
    await expect(source.read(-1n, 1)).rejects.toThrow(); await expect(source.read(0n, 1 << 29)).rejects.toThrow();
    await appendFile(file, '!'); await expect(source.read(0n, 2)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' }); await source.close();
  });
  it('bounds source requests to two outstanding operations', async () => {
    const root = await fixture(); await writeFile(join(root, 'file'), bytes); const { FileSource } = await node();
    const source = await FileSource.open(join(root, 'file')); const first = source.read(0n, 1); const second = source.read(1n, 1);
    await expect(source.read(2n, 1)).rejects.toMatchObject({ code: 'FLOW_CONTROL' }); await Promise.all([first, second]); await source.close();
  });
  it('rejects symlinks and normalized path collisions', async () => {
    const root = await fixture(); await writeFile(join(root, 'target'), bytes);
    const { enumerateNodeSources } = await node();
    try { await symlink(join(root, 'target'), join(root, 'link')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error; await symlink(root, join(root, 'link'), 'junction'); }
    await expect(enumerateNodeSources([join(root, 'link')])).rejects.toThrow();
    const a = join(root, 'a'); const b = join(root, 'b'); await mkdir(a); await mkdir(b);
    await writeFile(join(a, 'same'), bytes); await writeFile(join(b, 'same'), bytes);
    await expect(enumerateNodeSources([join(a, 'same'), join(b, 'same')])).rejects.toMatchObject({ code: 'INVALID_MANIFEST' });
  });
});

describe('Node destination', () => {
  it('preserves directories, verifies bytes and commits without overwriting', async () => {
    const root = await fixture(); const { NodeDestination } = await node(); const destination = await NodeDestination.create(root);
    await destination.createDirectory('empty'); const sink = await destination.openFile(entry, context);
    await sink.write(0n, bytes.subarray(0, 2)); await sink.write(2n, bytes.subarray(2));
    await expect(readFile(join(destination.rootPath, entry.path))).rejects.toThrow();
    const receipt = await sink.commit({ size: 5n, sha256: sha256Hex(bytes) });
    expect(await readFile(join(destination.rootPath, entry.path))).toEqual(Buffer.from(bytes));
    expect(await readdir(destination.rootPath)).toEqual(['empty', 'nested']);
    const record: FileResumeRecord = { fileIndex: 0, status: 'committed', offset: 5n, size: 5n, sha256: receipt.sha256, sinkId: sink.id, attempt: 0, mismatchRetries: 0, receipt };
    expect(await destination.verifyCommitted(record)).toBe(true);
    await expect(destination.openFile(entry, context)).rejects.toThrow();
    await sink.abort({ preserveCheckpoint: false }); expect(await readFile(join(destination.rootPath, entry.path))).toEqual(Buffer.from(bytes));
    await writeFile(join(destination.rootPath, entry.path), 'other'); expect(await destination.verifyCommitted(record)).toBe(false);
  });
  it('recovers only a persisted prefix, truncates suffix and rejects forged identities', async () => {
    const root = await fixture(); const { NodeDestination } = await node(); const destination = await NodeDestination.create(root);
    const sink = await destination.openFile(entry, context); await sink.write(0n, bytes.subarray(0, 2)); expect(await sink.checkpoint!()).toBe(2n);
    await sink.write(2n, bytes.subarray(2)); await sink.abort({ preserveCheckpoint: true });
    const record: FileResumeRecord = { fileIndex: 0, status: 'partial', offset: 2n, size: 5n, sha256: null, sinkId: sink.id, attempt: 0, mismatchRetries: 0 };
    const reopened = await NodeDestination.reopen(destination.rootPath, destination.stagingPath);
    await expect(reopened.openFile({ ...entry, path: 'other' }, { ...context, startOffset: 2n, resume: record })).rejects.toThrow();
    const recovered = await reopened.openFile(entry, { ...context, attempt: 1, startOffset: 2n, resume: record });
    expect(await recovered.read!(0n, 20)).toEqual(bytes.subarray(0, 2)); await recovered.truncate!(1n);
    await recovered.write(1n, bytes.subarray(1)); await recovered.commit({ size: 5n, sha256: sha256Hex(bytes) });
    expect(await readFile(join(reopened.rootPath, entry.path))).toEqual(Buffer.from(bytes));
  });
  it('rejects traversal and symlink parents without creating output outside its root', async () => {
    const root = await fixture(); const { NodeDestination } = await node(); const destination = await NodeDestination.create(root);
    for (const path of ['../escape', '/escape', 'C:/escape', 'a\\b', 'a/../escape', 'CON']) {
      await expect(destination.openFile({ ...entry, path }, context)).rejects.toThrow();
    }
    await symlink(root, join(destination.rootPath, 'outside'), 'junction');
    await expect(destination.openFile({ ...entry, path: 'outside/escape' }, context)).rejects.toThrow();
    await expect(readFile(join(root, 'escape'))).rejects.toThrow();
  });
  it('quiesces a concurrent commit before abort cleanup and leaves no final output', async () => {
    const root = await fixture(); const { NodeDestination } = await node(); const destination = await NodeDestination.create(root);
    const sink = await destination.openFile(entry, context); await sink.write(0n, bytes);
    const committing = sink.commit({ size: 5n, sha256: sha256Hex(bytes) });
    const outcome = committing.then(() => 'committed', () => 'cancelled');
    await sink.abort({ preserveCheckpoint: false }); expect(await outcome).toBe('cancelled');
    await expect(readFile(join(destination.rootPath, entry.path))).rejects.toThrow(); expect(await readdir(destination.stagingPath)).toEqual([]);
  });
  it('publishes zero-byte files and never overwrites a raced final path', async () => {
    const root = await fixture(); const { NodeDestination } = await node(); const destination = await NodeDestination.create(root);
    const empty = await destination.openFile({ ...entry, path: 'empty', size: '0' }, context);
    await empty.commit({ size: 0n, sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' });
    expect((await readFile(join(destination.rootPath, 'empty'))).byteLength).toBe(0);
    const sink = await destination.openFile(entry, context); await sink.write(0n, bytes); await writeFile(join(destination.rootPath, entry.path), 'owner data');
    await expect(sink.commit({ size: 5n, sha256: sha256Hex(bytes) })).rejects.toThrow(); await sink.abort({ preserveCheckpoint: false });
    expect(await readFile(join(destination.rootPath, entry.path), 'utf8')).toBe('owner data');
  });
  it('rejects overlapping/gapped writes, bounds queued data and deletes bad/uncommitted output', async () => {
    const root = await fixture(); const { NodeDestination } = await node(); const destination = await NodeDestination.create(root);
    const sink = await destination.openFile(entry, context); await expect(sink.write(1n, bytes)).rejects.toThrow();
    await sink.write(0n, bytes); await expect(sink.write(0n, bytes)).rejects.toThrow();
    await expect(sink.commit({ size: 5n, sha256: '0'.repeat(64) })).rejects.toMatchObject({ code: 'HASH_MISMATCH' });
    await sink.abort({ preserveCheckpoint: false }); await sink.abort({ preserveCheckpoint: false });
    expect(await readdir(destination.stagingPath)).toEqual([]); await expect(readFile(join(destination.rootPath, entry.path))).rejects.toThrow();
    const huge: FileEntry = { ...entry, size: '2097152' }; const bounded = await destination.openFile(huge, context);
    await expect(bounded.write(0n, new Uint8Array(262145))).rejects.toThrow(); await bounded.abort({ preserveCheckpoint: false });
  });
});
