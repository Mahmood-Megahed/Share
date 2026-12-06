// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { createSourceTree } from '@lantern/transfer-core';
import type { Device } from '@lantern/client-sdk';
import { TransferQueue, deferSourceCleanup, type QueueOutcome } from '../src/transfer-queue';
import { ClientRuntime } from '../src/runtime';
const peers: Device[] = ['a', 'b', 'c'].map((id) => ({ id, name: id, os: 'Browser', type: 'phone' }));
const tick = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };
function source() { const close = vi.fn(async () => {}); const read = vi.fn(async () => new Uint8Array([1, 2, 3])); const tree = createSourceTree([{ kind: 'file', path: 'hello.txt', source: { id: 'test-source', size: 3n, read, close } }]); return { tree, close, read }; }
describe('FIFO shared source queue', () => {
  it('sends to multiple peers sequentially and closes shared handles only after the last job', async () => {
    const { tree, close } = source(); const pending: Array<() => void> = []; const order: string[] = [];
    const queue = new TransferQueue(async (tree, peer) => { order.push(peer.id); await tree.sources[0]?.read(0n, 3); await new Promise<void>((resolve) => pending.push(resolve)); await tree.close(); await tree.close(); }, () => false, () => {});
    queue.enqueue(tree, peers.slice(0, 2)); expect(order).toEqual(['a']); await tick(); pending.shift()?.(); await tick();
    expect(order).toEqual(['a', 'b']); expect(close).not.toHaveBeenCalled(); pending.shift()?.(); await tick(); expect(close).toHaveBeenCalledTimes(1);
  });
  it('queues a new batch while busy and starts it automatically after the active batch', async () => {
    const first = source(); const second = source(); const order: string[] = []; let finish: (() => void) | undefined;
    const queue = new TransferQueue(async (_tree, peer) => { order.push(peer.id); if (peer.id === 'a') await new Promise<void>((resolve) => { finish = resolve; }); }, () => false, () => {});
    queue.enqueue(first.tree, [peers[0]!]); queue.enqueue(second.tree, [peers[1]!]); expect(order).toEqual(['a']); finish?.(); await tick(); expect(order).toEqual(['a', 'b']); expect(first.close).toHaveBeenCalledTimes(1); expect(second.close).toHaveBeenCalledTimes(1);
  });
  it('removes and clears pending jobs without closing an active shared source', async () => {
    const first = source(); const second = source(); let jobs: readonly { id: string }[] = []; let finish: (() => void) | undefined;
    const queue = new TransferQueue(async () => new Promise<void>((resolve) => { finish = resolve; }), () => false, (value) => { jobs = value; });
    queue.enqueue(first.tree, peers.slice(0, 2)); queue.enqueue(second.tree, [peers[2]!]); queue.remove(jobs[0]!.id); await tick(); expect(first.close).not.toHaveBeenCalled(); queue.clear(); await tick(); expect(second.close).toHaveBeenCalledTimes(1); finish?.(); await tick(); expect(first.close).toHaveBeenCalledTimes(1); expect(jobs).toEqual([]);
  });
  it('holds preview URLs until the final queued owner releases the source', async () => {
    const { tree, close } = source(); const revoke = vi.fn(); let blocked = true;
    const queue = new TransferQueue(async () => {}, () => blocked, () => {}); queue.enqueue(tree, peers); deferSourceCleanup(tree.sources[0]!, revoke); queue.remove('1'); await tick(); expect(revoke).not.toHaveBeenCalled(); blocked = false; queue.kick(); await tick(); expect(revoke).toHaveBeenCalledTimes(1); expect(close).toHaveBeenCalledTimes(1);
  });
  it('continues after failure, deduplicates peers, and releases an empty batch', async () => {
    const first = source(); const empty = source(); const order: string[] = [];
    const queue = new TransferQueue(async (_tree, peer) => { order.push(peer.id); if (peer.id === 'a') throw new Error('offline'); }, () => false, () => {});
    queue.enqueue(first.tree, [peers[0]!, peers[0]!, peers[1]!]); queue.enqueue(empty.tree, []); await tick(); expect(order).toEqual(['a', 'b']); expect(first.close).toHaveBeenCalledTimes(1); expect(empty.close).toHaveBeenCalledTimes(1);
  });
  it('retains blocked jobs until a receiving transfer finishes and kick is called', async () => {
    let busy = true; const execute = vi.fn(async () => {}); const { tree, close } = source();
    const queue = new TransferQueue(execute, () => busy, () => {}); queue.enqueue(tree, peers.slice(0, 2)); await tick(); expect(execute).not.toHaveBeenCalled(); expect(close).not.toHaveBeenCalled(); busy = false; queue.kick(); await tick(); expect(execute).toHaveBeenCalledTimes(2); expect(close).toHaveBeenCalledTimes(1);
  });
  it('clearing all blocked jobs releases each source and its previews exactly once', async () => {
    const { tree, close } = source(); const revoke = vi.fn(); const queue = new TransferQueue(async () => {}, () => true, () => {});
    queue.enqueue(tree, peers); deferSourceCleanup(tree.sources[0]!, revoke); queue.clear(); queue.clear(); await tick(); expect(close).toHaveBeenCalledTimes(1); expect(revoke).toHaveBeenCalledTimes(1);
  });
  it('runtime serializes real send setup and waits for teardown before opening the next peer', async () => {
    const runtime = new ClientRuntime();
    type Connection = { engine: { sendTree(): Promise<void> }; close(): Promise<void> };
    const internal = runtime as unknown as { patch(value: object): void; connect(peer: Device): Promise<Connection>; peer: Connection };
    internal.patch({ status: 'online' });
    const events: string[] = []; const finish: Array<() => void> = [];
    vi.spyOn(internal, 'connect').mockImplementation(async (peer) => {
      events.push('connect:' + peer.id);
      const connection = { engine: { sendTree: () => new Promise<void>((resolve) => finish.push(resolve)) }, close: async () => { events.push('close:' + peer.id); } };
      internal.peer = connection; return connection;
    });
    const first = source(); const second = source();
    runtime.sendMany(first.tree, peers.slice(0, 2)); await tick(); expect(events).toEqual(['connect:a']);
    await runtime.send(second.tree, peers[2]!); expect(runtime.getSnapshot().queue).toHaveLength(2);
    finish.shift()?.(); await tick(); expect(events).toEqual(['connect:a', 'close:a', 'connect:b']); expect(first.close).not.toHaveBeenCalled();
    finish.shift()?.(); await tick(); expect(first.close).toHaveBeenCalledTimes(1); expect(events).toContain('connect:c'); finish.shift()?.(); await tick(); expect(second.close).toHaveBeenCalledTimes(1); runtime.stop();
  });
});

it.each(['pending', 'active', 'last'] as const)('isolates cancellation of the %s peer and settles every shared source exactly once', async (mode) => {
  const { tree, close } = source(); const order: string[] = []; const finish: Array<() => void> = []; let outcomes: readonly QueueOutcome[] = [];
  const queue = new TransferQueue(async (_tree, peer, signal) => {
    order.push(peer.id);
    await new Promise<void>((resolve) => { finish.push(resolve); signal.addEventListener('abort', () => resolve(), { once: true }); });
  }, () => false, () => {}, (value) => { outcomes = value; });
  queue.enqueue(tree, peers);
  if (mode === 'pending') queue.remove('2');
  if (mode === 'active') queue.remove('1'); else finish.shift()?.();
  await tick();
  if (mode === 'active') finish.shift();
  expect(order).toEqual(mode === 'pending' ? ['a', 'c'] : ['a', 'b']);
  expect(close).not.toHaveBeenCalled();
  finish.shift()?.(); await tick();
  if (mode !== 'pending') { if (mode === 'last') queue.remove('3'); else finish.shift()?.(); await tick(); }
  expect(order).toEqual(mode === 'pending' ? ['a', 'c'] : ['a', 'b', 'c']);
  expect(outcomes.filter((job) => job.status === 'cancelled').map((job) => job.peer.id)).toEqual([mode === 'pending' ? 'b' : mode === 'active' ? 'a' : 'c']);
  expect(outcomes.filter((job) => job.status === 'complete')).toHaveLength(2);
  expect(queue.executing).toBe(false); expect(close).toHaveBeenCalledTimes(1);
});
it('runtime reports a failed peer, completes later peers, and retries only the failed peer with retained sources', async () => {
  const runtime = new ClientRuntime();
  type Connection = { engine: { sendTree(): Promise<void> }; close(): Promise<void> };
  const internal = runtime as unknown as { patch(value: object): void; connect(peer: Device): Promise<Connection>; peer: Connection };
  internal.patch({ status: 'online', devices: peers });
  const order: string[] = []; let failed = false;
  vi.spyOn(internal, 'connect').mockImplementation(async (peer) => {
    order.push(peer.id);
    const connection = { engine: { sendTree: async () => { if (peer.id === 'b' && !failed) { failed = true; throw new Error('offline'); } } }, close: async () => {} };
    internal.peer = connection; return connection;
  });
  const { tree, close } = source(); runtime.sendMany(tree, peers); await tick();
  await vi.waitFor(() => expect(runtime.getSnapshot().queueOutcomes?.map((job) => job.status)).toEqual(['complete', 'failed', 'complete']));
  expect(order).toEqual(['a', 'b', 'c']); expect(close).not.toHaveBeenCalled();
  const result = runtime.getSnapshot().queueOutcomes?.find((job) => job.peer.id === 'b');
  expect(result?.status).toBe('failed'); expect(result?.retryId).toBeTruthy();
  await runtime.retry(result?.retryId ?? ''); await tick();
  await vi.waitFor(() => expect(runtime.getSnapshot().queueOutcomes?.at(-1)?.status).toBe('complete'));
  expect(order).toEqual(['a', 'b', 'c', 'b']); expect(runtime.getSnapshot().queueOutcomes?.at(-1)?.status).toBe('complete');
  expect(close).toHaveBeenCalledTimes(1); runtime.stop();
});
it('runtime aborts only the active queue peer and waits for teardown before continuing', async () => {
  const runtime = new ClientRuntime();
  type Connection = { engine: { sendTree(): Promise<void>; cancel(): Promise<void> }; close(): Promise<void> };
  const internal = runtime as unknown as { patch(value: object): void; connect(peer: Device): Promise<Connection>; peer: Connection };
  internal.patch({ status: 'online' });
  const events: string[] = []; let rejectActive: (error: Error) => void = () => {};
  vi.spyOn(internal, 'connect').mockImplementation(async (peer) => {
    events.push('start:' + peer.id);
    const connection = { engine: { sendTree: async () => { if (peer.id === 'a') await new Promise<void>((_resolve, reject) => { rejectActive = reject; }); }, cancel: async () => { events.push('cancel:' + peer.id); rejectActive(new Error('cancelled')); } }, close: async () => { events.push('close:' + peer.id); } };
    internal.peer = connection; return connection;
  });
  const { tree, close } = source(); runtime.sendMany(tree, peers); await tick(); runtime.removeQueued('1'); await tick();
  await vi.waitFor(() => expect(runtime.getSnapshot().queueOutcomes?.map((job) => job.status)).toEqual(['cancelled', 'complete', 'complete']));
  expect(events).toEqual(['start:a', 'cancel:a', 'close:a', 'start:b', 'close:b', 'start:c', 'close:c']);
  expect(runtime.getSnapshot().queueOutcomes?.map((job) => job.status)).toEqual(['cancelled', 'complete', 'complete']);
  expect(close).toHaveBeenCalledTimes(1); runtime.stop();
});

it('clearing queue outcomes releases retained failed-peer retry sources', async () => {
  const runtime = new ClientRuntime();
  const internal = runtime as unknown as { patch(value: object): void; connect(): Promise<never> };
  internal.patch({ status: 'online' }); vi.spyOn(internal, 'connect').mockRejectedValue(new Error('offline'));
  const { tree, close } = source(); runtime.sendMany(tree, peers.slice(0, 1));
  await vi.waitFor(() => expect(runtime.getSnapshot().queueOutcomes?.[0]?.status).toBe('failed'));
  expect(close).not.toHaveBeenCalled(); runtime.clearQueue();
  await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  expect(runtime.getSnapshot().queueOutcomes).toEqual([]); runtime.stop();
});
it('cancels an active peer during initial setup without connecting it or skipping the other peers', async () => {
  const runtime = new ClientRuntime();
  type Connection = { engine: { sendTree(): Promise<void> }; close(): Promise<void> };
  const internal = runtime as unknown as { patch(value: object): void; connect(peer: Device): Promise<Connection>; peer: Connection };
  internal.patch({ status: 'online' }); const order: string[] = [];
  vi.spyOn(internal, 'connect').mockImplementation(async (peer) => {
    order.push(peer.id); const connection = { engine: { sendTree: async () => {} }, close: async () => {} }; internal.peer = connection; return connection;
  });
  const { tree, close } = source(); runtime.sendMany(tree, peers); runtime.removeQueued('1');
  await vi.waitFor(() => expect(runtime.getSnapshot().queueOutcomes?.map((job) => job.status)).toEqual(['cancelled', 'complete', 'complete']));
  expect(order).toEqual(['b', 'c']); expect(close).toHaveBeenCalledTimes(1); runtime.stop();
});
