export class StallWatchdog {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private deadline: number;
  private bytes = 0;
  private stopped = false;
  private paused = false;
  constructor(private readonly stalled: () => void, private readonly windowMs = 12_000) {
    this.deadline = Date.now() + windowMs;
    this.schedule(windowMs);
  }
  progress(bytes: number): void {
    if (bytes > this.bytes) { this.bytes = bytes; this.deadline = Date.now() + this.windowMs; }
  }
  setPaused(paused: boolean): void {
    if (this.stopped || this.paused === paused) return;
    this.paused = paused; clearTimeout(this.timer); this.timer = undefined;
    if (!paused) { this.deadline = Date.now() + this.windowMs; this.schedule(this.windowMs); }
  }
  private schedule(delay: number): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.stopped) return;
      const remaining = this.deadline - Date.now();
      if (remaining > 0) this.schedule(remaining);
      else { this.stopped = true; this.stalled(); }
    }, delay);
  }
  dispose(): void { this.stopped = true; clearTimeout(this.timer); this.timer = undefined; }
}
