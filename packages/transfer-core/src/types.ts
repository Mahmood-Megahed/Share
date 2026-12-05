export interface SinkCapabilities {
  streamToDisk: boolean;
  commitReceipt: boolean;
  preserveDirectories: boolean;
  resume: boolean;
  durableCheckpoint: boolean;
}

export interface DirectoryEntry { kind: 'directory'; path: string; }
export interface FileEntry { kind: 'file'; fileIndex: number; path: string; size: string; mime: string; }
export type ManifestEntry = DirectoryEntry | FileEntry;
export interface Manifest { entries: readonly ManifestEntry[]; hash: string; totalBytes: bigint; fileCount: number; }

export interface ReadableSource {
  readonly id: string;
  readonly size: bigint;
  read(offset: bigint, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array>;
  close(): Promise<void>;
}

export interface CommitReceipt { path: string; size: bigint; sha256: string; }
export interface FileResumeRecord {
  fileIndex: number; status: 'partial' | 'committed'; offset: bigint; size: bigint;
  sha256: string | null; sinkId: string; attempt: number; mismatchRetries: number;
  receipt?: CommitReceipt;
}
export interface TransferRecord {
  transferId: string; peerIdentity: string; manifest: Manifest;
  files: FileResumeRecord[]; acceptedFileIndices?: number[]; updatedAt: number;
}
export interface ResumeJournal {
  load(transferId: string): Promise<TransferRecord | undefined>;
  save(record: TransferRecord): Promise<void>;
  remove(transferId: string): Promise<void>;
  /** Persistent adapters implement this so the bounded wrapper can enforce its global record cap. */
  list?(): Promise<readonly TransferRecord[]>;
}

export interface WritableSink {
  readonly id: string;
  /** Resolves after the write, or bounded staging when flush is implemented. */
  write(offset: bigint, bytes: Uint8Array, signal?: AbortSignal): Promise<void>;
  /** Completes every staged write before receiver credit or progress is acknowledged. */
  flush?(): Promise<void>;
  read?(offset: bigint, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array>;
  checkpoint?(): Promise<bigint>;
  truncate?(offset: bigint): Promise<void>;
  commit(expected: { size: bigint; sha256: string }, signal?: AbortSignal): Promise<CommitReceipt>;
  abort(options: { preserveCheckpoint: boolean }): Promise<void>;
}
export interface SinkOpenContext {
  transferId: string; attempt: number; startOffset: bigint; resume: FileResumeRecord | undefined;
}
export interface WritableDestination {
  readonly capabilities: Readonly<SinkCapabilities>;
  createDirectory(path: string, signal?: AbortSignal): Promise<void>;
  openFile(entry: FileEntry, context: SinkOpenContext, signal?: AbortSignal): Promise<WritableSink>;
  verifyCommitted?(record: FileResumeRecord, signal?: AbortSignal): Promise<boolean>;
}

export interface TransferChannel extends EventTarget {
  readonly readyState: 'connecting' | 'open' | 'closing' | 'closed';
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  send(data: ArrayBuffer): void;
  close(): void;
}
export interface TransferTransport {
  readonly control: TransferChannel;
  readonly data: TransferChannel;
  getMaxMessageSize(): number | undefined;
  close(): void;
}

export type TransferState = 'connected' | 'awaiting-manifest' | 'awaiting-consent' | 'accepted' | 'transferring' | 'verifying' | 'committing' | 'completing' | 'complete' | 'declined' | 'cancelled' | 'interrupted' | 'partial-failure' | 'failed';
export interface ProgressSnapshot {
  transferId: string; bytesTransferred: bigint; totalBytes: bigint; completedPercent: number;
  remainingPercent: number; speedBytesPerSec: number; etaSeconds: number | null;
  currentFileIndex: number; totalFiles: number; currentFileName: string; state: TransferState;
  verifiedFiles: number; acceptedFileIndices?: number[];
}
export interface TransferResult { transferId: string; manifestHash: string; receipts: readonly CommitReceipt[]; }
export type TransferEvent =
  | { type: 'incoming'; offer: IncomingTransfer }
  | { type: 'result'; result: TransferResult }
  | { type: 'state'; transferId: string; state: TransferState }
  | { type: 'progress'; snapshot: ProgressSnapshot }
  | { type: 'error'; error: Error; transferId?: string };
export interface IncomingTransfer {
  transferId: string; manifest: Manifest; peerIdentity: string; resume: boolean; signal: AbortSignal;
  acceptedFileIndices?: number[];
}
export interface IncomingConsent { acceptedFileIndices: number[]; }
export type IncomingConsentResult = boolean | IncomingConsent;
export interface TransferEngineOptions {
  transport: TransferTransport;
  destination?: WritableDestination;
  journal?: ResumeJournal;
  peerIdentity?: string;
  onIncoming?: (offer: IncomingTransfer) => IncomingConsentResult | Promise<IncomingConsentResult>;
  onProgress?: (snapshot: ProgressSnapshot) => void;
  onError?: (error: Error) => void;
  timeoutMs?: number;
  consentTimeoutMs?: number;
  commitTimeoutMs?: number;
  progressIntervalMs?: number;
  receiveWindowBytes?: number;
}
export interface SendOptions { transferId?: string; signal?: AbortSignal; resume?: boolean; }
