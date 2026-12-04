import { mkdtemp, mkdir, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TransferEngine } from '../src/engine.js';
import { createSha256 } from '../src/hash.js';
import { createSourceTree } from '../src/source-tree.js';
import { NodeDestination, NodeFileSource, enumerateNodeSources } from '../src/adapters/node.js';
import { enumerateBrowserFiles } from '../src/adapters/browser.js';
import type { ProgressSnapshot, TransferChannel, TransferTransport } from '../src/types.js';

const MiB = 1024 * 1024;
const tempDirs: string[] = [];
afterEach(async () => { await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true }))); });
async function tempDir() { const d = await mkdtemp(join(tmpdir(), 'transfer-integration-')); tempDirs.push(d); return d; }

class MockChannel extends EventTarget implements TransferChannel {
  readyState: TransferChannel['readyState'] = 'open'; bufferedAmount = 0; bufferedAmountLowThreshold = 0;
  peer?: MockChannel; corruptNextFrame = false; maxQueued = 0; private queue: ArrayBuffer[] = [];
  send(data: ArrayBuffer) {
    if (this.readyState !== 'open' || !this.peer || this.peer.readyState !== 'open') throw new Error('closed mock RTC channel');
    if (data.byteLength > 300 * 1024 || this.peer.bufferedAmount + data.byteLength > 8 * MiB) throw new Error('mock channel bound exceeded');
    const copy = data.slice(0);
    if (this.corruptNextFrame && copy.byteLength > 48) { const bytes = new Uint8Array(copy); bytes[48] = bytes[48]! ^ 1; this.corruptNextFrame = false; }
    this.peer.queue.push(copy); this.peer.bufferedAmount += copy.byteLength;
    this.peer.maxQueued = Math.max(this.peer.maxQueued, this.peer.bufferedAmount);
    queueMicrotask(() => this.peer?.drain());
  }
  private drain() { const data = this.queue.shift(); if (!data || this.readyState !== 'open') return; this.bufferedAmount -= data.byteLength; this.dispatchEvent(Object.assign(new Event('message'), { data })); if (this.queue.length) queueMicrotask(() => this.drain()); }
  close() { if (this.readyState === 'closed') return; this.readyState = 'closed'; this.queue = []; this.bufferedAmount = 0; this.dispatchEvent(new Event('close')); }
}
function pair() {
  const ac = new MockChannel(), bc = new MockChannel(), ad = new MockChannel(), bd = new MockChannel();
  ac.peer = bc; bc.peer = ac; ad.peer = bd; bd.peer = ad;
  const make = (control: MockChannel, data: MockChannel): TransferTransport => ({ control, data, getMaxMessageSize: () => 300 * 1024, close() { control.close(); data.close(); } });
  return { a: make(ac, ad), b: make(bc, bd), data: ad, maxQueued: () => Math.max(ac.maxQueued, bc.maxQueued, ad.maxQueued, bd.maxQueued), disconnect() { ac.close(); bc.close(); ad.close(); bd.close(); } };
}
async function setup(parent: string) {
  const p = pair(), destination = await NodeDestination.create(parent, 'received');
  return { p, destination, sender: new TransferEngine({ transport: p.a }), receiver: new TransferEngine({ transport: p.b, destination, onIncoming: () => true, progressIntervalMs: 5 }) };
}
function track(engine: TransferEngine) { const snapshots: ProgressSnapshot[] = []; const off = engine.subscribe((e) => { if (e.type === 'progress') snapshots.push(e.snapshot); }); return { snapshots, off }; }
function expectCompleteProgress(snapshots: ProgressSnapshot[], transferId: string, totalBytes: bigint, totalFiles: number) {
  const snapshot = snapshots.at(-1);
  expect(snapshot).toMatchObject({ transferId, bytesTransferred: totalBytes, totalBytes, completedPercent: 100, remainingPercent: 0, totalFiles, verifiedFiles: totalFiles, state: 'complete' });
  for (const field of ['speedBytesPerSec', 'etaSeconds', 'currentFileIndex', 'currentFileName']) expect(snapshot).toHaveProperty(field);
}
async function eventually(f: () => Promise<boolean>) { const end = Date.now() + 5000; while (!(await f())) { if (Date.now() > end) throw new Error('cleanup timeout'); await new Promise((r) => setTimeout(r, 10)); } }
function wrapSink(destination: NodeDestination, m: { aborts?: number; commits?: number; outstanding?: number; maxOutstanding?: number; writes?: number }) {
  const original = destination.openFile.bind(destination);
  destination.openFile = async (entry, context, signal) => {
    const sink = await original(entry, context, signal);
    return { id: sink.id,
      async write(offset, bytes, writeSignal) { m.outstanding = (m.outstanding ?? 0) + bytes.byteLength; m.maxOutstanding = Math.max(m.maxOutstanding ?? 0, m.outstanding); try { await sink.write(offset, bytes, writeSignal); m.writes = (m.writes ?? 0) + 1; } finally { m.outstanding -= bytes.byteLength; } },
      ...(sink.read ? { read: sink.read.bind(sink) } : {}), ...(sink.checkpoint ? { checkpoint: sink.checkpoint.bind(sink) } : {}), ...(sink.truncate ? { truncate: sink.truncate.bind(sink) } : {}),
      async commit(expected, commitSignal) { m.commits = (m.commits ?? 0) + 1; return sink.commit(expected, commitSignal); },
      async abort(options) { m.aborts = (m.aborts ?? 0) + 1; return sink.abort(options); },
    };
  };
}
async function fillFile(path: string, size: number) {
  const h = createSha256(), fh = await open(path, 'w'), chunk = new Uint8Array(64 * 1024);
  try { for (let offset = 0; offset < size; offset += chunk.length) { const n = Math.min(chunk.length, size - offset); for (let i = 0; i < n; i++) chunk[i] = (offset + i) % 251; await fh.write(chunk, 0, n, offset); h.update(chunk.subarray(0, n)); } return h.digestHex(); }
  finally { h.destroy(); await fh.close(); }
}
async function digestFile(path: string) { const src = await NodeFileSource.open(path), h = createSha256(); try { for (let at = 0n; at < src.size;) { const b = await src.read(at, 64 * 1024); h.update(b); at += BigInt(b.length); } return h.digestHex(); } finally { h.destroy(); await src.close(); } }

describe('TransferEngine with real adapters and bounded mock RTC channels', () => {
  it('transfers a Node folder including nested, empty-directory and zero-byte entries; rejects unsafe paths', async () => {
    const parent = await tempDir(), input = join(parent, 'tree'); await mkdir(join(input, 'nested'), { recursive: true }); await mkdir(join(input, 'empty'), { recursive: true });
    await writeFile(join(input, 'nested', 'hello.txt'), 'hello'); await writeFile(join(input, 'zero'), new Uint8Array());
    const tree = await enumerateNodeSources([input]);
    expect(() => createSourceTree([{ kind: 'file', path: '../escape', source: { id: 'x', size: 0n, async read() { return new Uint8Array(); }, async close() {} } }])).toThrow();
    const { p, destination, sender, receiver } = await setup(parent), sp = track(sender), rp = track(receiver);
    try {
      const result = await sender.sendTree(tree);
      expect(result.receipts).toHaveLength(2);
      expect(await readFile(join(destination.rootPath, 'tree/nested/hello.txt'), 'utf8')).toBe('hello');
      expect((await readFile(join(destination.rootPath, 'tree/zero'))).length).toBe(0);
      expect((await readdir(join(destination.rootPath, 'tree'))).sort()).toEqual(['empty', 'nested', 'zero']);
      expectCompleteProgress(sp.snapshots, result.transferId, 5n, 2);
      expectCompleteProgress(rp.snapshots, result.transferId, 5n, 2);
      expect(p.maxQueued()).toBeLessThanOrEqual(8 * MiB);
    } finally { sp.off(); rp.off(); await Promise.all([sender.close(), receiver.close()]); }
  }, 20_000);

  it('transfers browser Blob sources through the engine into the Node sink and sanitizes browser paths', async () => {
    const parent = await tempDir(), file = (name: string, webkitRelativePath: string, body: string) => Object.assign(new Blob([body]), { name, webkitRelativePath });
    const tree = enumerateBrowserFiles([file('a.txt', 'docs/a.txt', 'A'), file('b.txt', 'docs/sub/b.txt', 'B')]);
    expect(() => enumerateBrowserFiles([file('bad', '../escape', 'x')])).toThrow();
    const { destination, sender, receiver } = await setup(parent);
    try { expect((await sender.sendTree(tree)).receipts).toHaveLength(2); expect(await readFile(join(destination.rootPath, 'docs/a.txt'), 'utf8')).toBe('A'); expect(await readFile(join(destination.rootPath, 'docs/sub/b.txt'), 'utf8')).toBe('B'); }
    finally { await Promise.all([sender.close(), receiver.close()]); }
  }, 20_000);

  it('retries a SHA-256 mismatch after one corrupt data frame without committing corrupt bytes', async () => {
    const parent = await tempDir(), input = join(parent, 'retry.bin'), bytes = Uint8Array.from({ length: 512 * 1024 }, (_, i) => i % 239); await writeFile(input, bytes);
    const tree = await enumerateNodeSources([input]), { p, destination, sender, receiver } = await setup(parent); p.data.corruptNextFrame = true;
    const m: { aborts?: number; commits?: number } = {}; wrapSink(destination, m);
    try { const result = await sender.sendTree(tree); expect(result.receipts).toHaveLength(1); expect(m.aborts).toBeGreaterThanOrEqual(1); expect(m.commits).toBe(1); expect(await readFile(join(destination.rootPath, 'retry.bin'))).toEqual(Buffer.from(bytes)); }
    finally { await Promise.all([sender.close(), receiver.close()]); }
  }, 30_000);

  it('settles both endpoints when channels disconnect before HELLO completes', async () => {
    const parent = await tempDir();
    const tree = createSourceTree([{ kind: 'file', path: 'early.bin', source: { id: 'early-source', size: 1n, async read() { return Uint8Array.of(1); }, async close() {} } }]);
    const { p, destination, sender, receiver } = await setup(parent);
    try {
      const send = sender.sendTree(tree), rejected = expect(send).rejects.toThrow();
      p.disconnect(); await rejected;
      await eventually(async () => (await readdir(destination.stagingPath)).length === 0);
      expect(await readdir(destination.rootPath)).toEqual([]);
    } finally { await Promise.all([sender.close(), receiver.close()]); }
  }, 10_000);

  it.each(['cancel', 'disconnect'] as const)('cleans partial Node staging after mid-transfer %s', async (mode) => {
    const parent = await tempDir(), input = join(parent, `${mode}.bin`); await writeFile(input, new Uint8Array(8 * MiB));
    const tree = await enumerateNodeSources([input]), source = tree.sources[0]!, read = source.read.bind(source); let entered!: () => void; const paused = new Promise<void>((r) => { entered = r; }); let once = false;
    source.read = async (offset, max, signal) => { if (!once && offset > 0n) { once = true; entered(); await new Promise<void>((r) => signal?.addEventListener('abort', () => r(), { once: true })); } return read(offset, max, signal); };
    const { p, destination, sender, receiver } = await setup(parent), abort = new AbortController();
    try {
      const send = sender.sendTree(tree, mode === 'cancel' ? { signal: abort.signal } : {}), rejected = expect(send).rejects.toThrow(); await paused;
      if (mode === 'cancel') abort.abort(); else p.disconnect(); await rejected;
      await eventually(async () => (await readdir(destination.stagingPath)).length === 0); expect(await readdir(destination.rootPath)).toEqual([]);
    } finally { p.disconnect(); await Promise.all([sender.close(), receiver.close()]); }
  }, 25_000);

  it('streams 32 MiB+ through Node source and sink with bounded reads, channel queues and outstanding writes', async () => {
    const parent = await tempDir(), path = join(parent, 'large.bin'), size = 32 * MiB + 19, expected = await fillFile(path, size);
    const tree = await enumerateNodeSources([path]), source = tree.sources[0]!, read = source.read.bind(source); let outstandingRead = 0, maxReadBytes = 0, maxReadSize = 0, reads = 0;
    source.read = async (offset, max, signal) => { outstandingRead += max; maxReadBytes = Math.max(maxReadBytes, outstandingRead); try { const b = await read(offset, max, signal); maxReadSize = Math.max(maxReadSize, b.length); reads++; return b; } finally { outstandingRead -= max; } };
    const { p, destination, sender, receiver } = await setup(parent), m: { outstanding?: number; maxOutstanding?: number; writes?: number } = {}; wrapSink(destination, m);
    try {
      const result = await sender.sendTree(tree); expect(result.receipts[0]?.size).toBe(BigInt(size)); expect(result.receipts[0]?.sha256).toBe(expected); expect(await digestFile(join(destination.rootPath, 'large.bin'))).toBe(expected);
      expect(reads).toBeGreaterThan(100); expect(maxReadSize).toBeLessThanOrEqual(256 * 1024); expect(maxReadBytes).toBeLessThanOrEqual(512 * 1024);
      expect(m.writes).toBeGreaterThan(100); expect(m.maxOutstanding).toBeLessThanOrEqual(1024 * 1024); expect(p.maxQueued()).toBeLessThanOrEqual(8 * MiB);
    } finally { await Promise.all([sender.close(), receiver.close()]); }
  }, 120_000);
});
