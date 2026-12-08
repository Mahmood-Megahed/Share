import { isTextManifest } from './text.js';
import { TransferError, asTransferError, throwIfAborted } from './errors.js';
import { decodeControl, encodeControl, type ControlName, type ControlPayloads } from './control.js';
import { decodeFrame, encodeFrame, FrameType, HEADER_BYTES, SENTINEL_FILE_INDEX, ZERO_TRANSFER_ID, type Frame, type FrameType as FrameCode } from './framing.js';
import { AdaptiveChunkSizer, maxFrameSize, sendWithBackpressure, waitForCapacity } from './flow-control.js';
import { createSha256 } from './hash.js';
import { validateManifest, pageManifest } from './manifest.js';
import { ProgressTracker } from './progress.js';
import type { SourceTree } from './source-tree.js';
import type {
  CommitReceipt, FileEntry, FileResumeRecord, IncomingConsentResult, IncomingTransfer, Manifest, ReadableSource,
  ResumeJournal, SendOptions, TransferEngineOptions, TransferEvent, TransferRecord, TransferResult, TransferState,
  TransferTransport, WritableSink,
} from './types.js';

const KiB = 1024;
const CONTROL_HIGH_WATER = 32 * KiB;
const CONTROL_LOW_WATER = 8 * KiB;
const DATA_HIGH_WATER = 2 * 1024 * KiB;
const DATA_LOW_WATER = 512 * KiB;
const DEFAULT_WINDOW = 256 * KiB;
const MIN_WINDOW = 64 * KiB;
const MAX_WINDOW = 2 * 1024 * KiB;
const ACK_BATCH_BYTES = 256 * KiB;
const ACK_BATCH_MS = 100;
const MAX_TOTAL_FRAME = 256 * KiB;
const MAX_HELLO_FRAME = 16 * KiB;
const DEFAULT_IO_TIMEOUT = 30_000;
const DEFAULT_CONSENT_TIMEOUT = 60_000;
const DEFAULT_COMMIT_TIMEOUT = 120_000;
const HELLO_TIMEOUT = 10_000;
const MANIFEST_TIMEOUT = 30_000;
const MAX_FILE_BYTES = 1n << 40n;
const TRANSFER_SCOPED_TYPES = new Set<FrameCode>([
  FrameType.HELLO, FrameType.TRANSFER_MANIFEST, FrameType.ACCEPT, FrameType.DECLINE,
  FrameType.TRANSFER_COMPLETE, FrameType.TRANSFER_COMPLETE_ACK, FrameType.CANCEL,
  FrameType.CANCEL_ACK, FrameType.RESUME_QUERY, FrameType.RESUME_STATE,
]);
const utf8 = new TextEncoder();

interface Negotiated {
  frameBytes: number;
  chunkBytes: number;
  controlBytes: number;
  windowBytes: number;
}
interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: Error): void;
  settled: boolean;
}
interface Waiter {
  types: ReadonlySet<FrameCode>;
  transferId: string;
  fileIndex: number | undefined;
  resolve(frame: Frame): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  signal: AbortSignal | undefined;
  onAbort?: () => void;
}
interface IncomingPages {
  transferId: string;
  pageCount: number;
  manifestHash: string;
  nextPage: number;
  entries: Manifest['entries'][number][];
  timer: ReturnType<typeof setTimeout>;
}
interface BaseTransfer {
  kind: 'send' | 'receive';
  id: string;
  manifest: Manifest;
  controller: AbortController;
  receipts: CommitReceipt[];
  records: Map<number, FileResumeRecord>;
  progress?: ProgressTracker;
  progressBytes: bigint;
  progressTotalBytes: bigint;
  progressTotalFiles: number;
  selectedFileIndices: Set<number>;
  verifiedFiles: number;
}
interface SendFileState {
  entry: FileEntry;
  source: ReadableSource;
  attempt: number;
  mismatchRetries: number;
  startOffset: bigint;
  offset: bigint;
  sequence: number;
  peerWrittenOffset: bigint;
  windowBytes: number;
  hash: ReturnType<typeof createSha256>;
  checkpointOffset: bigint;
  checkpointSave?: Promise<void>;
}
interface SenderTransfer extends BaseTransfer {
  kind: 'send';
  sources: ReadonlyMap<number, ReadableSource>;
  currentFile: SendFileState | undefined;
  peerStates?: Map<number, { status: 'partial' | 'committed'; offset: bigint; size: bigint; sha256: string | null }>;
  peerHello: ControlPayloads['HELLO'];
  wakeCredit: Set<Deferred<void>>;
}
interface ReceiveFileState {
  entry: FileEntry;
  attempt: number;
  mismatchRetries: number;
  startOffset: bigint;
  acceptedOffset: bigint;
  writtenOffset: bigint;
  durableOffset: bigint;
  nextSequence: number;
  queuedBytes: number;
  queue: Array<{ offset: bigint; bytes: Uint8Array }>;
  sink: WritableSink;
  hash: ReturnType<typeof createSha256>;
  changed: Deferred<void>;
  writerTask: Promise<void> | undefined;
  end?: { attempt: number; size: bigint; sha256: string };
  finalizing: boolean;
  lastFlowAckOffset: bigint;
  lastFlowAckAt: number;
  lastSinkFlushOffset: bigint;
  lastSinkFlushAt: number;
  checkpointOffset: bigint;
  checkpointAt: number;
}
interface ReceiverTransfer extends BaseTransfer {
  kind: 'receive';
  peerIdentity: string;
  negotiated: Negotiated;
  nextAttempts: Map<number, number>;
  currentFile: ReceiveFileState | undefined;
  preparedResume: { record: FileResumeRecord; sink: WritableSink; hash: ReturnType<typeof createSha256> } | undefined;
  resumeRequested: boolean;
  resumeSelection?: Set<number>;
  consentRequest?: Deferred<IncomingConsentResult>;
  directoriesCreated: boolean;
  journalRecord?: TransferRecord;
}

type ActiveTransfer = SenderTransfer | ReceiverTransfer;

function deferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (error: Error) => void;
  const result: Deferred<T> = {
    promise: new Promise<T>((resolve, reject) => { resolvePromise = resolve; rejectPromise = reject; }),
    resolve(value) { if (!result.settled) { result.settled = true; resolvePromise(value); } },
    reject(error) { if (!result.settled) { result.settled = true; rejectPromise(error); } },
    settled: false,
  };
  // Deferreds can fail before setup reaches the corresponding await.
  void result.promise.catch(() => undefined);
  return result;
}

function asBytes(data: unknown, maxBytes: number): Uint8Array | undefined {
  if (data instanceof ArrayBuffer) return data.byteLength <= maxBytes ? new Uint8Array(data) : undefined;
  if (data instanceof Uint8Array) return data.byteLength <= maxBytes ? data : undefined;
  return undefined;
}

function asBlob(data: unknown): Blob | undefined {
  return typeof Blob !== 'undefined' && data instanceof Blob ? data : undefined;
}

function abortError(signal?: AbortSignal): Error {
  return new TransferError('CANCELLED', 'Transfer cancelled', { cause: signal?.reason });
}

function checkedTimeout(value: number | undefined, fallback: number): number {
  const timeout = value ?? fallback;
  if (!Number.isSafeInteger(timeout) || timeout < 1) throw new RangeError('Timeout must be a positive safe integer');
  return timeout;
}

export function randomTransferId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  if (typeof crypto === 'undefined' || typeof crypto.getRandomValues !== 'function') throw new TransferError('UNSUPPORTED_TRANSPORT', 'Secure random UUID generation is unavailable');
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function withTimeout<T>(promise: Promise<T>, milliseconds: number, signal?: AbortSignal, code: 'IO_TIMEOUT' | 'OFFER_TIMEOUT' | 'SERVICE_TIMEOUT' = 'IO_TIMEOUT'): Promise<T> {
  // IO may have started before an abort is observed; retain rejection ownership.
  void promise.catch(() => undefined);
  throwIfAborted(signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TransferError(code, code === 'OFFER_TIMEOUT' ? 'Transfer offer expired' : 'Transfer operation timed out')), milliseconds);
    if (signal) {
      onAbort = () => reject(abortError(signal));
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  try { return await Promise.race([promise, deadline]); }
  finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}

async function waitForOpen(channels: TransferTransport, timeoutMs: number): Promise<void> {
  const open = (channel: TransferTransport['control']): Promise<void> => {
    if (channel.readyState === 'open') return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        channel.removeEventListener('open', onOpen);
        channel.removeEventListener('close', onClose);
        channel.removeEventListener('error', onError);
      };
      const done = (error?: Error) => { cleanup(); if (error) reject(error); else resolve(); };
      const onOpen = () => done();
      const onClose = () => done(new TransferError('LINK_INTERRUPTED', 'Data channel closed before opening'));
      const onError = () => done(new TransferError('LINK_INTERRUPTED', 'Data channel failed before opening'));
      const timer = setTimeout(() => done(new TransferError('IO_TIMEOUT', 'Timed out waiting for data channels')), timeoutMs);
      channel.addEventListener('open', onOpen, { once: true });
      channel.addEventListener('close', onClose, { once: true });
      channel.addEventListener('error', onError, { once: true });
      if (channel.readyState === 'open') done();
    });
  };
  await Promise.all([open(channels.control), open(channels.data)]);
}

function fileEntries(manifest: Manifest): FileEntry[] {
  return manifest.entries.filter((entry): entry is FileEntry => entry.kind === 'file');
}

function validateAcceptedFileIndices(manifest: Manifest, requested?: readonly number[], locked?: ReadonlySet<number>): number[] {
  const files = fileEntries(manifest);
  let selected: Set<number>;
  if (requested === undefined) selected = locked ? new Set(locked) : new Set(files.map((file) => file.fileIndex));
  else {
    if (!Array.isArray(requested) || requested.length === 0 || requested.length > files.length || new Set(requested).size !== requested.length) {
      throw new TransferError('INVALID_MANIFEST', 'Accepted file indices must be a nonempty unique subset of the manifest');
    }
    selected = new Set(requested);
    if ([...selected].some((index) => !Number.isSafeInteger(index) || !files.some((file) => file.fileIndex === index))) {
      throw new TransferError('INVALID_MANIFEST', 'Accepted file indices must be a subset of the manifest');
    }
  }
  if (locked && (selected.size !== locked.size || [...selected].some((index) => !locked.has(index)))) {
    throw new TransferError('INVALID_MANIFEST', 'Resume must retain the original accepted file selection');
  }
  return files.filter((file) => selected.has(file.fileIndex)).map((file) => file.fileIndex);
}

function selectedFileEntries(manifest: Manifest, selected: ReadonlySet<number>): FileEntry[] {
  return fileEntries(manifest).filter((entry) => selected.has(entry.fileIndex));
}

function selectedTotals(manifest: Manifest, selected: ReadonlySet<number>): { bytes: bigint; files: number } {
  const entries = selectedFileEntries(manifest, selected);
  return { bytes: entries.reduce((total, entry) => total + BigInt(entry.size), 0n), files: entries.length };
}

function validateReceipt(receipt: CommitReceipt, expected: { path: string; size: bigint; sha256: string }): void {
  if (!receipt || typeof receipt.path !== 'string' || receipt.path.length === 0 || utf8.encode(receipt.path).byteLength > 1024 || receipt.size !== expected.size || receipt.sha256 !== expected.sha256) {
    throw new TransferError('COMMIT_UNCERTAIN', 'Destination commit receipt does not match the verified file');
  }
}

export class TransferEngine {
  private readonly failingTransfers = new WeakSet<BaseTransfer>();
  private readonly transport: TransferTransport;
  private readonly options: TransferEngineOptions;
  private readonly ioTimeoutMs: number;
  private readonly consentTimeoutMs: number;
  private readonly commitTimeoutMs: number;
  private readonly localFrameBytes: number;
  private readonly localHello: ControlPayloads['HELLO'];
  private readonly listeners = new Set<(event: TransferEvent) => void>();
  private readonly waiters = new Set<Waiter>();
  private readonly controlListeners: Array<{ type: string; listener: EventListener }> = [];
  private readonly dataListeners: Array<{ type: string; listener: EventListener }> = [];
  private active: ActiveTransfer | undefined;
  private incomingPages: IncomingPages | undefined;
  private remoteHello: ControlPayloads['HELLO'] | undefined;
  private negotiated: Negotiated | undefined;
  private handshakeError?: Error;
  private readonly handshake: Promise<void>;
  private helloDeferred = deferred<void>();
  private stateValue: TransferState = 'connected';
  private nextSendControlSequence = 0;
  private nextReceiveControlSequence = 0;
  private controlSendTail: Promise<void> = Promise.resolve();
  private controlReceiveTail: Promise<void> = Promise.resolve();
  private pendingControlBytes = 0;
  private pendingReceiveControlBytes = 0;
  private pendingBlobBytes = 0;
  private closed = false;
  private fatalError?: Error;
  private linkFailureTask: Promise<void> | undefined;
  private readonly channelError = (event: Event) => {
    void this.handleLinkFailure(new TransferError('LINK_INTERRUPTED', `Data channel ${event.type}`)).catch((error: unknown) => {
      this.emit({ type: 'error', error: asTransferError(error) });
    });
  };

  constructor(options: TransferEngineOptions) {
    this.options = options;
    this.transport = options.transport;
    this.ioTimeoutMs = checkedTimeout(options.timeoutMs, DEFAULT_IO_TIMEOUT);
    this.consentTimeoutMs = checkedTimeout(options.consentTimeoutMs, DEFAULT_CONSENT_TIMEOUT);
    this.commitTimeoutMs = checkedTimeout(options.commitTimeoutMs, DEFAULT_COMMIT_TIMEOUT);
    try {
      this.localFrameBytes = maxFrameSize(options.transport.getMaxMessageSize());
    } catch (error) {
      this.localFrameBytes = HEADER_BYTES;
      this.handshakeError = new TransferError('UNSUPPORTED_TRANSPORT', 'SCTP cannot carry the minimum supported chunk', { cause: error });
    }
    if (this.localFrameBytes < HEADER_BYTES + KiB) this.handshakeError = new TransferError('UNSUPPORTED_TRANSPORT', 'SCTP message limit is below the 1 KiB chunk floor');
    this.localHello = {
      protocolVersion: 1,
      preferredChunkBytes: 65_536,
      maxChunkPayloadBytes: MAX_TOTAL_FRAME - HEADER_BYTES,
      maxFrameBytes: Math.min(this.localFrameBytes, MAX_TOTAL_FRAME),
      maxControlPayloadBytes: 16 * KiB,
      receiveWindowBytes: Math.min(MAX_WINDOW, Math.max(MIN_WINDOW, options.receiveWindowBytes ?? DEFAULT_WINDOW)),
      sink: options.destination?.capabilities ?? { streamToDisk: false, commitReceipt: false, preserveDirectories: false, resume: false, durableCheckpoint: false },
      hash: 'sha256',
    };
    this.attachListeners();
    this.handshake = this.initialize();
    void this.handshake.catch(() => undefined);
  }

  get state(): TransferState { return this.stateValue; }

  subscribe(listener: (event: TransferEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async acceptIncomingOffer(offerId: string, acceptedFileIndices?: number[]): Promise<void> {
    const tx = this.active;
    if (!tx || tx.kind !== 'receive' || tx.id !== offerId || this.stateValue !== 'awaiting-consent' || !tx.consentRequest || tx.consentRequest.settled) {
      throw new TransferError('UNEXPECTED_STATE', 'No matching incoming offer is awaiting consent');
    }
    if (acceptedFileIndices !== undefined) validateAcceptedFileIndices(tx.manifest, acceptedFileIndices, tx.resumeSelection);
    tx.consentRequest.resolve(acceptedFileIndices === undefined ? true : { acceptedFileIndices: [...acceptedFileIndices] });
  }

  async sendTree(tree: SourceTree, options: SendOptions = {}): Promise<TransferResult> {
    try { return await this.send(tree.manifest, new Map(tree.sources.map((source, index) => [index, source])), options); }
    finally { if (this.stateValue !== 'interrupted') await tree.close(); }
  }

  async send(manifestValue: Manifest, sources: ReadonlyMap<number, ReadableSource>, sendOptions: SendOptions = {}): Promise<TransferResult> {
    if (this.closed) throw new TransferError('LINK_INTERRUPTED', 'Transfer engine is closed');
    if (this.active) throw new TransferError('BUSY', 'Only one transfer may be active on a peer connection');
    throwIfAborted(sendOptions.signal);
    await this.ready();
    throwIfAborted(sendOptions.signal);
    const manifest = validateManifest(manifestValue.entries, manifestValue.hash);
    validateSources(manifest, sources);
    const id = sendOptions.transferId ?? randomTransferId();
    if (id.toLowerCase() === ZERO_TRANSFER_ID) throw new TransferError('UNEXPECTED_STATE', 'Transfer UUID must be nonzero');
    const controller = new AbortController();
    const record = await this.loadSenderRecord(id, manifest, sendOptions.resume === true);
    throwIfAborted(sendOptions.signal);
    if (this.closed || this.fatalError) throw this.fatalError ?? new TransferError('LINK_INTERRUPTED', 'Transfer engine is closed');
    if (this.active) throw new TransferError('BUSY', 'Only one transfer may be active on a peer connection');
    const initialSelection = validateAcceptedFileIndices(manifest);
    const tx: SenderTransfer = {
      kind: 'send', id, manifest, controller, receipts: [], records: new Map((record?.files ?? []).map((file) => [file.fileIndex, file])),
      progressBytes: 0n, progressTotalBytes: manifest.totalBytes, progressTotalFiles: manifest.fileCount,
      selectedFileIndices: new Set(initialSelection), verifiedFiles: 0, sources, peerHello: this.remoteHello!, currentFile: undefined, wakeCredit: new Set(),
    };
    this.active = tx;
    this.setState('awaiting-consent', id);
    const onAbort = () => { void this.cancel().catch((error: unknown) => this.emit({ type: 'error', error: asTransferError(error), transferId: id })); };
    sendOptions.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      if (this.options.journal && !sendOptions.resume) {
        await this.options.journal.save({ transferId: id, peerIdentity: this.options.peerIdentity ?? '', manifest, files: [], updatedAt: Date.now() });
      }
      if (sendOptions.resume) {
        if (!this.options.journal || !record) throw new TransferError('UNSUPPORTED_SINK', 'Sender resume requires a persisted local journal record');
        const answer = this.waitFrame([FrameType.RESUME_STATE], id, undefined, controller.signal, this.consentTimeoutMs);
        await this.sendControl(FrameType.RESUME_QUERY, id, SENTINEL_FILE_INDEX, 0n, 'RESUME_QUERY', { manifestHash: manifest.hash }, controller.signal);
        const resumeState = parseResumeState(await answer, manifest, this.getNegotiated().controlBytes);
        const savedSelection = validateAcceptedFileIndices(manifest, record?.acceptedFileIndices);
        if (record?.acceptedFileIndices && (savedSelection.length !== resumeState.acceptedFileIndices.length || savedSelection.some((index) => !resumeState.acceptedFileIndices.includes(index)))) throw new TransferError('LINK_INTERRUPTED', 'Resume selection does not match the sender checkpoint');
        this.applySelection(tx, resumeState.acceptedFileIndices);
        tx.peerStates = resumeState.files;
      } else {
        if (!manifest.entries.length) throw new TransferError('INVALID_MANIFEST', 'An empty selection cannot be transferred');
        const response = this.waitFrame([FrameType.ACCEPT, FrameType.DECLINE], id, undefined, controller.signal, this.consentTimeoutMs);
        const pages = pageManifest(manifest, this.getNegotiated().controlBytes);
        for (const page of pages) await this.sendControl(FrameType.TRANSFER_MANIFEST, id, SENTINEL_FILE_INDEX, 0n, 'TRANSFER_MANIFEST', page, controller.signal);
        const frame = await response;
        if (frame.type === FrameType.DECLINE) {
          const decline = decodeControl('DECLINE', frame.payload, this.getNegotiated().controlBytes);
          this.setState('declined', id);
          throw new TransferError(decline.reason === 'timeout' ? 'OFFER_TIMEOUT' : 'DECLINED', `Transfer declined: ${decline.reason}`);
        }
        const accepted = decodeControl('ACCEPT', frame.payload, this.getNegotiated().controlBytes);
        if (accepted.manifestHash !== manifest.hash || accepted.chunkPayloadBytes > this.getNegotiated().chunkBytes || accepted.controlPayloadBytes > this.getNegotiated().controlBytes || accepted.receiveWindowBytes < accepted.chunkPayloadBytes || accepted.receiveWindowBytes > this.localHello.receiveWindowBytes || (!accepted.sink.streamToDisk && !isTextManifest(manifest)) || !accepted.sink.commitReceipt || (manifest.entries.some((entry) => entry.kind === 'directory') && !accepted.sink.preserveDirectories)) {
          throw new TransferError('UNSUPPORTED_SINK', 'Receiver acceptance is inconsistent with negotiated capabilities');
        }
        const acceptedIndices = validateAcceptedFileIndices(manifest, accepted.acceptedFileIndices);
        this.applySelection(tx, acceptedIndices);
        this.negotiated = { ...this.getNegotiated(), chunkBytes: accepted.chunkPayloadBytes, controlBytes: accepted.controlPayloadBytes, windowBytes: accepted.receiveWindowBytes };
      }
      this.setState('accepted', id);
      this.setState('transferring', id);
      await this.transferFiles(tx, sendOptions.resume === true);
      this.setState('completing', id);
      const final = this.waitFrame([FrameType.TRANSFER_COMPLETE_ACK], id, undefined, controller.signal, this.ioTimeoutMs);
      await this.sendControl(FrameType.TRANSFER_COMPLETE, id, SENTINEL_FILE_INDEX, 0n, 'TRANSFER_COMPLETE', {
        manifestHash: manifest.hash, fileCount: tx.progressTotalFiles, totalBytes: tx.progressTotalBytes.toString(),
      }, controller.signal);
      const ackFrame = await final;
      const ack = decodeControl('TRANSFER_COMPLETE_ACK', ackFrame.payload, this.getNegotiated().controlBytes);
      assertCompletion(ack, manifest, tx.selectedFileIndices);
      const completed: TransferResult = { transferId: id, manifestHash: manifest.hash, receipts: Object.freeze([...tx.receipts]) };
      this.setState('complete', id);
      this.updateProgress(tx, undefined, true);
      this.emit({ type: 'result', result: completed });
      return completed;
    } catch (error) {
      const failure = this.fatalError ?? asTransferError(error, 'UNEXPECTED_STATE');
      if (failure.code !== 'DECLINED' && failure.code !== 'OFFER_TIMEOUT' && failure.code !== 'CANCELLED') await this.sendFailure(id, failure);
      if (this.stateValue !== 'declined' && this.stateValue !== 'cancelled') this.setState(failure.code === 'LINK_INTERRUPTED' || failure.code === 'IO_TIMEOUT' ? 'interrupted' : failure.code === 'CANCELLED' ? 'cancelled' : tx.receipts.length ? 'partial-failure' : 'failed', id);
      this.emit({ type: 'error', error: failure, transferId: id });
      throw failure;
    } finally {
      sendOptions.signal?.removeEventListener('abort', onAbort);
      tx.progress?.dispose();
      if (this.stateValue !== 'interrupted') await this.closeSources(sources);
      if (this.active === tx) this.active = undefined;
    }
  }

  async cancel(reason: 'user' | 'timeout' | 'shutdown' = 'user'): Promise<void> {
    const tx = this.active;
    if (!tx) return;
    tx.controller.abort(new TransferError('CANCELLED', 'Transfer cancelled'));
    if (this.transport.control.readyState === 'open') {
      const ack = this.waitFrame([FrameType.CANCEL_ACK], tx.id, undefined, undefined, Math.min(this.ioTimeoutMs, 5_000));
      try {
        await this.sendControl(FrameType.CANCEL, tx.id, SENTINEL_FILE_INDEX, 0n, 'CANCEL', { reason });
        tx.controller.abort(new TransferError('CANCELLED', 'Transfer cancelled'));
        await ack;
      } catch { tx.controller.abort(new TransferError('CANCELLED', 'Transfer cancelled')); }
    } else tx.controller.abort(new TransferError('CANCELLED', 'Transfer cancelled'));
    if (tx.kind === 'receive') await this.cleanupReceiver(tx, false);
    await this.options.journal?.remove(tx.id);
    this.setState('cancelled', tx.id);
    tx.progress?.dispose();
    if (this.active === tx) this.active = undefined;
  }

  async interrupt(): Promise<void> {
    await this.handleLinkFailure(new TransferError('LINK_INTERRUPTED', 'Transfer interrupted'));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    if (this.active) await this.cancel('shutdown');
    this.closed = true;
    for (const { type, listener } of this.controlListeners) this.transport.control.removeEventListener(type, listener);
    for (const { type, listener } of this.dataListeners) this.transport.data.removeEventListener(type, listener);
    this.transport.close();
    const error = new TransferError('LINK_INTERRUPTED', 'Transfer engine closed');
    for (const waiter of this.waiters) this.rejectWaiter(waiter, error);
    this.listeners.clear();
  }

  private attachListeners(): void {
    const controlMessage: EventListener = (event) => this.queueControlData((event as MessageEvent<unknown>).data);
    const dataMessage: EventListener = (event) => this.receiveData((event as MessageEvent<unknown>).data);
    for (const type of ['message']) {
      this.transport.control.addEventListener(type, controlMessage);
      this.controlListeners.push({ type, listener: controlMessage });
      this.transport.data.addEventListener(type, dataMessage);
      this.dataListeners.push({ type, listener: dataMessage });
    }
    for (const type of ['close', 'error']) {
      this.transport.control.addEventListener(type, this.channelError);
      this.controlListeners.push({ type, listener: this.channelError });
      this.transport.data.addEventListener(type, this.channelError);
      this.dataListeners.push({ type, listener: this.channelError });
    }
  }

  private async initialize(): Promise<void> {
    if (this.handshakeError) throw this.handshakeError;
    await waitForOpen(this.transport, HELLO_TIMEOUT);
    if (this.closed) throw new TransferError('LINK_INTERRUPTED', 'Transfer engine closed');
    await this.sendControl(FrameType.HELLO, ZERO_TRANSFER_ID, SENTINEL_FILE_INDEX, 0n, 'HELLO', this.localHello, undefined, true);
    await withTimeout(this.helloDeferred.promise, HELLO_TIMEOUT);
    if (this.stateValue === 'connected') this.setState('awaiting-manifest');
  }

  private async ready(): Promise<void> {
    try { await this.handshake; }
    catch (error) { throw asTransferError(error, 'UNSUPPORTED_TRANSPORT'); }
    if (this.fatalError) throw this.fatalError;
    if (!this.remoteHello || !this.negotiated) throw new TransferError('UNSUPPORTED_TRANSPORT', 'HELLO negotiation did not complete');
  }

  private queueControlData(data: unknown): void {
    const rawSize = data instanceof ArrayBuffer || data instanceof Uint8Array ? data.byteLength : asBlob(data)?.size ?? 0;
    if (rawSize <= 0 || rawSize > this.localFrameBytes || this.pendingReceiveControlBytes + rawSize > CONTROL_HIGH_WATER) {
      void this.handleLinkFailure(new TransferError('INVALID_FRAME', 'Control receive queue exceeded its bound'));
      return;
    }
    this.pendingReceiveControlBytes += rawSize;
    this.controlReceiveTail = this.controlReceiveTail.then(async () => {
      try { await this.processControlData(data); }
      finally { this.pendingReceiveControlBytes -= rawSize; }
    }).catch((error: unknown) => this.handleLinkFailure(asTransferError(error, 'INVALID_FRAME')));
  }

  private async processControlData(data: unknown): Promise<void> {
    let bytes = asBytes(data, this.localFrameBytes);
    const blob = bytes ? undefined : asBlob(data);
    if (!bytes && blob) {
      if (blob.size > this.localFrameBytes || this.pendingBlobBytes + blob.size > this.localFrameBytes + this.getNegotiated().windowBytes) throw new TransferError('INVALID_FRAME', 'Blob frame queue exceeded its bound');
      this.pendingBlobBytes += blob.size;
      try { bytes = new Uint8Array(await blob.arrayBuffer()); }
      finally { this.pendingBlobBytes -= blob.size; }
    }
    if (!bytes) throw new TransferError('INVALID_FRAME', 'Expected one bounded binary control frame');
    const frame = decodeFrame(bytes, 'control', this.negotiated?.frameBytes ?? Math.min(this.localFrameBytes, MAX_HELLO_FRAME));
    assertControlScope(frame);
    if (frame.sequence !== this.nextReceiveControlSequence || this.nextReceiveControlSequence >= 0xffffffff) throw new TransferError('INVALID_FRAME', 'Control sequence is out of order or exhausted');
    this.nextReceiveControlSequence++;
    if (!this.remoteHello) {
      if (frame.type !== FrameType.HELLO || frame.transferId !== ZERO_TRANSFER_ID || frame.offset !== 0n || frame.fileIndex !== SENTINEL_FILE_INDEX) throw new TransferError('UNEXPECTED_STATE', 'HELLO is required before transfer control');
      this.acceptHello(frame);
      return;
    }
    if (frame.type === FrameType.HELLO) throw new TransferError('UNEXPECTED_STATE', 'Duplicate HELLO');
    if (frame.type === FrameType.FAIL) {
      const payload = decodeControl('FAIL', frame.payload, this.getNegotiated().controlBytes);
      throw new TransferError(payload.code, payload.message, { recoverable: payload.recoverable });
    }
    if (frame.type === FrameType.CANCEL) { await this.handleRemoteCancel(frame); return; }
    if (frame.type === FrameType.FLOW_ACK) { this.handleFlowAck(frame); return; }
    if (frame.type === FrameType.CHECKPOINT) { await this.handleCheckpoint(frame); return; }
    if (this.dispatchWaiter(frame)) return;
    if (frame.type === FrameType.TRANSFER_MANIFEST) { this.handleManifestPage(frame); return; }
    if (frame.type === FrameType.RESUME_QUERY) { void this.handleResumeQuery(frame).catch((error) => this.failActive(asTransferError(error), true)); return; }
    if (this.active?.kind === 'receive') {
      if (frame.transferId !== this.active.id) throw new TransferError('UNEXPECTED_STATE', 'Control transfer UUID does not match the active offer');
      if (frame.type === FrameType.FILE_START) { void this.startReceiveFile(frame).catch((error) => this.failActive(asTransferError(error, 'WRITE_FAILED'), true)); return; }
      if (frame.type === FrameType.FILE_END) { this.receiveFileEnd(frame); return; }
      if (frame.type === FrameType.TRANSFER_COMPLETE) { void this.receiveComplete(frame).catch((error) => this.failActive(asTransferError(error), true)); return; }
    }
    throw new TransferError('UNEXPECTED_STATE', 'Control message is not valid in the current transfer state');
  }

  private acceptHello(frame: Frame): void {
    const hello = decodeControl('HELLO', frame.payload, 1024);
    if (frame.offset !== 0n || frame.sequence !== 0 || frame.fileIndex !== SENTINEL_FILE_INDEX) throw new TransferError('INVALID_FRAME', 'HELLO has invalid header scope');
    this.remoteHello = hello;
    const fullFrame = Math.min(this.localFrameBytes, hello.maxFrameBytes, MAX_TOTAL_FRAME);
    if (fullFrame < HEADER_BYTES + KiB) throw new TransferError('UNSUPPORTED_TRANSPORT', 'Negotiated message size is below the 1 KiB chunk floor');
    const receiveWindow = Math.min(this.localHello.receiveWindowBytes, hello.receiveWindowBytes);
    const payload = Math.min(MAX_TOTAL_FRAME - HEADER_BYTES, this.localHello.maxChunkPayloadBytes, hello.maxChunkPayloadBytes, fullFrame - HEADER_BYTES, receiveWindow);
    const control = Math.min(16 * KiB, this.localHello.maxControlPayloadBytes, hello.maxControlPayloadBytes, fullFrame - HEADER_BYTES);
    if (payload < KiB || control < 64) throw new TransferError('UNSUPPORTED_TRANSPORT', 'Negotiated control or chunk payload is too small');
    this.negotiated = { frameBytes: fullFrame, chunkBytes: payload, controlBytes: control, windowBytes: receiveWindow };
    this.helloDeferred.resolve();
  }

  private async sendControl<K extends ControlName>(type: FrameCode, transferId: string, fileIndex: number, offset: bigint, name: K, payload: ControlPayloads[K], signal?: AbortSignal, hello = false): Promise<void> {
    if (this.closed && type !== FrameType.CANCEL_ACK) throw new TransferError('LINK_INTERRUPTED', 'Transfer engine is closed');
    const payloadBytes = encodeControl(name, payload, hello ? 1024 : this.negotiated?.controlBytes ?? Math.min(16 * KiB, this.localFrameBytes - HEADER_BYTES));
    const queuedBytes = payloadBytes.byteLength + HEADER_BYTES;
    if (this.pendingControlBytes + queuedBytes > CONTROL_HIGH_WATER) throw new TransferError('FLOW_CONTROL', 'Control send queue exceeded its bound');
    this.pendingControlBytes += queuedBytes;
    const operation = this.controlSendTail.catch(() => undefined).then(async () => {
      throwIfAborted(signal);
      if (this.nextSendControlSequence >= 0xffffffff) throw new TransferError('UNSUPPORTED_TRANSPORT', 'Control sequence exhausted; renegotiate the connection');
      const frame = encodeFrame({ type, transferId, fileIndex, offset, sequence: this.nextSendControlSequence, payload: payloadBytes }, hello ? Math.min(this.localFrameBytes, MAX_HELLO_FRAME) : this.negotiated?.frameBytes ?? this.localFrameBytes);
      await sendWithBackpressure(this.transport.control, frame, { ...(signal ? { signal } : {}), timeoutMs: this.ioTimeoutMs, highWaterMark: CONTROL_HIGH_WATER, lowWaterMark: CONTROL_LOW_WATER });
      this.nextSendControlSequence++;
    }).finally(() => { this.pendingControlBytes -= queuedBytes; });
    this.controlSendTail = operation;
    await operation;
  }

  private waitFrame(types: FrameCode[], transferId: string, fileIndex: number | undefined, signal: AbortSignal | undefined, timeoutMs: number): Promise<Frame> {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    return new Promise<Frame>((resolve, reject) => {
      const waiter: Waiter = {
        types: new Set(types), transferId, fileIndex, resolve, reject,
        timer: setTimeout(() => this.rejectWaiter(waiter, new TransferError('IO_TIMEOUT', 'Timed out waiting for peer control')), timeoutMs),
        signal,
      };
      if (signal) {
        waiter.onAbort = () => this.rejectWaiter(waiter, abortError(signal));
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.waiters.add(waiter);
    });
  }

  private dispatchWaiter(frame: Frame): boolean {
    for (const waiter of this.waiters) {
      if (waiter.transferId !== frame.transferId || !waiter.types.has(frame.type) || (waiter.fileIndex !== undefined && waiter.fileIndex !== frame.fileIndex)) continue;
      this.waiters.delete(waiter);
      clearTimeout(waiter.timer);
      if (waiter.onAbort) waiter.signal?.removeEventListener('abort', waiter.onAbort);
      waiter.resolve(frame);
      return true;
    }
    return false;
  }

  private rejectWaiter(waiter: Waiter, error: Error): void {
    if (!this.waiters.delete(waiter)) return;
    clearTimeout(waiter.timer);
    if (waiter.onAbort) waiter.signal?.removeEventListener('abort', waiter.onAbort);
    waiter.reject(error);
  }

  private handleManifestPage(frame: Frame): void {
    if (frame.transferId === ZERO_TRANSFER_ID || frame.fileIndex !== SENTINEL_FILE_INDEX || frame.offset !== 0n) throw new TransferError('INVALID_FRAME', 'Manifest frame has invalid scope');
    if (this.active) {
      void this.sendControl(FrameType.DECLINE, frame.transferId, SENTINEL_FILE_INDEX, 0n, 'DECLINE', { reason: 'busy' }).catch(() => undefined);
      return;
    }
    const page = decodeControl('TRANSFER_MANIFEST', frame.payload, this.getNegotiated().controlBytes);
    if (!this.incomingPages) {
      if (page.page !== 0) throw new TransferError('INVALID_MANIFEST', 'Manifest must begin with page zero');
      const incoming: IncomingPages = {
        transferId: frame.transferId, pageCount: page.pageCount, manifestHash: page.manifestHash, nextPage: 0, entries: [],
        timer: setTimeout(() => {
          if (this.incomingPages === incoming) {
            this.incomingPages = undefined;
            void this.sendControl(FrameType.DECLINE, incoming.transferId, SENTINEL_FILE_INDEX, 0n, 'DECLINE', { reason: 'timeout' }).catch(() => undefined);
            this.setState('declined', incoming.transferId);
          }
        }, MANIFEST_TIMEOUT),
      };
      this.incomingPages = incoming;
    }
    const incoming = this.incomingPages;
    if (!incoming || incoming.transferId !== frame.transferId || page.page !== incoming.nextPage || page.pageCount !== incoming.pageCount || page.manifestHash !== incoming.manifestHash) throw new TransferError('INVALID_MANIFEST', 'Manifest page order or identity is invalid');
    if (incoming.entries.length + page.entries.length > 4096) throw new TransferError('INVALID_MANIFEST', 'Manifest entry count exceeds limit');
    incoming.entries.push(...page.entries);
    incoming.nextPage++;
    if (incoming.nextPage !== incoming.pageCount) return;
    clearTimeout(incoming.timer);
    this.incomingPages = undefined;
    const manifest = validateManifest(incoming.entries, incoming.manifestHash);
    if (!manifest.entries.length) {
      void this.sendControl(FrameType.DECLINE, incoming.transferId, SENTINEL_FILE_INDEX, 0n, 'DECLINE', { reason: 'invalid-manifest' }).catch(() => undefined);
      this.setState('declined', incoming.transferId);
      return;
    }
    const initialSelection = validateAcceptedFileIndices(manifest);
    const context: ReceiverTransfer = {
      kind: 'receive', id: incoming.transferId, manifest, controller: new AbortController(), receipts: [], records: new Map(),
      progressBytes: 0n, progressTotalBytes: manifest.totalBytes, progressTotalFiles: manifest.fileCount,
      selectedFileIndices: new Set(initialSelection), verifiedFiles: 0, peerIdentity: this.options.peerIdentity ?? '', negotiated: this.getNegotiated(),
      nextAttempts: new Map(), resumeRequested: false, directoriesCreated: false, currentFile: undefined, preparedResume: undefined,
    };
    this.attachProgress(context);
    this.active = context;
    this.setState('awaiting-consent', context.id);
    void this.acceptIncoming(context, false);
  }

  private async acceptIncoming(tx: ReceiverTransfer, resume: boolean): Promise<void> {
    const destination = this.options.destination;
    if (!destination || (!destination.capabilities.streamToDisk && !isTextManifest(tx.manifest)) || !destination.capabilities.commitReceipt || (tx.manifest.entries.some((entry) => entry.kind === 'directory') && !destination.capabilities.preserveDirectories)) {
      await this.decline(tx, 'unsupported');
      return;
    }
    const request = deferred<IncomingConsentResult>();
    tx.consentRequest = request;
    const offer: IncomingTransfer = {
      transferId: tx.id, manifest: tx.manifest, peerIdentity: tx.peerIdentity, resume, signal: tx.controller.signal,
      ...(tx.resumeSelection ? { acceptedFileIndices: [...tx.resumeSelection] } : {}),
    };
    this.emit({ type: 'incoming', offer });
    let consent: IncomingConsentResult;
    try {
      const response = this.options.onIncoming ? Promise.resolve(this.options.onIncoming(offer)) : request.promise;
      consent = await withTimeout(response, this.consentTimeoutMs, tx.controller.signal, 'OFFER_TIMEOUT');
    } catch (error) {
      if (tx.controller.signal.aborted) return;
      await this.decline(tx, error instanceof TransferError && error.code === 'OFFER_TIMEOUT' ? 'timeout' : 'user');
      return;
    } finally {
      if (tx.consentRequest === request) delete tx.consentRequest;
    }
    if (consent === false || tx.controller.signal.aborted) {
      await this.decline(tx, 'user');
      return;
    }
    let acceptedIndices: number[];
    try {
      const requested = consent === true ? undefined : consent && typeof consent === 'object' && Array.isArray(consent.acceptedFileIndices) ? consent.acceptedFileIndices : null;
      if (requested === null) throw new TransferError('INVALID_MANIFEST', 'Consent did not include a valid file selection');
      acceptedIndices = validateAcceptedFileIndices(tx.manifest, requested, tx.resumeSelection);
    } catch {
      await this.decline(tx, 'user');
      return;
    }
    this.applySelection(tx, acceptedIndices);
    try {
      if (!resume) {
        const requiredDirectories = new Set<string>();
        for (const entry of selectedFileEntries(tx.manifest, tx.selectedFileIndices)) {
          let separator = entry.path.lastIndexOf('/');
          while (separator > 0) {
            requiredDirectories.add(entry.path.slice(0, separator));
            separator = entry.path.lastIndexOf('/', separator - 1);
          }
        }
        const acceptedAllFiles = tx.selectedFileIndices.size === tx.manifest.fileCount;
        for (const entry of tx.manifest.entries) {
          if (entry.kind === 'directory' && (acceptedAllFiles || requiredDirectories.has(entry.path))) await withTimeout(destination.createDirectory(entry.path, tx.controller.signal), this.ioTimeoutMs, tx.controller.signal);
        }
        tx.directoriesCreated = true;
        if (this.options.journal) {
          tx.journalRecord = { transferId: tx.id, peerIdentity: tx.peerIdentity, manifest: tx.manifest, files: [], acceptedFileIndices: [...acceptedIndices], updatedAt: Date.now() };
          await this.options.journal.save(tx.journalRecord);
        }
      }
      const caps = destination.capabilities;
      const acceptPayload: ControlPayloads['ACCEPT'] = {
        manifestHash: tx.manifest.hash,
        chunkPayloadBytes: tx.negotiated.chunkBytes,
        controlPayloadBytes: tx.negotiated.controlBytes,
        receiveWindowBytes: tx.negotiated.windowBytes,
        sink: {
          streamToDisk: caps.streamToDisk,
          commitReceipt: caps.commitReceipt,
          preserveDirectories: caps.preserveDirectories,
          resume: Boolean(this.options.journal && caps.resume && caps.durableCheckpoint),
          durableCheckpoint: Boolean(this.options.journal && caps.durableCheckpoint),
        },
        ...(acceptedIndices.length === tx.manifest.fileCount ? {} : { acceptedFileIndices: acceptedIndices }),
      };
      await this.sendControl(FrameType.ACCEPT, tx.id, SENTINEL_FILE_INDEX, 0n, 'ACCEPT', acceptPayload, tx.controller.signal);
      this.setState('accepted', tx.id);
    } catch (error) { await this.failActive(asTransferError(error, 'WRITE_FAILED'), true); }
  }

  private async decline(tx: ReceiverTransfer, reason: ControlPayloads['DECLINE']['reason']): Promise<void> {
    if (this.active !== tx) return;
    try { await this.sendControl(FrameType.DECLINE, tx.id, SENTINEL_FILE_INDEX, 0n, 'DECLINE', { reason }); }
    catch { /* A disconnected peer cannot receive a decline. */ }
    tx.controller.abort(new TransferError(reason === 'timeout' ? 'OFFER_TIMEOUT' : 'DECLINED', `Offer declined: ${reason}`));
    this.setState('declined', tx.id);
    tx.progress?.dispose();
    this.active = undefined;
  }

  private async handleResumeQuery(frame: Frame): Promise<void> {
    if (frame.transferId === ZERO_TRANSFER_ID || frame.fileIndex !== SENTINEL_FILE_INDEX || frame.offset !== 0n || this.active) {
      if (!this.active) throw new TransferError('UNEXPECTED_STATE', 'RESUME_QUERY has invalid state or scope');
      await this.sendFailure(frame.transferId, new TransferError('BUSY', 'Another transfer is active'));
      return;
    }
    const query = decodeControl('RESUME_QUERY', frame.payload, this.getNegotiated().controlBytes);
    if (!this.options.journal || !this.options.destination) throw new TransferError('UNSUPPORTED_SINK', 'Resume journal or destination is unavailable');
    const record = await this.options.journal.load(frame.transferId);
    if (!record || record.peerIdentity !== (this.options.peerIdentity ?? '') || record.manifest.hash !== query.manifestHash) throw new TransferError('LINK_INTERRUPTED', 'No matching resumable transfer is available');
    const manifest = validateManifest(record.manifest.entries, query.manifestHash);
    if (!this.options.destination.capabilities.resume || !this.options.destination.capabilities.durableCheckpoint) throw new TransferError('UNSUPPORTED_SINK', 'Destination cannot recover durable checkpoints');
    const acceptedFileIndices = validateAcceptedFileIndices(manifest, record.acceptedFileIndices);
    const selection = new Set(acceptedFileIndices);
    const selectedCommitted = record.files.filter((file) => selection.has(file.fileIndex) && file.status === 'committed');
    const tx: ReceiverTransfer = {
      kind: 'receive', id: frame.transferId, manifest, controller: new AbortController(), receipts: [], records: new Map(record.files.map((file) => [file.fileIndex, file])),
      progressBytes: selectedCommitted.reduce((total, file) => total + file.size, 0n),
      progressTotalBytes: selectedTotals(manifest, selection).bytes, progressTotalFiles: selection.size,
      selectedFileIndices: selection, verifiedFiles: selectedCommitted.length,
      peerIdentity: this.options.peerIdentity ?? record.peerIdentity, negotiated: this.getNegotiated(), nextAttempts: new Map(), resumeRequested: true,
      resumeSelection: selection, directoriesCreated: true, journalRecord: record, currentFile: undefined, preparedResume: undefined,
    };
    for (const file of record.files) if (file.status === 'partial') tx.nextAttempts.set(file.fileIndex, file.attempt + 1);
    this.attachProgress(tx);
    this.active = tx;
    this.setState('awaiting-consent', tx.id);
    const supportsResume = this.options.destination.capabilities.streamToDisk && this.options.destination.capabilities.commitReceipt;
    const offer: IncomingTransfer = { transferId: tx.id, manifest, peerIdentity: tx.peerIdentity, resume: true, signal: tx.controller.signal, acceptedFileIndices: [...selection] };
    const request = deferred<IncomingConsentResult>();
    tx.consentRequest = request;
    this.emit({ type: 'incoming', offer });
    let consent: IncomingConsentResult;
    try {
      const response = this.options.onIncoming ? Promise.resolve(this.options.onIncoming(offer)) : request.promise;
      consent = supportsResume && await withTimeout(response, this.consentTimeoutMs, tx.controller.signal, 'OFFER_TIMEOUT');
    } catch (error) { if (!tx.controller.signal.aborted) await this.sendFailure(tx.id, asTransferError(error, 'OFFER_TIMEOUT')); return; }
    finally { if (tx.consentRequest === request) delete tx.consentRequest; }
    if (!consent || tx.controller.signal.aborted) { await this.decline(tx, 'user'); return; }
    try {
      const requested = consent === true ? undefined : typeof consent === 'object' && Array.isArray(consent.acceptedFileIndices) ? consent.acceptedFileIndices : null;
      if (requested === null) throw new TransferError('INVALID_MANIFEST', 'Resume consent selection is invalid');
      const selected = validateAcceptedFileIndices(manifest, requested, selection);
      this.applySelection(tx, selected);
    } catch {
      await this.decline(tx, 'user');
      return;
    }

    const states: ControlPayloads['RESUME_STATE']['files'] = [];
    for (const entry of selectedFileEntries(manifest, tx.selectedFileIndices)) {
      const saved = tx.records.get(entry.fileIndex);
      if (!saved) {
        states.push({ fileIndex: entry.fileIndex, status: 'partial', offset: '0', size: entry.size, sha256: null });
        continue;
      }
      if (saved.size !== BigInt(entry.size)) throw new TransferError('INVALID_MANIFEST', 'Resume record size does not match the manifest');
      if (saved.status === 'committed') {
        if (!saved.receipt || !this.options.destination.verifyCommitted || !await this.options.destination.verifyCommitted(saved, tx.controller.signal)) throw new TransferError('COMMIT_UNCERTAIN', 'Previously committed file cannot be reconciled');
        tx.receipts.push(saved.receipt);
        states.push({ fileIndex: entry.fileIndex, status: 'committed', offset: entry.size, size: entry.size, sha256: saved.sha256 });
      } else {
        states.push({ fileIndex: entry.fileIndex, status: 'partial', offset: saved.offset.toString(), size: entry.size, sha256: null });
        if (saved.offset > 0n) {
          if (tx.preparedResume) throw new TransferError('UNSUPPORTED_SINK', 'Resume journal contains more than one partial file');
          tx.preparedResume = await this.prepareResumeFile(tx, entry, saved);
        }
      }
    }
    tx.journalRecord = { ...record, acceptedFileIndices: [...tx.selectedFileIndices] };
    const state: ControlPayloads['RESUME_STATE'] = {
      manifestHash: manifest.hash,
      ...(tx.selectedFileIndices.size === manifest.fileCount ? {} : { acceptedFileIndices: [...tx.selectedFileIndices] }),
      files: states,
    };
    await this.sendControl(FrameType.RESUME_STATE, tx.id, SENTINEL_FILE_INDEX, 0n, 'RESUME_STATE', state, tx.controller.signal);
    this.setState('accepted', tx.id);
  }

  private async prepareResumeFile(tx: ReceiverTransfer, entry: FileEntry, record: FileResumeRecord): Promise<{ record: FileResumeRecord; sink: WritableSink; hash: ReturnType<typeof createSha256> }> {
    const destination = this.options.destination!;
    if (!record.sinkId || record.offset > record.size) throw new TransferError('UNSUPPORTED_SINK', 'Resume checkpoint identity is invalid');
    const sink = await withTimeout(destination.openFile(entry, { transferId: tx.id, attempt: record.attempt + 1, startOffset: record.offset, resume: record }, tx.controller.signal), this.ioTimeoutMs, tx.controller.signal);
    if (sink.id !== record.sinkId || !sink.read || !sink.truncate) {
      await sink.abort({ preserveCheckpoint: false });
      throw new TransferError('UNSUPPORTED_SINK', 'Destination cannot reopen and validate the checkpoint');
    }
    await withTimeout(sink.truncate(record.offset), this.ioTimeoutMs, tx.controller.signal);
    const hash = createSha256();
    try {
      for (let offset = 0n; offset < record.offset;) {
        throwIfAborted(tx.controller.signal);
        const requested = Number(record.offset - offset > 64n * 1024n ? 64n * 1024n : record.offset - offset);
        const bytes = await withTimeout(sink.read(offset, requested, tx.controller.signal), this.ioTimeoutMs, tx.controller.signal);
        if (!(bytes instanceof Uint8Array) || bytes.byteLength !== requested) throw new TransferError('PROVIDER_UNAVAILABLE', 'Checkpoint prefix could not be re-read exactly');
        hash.update(bytes);
        offset += BigInt(bytes.byteLength);
      }
      return { record, sink, hash };
    } catch (error) {
      hash.destroy();
      await sink.abort({ preserveCheckpoint: false }).catch(() => undefined);
      throw error;
    }
  }

  private async startReceiveFile(frame: Frame): Promise<void> {
    const tx = this.active;
    if (!tx || tx.kind !== 'receive' || frame.transferId !== tx.id || frame.fileIndex === SENTINEL_FILE_INDEX) throw new TransferError('UNEXPECTED_STATE', 'FILE_START does not match an accepted receiver');
    if (tx.currentFile || this.stateValue !== 'accepted' && this.stateValue !== 'transferring') throw new TransferError('UNEXPECTED_STATE', 'A file is already active or transfer is not accepted');
    const entry = tx.manifest.entries.find((item): item is FileEntry => item.kind === 'file' && item.fileIndex === frame.fileIndex);
    const nextEntry = selectedFileEntries(tx.manifest, tx.selectedFileIndices).find((candidate) => !tx.receipts.some((receipt) => receipt.path === candidate.path) && !tx.records.get(candidate.fileIndex)?.status.includes('committed'));
    if (!entry || !nextEntry || entry.fileIndex !== nextEntry.fileIndex) throw new TransferError('UNEXPECTED_STATE', 'FILE_START is not the next manifest file');
    const payload = decodeControl('FILE_START', frame.payload, this.getNegotiated().controlBytes);
    if (payload.manifestHash !== tx.manifest.hash || frame.offset > BigInt(entry.size)) throw new TransferError('INVALID_FRAME', 'FILE_START identity or offset is invalid');
    let sink: WritableSink;
    let hash: ReturnType<typeof createSha256>;
    const startOffset = frame.offset;
    const mismatchRetries = tx.records.get(entry.fileIndex)?.mismatchRetries ?? 0;
    const savedResume = tx.preparedResume?.record.fileIndex === entry.fileIndex ? tx.preparedResume : undefined;
    const expectedAttempt = savedResume ? savedResume.record.attempt + 1 : tx.nextAttempts.get(entry.fileIndex) ?? 0;
    if (payload.attempt !== expectedAttempt || (savedResume ? frame.offset !== savedResume.record.offset : frame.offset !== 0n)) throw new TransferError('UNEXPECTED_STATE', 'FILE_START attempt or offset is invalid');
    if (savedResume) {
      sink = savedResume.sink;
      hash = savedResume.hash;
      tx.preparedResume = undefined;
    } else {
      if (frame.offset !== 0n) throw new TransferError('UNEXPECTED_STATE', 'Nonzero FILE_START requires a validated checkpoint');
      const destination = this.options.destination!;
      sink = await withTimeout(destination.openFile(entry, { transferId: tx.id, attempt: payload.attempt, startOffset: 0n, resume: undefined }, tx.controller.signal), this.ioTimeoutMs, tx.controller.signal);
      hash = createSha256();
    }
    const active: ReceiveFileState = {
      entry, attempt: payload.attempt, mismatchRetries, startOffset, acceptedOffset: startOffset, writtenOffset: startOffset, durableOffset: startOffset,
      nextSequence: 0, queuedBytes: 0, queue: [], sink, hash, changed: deferred<void>(), writerTask: undefined, finalizing: false,
      lastFlowAckOffset: startOffset, lastFlowAckAt: Date.now(), lastSinkFlushOffset: startOffset, lastSinkFlushAt: Date.now(), checkpointOffset: startOffset, checkpointAt: Date.now(),
    };
    tx.currentFile = active;
    if (this.options.journal) {
      tx.records.set(entry.fileIndex, {
        fileIndex: entry.fileIndex, status: 'partial', offset: startOffset, size: BigInt(entry.size), sha256: null,
        sinkId: sink.id, attempt: payload.attempt, mismatchRetries,
      });
      await this.saveReceiverRecord(tx);
    }
    this.setState('transferring', tx.id);
    await this.sendControl(FrameType.FILE_READY, tx.id, entry.fileIndex, startOffset, 'FILE_READY', {
      attempt: payload.attempt, receiveWindowBytes: tx.negotiated.windowBytes,
    }, tx.controller.signal);
  }

  private receiveData(data: unknown): void {
    const maxFrame = this.negotiated?.frameBytes ?? this.localFrameBytes;
    const bytes = asBytes(data, maxFrame);
    if (!bytes) {
      const blob = asBlob(data);
      if (blob && blob.size <= maxFrame && this.pendingBlobBytes + blob.size <= maxFrame + (this.negotiated?.windowBytes ?? DEFAULT_WINDOW)) {
        this.pendingBlobBytes += blob.size;
        void blob.arrayBuffer().then((buffer) => this.receiveData(new Uint8Array(buffer))).catch((error: unknown) => this.failActive(asTransferError(error, 'INVALID_FRAME'), true)).finally(() => { this.pendingBlobBytes -= blob.size; });
        return;
      }
      void this.failActive(new TransferError('INVALID_FRAME', 'Data channel accepts one bounded binary frame only'), true);
      return;
    }
    try {
      const frame = decodeFrame(bytes, 'data', this.negotiated?.frameBytes ?? this.localFrameBytes);
      const tx = this.active;
      if (!tx || tx.kind !== 'receive' || tx.id !== frame.transferId || !tx.currentFile) throw new TransferError('UNEXPECTED_STATE', 'CHUNK arrived without an accepted ready file');
      const file = tx.currentFile;
      const length = frame.payload.byteLength;
      const end = frame.offset + BigInt(length);
      const fileSize = BigInt(file.entry.size);
      if (frame.fileIndex !== file.entry.fileIndex || frame.offset !== file.acceptedOffset || frame.sequence !== file.nextSequence || file.nextSequence >= 0xffffffff || length > tx.negotiated.chunkBytes || end > fileSize || end > MAX_FILE_BYTES) throw new TransferError('INVALID_FRAME', 'CHUNK offset, sequence or extent is invalid');
      if (end < fileSize && length < KiB) throw new TransferError('INVALID_FRAME', 'A nonfinal CHUNK is smaller than 1 KiB');
      if (end - file.lastFlowAckOffset > BigInt(tx.negotiated.windowBytes)) throw new TransferError('FLOW_CONTROL', 'Peer exceeded the receive byte window');
      file.queue.push({ offset: frame.offset, bytes: frame.payload });
      file.queuedBytes += length;
      if (file.queuedBytes > tx.negotiated.windowBytes) throw new TransferError('FLOW_CONTROL', 'Receive writer queue exceeded its bound');
      file.acceptedOffset = end;
      file.nextSequence++;
      this.wakeFile(file);
      if (!file.writerTask) {
        file.writerTask = this.writeReceiveQueue(tx, file);
        void file.writerTask.catch((error: unknown) => this.failActive(asTransferError(error, 'WRITE_FAILED'), true));
      }
    } catch (error) { void this.failActive(asTransferError(error, 'INVALID_FRAME'), true); }
  }

  private async writeReceiveQueue(tx: ReceiverTransfer, file: ReceiveFileState): Promise<void> {
    try {
      while (this.active === tx && (file.queue.length || file.writtenOffset > file.lastFlowAckOffset)) {
        throwIfAborted(tx.controller.signal);
        const item = file.queue.shift();
        if (item) {
          await withTimeout(file.sink.write(item.offset, item.bytes, tx.controller.signal), this.ioTimeoutMs, tx.controller.signal);
          file.hash.update(item.bytes);
          file.writtenOffset += BigInt(item.bytes.byteLength);
          file.queuedBytes -= item.bytes.byteLength;
          this.wakeFile(file);
        }
        const now = Date.now();
        if (file.sink.flush && (file.writtenOffset - file.lastSinkFlushOffset >= 512n * 1024n || now - file.lastSinkFlushAt >= 100 || file.writtenOffset === BigInt(file.entry.size))) {
          await withTimeout(file.sink.flush(), this.ioTimeoutMs, tx.controller.signal);
          file.lastSinkFlushOffset = file.writtenOffset;
          file.lastSinkFlushAt = Date.now();
        }
        const pending = file.writtenOffset - file.lastFlowAckOffset;
        const elapsed = Date.now() - file.lastFlowAckAt;
        // Credit ACKs are independent from 512 KiB/100 ms sink batches.
        // The sink's write contract owns a bounded copy before the ACK returns credit.
        const batchBytes = Math.min(ACK_BATCH_BYTES, tx.negotiated.windowBytes - KiB);
        if (pending >= BigInt(batchBytes) || elapsed >= ACK_BATCH_MS || file.writtenOffset === BigInt(file.entry.size)) {
          tx.progressBytes = file.writtenOffset + tx.receipts.reduce((total, receipt) => total + receipt.size, 0n);
          this.updateProgress(tx, file.entry);
          await this.sendControl(FrameType.FLOW_ACK, tx.id, file.entry.fileIndex, file.writtenOffset, 'FLOW_ACK', { attempt: file.attempt, receiveWindowBytes: tx.negotiated.windowBytes }, tx.controller.signal);
          file.lastFlowAckOffset = file.writtenOffset;
          file.lastFlowAckAt = Date.now();
          await this.maybeCheckpoint(tx, file);
        } else if (!file.queue.length) {
          // Coalesce short writes without issuing one native bridge flush per CHUNK.
          const changed = file.changed;
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await withTimeout(Promise.race([changed.promise, new Promise<void>((resolve) => { timer = setTimeout(resolve, ACK_BATCH_MS - elapsed); })]), this.ioTimeoutMs, tx.controller.signal);
          } finally { if (timer) clearTimeout(timer); }
        }
      }
    } finally {
      file.writerTask = undefined;
      this.wakeFile(file);
      if (file.end && !file.finalizing) void this.finalizeReceiveFile(tx, file).catch((error: unknown) => this.failActive(asTransferError(error), true));
    }
  }

  private receiveFileEnd(frame: Frame): void {
    const tx = this.active;
    if (!tx || tx.kind !== 'receive' || tx.id !== frame.transferId || !tx.currentFile) throw new TransferError('UNEXPECTED_STATE', 'FILE_END has no active file');
    const file = tx.currentFile;
    const payload = decodeControl('FILE_END', frame.payload, this.getNegotiated().controlBytes);
    if (frame.fileIndex !== file.entry.fileIndex || frame.offset !== BigInt(file.entry.size) || payload.attempt !== file.attempt || BigInt(payload.size) !== BigInt(file.entry.size) || file.end) throw new TransferError('INVALID_FRAME', 'FILE_END identity or size is invalid');
    file.end = { attempt: payload.attempt, size: BigInt(payload.size), sha256: payload.sha256 };
    this.wakeFile(file);
    if (!file.writerTask && !file.finalizing) void this.finalizeReceiveFile(tx, file).catch((error: unknown) => this.failActive(asTransferError(error), true));
  }

  private async finalizeReceiveFile(tx: ReceiverTransfer, file: ReceiveFileState): Promise<void> {
    if (file.finalizing || !file.end || tx.currentFile !== file) return;
    file.finalizing = true;
    let commitResolved = false;
    const deadlineAt = Date.now() + this.ioTimeoutMs;
    try {
      while (file.acceptedOffset !== file.end.size || file.writtenOffset !== file.end.size || file.queue.length || file.writerTask) {
        const remaining = deadlineAt - Date.now();
        if (remaining <= 0) throw new TransferError('IO_TIMEOUT', 'FILE_END barrier expired before all declared bytes arrived');
        const changed = file.changed;
        await withTimeout(changed.promise, remaining, tx.controller.signal);
      }
      if (file.sink.flush) await withTimeout(file.sink.flush(), this.ioTimeoutMs, tx.controller.signal);
      const digest = file.hash.digestHex();
      if (digest !== file.end.sha256) {
        await file.sink.abort({ preserveCheckpoint: false });
        const prior = tx.records.get(file.entry.fileIndex);
        const mismatchRetries = (prior?.mismatchRetries ?? file.mismatchRetries) + 1;
        if (mismatchRetries > 2) throw new TransferError('HASH_MISMATCH', 'File hash mismatch retry budget exhausted');
        file.hash.destroy();
        tx.records.set(file.entry.fileIndex, {
          fileIndex: file.entry.fileIndex, status: 'partial', offset: 0n, size: BigInt(file.entry.size), sha256: null,
          sinkId: '', attempt: file.attempt + 1, mismatchRetries,
        });
        tx.nextAttempts.set(file.entry.fileIndex, file.attempt + 1);
        await this.saveReceiverRecord(tx);
        tx.currentFile = undefined;
        await this.sendControl(FrameType.RETRY_FILE, tx.id, file.entry.fileIndex, 0n, 'RETRY_FILE', {
          attempt: file.attempt, nextAttempt: file.attempt + 1, reason: 'hash-mismatch',
        }, tx.controller.signal);
        this.wakeCredit(tx);
        return;
      }
      this.setState('verifying', tx.id);
      this.setState('committing', tx.id);
      const receipt = await withTimeout(file.sink.commit({ size: file.end.size, sha256: digest }, tx.controller.signal), this.commitTimeoutMs, tx.controller.signal);
      commitResolved = true;
      validateReceipt(receipt, { path: file.entry.path, size: file.end.size, sha256: digest });
      tx.currentFile = undefined;
      const committed: FileResumeRecord = {
        fileIndex: file.entry.fileIndex, status: 'committed', offset: file.end.size, size: file.end.size, sha256: digest,
        sinkId: file.sink.id, attempt: file.attempt, mismatchRetries: file.mismatchRetries, receipt,
      };
      tx.records.set(file.entry.fileIndex, committed);
      tx.receipts.push(receipt);
      tx.verifiedFiles++;
      tx.progressBytes = tx.receipts.reduce((total, current) => total + current.size, 0n);
      this.updateProgress(tx, file.entry, true);
      await this.saveReceiverRecord(tx);
      tx.currentFile = undefined;
      await this.sendControl(FrameType.FILE_VERIFIED_ACK, tx.id, file.entry.fileIndex, file.end.size, 'FILE_VERIFIED_ACK', {
        attempt: file.attempt, size: file.end.size.toString(), sha256: digest,
      }, tx.controller.signal);
      this.setState('transferring', tx.id);
      this.wakeCredit(tx);
    } catch (error) {
      if (commitResolved) throw new TransferError('COMMIT_UNCERTAIN', 'Destination committed the file but its journal outcome could not be confirmed', { cause: error });
      if (tx.currentFile === file && file.sink) {
        file.hash.destroy();
        await file.sink.abort({ preserveCheckpoint: Boolean(file.durableOffset > 0n && this.options.destination?.capabilities.durableCheckpoint) }).catch(() => undefined);
      }
      throw error;
    }
  }

  private async receiveComplete(frame: Frame): Promise<void> {
    const tx = this.active;
    if (!tx || tx.kind !== 'receive' || frame.transferId !== tx.id || frame.fileIndex !== SENTINEL_FILE_INDEX || frame.offset !== 0n || tx.currentFile) throw new TransferError('UNEXPECTED_STATE', 'TRANSFER_COMPLETE is not valid now');
    const payload = decodeControl('TRANSFER_COMPLETE', frame.payload, this.getNegotiated().controlBytes);
    assertCompletion(payload, tx.manifest, tx.selectedFileIndices);
    if (tx.receipts.length !== tx.progressTotalFiles || tx.verifiedFiles !== tx.progressTotalFiles) throw new TransferError('UNEXPECTED_STATE', 'Transfer completion arrived before every selected file was committed');
    const ack: ControlPayloads['TRANSFER_COMPLETE_ACK'] = { manifestHash: tx.manifest.hash, fileCount: tx.progressTotalFiles, totalBytes: tx.progressTotalBytes.toString() };
    await this.sendControl(FrameType.TRANSFER_COMPLETE_ACK, tx.id, SENTINEL_FILE_INDEX, 0n, 'TRANSFER_COMPLETE_ACK', ack, tx.controller.signal);
    this.setState('complete', tx.id);
    this.updateProgress(tx, undefined, true);
    const result: TransferResult = { transferId: tx.id, manifestHash: tx.manifest.hash, receipts: Object.freeze([...tx.receipts]) };
    this.emit({ type: 'result', result });
    tx.progress?.dispose();
    this.active = undefined;
  }

  private handleFlowAck(frame: Frame): void {
    const tx = this.active;
    if (!tx || tx.kind !== 'send' || !tx.currentFile || frame.transferId !== tx.id) throw new TransferError('UNEXPECTED_STATE', 'FLOW_ACK has no active outgoing file');
    const file = tx.currentFile;
    const payload = decodeControl('FLOW_ACK', frame.payload, this.getNegotiated().controlBytes);
    if (frame.fileIndex !== file.entry.fileIndex || payload.attempt !== file.attempt || payload.receiveWindowBytes !== file.windowBytes || frame.offset < file.peerWrittenOffset || frame.offset > file.offset) throw new TransferError('FLOW_CONTROL', 'FLOW_ACK offset, attempt or window is invalid');
    file.peerWrittenOffset = frame.offset;
    tx.progressBytes = frame.offset + tx.receipts.reduce((total, receipt) => total + receipt.size, 0n);
    this.updateProgress(tx, file.entry);
    this.wakeCredit(tx);
  }

  private async handleCheckpoint(frame: Frame): Promise<void> {
    const tx = this.active;
    if (!tx || tx.kind !== 'send' || !tx.currentFile || frame.transferId !== tx.id) throw new TransferError('UNEXPECTED_STATE', 'CHECKPOINT has no active outgoing file');
    const file = tx.currentFile;
    const payload = decodeControl('CHECKPOINT', frame.payload, this.getNegotiated().controlBytes);
    if (frame.fileIndex !== file.entry.fileIndex || payload.attempt !== file.attempt || frame.offset < file.checkpointOffset || frame.offset > file.peerWrittenOffset || frame.offset > file.offset) throw new TransferError('INVALID_FRAME', 'CHECKPOINT offset or attempt is invalid');
    file.checkpointOffset = frame.offset;
    if (this.options.journal) {
      const record: FileResumeRecord = {
        fileIndex: file.entry.fileIndex, status: 'partial', offset: frame.offset, size: BigInt(file.entry.size), sha256: null,
        sinkId: file.source.id, attempt: file.attempt, mismatchRetries: file.mismatchRetries,
      };
      tx.records.set(file.entry.fileIndex, record);
      file.checkpointSave = this.saveSenderRecord(tx);
      await file.checkpointSave;
    }
  }

  private async maybeCheckpoint(tx: ReceiverTransfer, file: ReceiveFileState): Promise<void> {
    const destination = this.options.destination;
    if (!destination?.capabilities.durableCheckpoint || !destination.capabilities.resume || !this.options.journal || !file.sink.checkpoint || !file.sink.read || !file.sink.truncate) return;
    if (file.writtenOffset <= file.checkpointOffset) return;
    if (file.writtenOffset - file.checkpointOffset < 512n * 1024n && Date.now() - file.checkpointAt < 500) return;
    const checkpoint = await withTimeout(file.sink.checkpoint(), this.ioTimeoutMs, tx.controller.signal);
    if (checkpoint < file.checkpointOffset || checkpoint > file.writtenOffset) throw new TransferError('WRITE_FAILED', 'Sink returned an invalid durable checkpoint');
    file.checkpointOffset = checkpoint;
    file.checkpointAt = Date.now();
    file.durableOffset = checkpoint;
    tx.records.set(file.entry.fileIndex, {
      fileIndex: file.entry.fileIndex, status: 'partial', offset: checkpoint, size: BigInt(file.entry.size), sha256: null,
      sinkId: file.sink.id, attempt: file.attempt, mismatchRetries: file.mismatchRetries,
    });
    await this.saveReceiverRecord(tx);
    await this.sendControl(FrameType.CHECKPOINT, tx.id, file.entry.fileIndex, checkpoint, 'CHECKPOINT', { attempt: file.attempt }, tx.controller.signal);
  }

  private async saveReceiverRecord(tx: ReceiverTransfer): Promise<void> {
    if (!this.options.journal) return;
    const record = tx.journalRecord ?? { transferId: tx.id, peerIdentity: tx.peerIdentity, manifest: tx.manifest, files: [], acceptedFileIndices: [...tx.selectedFileIndices], updatedAt: Date.now() };
    record.files = [...tx.records.values()];
    record.acceptedFileIndices = [...tx.selectedFileIndices];
    record.updatedAt = Date.now();
    await this.options.journal.save(record);
    tx.journalRecord = record;
  }

  private async saveSenderRecord(tx: SenderTransfer): Promise<void> {
    if (!this.options.journal) return;
    await this.options.journal.save({ transferId: tx.id, peerIdentity: this.options.peerIdentity ?? '', manifest: tx.manifest, files: [...tx.records.values()], acceptedFileIndices: [...tx.selectedFileIndices], updatedAt: Date.now() });
  }

  private async transferFiles(tx: SenderTransfer, resume: boolean): Promise<void> {
    const entries = selectedFileEntries(tx.manifest, tx.selectedFileIndices);
    for (const entry of entries) {
      throwIfAborted(tx.controller.signal);
      const peerState = tx.peerStates?.get(entry.fileIndex);
      if (peerState?.status === 'committed') {
        const receipt = { path: entry.path, size: peerState.size, sha256: peerState.sha256! };
        tx.receipts.push(receipt);
        tx.progressBytes += peerState.size;
        tx.verifiedFiles++;
        continue;
      }
      const source = tx.sources.get(entry.fileIndex)!;
      const startOffset = peerState?.offset ?? 0n;
      const saved = tx.records.get(entry.fileIndex);
      if (resume && startOffset > 0n && (!saved || saved.status !== 'partial' || saved.offset > startOffset)) throw new TransferError('LINK_INTERRUPTED', 'Sender journal does not match the receiver checkpoint');
      let attempt = resume && saved ? saved.attempt + 1 : 0;
      let mismatchRetries = saved?.mismatchRetries ?? 0;
      let currentOffset = startOffset;
      let retrying = false;
      while (true) {
        throwIfAborted(tx.controller.signal);
        const state = await this.transmitFileAttempt(tx, entry, source, attempt, mismatchRetries, currentOffset);
        if (state.kind === 'verified') {
          const ack = state.ack;
          const receipt: CommitReceipt = { path: entry.path, size: BigInt(entry.size), sha256: ack.sha256 };
          tx.receipts.push(receipt);
          tx.progressBytes = tx.receipts.reduce((total, receipt) => total + receipt.size, 0n);
          tx.verifiedFiles++;
          tx.records.set(entry.fileIndex, { fileIndex: entry.fileIndex, status: 'committed', offset: BigInt(entry.size), size: BigInt(entry.size), sha256: ack.sha256, sinkId: source.id, attempt, mismatchRetries, receipt });
          await this.saveSenderRecord(tx);
          break;
        }
        mismatchRetries++;
        if (mismatchRetries > 2) throw new TransferError('HASH_MISMATCH', 'File hash mismatch retry budget exhausted');
        attempt = state.nextAttempt;
        currentOffset = 0n;
        retrying = true;
        tx.records.set(entry.fileIndex, { fileIndex: entry.fileIndex, status: 'partial', offset: 0n, size: BigInt(entry.size), sha256: null, sinkId: source.id, attempt, mismatchRetries });
        await this.saveSenderRecord(tx);
      }
      if (retrying) tx.progressBytes = tx.receipts.reduce((total, receipt) => total + receipt.size, 0n);
    }
  }

  private async transmitFileAttempt(tx: SenderTransfer, entry: FileEntry, source: ReadableSource, attempt: number, mismatchRetries: number, startOffset: bigint): Promise<{ kind: 'verified'; ack: ControlPayloads['FILE_VERIFIED_ACK'] } | { kind: 'retry'; nextAttempt: number }> {
    const size = BigInt(entry.size);
    if (source.size !== size) throw new TransferError('SOURCE_CHANGED', 'Readable source size does not match the manifest');
    const hash = createSha256();
    try {
      if (startOffset > 0n) await this.hashSourcePrefix(source, startOffset, hash, tx.controller.signal);
      const sendFile: SendFileState = {
        entry, source, attempt, mismatchRetries, startOffset, offset: startOffset, sequence: 0,
        peerWrittenOffset: startOffset, windowBytes: this.getNegotiated().windowBytes, hash, checkpointOffset: startOffset,
      };
      tx.currentFile = sendFile;
      if (this.options.journal) {
        tx.records.set(entry.fileIndex, {
          fileIndex: entry.fileIndex, status: 'partial', offset: startOffset, size, sha256: null,
          sinkId: source.id, attempt, mismatchRetries,
        });
        await this.saveSenderRecord(tx);
      }
      const readyPromise = this.waitFrame([FrameType.FILE_READY], tx.id, entry.fileIndex, tx.controller.signal, this.ioTimeoutMs);
      await this.sendControl(FrameType.FILE_START, tx.id, entry.fileIndex, startOffset, 'FILE_START', { attempt, manifestHash: tx.manifest.hash }, tx.controller.signal);
      const readyFrame = await readyPromise;
      const ready = decodeControl('FILE_READY', readyFrame.payload, this.getNegotiated().controlBytes);
      if (readyFrame.offset !== startOffset || ready.attempt !== attempt || ready.receiveWindowBytes < this.getNegotiated().chunkBytes || ready.receiveWindowBytes > this.getNegotiated().windowBytes) throw new TransferError('UNEXPECTED_STATE', 'FILE_READY does not match FILE_START');
      sendFile.windowBytes = ready.receiveWindowBytes;
      const sizer = new AdaptiveChunkSizer(this.getNegotiated().chunkBytes);
      while (sendFile.offset < size) {
        throwIfAborted(tx.controller.signal);
        const remaining = size - sendFile.offset;
        let credit = sendFile.windowBytes - Number(sendFile.offset - sendFile.peerWrittenOffset);
        if (credit < 0) throw new TransferError('FLOW_CONTROL', 'Receiver credit became negative');
        let target = sizer.nextSize(remaining, credit);
        if (target === 0) {
          // A sub-KiB final chunk needs credit for the entire tail; waiting for
          // one byte would spin forever when only part of that tail fits.
          await this.waitForCredit(tx, sendFile, remaining < BigInt(KiB) ? Number(remaining) : KiB);
          continue;
        }
        if (remaining > BigInt(target) && target < KiB) throw new TransferError('FLOW_CONTROL', 'No legal nonfinal chunk fits receiver credit');
        const frameBytes = HEADER_BYTES + target;
        const waited = await this.waitDataCapacity(frameBytes, tx.controller.signal);
        credit = sendFile.windowBytes - Number(sendFile.offset - sendFile.peerWrittenOffset);
        target = sizer.nextSize(remaining, Math.min(credit, target));
        if (target === 0) { sizer.observe({ bufferedAmount: this.transport.data.bufferedAmount, waitedMs: waited, creditStalled: true }); continue; }
        const bytes = await this.readExact(source, sendFile.offset, target, tx.controller.signal);
        if (sendFile.sequence >= 0xffffffff) throw new TransferError('UNSUPPORTED_TRANSPORT', 'Per-file CHUNK sequence exhausted');
        const buffer = encodeFrame({ type: FrameType.CHUNK, transferId: tx.id, fileIndex: entry.fileIndex, offset: sendFile.offset, sequence: sendFile.sequence, payload: bytes }, this.getNegotiated().frameBytes);
        await sendWithBackpressure(this.transport.data, buffer, { signal: tx.controller.signal, timeoutMs: this.ioTimeoutMs, highWaterMark: DATA_HIGH_WATER, lowWaterMark: DATA_LOW_WATER });
        hash.update(bytes);
        sendFile.offset += BigInt(bytes.byteLength);
        sendFile.sequence++;
        sizer.observe({ bufferedAmount: this.transport.data.bufferedAmount, waitedMs: waited, creditStalled: credit < target });
      }
      // The commit deadline starts only once the receiver has finished all data writes.
      // A slow destination must not spend that deadline draining locally buffered chunks.
      while (sendFile.peerWrittenOffset < size) await this.waitForCredit(tx, sendFile, sendFile.windowBytes);
      const digest = hash.digestHex();
      if (sendFile.checkpointSave) await sendFile.checkpointSave;
      const response = this.waitFrame([FrameType.FILE_VERIFIED_ACK, FrameType.RETRY_FILE], tx.id, entry.fileIndex, tx.controller.signal, this.commitTimeoutMs);
      await this.sendControl(FrameType.FILE_END, tx.id, entry.fileIndex, size, 'FILE_END', { attempt, size: size.toString(), sha256: digest }, tx.controller.signal);
      const frame = await response;
      if (frame.type === FrameType.RETRY_FILE) {
        const retry = decodeControl('RETRY_FILE', frame.payload, this.getNegotiated().controlBytes);
        if (retry.attempt !== attempt || retry.nextAttempt !== attempt + 1 || retry.nextAttempt > 0xffffffff || retry.reason !== 'hash-mismatch') throw new TransferError('UNEXPECTED_STATE', 'RETRY_FILE attempt is invalid');
        tx.currentFile = undefined;
        return { kind: 'retry', nextAttempt: retry.nextAttempt };
      }
      const ack = decodeControl('FILE_VERIFIED_ACK', frame.payload, this.getNegotiated().controlBytes);
      if (frame.offset !== size || ack.attempt !== attempt || BigInt(ack.size) !== size || ack.sha256 !== digest) throw new TransferError('COMMIT_UNCERTAIN', 'FILE_VERIFIED_ACK does not match the sent file');
      tx.currentFile = undefined;
      return { kind: 'verified', ack };
    } catch (error) {
      hash.destroy();
      tx.currentFile = undefined;
      throw error;
    }
  }

  private async waitDataCapacity(frameBytes: number, signal: AbortSignal): Promise<number> {
    return this.waitCapacity(this.transport.data, frameBytes, DATA_HIGH_WATER, DATA_LOW_WATER, signal);
  }

  private async waitCapacity(channel: TransferTransport['data'], frameBytes: number, high: number, low: number, signal: AbortSignal): Promise<number> {
    return waitForCapacity(channel, frameBytes, { signal, timeoutMs: this.ioTimeoutMs, highWaterMark: high, lowWaterMark: low });
  }

  private async waitForCredit(tx: SenderTransfer, file: SendFileState, minimum: number): Promise<void> {
    if (file.windowBytes - Number(file.offset - file.peerWrittenOffset) >= minimum) return;
    const changed = deferred<void>();
    tx.wakeCredit.add(changed);
    try { await withTimeout(changed.promise, this.ioTimeoutMs, tx.controller.signal); }
    finally { tx.wakeCredit.delete(changed); }
  }

  private wakeCredit(tx: ActiveTransfer): void {
    if (tx.kind !== 'send') return;
    for (const waiter of tx.wakeCredit) waiter.resolve();
    tx.wakeCredit.clear();
  }

  private async readExact(source: ReadableSource, offset: bigint, maxBytes: number, signal: AbortSignal): Promise<Uint8Array> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || offset >= source.size) throw new TransferError('SOURCE_CHANGED', 'Invalid source read extent');
    const length = Number(source.size - offset > BigInt(maxBytes) ? BigInt(maxBytes) : source.size - offset);
    const output = new Uint8Array(length);
    let position = 0;
    while (position < length) {
      throwIfAborted(signal);
      const part = await withTimeout(source.read(offset + BigInt(position), length - position, signal), this.ioTimeoutMs, signal);
      if (!(part instanceof Uint8Array) || part.byteLength === 0 || part.byteLength > length - position) throw new TransferError('SOURCE_CHANGED', 'Source returned an invalid bounded read');
      output.set(part, position);
      position += part.byteLength;
    }
    return output;
  }

  private async hashSourcePrefix(source: ReadableSource, prefixBytes: bigint, hash: ReturnType<typeof createSha256>, signal: AbortSignal): Promise<void> {
    if (prefixBytes < 0n || prefixBytes > source.size) throw new TransferError('SOURCE_CHANGED', 'Resume prefix exceeds the source size');
    for (let offset = 0n; offset < prefixBytes;) {
      const amount = Number(prefixBytes - offset > 64n * 1024n ? 64n * 1024n : prefixBytes - offset);
      const bytes = await this.readExact(source, offset, amount, signal);
      hash.update(bytes);
      offset += BigInt(bytes.byteLength);
    }
  }

  private async closeSources(sources: ReadonlyMap<number, ReadableSource>): Promise<void> {
    const unique = new Set(sources.values());
    await Promise.all([...unique].map(async (source) => {
      try { await source.close(); }
      catch (error) { this.emit({ type: 'error', error: asTransferError(error, 'SOURCE_UNAVAILABLE') }); }
    }));
  }

  private applySelection(tx: ActiveTransfer, acceptedFileIndices: number[]): void {
    tx.selectedFileIndices = new Set(acceptedFileIndices);
    const totals = selectedTotals(tx.manifest, tx.selectedFileIndices);
    tx.progressTotalBytes = totals.bytes;
    tx.progressTotalFiles = totals.files;
    tx.progress?.dispose();
    delete tx.progress;
    this.attachProgress(tx);
    this.updateProgress(tx, selectedFileEntries(tx.manifest, tx.selectedFileIndices).at(-1), true);
  }

  private attachProgress(tx: ActiveTransfer): void {
    if (!this.options.onProgress && !this.listeners.size) return;
    tx.progress = new ProgressTracker({
      transferId: tx.id, totalBytes: tx.progressTotalBytes, totalFiles: tx.progressTotalFiles,
      acceptedFileIndices: [...tx.selectedFileIndices],
      ...(this.options.progressIntervalMs === undefined ? {} : { intervalMs: this.options.progressIntervalMs }),
      onProgress: (snapshot) => { this.options.onProgress?.(snapshot); this.emit({ type: 'progress', snapshot }); },
    });
  }

  private updateProgress(tx: ActiveTransfer, entry: FileEntry | undefined, force = false): void {
    if (!tx.progress) return;
    const snapshot = {
      bytesTransferred: tx.progressBytes,
      currentFileIndex: entry?.fileIndex ?? -1,
      currentFileName: entry?.path ?? '',
      state: this.stateValue,
      verifiedFiles: tx.verifiedFiles,
      acceptedFileIndices: [...tx.selectedFileIndices],
    };
    tx.progress.update(snapshot, force);
  }

  private async handleRemoteCancel(frame: Frame): Promise<void> {
    const payload = decodeControl('CANCEL', frame.payload, this.getNegotiated().controlBytes);
    const tx = this.active;
    if (!tx || tx.id !== frame.transferId || frame.fileIndex !== SENTINEL_FILE_INDEX || frame.offset !== 0n) throw new TransferError('UNEXPECTED_STATE', 'CANCEL has no matching active transfer');
    tx.controller.abort(new TransferError('CANCELLED', `Peer cancelled: ${payload.reason}`));
    let cleanup = 'complete' as 'complete' | 'pending';
    if (tx.kind === 'receive') {
      try { await this.cleanupReceiver(tx, false); }
      catch { cleanup = 'pending'; }
      try { await this.options.journal?.remove(tx.id); } catch { cleanup = 'pending'; }
    }
    this.setState('cancelled', tx.id);
    tx.progress?.dispose();
    this.active = undefined;
    await this.sendControl(FrameType.CANCEL_ACK, tx.id, SENTINEL_FILE_INDEX, 0n, 'CANCEL_ACK', { cleanup });
  }

  private async cleanupReceiver(tx: ReceiverTransfer, preserveCheckpoint: boolean): Promise<void> {
    const file = tx.currentFile;
    if (file) {
      if (file.writerTask) await file.writerTask.catch(() => undefined);
      file.hash.destroy();
      if (preserveCheckpoint && file.sink.checkpoint && this.options.journal && this.options.destination?.capabilities.resume) {
        const offset = await file.sink.checkpoint();
        file.durableOffset = offset;
        tx.records.set(file.entry.fileIndex, { fileIndex: file.entry.fileIndex, status: 'partial', offset, size: BigInt(file.entry.size), sha256: null, sinkId: file.sink.id, attempt: file.attempt, mismatchRetries: file.mismatchRetries });
      }
      await file.sink.abort({ preserveCheckpoint: preserveCheckpoint && file.durableOffset > 0n }).catch((error: unknown) => { throw asTransferError(error, 'CLEANUP_FAILED'); });
      // Preserving abort closes/syncs the staging file before publishing its resume offset.
      if (preserveCheckpoint && file.durableOffset > 0n) await this.saveReceiverRecord(tx);
      tx.currentFile = undefined;
    }
    if (tx.preparedResume) {
      tx.preparedResume.hash.destroy();
      await tx.preparedResume.sink.abort({ preserveCheckpoint: preserveCheckpoint }).catch((error: unknown) => { throw asTransferError(error, 'CLEANUP_FAILED'); });
      tx.preparedResume = undefined;
    }
  }

  private async failActive(error: TransferError, sendFail: boolean): Promise<void> {
    const tx = this.active;
    if (!tx) {
      this.fatalError = error;
      this.handshakeError ??= error;
      this.helloDeferred.reject(error);
      for (const waiter of [...this.waiters]) this.rejectWaiter(waiter, error);
      this.options.onError?.(error);
      return;
    }
    if (this.failingTransfers.has(tx)) return;
    this.failingTransfers.add(tx);
    if (sendFail) await this.sendFailure(tx.id, error);
    tx.controller.abort(error);
    if (tx.kind === 'receive') {
      try { await this.cleanupReceiver(tx, error.code === 'LINK_INTERRUPTED' || error.code === 'IO_TIMEOUT'); }
      catch (cleanupError) { error = asTransferError(cleanupError, 'CLEANUP_FAILED'); }
      if (error.code !== 'LINK_INTERRUPTED' && error.code !== 'IO_TIMEOUT') {
        try { await this.options.journal?.remove(tx.id); } catch { error = new TransferError('CLEANUP_FAILED', 'Unable to clear incomplete resume journal', { cause: error }); }
      }
    } else {
      tx.currentFile?.hash.destroy();
      this.wakeCredit(tx);
    }
    this.setState(error.code === 'LINK_INTERRUPTED' || error.code === 'IO_TIMEOUT' ? 'interrupted' : tx.receipts.length ? 'partial-failure' : error.code === 'CANCELLED' ? 'cancelled' : 'failed', tx.id);
    tx.progress?.dispose();
    this.active = undefined;
    this.emit({ type: 'error', error, transferId: tx.id });
    this.options.onError?.(error);
    for (const waiter of [...this.waiters]) this.rejectWaiter(waiter, error);
  }

  private async handleLinkFailure(error: TransferError): Promise<void> {
    if (this.closed) return;
    if (this.linkFailureTask) return this.linkFailureTask;
    this.fatalError = error;
    this.helloDeferred.reject(error);
    for (const waiter of [...this.waiters]) this.rejectWaiter(waiter, error);
    this.linkFailureTask = this.failActive(error, false);
    await this.linkFailureTask;
  }

  private async sendFailure(transferId: string, error: TransferError): Promise<void> {
    if (this.transport.control.readyState !== 'open' || this.closed) return;
    const safeMessage = truncateUtf8(error.message, 256);
    try {
      await this.sendControl(FrameType.FAIL, transferId, SENTINEL_FILE_INDEX, 0n, 'FAIL', { code: error.code, message: safeMessage, recoverable: error.recoverable });
    } catch { /* Failure notification is best effort on a failing control link. */ }
  }

  private async loadSenderRecord(id: string, manifest: Manifest, resume: boolean): Promise<Awaited<ReturnType<ResumeJournal['load']>>> {
    if (!resume || !this.options.journal) return undefined;
    const record = await this.options.journal.load(id);
    if (!record || record.peerIdentity !== (this.options.peerIdentity ?? '') || record.manifest.hash !== manifest.hash) throw new TransferError('LINK_INTERRUPTED', 'Sender journal does not match the requested resume');
    validateManifest(record.manifest.entries, manifest.hash);
    if (record.acceptedFileIndices !== undefined) validateAcceptedFileIndices(manifest, record.acceptedFileIndices);
    return record;
  }

  private getNegotiated(): Negotiated {
    if (!this.negotiated) throw new TransferError('UNSUPPORTED_TRANSPORT', 'HELLO negotiation is not complete');
    return this.negotiated;
  }

  private setState(state: TransferState, transferId?: string): void {
    this.stateValue = state;
    if (transferId) this.emit({ type: 'state', transferId, state });
    const tx = this.active;
    if (tx && tx.id === transferId) {
      tx.progress ??= new ProgressTracker({
        transferId: tx.id, totalBytes: tx.progressTotalBytes, totalFiles: tx.progressTotalFiles,
        acceptedFileIndices: [...tx.selectedFileIndices],
        ...(this.options.progressIntervalMs === undefined ? {} : { intervalMs: this.options.progressIntervalMs }),
        onProgress: (snapshot) => {
          this.emit({ type: 'progress', snapshot });
          try { this.options.onProgress?.(snapshot); }
          catch (error) { this.emit({ type: 'error', error: asTransferError(error), transferId: tx.id }); }
        },
      });
      if (state === 'complete') tx.progressBytes = tx.progressTotalBytes;
      this.updateProgress(tx, tx.currentFile?.entry ?? selectedFileEntries(tx.manifest, tx.selectedFileIndices).at(-1), true);
    }
  }

  private emit(event: TransferEvent): void {
    for (const listener of this.listeners) {
      try { listener(event); }
      catch (error) { this.options.onError?.(asTransferError(error)); }
    }
  }

  private wakeFile(file: ReceiveFileState): void {
    file.changed.resolve();
    file.changed = deferred<void>();
  }
}

function validateSources(manifest: Manifest, sources: ReadonlyMap<number, ReadableSource>): void {
  const files = fileEntries(manifest);
  if (!(sources instanceof Map) && typeof sources?.get !== 'function') throw new TransferError('SOURCE_UNAVAILABLE', 'Sources must be a file-index map');
  if (sources.size !== files.length) throw new TransferError('SOURCE_UNAVAILABLE', 'Source map must exactly match the manifest files');
  for (const entry of files) {
    const source = sources.get(entry.fileIndex);
    if (!source || typeof source.id !== 'string' || typeof source.read !== 'function' || typeof source.close !== 'function' || source.size !== BigInt(entry.size)) throw new TransferError('SOURCE_UNAVAILABLE', `Missing or invalid source for file ${entry.fileIndex}`);
  }
}

function assertControlScope(frame: Frame): void {
  if (TRANSFER_SCOPED_TYPES.has(frame.type) && (frame.fileIndex !== SENTINEL_FILE_INDEX || frame.offset !== 0n)) {
    throw new TransferError('INVALID_FRAME', 'Transfer-scoped control has an invalid header scope');
  }
  if (frame.type === FrameType.FAIL && frame.offset !== 0n) throw new TransferError('INVALID_FRAME', 'FAIL has an invalid header offset');
}

function parseResumeState(frame: Frame, manifest: Manifest, maxBytes: number): {
  acceptedFileIndices: number[];
  files: Map<number, { status: 'partial' | 'committed'; offset: bigint; size: bigint; sha256: string | null }>;
} {
  if (frame.fileIndex !== SENTINEL_FILE_INDEX || frame.offset !== 0n) throw new TransferError('INVALID_FRAME', 'RESUME_STATE has invalid scope');
  const payload = decodeControl('RESUME_STATE', frame.payload, maxBytes);
  if (payload.manifestHash !== manifest.hash) throw new TransferError('INVALID_MANIFEST', 'RESUME_STATE does not match the manifest');
  const acceptedFileIndices = validateAcceptedFileIndices(manifest, payload.acceptedFileIndices);
  const selected = new Set(acceptedFileIndices);
  if (payload.files.length !== selected.size) throw new TransferError('INVALID_MANIFEST', 'RESUME_STATE does not contain exactly the selected files');
  const states = new Map<number, { status: 'partial' | 'committed'; offset: bigint; size: bigint; sha256: string | null }>();
  const entries = fileEntries(manifest);
  for (const record of payload.files) {
    const entry = entries[record.fileIndex];
    if (!entry || !selected.has(record.fileIndex) || record.size !== entry.size) throw new TransferError('INVALID_MANIFEST', 'RESUME_STATE file size or index does not match');
    states.set(record.fileIndex, { status: record.status, offset: BigInt(record.offset), size: BigInt(record.size), sha256: record.sha256 });
  }
  return { acceptedFileIndices, files: states };
}

function assertCompletion(payload: ControlPayloads['TRANSFER_COMPLETE'] | ControlPayloads['TRANSFER_COMPLETE_ACK'], manifest: Manifest, selected: ReadonlySet<number>): void {
  const totals = selectedTotals(manifest, selected);
  if (payload.manifestHash !== manifest.hash || payload.fileCount !== totals.files || payload.totalBytes !== totals.bytes.toString()) throw new TransferError('INVALID_FRAME', 'Completion barrier does not match the accepted file selection');
}

function truncateUtf8(value: string, maximum: number): string {
  const bytes = utf8.encode(value);
  if (bytes.byteLength <= maximum) return value;
  let length = maximum;
  while (length > 0 && (bytes[length]! & 0xc0) === 0x80) length--;
  return new TextDecoder().decode(bytes.subarray(0, length));
}
