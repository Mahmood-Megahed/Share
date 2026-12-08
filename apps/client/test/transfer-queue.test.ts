// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSourceTree } from '@lantern/transfer-core';
import type { Device } from '@lantern/client-sdk';
import { TransferQueue, deferSourceCleanup, type QueueOutcome } from '../src/transfer-queue';
import { ClientRuntime } from '../src/runtime';
const peers: Device[] = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, name: id, os: 'Browser', type: 'phone' }));
const tick = async () => { for (let i = 0; i < 100; i++) await Promise.resolve(); };
function source() { const close = vi.fn(async () => {}); const read = vi.fn(async () => new Uint8Array([1, 2, 3])); const tree = createSourceTree([{ kind: 'file', path: 'hello.txt', source: { id: 'test-source', size: 3n, read, close } }]); return { tree, close, read }; }
afterEach(() => vi.restoreAllMocks());
describe('concurrent shared source queue', () => {
  it('starts four peers immediately, bounds concurrency, and closes handles after the last peer', async () => {
    const { tree, close } = source(); const pending = new Map<string, () => void>(); const order: string[] = [];
    const queue = new TransferQueue(async (tree, peer) => { order.push(peer.id); await tree.sources[0]?.read(0n, 3); await new Promise<void>((resolve) => pending.set(peer.id, resolve)); await tree.close(); await tree.close(); }, () => false, () => {});
    queue.enqueue(tree, peers); expect(order).toEqual(['a', 'b', 'c', 'd']); await tick();
    pending.get('b')?.(); await tick(); expect(order).toEqual(['a', 'b', 'c', 'd', 'e']); expect(close).not.toHaveBeenCalled();
    for (const id of ['a', 'c', 'd', 'e']) pending.get(id)?.(); await tick(); expect(close).toHaveBeenCalledTimes(1); expect(queue.executing).toBe(false);
  });
  it('starts a new batch in a free slot without waiting for the earlier peer', async () => {
    const first = source(); const second = source(); const order: string[] = []; let finish: (() => void) | undefined;
    const queue = new TransferQueue(async (_tree, peer) => { order.push(peer.id); if (peer.id === 'a') await new Promise<void>((resolve) => { finish = resolve; }); }, () => false, () => {});
    queue.enqueue(first.tree, [peers[0]!]); queue.enqueue(second.tree, [peers[1]!]); expect(order).toEqual(['a', 'b']); await tick(); expect(second.close).toHaveBeenCalledTimes(1); expect(first.close).not.toHaveBeenCalled(); finish?.(); await tick(); expect(first.close).toHaveBeenCalledTimes(1);
  });
  it('removes pending jobs and cancels one active peer without releasing another peer or its preview', async () => {
    const { tree, close } = source(); const revoke = vi.fn(); const pending = new Map<string, () => void>(); let outcomes: readonly QueueOutcome[] = [];
    const queue = new TransferQueue(async (_tree, peer, signal) => new Promise<void>((resolve) => { pending.set(peer.id, resolve); signal.addEventListener('abort', () => resolve(), { once: true }); }), () => false, () => {}, (value) => { outcomes = value; });
    queue.enqueue(tree, peers); deferSourceCleanup(tree.sources[0]!, revoke); queue.remove('1'); queue.remove('5'); await tick(); expect(close).not.toHaveBeenCalled(); expect(revoke).not.toHaveBeenCalled();
    for (const id of ['b', 'c', 'd']) pending.get(id)?.(); await tick();
    expect(outcomes.filter((job) => job.status === 'cancelled').map((job) => job.peer.id).sort()).toEqual(['a', 'e']); expect(outcomes.filter((job) => job.status === 'complete')).toHaveLength(3); expect(close).toHaveBeenCalledTimes(1); expect(revoke).toHaveBeenCalledTimes(1);
  });
  it('holds blocked batches until kick and clears pending leases exactly once', async () => {
    const { tree, close } = source(); const revoke = vi.fn(); let blocked = true; const execute = vi.fn(async () => {});
    const queue = new TransferQueue(execute, () => blocked, () => {}); queue.enqueue(tree, peers); deferSourceCleanup(tree.sources[0]!, revoke); queue.remove('1'); await tick(); expect(execute).not.toHaveBeenCalled(); expect(close).not.toHaveBeenCalled(); blocked = false; queue.kick(); await tick(); expect(execute).toHaveBeenCalledTimes(4); expect(close).toHaveBeenCalledTimes(1); expect(revoke).toHaveBeenCalledTimes(1);
    const next = source(); blocked = true; queue.enqueue(next.tree, peers); queue.clear(); queue.clear(); await tick(); expect(next.close).toHaveBeenCalledTimes(1);
  });
  it('continues after failure, deduplicates peers, and releases an empty batch', async () => {
    const first = source(); const empty = source(); const order: string[] = [];
    const queue = new TransferQueue(async (_tree, peer) => { order.push(peer.id); if (peer.id === 'a') throw new Error('offline'); }, () => false, () => {});
    queue.enqueue(first.tree, [peers[0]!, peers[0]!, peers[1]!]); queue.enqueue(empty.tree, []); await tick(); expect(order).toEqual(['a', 'b']); expect(first.close).toHaveBeenCalledTimes(1); expect(empty.close).toHaveBeenCalledTimes(1);
  });
});

type Connection = { engine: { sendTree(): Promise<void>; cancel(): Promise<void> }; close(): Promise<void> };
type Internals = { patch(value: object): void; connect(peer: Device): Promise<Connection>; peer: Connection };
function connectFake(execute: (peer: Device) => Connection) {
  return vi.spyOn(ClientRuntime.prototype as unknown as Internals, 'connect').mockImplementation(async function (this: Internals, peer) { const connection = execute(peer); this.peer = connection; return connection; });
}
it('runtime opens each peer concurrently, cancels only that peer, and closes the last source once', async () => {
  const runtime = new ClientRuntime(); (runtime as unknown as Internals).patch({ status: 'online', devices: peers });
  const events: string[] = []; const finish = new Map<string, () => void>();
  connectFake((peer) => ({ engine: { sendTree: async () => { events.push('send:' + peer.id); await new Promise<void>((resolve) => finish.set(peer.id, resolve)); }, cancel: async () => { events.push('cancel:' + peer.id); finish.get(peer.id)?.(); } }, close: async () => { events.push('close:' + peer.id); } }));
  const { tree, close } = source(); runtime.sendMany(tree, peers.slice(0, 2)); await tick(); expect(events).toEqual(['send:a', 'send:b']); runtime.removeQueued('1'); await tick(); expect(events).toContain('close:a'); expect(events).not.toContain('close:b'); expect(close).not.toHaveBeenCalled(); finish.get('b')?.(); await tick();
  expect(runtime.getSnapshot().queueOutcomes?.map((job) => job.status)).toEqual(['cancelled', 'complete']); expect(close).toHaveBeenCalledTimes(1); runtime.stop();
});
it('runtime retains only failed peer sources, retries that peer and releases cleared retry leases', async () => {
  const runtime = new ClientRuntime(); (runtime as unknown as Internals).patch({ status: 'online', devices: peers });
  const order: string[] = []; let failed = false;
  connectFake((peer) => ({ engine: { sendTree: async () => { order.push(peer.id); if (peer.id === 'b' && !failed) { failed = true; throw new Error('offline'); } }, cancel: async () => {} }, close: async () => {} }));
  const { tree, close } = source(); runtime.sendMany(tree, peers.slice(0, 3));
  await vi.waitFor(() => expect(runtime.getSnapshot().queueOutcomes?.filter((job) => job.status !== 'active')).toHaveLength(3)); expect(order).toEqual(['a', 'b', 'c']); expect(close).not.toHaveBeenCalled();
  const result = runtime.getSnapshot().queueOutcomes?.find((job) => job.peer.id === 'b'); expect(result?.status).toBe('failed'); expect(result?.retryId).toBeTruthy();
  await runtime.retry(result?.retryId ?? ''); await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1)); expect(order).toEqual(['a', 'b', 'c', 'b']); runtime.stop();
});
it('clearing queue outcomes releases retained failed-peer retry sources', async () => {
  const runtime = new ClientRuntime(); (runtime as unknown as Internals).patch({ status: 'online' }); vi.spyOn(ClientRuntime.prototype as unknown as Internals, 'connect').mockRejectedValue(new Error('offline'));
  const { tree, close } = source(); runtime.sendMany(tree, peers.slice(0, 1)); await vi.waitFor(() => expect(runtime.getSnapshot().queueOutcomes?.[0]?.status).toBe('failed')); expect(close).not.toHaveBeenCalled(); runtime.clearQueue(); await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1)); expect(runtime.getSnapshot().queueOutcomes).toEqual([]); runtime.stop();
});
it('cancels a peer during initial setup without connecting it or skipping the other peers', async () => {
  const runtime = new ClientRuntime(); (runtime as unknown as Internals).patch({ status: 'online' }); const order: string[] = [];
  connectFake((peer) => ({ engine: { sendTree: async () => { order.push(peer.id); }, cancel: async () => {} }, close: async () => {} }));
  const { tree, close } = source(); runtime.sendMany(tree, peers.slice(0, 3)); runtime.removeQueued('1'); await vi.waitFor(() => expect(runtime.getSnapshot().queueOutcomes?.filter((job) => job.status !== 'active')).toHaveLength(3)); expect(order).toEqual(['b', 'c']); expect(close).toHaveBeenCalledTimes(1); runtime.stop();
});
