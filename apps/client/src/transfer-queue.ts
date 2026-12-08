import type { SourceTree } from '@lantern/transfer-core';
import type { Device } from '@lantern/client-sdk';
export interface QueuedTransfer { id: string; peer: Device; name: string; }
export interface QueueOutcome extends QueuedTransfer { status: 'active' | 'complete' | 'cancelled' | 'failed'; retryId?: string; }
export type QueueResult = Pick<QueueOutcome, 'status' | 'retryId'>;
interface Job extends QueuedTransfer { tree: SourceTree; }
const resources = new WeakMap<SourceTree['sources'][number], { refs: number; cleanup: Set<() => void> }>();
export function deferSourceCleanup(source: SourceTree['sources'][number], cleanup: () => void): void {
  const resource = resources.get(source);
  if (resource && resource.refs > 0) resource.cleanup.add(cleanup); else cleanup();
}
export function leaseSourceTree(tree: SourceTree): SourceTree {
  for (const source of new Set(tree.sources)) {
    const resource = resources.get(source) ?? { refs: 0, cleanup: new Set<() => void>() };
    resource.refs++; resources.set(source, resource);
  }
  let closed = false;
  return { manifest: tree.manifest, sources: tree.sources, async close() {
    if (closed) return; closed = true;
    await Promise.allSettled([...new Set(tree.sources)].map(async (source) => {
      const resource = resources.get(source);
      if (resource && --resource.refs === 0) {
        resources.delete(source);
        try { await source.close(); } finally { for (const cleanup of resource.cleanup) cleanup(); }
      }
    }));
  } };
}
export class TransferQueue {
  private jobs: Job[] = [];
  private readonly running = new Map<string, { job: Job; controller: AbortController }>();
  private outcomes: QueueOutcome[] = [];
  private sequence = 0;
  constructor(private readonly execute: (tree: SourceTree, peer: Device, signal: AbortSignal) => Promise<QueueResult | void>, private readonly blocked: () => boolean, private readonly changed: (jobs: readonly QueuedTransfer[]) => void, private readonly settled: (outcomes: readonly QueueOutcome[]) => void = () => {}) {}
  get executing(): boolean { return this.running.size > 0; }
  enqueue(tree: SourceTree, peers: readonly Device[]): void {
    const unique = [...new Map(peers.map((peer) => [peer.id, peer])).values()];
    if (!unique.length) { void tree.close(); return; }
    this.jobs.push(...unique.map((peer) => ({ id: String(++this.sequence), peer, name: tree.manifest.entries[0]?.path ?? '', tree: leaseSourceTree(tree) })));
    this.publish(); this.kick();
  }
  remove(id: string): void {
    const current = this.running.get(id);
    if (current) {
      this.record(current.job, { status: 'cancelled' });
      current.controller.abort(); return;
    }
    const removed = this.jobs.filter((job) => job.id === id);
    this.jobs = this.jobs.filter((job) => job.id !== id);
    for (const job of removed) { this.record(job, { status: 'cancelled' }); void job.tree.close(); }
    this.publish();
  }
  markRetried(retryId: string): void {
    this.outcomes = this.outcomes.map((outcome) => {
      if (outcome.retryId !== retryId) return outcome;
      const next = { ...outcome }; delete next.retryId; return next;
    });
    this.settled([...this.outcomes]);
  }
  clear(cancelActive = false): void {
    if (cancelActive) for (const current of this.running.values()) current.controller.abort();
    const jobs = this.jobs; this.jobs = [];
    for (const job of jobs) void job.tree.close();
    this.outcomes = this.outcomes.filter((outcome) => this.running.has(outcome.id));
    this.publish(); this.settled([...this.outcomes]);
  }
  kick(): void {
    while (this.running.size < 4 && !this.blocked()) {
      const index = this.jobs.findIndex((job) => ![...this.running.values()].some((current) => current.job.peer.id === job.peer.id));
      if (index < 0) break;
      const job = this.jobs.splice(index, 1)[0]!;
      const controller = new AbortController(); this.running.set(job.id, { job, controller });
      this.publish(); this.record(job, { status: 'active' });
      void this.run(job, controller);
    }
  }
  private publish(): void { this.changed(this.jobs.map(({ id, peer, name }) => ({ id, peer, name }))); }
  private record(job: Job, result: QueueResult): void {
    const { id, peer, name } = job;
    this.outcomes = [...this.outcomes.filter((outcome) => outcome.id !== id), { id, peer, name, ...result }].slice(-50);
    this.settled([...this.outcomes]);
  }
  private async run(job: Job, controller: AbortController): Promise<void> {
    let result: QueueResult = { status: 'failed' };
    try { result = await this.execute(job.tree, job.peer, controller.signal) ?? { status: 'complete' }; }
    catch { /* A failed peer does not strand other jobs. */ }
    finally {
      await job.tree.close();
      this.record(job, controller.signal.aborted ? { status: 'cancelled' } : result);
      this.running.delete(job.id);
      this.kick();
    }
  }
}
