export interface TransferExecution {
  path: 'kotlin-download' | 'kotlin-range-download' | 'kotlin-upload' | 'desktop-download' | 'desktop-local-reuse' | 'desktop-http-upload' | 'desktop-http-download' | 'desktop-disk-source' | 'kotlin-direct-pull' | 'webview-xhr-upload' | 'browser-download';
  streams?: number; bufferBytes?: number; bytesPerSecond?: number;
  networkReadMs?: number; networkWriteMs?: number; diskReadMs?: number; diskWriteMs?: number;
}
export interface NativeFileTiming { networkTransferMs: number; hashAndPublishMs: number; execution?: TransferExecution; }
export interface TransferTimingSummary extends NativeFileTiming {
  handshakeMs: number; fileCount: number; effectiveMBps: number;
  transport: 'Direct LAN HTTP'; status: 'complete' | 'failed'; executions?: TransferExecution[];
}

export class TransferTiming {
  private readonly started: number;
  private handshakeMs: number | undefined;
  private readonly files = new Map<number, NativeFileTiming>();
  constructor(private readonly now: () => number = () => performance.now(), private fileCount = 0) { this.started = now(); }
  handshakeComplete(fileCount: number): void {
    this.handshakeMs = Math.max(0, this.now() - this.started); this.fileCount = fileCount;
  }
  async measure<T>(fileIndex: number, stage: 'networkTransferMs' | 'hashAndPublishMs', operation: () => Promise<T>): Promise<T> {
    const started = this.now();
    try { return await operation(); }
    finally {
      const file = this.files.get(fileIndex) ?? { networkTransferMs: 0, hashAndPublishMs: 0 };
      file[stage] += Math.max(0, this.now() - started); this.files.set(fileIndex, file);
    }
  }
  execution(fileIndex: number, execution: TransferExecution): void {
    const file = this.files.get(fileIndex) ?? { networkTransferMs: 0, hashAndPublishMs: 0 };
    file.execution = execution; this.files.set(fileIndex, file);
  }
  native(fileIndex: number, timing: NativeFileTiming): void {
    if ([timing.networkTransferMs, timing.hashAndPublishMs].every((value) => Number.isFinite(value) && value >= 0)) {
      const execution = timing.execution ?? this.files.get(fileIndex)?.execution;
      this.files.set(fileIndex, { ...timing, ...(execution ? { execution } : {}) });
    }
  }
  finish(status: TransferTimingSummary['status'], bytes: bigint): TransferTimingSummary {
    const elapsed = Math.max(0, this.now() - this.started);
    // Stage durations sum worker time; four concurrent workers can overlap.
    const totals = [...this.files.values()].reduce((sum, file) => ({ networkTransferMs: sum.networkTransferMs + file.networkTransferMs, hashAndPublishMs: sum.hashAndPublishMs + file.hashAndPublishMs }), { networkTransferMs: 0, hashAndPublishMs: 0 });
    const executions = new Map<string, TransferExecution>();
    for (const { execution } of this.files.values()) {
      if (!execution) continue;
      const key = `${execution.path}:${execution.streams}:${execution.bufferBytes}:${execution.bytesPerSecond}`;
      const previous = executions.get(key);
      const merged = { ...execution };
      for (const stage of ['networkReadMs', 'networkWriteMs', 'diskReadMs', 'diskWriteMs'] as const) {
        const value = execution[stage];
        if (value !== undefined && Number.isFinite(value) && value >= 0) merged[stage] = (previous?.[stage] ?? 0) + value;
        else if (previous?.[stage] !== undefined) merged[stage] = previous[stage];
        else delete merged[stage];
      }
      executions.set(key, merged);
    }
    return { handshakeMs: this.handshakeMs ?? elapsed, ...totals, fileCount: this.fileCount, effectiveMBps: elapsed > 0 ? Math.max(0, Number(bytes)) / 1000 / elapsed : 0, transport: 'Direct LAN HTTP', status, ...(executions.size ? { executions: [...executions.values()] } : {}) };
  }
}
