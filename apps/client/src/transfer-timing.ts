export interface NativeFileTiming { networkTransferMs: number; hashAndPublishMs: number; }
export interface TransferTimingSummary extends NativeFileTiming {
  handshakeMs: number; fileCount: number; effectiveMBps: number;
  transport: 'Direct LAN HTTP'; status: 'complete' | 'failed';
}

export class TransferTiming {
  private readonly started: number;
  private handshakeMs: number | undefined;
  private readonly files = new Map<number, NativeFileTiming>();
  constructor(private readonly now: () => number = () => performance.now(), private fileCount = 0) { this.started = now(); }
  handshakeComplete(fileCount: number): void {
    this.handshakeMs = Math.max(0, this.now() - this.started); this.fileCount = fileCount;
  }
  async measure<T>(fileIndex: number, stage: keyof NativeFileTiming, operation: () => Promise<T>): Promise<T> {
    const started = this.now();
    try { return await operation(); }
    finally {
      const file = this.files.get(fileIndex) ?? { networkTransferMs: 0, hashAndPublishMs: 0 };
      file[stage] += Math.max(0, this.now() - started); this.files.set(fileIndex, file);
    }
  }
  native(fileIndex: number, timing: NativeFileTiming): void {
    if ([timing.networkTransferMs, timing.hashAndPublishMs].every((value) => Number.isFinite(value) && value >= 0)) this.files.set(fileIndex, { networkTransferMs: timing.networkTransferMs, hashAndPublishMs: timing.hashAndPublishMs });
  }
  finish(status: TransferTimingSummary['status'], bytes: bigint): TransferTimingSummary {
    const elapsed = Math.max(0, this.now() - this.started);
    // Stage durations sum worker time; four concurrent workers can overlap.
    const totals = [...this.files.values()].reduce((sum, file) => ({ networkTransferMs: sum.networkTransferMs + file.networkTransferMs, hashAndPublishMs: sum.hashAndPublishMs + file.hashAndPublishMs }), { networkTransferMs: 0, hashAndPublishMs: 0 });
    return { handshakeMs: this.handshakeMs ?? elapsed, ...totals, fileCount: this.fileCount, effectiveMBps: elapsed > 0 ? Math.max(0, Number(bytes)) / 1000 / elapsed : 0, transport: 'Direct LAN HTTP', status };
  }
}
