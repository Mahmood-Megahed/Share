import type { SourceTree } from '@lantern/transfer-core';
import type { Device } from '@lantern/client-sdk';
export interface QueuedTransfer { id: string; peer: Device; name: string; }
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
  private running = false;
  private sequence = 0;
  constructor(private readonly execute: (tree: SourceTree, peer: Device) => Promise<void>, private readonly blocked: () => boolean, private readonly changed: (jobs: readonly QueuedTransfer[]) => void) {}
  get executing(): boolean { return this.running; }
  enqueue(tree: SourceTree, peers: readonly Device[]): void {
    const unique = [...new Map(peers.map((peer) => [peer.id, peer])).values()];
    if (!unique.length) { void tree.close(); return; }
    this.jobs.push(...unique.map((peer) => ({ id: String(++this.sequence), peer, name: tree.manifest.entries[0]?.path ?? '', tree: leaseSourceTree(tree) })));
    this.publish(); this.kick();
  }
  remove(id: string): void { const removed = this.jobs.filter((job) => job.id === id); this.jobs = this.jobs.filter((job) => job.id !== id); for (const job of removed) void job.tree.close(); this.publish(); }
  clear(): void { const jobs = this.jobs; this.jobs = []; for (const job of jobs) void job.tree.close(); this.publish(); }
  kick(): void { if (!this.running && !this.blocked() && this.jobs.length) void this.drain(); }
  private publish(): void { this.changed(this.jobs.map(({ id, peer, name }) => ({ id, peer, name }))); }
  private async drain(): Promise<void> {
    this.running = true;
    try {
      while (!this.blocked()) {
        const job = this.jobs.shift(); if (!job) break;
        this.publish();
        try { await this.execute(job.tree, job.peer); } catch { /* A failed peer does not strand later jobs. */ }
        finally { await job.tree.close(); }
      }
    } finally { this.running = false; }
  }
}
