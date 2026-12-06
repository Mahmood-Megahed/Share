export class HttpPauseController {
  private controller = new AbortController();
  private revision = 0;
  private listeners = new Set<(paused: boolean) => void>();
  paused = false;
  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    if (paused) { this.revision++; this.controller.abort(); }
    else this.controller = new AbortController();
    for (const listener of this.listeners) listener(paused);
  }
  subscribe(listener: (paused: boolean) => void): () => void {
    this.listeners.add(listener); return () => this.listeners.delete(listener);
  }
  async wait(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (!this.paused) return;
    await new Promise<void>((resolve, reject) => {
      const finish = () => { off(); signal.removeEventListener('abort', abort); resolve(); };
      const abort = () => { off(); signal.removeEventListener('abort', abort); reject(signal.reason); };
      const off = this.subscribe((paused) => { if (!paused) finish(); });
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
  }
  async run<T>(signal: AbortSignal, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    for (;;) {
      await this.wait(signal);
      const revision = this.revision;
      const combined = AbortSignal.any([signal, this.controller.signal]);
      try { return await operation(combined); }
      catch (error) { signal.throwIfAborted(); if (revision === this.revision) throw error; }
    }
  }
}
