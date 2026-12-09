import { looseBatchFolder } from '@lantern/protocol';
import { readPreference, transferSpeedLimit, words } from './preferences';
import { runHttpFiles, HttpFileProgress, HttpPauseController, HttpNetworkError, reconnectHttp, StallWatchdog } from '@lantern/transfer-core';
import { preflightNativeStorage } from './storage-preflight';
import { desktopSourceId } from './desktop-sources';
import { desktopBridge } from './desktop-bridge';
import { createGuestDrop, type DropSession } from './guest-drop';
import type { SignalingClient, ServerMessage } from '@lantern/client-sdk';
import { buildManifest, createSha256, ProgressTracker, type FileEntry, type Manifest, type ProgressSnapshot, type SourceTree } from '@lantern/transfer-core';
import { sourcePreview } from './sources';
import { nativeSourceHandle } from './android-storage';
import { LanternStorage } from './android-plugins';
import { nativeAndroid } from './server-url';
import { TransferTiming, type NativeFileTiming, type TransferTimingSummary } from './transfer-timing';

export type LanStreamOffer = Extract<ServerMessage, { type: 'lan-stream.offer' }>;
export interface HttpDownload { fileIndex: number; name: string; url: string; sha256: string; savedPath?: string; mime?: string; skipped?: boolean; size?: string; folderPath?: string; }
export interface HttpBatchResult { completed: number[]; failed: number[]; canceled: number[]; }
export class HttpBatchError extends Error {
  constructor(readonly result: HttpBatchResult, readonly cause: unknown) { super(cause instanceof Error ? cause.message : 'Direct LAN HTTP file failed'); }
}
class RemoteFileError extends Error {}
interface StreamHooks { stallMs?: number; progress: (progress: ProgressSnapshot) => void; state: (state: 'awaiting-consent' | 'declined') => void; timing?: (timing: TransferTimingSummary) => void; reconnecting?: (value: boolean) => void; batch?: (result: HttpBatchResult) => void; }
function reconnectState(changed: (value: boolean) => void = () => {}) {
  const files = new Set<number>();
  return (index: number, value: boolean) => { if (value) files.add(index); else files.delete(index); changed(files.size > 0); };
}
type StreamMessage = Extract<ServerMessage, { type: `lan-stream.${string}` }>;
function mailbox(client: SignalingClient, peer: string, session: string, signal: AbortSignal, pause: HttpPauseController, onProgress?: (message: Extract<StreamMessage, { type: 'lan-stream.progress' }>) => void, reconnecting: (value: boolean) => void = () => {}) {
  const messages = new Map<string, StreamMessage>();
  const waiters = new Set<() => void>();
  const wake = () => { for (const waiter of [...waiters]) waiter(); };
  let closed = false;
  const unsubscribe = client.onMessage((message) => {
    if (message.type === 'error' && message.code === 'SESSION_UNAVAILABLE' && message.sessionId === session) { closed = true; wake(); return; }
    if (message.type === 'session.closed' && message.sessionId === session && message.from === peer) { closed = true; wake(); return; }
    if (!message.type.startsWith('lan-stream.') || !('sessionId' in message) || message.sessionId !== session || !('from' in message) || message.from !== peer) return;
    const stream = message as StreamMessage;
    if (stream.type === 'lan-stream.progress') { onProgress?.(stream); return; }
    messages.set(`${stream.type}:${'fileIndex' in stream ? stream.fileIndex : ''}`, stream); wake();
  });
  let offlineSince = 0;
  const offline = client.onStatus((status) => {
    if (status === 'stopped') closed = true;
    if (status !== 'online') offlineSince ||= Date.now(); else offlineSince = 0;
    reconnecting(status !== 'online'); wake();
  });
  const aborted = () => wake(); signal.addEventListener('abort', aborted);
  return {
    async send(operation: () => void, waitingSignal = signal): Promise<void> {
      await reconnectHttp(waitingSignal, pause, async () => {
        if (!client.currentDevice) throw new HttpNetworkError('LAN signaling disconnected. Check Wi-Fi and retry.');
        operation();
      }, reconnecting);
    },
    async wait<T extends StreamMessage['type']>(type: T, fileIndex?: number, waitingSignal = signal): Promise<Extract<StreamMessage, { type: T }>> {
      const key = `${type}:${fileIndex ?? ''}`;
      let deadline = Date.now() + 20 * 60_000;
      while (true) {
        waitingSignal.throwIfAborted();
        if (pause.paused) deadline = Date.now() + 20 * 60_000;
        if (fileIndex !== undefined && messages.has(`lan-stream.failed:${fileIndex}`)) throw new RemoteFileError('Peer could not transfer this file');
        const message = messages.get(key);
        if (message) { messages.delete(key); return message as Extract<StreamMessage, { type: T }>; }
        if (closed || Date.now() >= deadline || offlineSince && Date.now() - offlineSince >= 25_000) throw new Error('Direct LAN HTTP session ended');
        await new Promise<void>((resolve) => {
          const done = () => { clearTimeout(timer); waiters.delete(done); waitingSignal.removeEventListener('abort', done); resolve(); };
          const timer = setTimeout(done, Math.min(1000, deadline - Date.now()));
          waiters.add(done); waitingSignal.addEventListener('abort', done, { once: true });
          if (waitingSignal.aborted) done();
        });
      }
    },
    close() { unsubscribe(); offline(); signal.removeEventListener('abort', aborted); wake(); messages.clear(); },
  };
}
export function lanStreamUrl(offer: LanStreamOffer, endpoint: string): string {
  const host = new URL(endpoint).hostname;
  const valid = offer.urls.filter((value) => {
    const url = new URL(value);
    return url.protocol === 'http:' && !url.username && !url.password && url.pathname === `/api/lan-stream/${offer.token}` && (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/u.test(url.hostname));
  });
  const connected = new URL(endpoint);
  if (connected.protocol === 'ws:' && (['localhost', '127.0.0.1', '[::1]'].includes(host) || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/u.test(host))) {
    connected.protocol = 'http:'; connected.port = valid[0] ? new URL(valid[0]).port : connected.port; connected.pathname = `/api/lan-stream/${offer.token}`; connected.search = ''; connected.hash = '';
    if (!connected.username && !connected.password && /^[A-Za-z0-9_-]{32}$/u.test(offer.token)) return connected.href;
  }
  const preferred = valid.find((value) => new URL(value).hostname === host) ?? valid.find((value) => !['localhost', '127.0.0.1', '[::1]'].includes(new URL(value).hostname));
  if (!preferred) throw new Error('No reachable direct LAN HTTP endpoint');
  return preferred;
}
export function attachmentUrl(base: string, sessionId: string, peerId: string, fileIndex: number): string {
  const url = new URL(base);
  url.searchParams.set('sessionId', sessionId); url.searchParams.set('peer', peerId); url.searchParams.set('fileIndex', String(fileIndex));
  return url.href;
}
async function upload(client: SignalingClient, tree: SourceTree, file: FileEntry, url: string, sessionId: string, signal: AbortSignal, progress: (bytes: bigint) => void, pause: HttpPauseController, reconnecting: (value: boolean) => void, stallMs?: number, onTiming?: (timing: NativeFileTiming) => void): Promise<string> {
  const source = tree.sources[file.fileIndex];
  const peerId = client.currentDevice?.id;
  if (!source || !peerId) throw new Error('Direct LAN HTTP source is unavailable');
  const handle = nativeSourceHandle(source);
  if (handle) {
    const operationId = `${sessionId}:${file.fileIndex}:upload`;
    const cancel = () => { void LanternStorage.cancelHttp({ operationId }).catch(() => undefined); };
    const listener = await LanternStorage.addListener?.('httpProgress', (event) => {
      if (event.operationId !== operationId) return;
      if (event.timing) onTiming?.(event.timing);
      if (event.reconnecting !== undefined) reconnecting(event.reconnecting);
    });
    const unpause = pause.subscribe((paused) => { void LanternStorage.setHttpPaused({ operationId, paused }).catch(() => undefined); });
    await pause.wait(signal);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      signal.throwIfAborted();
      const result = await LanternStorage.uploadHttp({ bytesPerSecond: transferSpeedLimit(), operationId, handle, url, peerId, sessionId, fileIndex: file.fileIndex });
      if (result.timing) onTiming?.(result.timing);
      signal.throwIfAborted();
      if (result.size !== file.size || !/^[0-9a-f]{64}$/u.test(result.sha256)) throw new Error('Invalid native upload receipt');
      return result.sha256;
    } finally { reconnecting(false); unpause(); signal.removeEventListener('abort', cancel); await listener?.remove().catch(() => undefined); }
  }
  const blob = sourcePreview(source);
  if (!blob || blob.size !== Number(file.size)) throw new Error('Direct LAN HTTP requires a File or native URI source');
  const digest = createSha256();
  let sha256: string;
  try {
    for (let offset = 0n; offset < source.size;) {
      signal.throwIfAborted();
      const bytes = await source.read(offset, 65536, signal);
      if (!bytes.length) throw new Error('Source ended early');
      digest.update(bytes); offset += BigInt(bytes.length);
    }
    sha256 = digest.digestHex();
  } finally { digest.destroy(); }
  await reconnectHttp(signal, pause, async (streamSignal) => {
    let head: Response;
    for (let attempt = 0; ; attempt++) {
      try { head = await fetch(url, { method: 'HEAD', signal: streamSignal, headers: { 'X-LanShare-Peer': peerId, 'X-LanShare-Session': sessionId, 'X-LanShare-File-Index': String(file.fileIndex) } }); }
      catch (error) { streamSignal.throwIfAborted(); if (error instanceof TypeError) throw new HttpNetworkError('LAN host unreachable. Check Wi-Fi and firewall.'); throw error; }
      if ([408, 502, 503, 504].includes(head.status)) throw new HttpNetworkError('LAN host temporarily unavailable');
      if (head.headers.get('Upload-In-Progress') !== 'true') break;
      if (attempt >= 20) throw new HttpNetworkError('Previous upload did not settle');
      await new Promise((resolve) => setTimeout(resolve, 50)); streamSignal.throwIfAborted();
    }
    const rawOffset = head.headers.get('Upload-Offset') ?? '';
    if (!head.ok || !/^(0|[1-9][0-9]*)$/u.test(rawOffset) || BigInt(rawOffset) > BigInt(file.size)) throw new Error('Invalid upload offset');
    const offset = Number(rawOffset);
    const completedHash = head.headers.get('X-LanShare-SHA256');
    if (completedHash) { if (completedHash !== sha256) throw new Error('Upload SHA-256 mismatch'); return; }
    await new Promise<void>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      let stalled = false;
      let watchdog: StallWatchdog | undefined;
      const cancel = () => { watchdog?.dispose(); xhr.abort(); reject(new DOMException('Cancelled', 'AbortError')); };
      const finish = (error?: Error) => { watchdog?.dispose(); streamSignal.removeEventListener('abort', cancel); if (error) reject(error); else resolve(); };
      xhr.open('POST', url); xhr.timeout = 20 * 60_000;
      xhr.setRequestHeader('Upload-Offset', rawOffset);
      const rate = transferSpeedLimit(); if (rate) xhr.setRequestHeader('X-LanShare-Speed-Limit', String(rate));
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.setRequestHeader('X-LanShare-Peer', peerId); xhr.setRequestHeader('X-LanShare-Session', sessionId);
      xhr.setRequestHeader('X-LanShare-File-Index', String(file.fileIndex)); xhr.setRequestHeader('X-LanShare-SHA256', sha256);
      xhr.upload.onprogress = (event) => { watchdog?.progress(event.loaded); progress(BigInt(offset + event.loaded)); };
      xhr.upload.onload = () => watchdog?.dispose();
      xhr.onerror = () => finish(new HttpNetworkError('LAN upload disconnected. Check Wi-Fi and firewall.'));
      xhr.ontimeout = () => finish(new HttpNetworkError('Direct LAN HTTP upload timed out'));
      xhr.onabort = () => finish(stalled ? new HttpNetworkError('LAN upload stalled') : new DOMException('Cancelled', 'AbortError'));
      xhr.onload = () => {
        try {
          if ([408, 502, 503, 504].includes(xhr.status)) { finish(new HttpNetworkError('LAN host temporarily unavailable')); return; }
          if (xhr.status === 507) { finish(new Error('Not enough storage: free some space and retry')); return; }
          const receipt = JSON.parse(xhr.responseText) as { size?: string; sha256?: string };
          if (xhr.status !== 201 || receipt.size !== file.size || receipt.sha256 !== sha256) throw new Error('Direct LAN HTTP SHA-256 mismatch');
          finish();
        } catch { finish(new Error('Direct LAN HTTP upload verification failed')); }
      };
      streamSignal.addEventListener('abort', cancel, { once: true });
      if (streamSignal.aborted) cancel();
      else {
        watchdog = new StallWatchdog(() => { stalled = true; xhr.abort(); }, stallMs);
        try { xhr.send(blob.slice(offset)); } catch (error) { finish(error instanceof Error ? error : new Error('HTTP upload failed')); }
      }
    });
  }, reconnecting);
  return sha256;
}
export async function sendLanHttp(client: SignalingClient, tree: SourceTree, peerId: string, transferId: string, sessionId: string, endpoint: string, signal: AbortSignal, hooks: StreamHooks, pause = new HttpPauseController()): Promise<void> {
  const timing = new TransferTiming(undefined, tree.manifest.fileCount);
  const result: HttpBatchResult = { completed: [], failed: [], canceled: [] };
  let selectedFiles: FileEntry[] = [];
  let failure: unknown;
  const reconnecting = reconnectState(hooks.reconnecting);
  let outcome: TransferTimingSummary['status'] | undefined;
  let tracker: ProgressTracker | undefined;
  const stopPause = pause.subscribe((paused) => tracker?.setPaused(paused));
  let aggregate: HttpFileProgress | undefined;
  const box = mailbox(client, peerId, sessionId, signal, pause, (event) => {
    const file = tree.manifest.entries.find((entry) => entry.kind === 'file' && entry.fileIndex === event.fileIndex);
    if (file?.kind === 'file') tracker?.update({ bytesTransferred: aggregate?.update(file.fileIndex, BigInt(event.bytes)) ?? 0n, currentFileIndex: event.fileIndex, currentFileName: file.path, state: 'transferring', verifiedFiles: aggregate?.verifiedFiles ?? 0 });
  }, (value) => reconnecting(-1, value));
  try {
    client.createLanStream(peerId, sessionId, transferId, [...tree.manifest.entries], tree.manifest.hash);
    const offer = await box.wait('lan-stream.offer');
    if (offer.transferId !== transferId || offer.manifestHash !== tree.manifest.hash) throw new Error('HTTP manifest mismatch');
    const url = lanStreamUrl(offer, endpoint); hooks.state('awaiting-consent');
    const response = await box.wait('lan-stream.response');
    if (!response.accept) { hooks.state('declined'); return; }
    const indices = response.acceptedFileIndices;
    const files = tree.manifest.entries.filter((entry): entry is FileEntry => entry.kind === 'file' && (!indices || indices.includes(entry.fileIndex)));
    selectedFiles = files;
    if (!files.length || indices && (new Set(indices).size !== indices.length || files.length !== indices.length)) throw new Error('Invalid HTTP selection');
    tracker = new ProgressTracker({ transferId, totalBytes: files.reduce((sum, file) => sum + BigInt(file.size), 0n), totalFiles: files.length, acceptedFileIndices: files.map((file) => file.fileIndex), onProgress: hooks.progress });
    timing.handshakeComplete(files.length);
    aggregate = new HttpFileProgress(files);
    const concurrent = !response.receiverPush && files.every((file) => !nativeSourceHandle(tree.sources[file.fileIndex]!));
    await runHttpFiles(files, signal, pause, async (file, signal) => {
      await box.send(() => {}, signal);
      tracker?.update({ bytesTransferred: aggregate?.update(file.fileIndex, 0n) ?? 0n, currentFileIndex: file.fileIndex, currentFileName: file.path, state: 'transferring', verifiedFiles: aggregate?.verifiedFiles ?? 0 });
      let drop: DropSession | undefined;
      try {
        // Android sources must stay in Kotlin for active LAN payloads, including hashing.
        if (nativeAndroid() && BigInt(file.size) >= 262_144n && !nativeSourceHandle(tree.sources[file.fileIndex]!)) throw new Error(words[readPreference('language') === 'ar' ? 'ar' : 'en'].nativeLanSourceRequired);
        let sha256: string;
        const desktop = nativeAndroid() ? undefined : desktopBridge();
        const diskFile = tree.sources[file.fileIndex] && sourcePreview(tree.sources[file.fileIndex]!);
        const sourceId = desktopSourceId(tree.sources[file.fileIndex]!);
        if (response.receiverPush && desktop?.uploadSource && (sourceId || diskFile instanceof File && desktop.hasDiskPath(diskFile))) {
          timing.execution(file.fileIndex, { path: 'desktop-http-upload', streams: 1 });
          const operationId = `${sessionId}:${file.fileIndex}:upload`;
          const self = client.currentDevice?.id; if (!self) throw new Error('Disconnected');
          const cancel = () => { void desktop.cancel(operationId).catch(() => undefined); };
          const unpause = pause.subscribe((paused) => { void desktop.setHttpPaused(operationId, paused).catch(() => undefined); });
          signal.addEventListener('abort', cancel, { once: true });
          try {
            await pause.wait(signal); signal.throwIfAborted();
            const receipt = await timing.measure(file.fileIndex, 'networkTransferMs', () => desktop.uploadSource!(sourceId ?? diskFile as File, { operationId, url, sessionId, peerId: self, fileIndex: file.fileIndex, size: file.size }));
            if (receipt.size !== file.size || !/^[0-9a-f]{64}$/u.test(receipt.sha256)) throw new Error('Invalid desktop upload receipt');
            sha256 = receipt.sha256;
          } finally { unpause(); signal.removeEventListener('abort', cancel); }
        } else if (desktop && (sourceId || diskFile instanceof File && desktop.hasDiskPath(diskFile))) {
          timing.execution(file.fileIndex, { path: 'desktop-disk-source' });
          await box.send(() => {}, signal);
      const self = client.currentDevice?.id; if (!self) throw new Error('Disconnected');
          const metadata = { sessionId, peerId: self, receiverId: peerId, fileIndex: file.fileIndex, path: file.path, size: file.size };
          const registered = await timing.measure(file.fileIndex, 'hashAndPublishMs', () => sourceId ? desktop.registerDiskSource(sourceId, metadata) : desktop.registerSource(diskFile as File, metadata));
          signal.throwIfAborted();
          sha256 = registered.sha256;
          await box.send(() => client.publishLanStream(peerId, sessionId, transferId, file.fileIndex, sha256, registered.sourceUrl), signal);
        } else if (!response.receiverPush && nativeSourceHandle(tree.sources[file.fileIndex]!) && client.currentDevices.find((peer) => peer.id === peerId)?.os === 'Android') {
          timing.execution(file.fileIndex, { path: 'kotlin-direct-pull' });
          const source = tree.sources[file.fileIndex]!;
          const single: SourceTree = { manifest: buildManifest([...tree.manifest.entries.filter((entry) => entry.kind === 'directory' && file.path.startsWith(entry.path + '/')), { ...file, fileIndex: 0 }]), sources: [source], close: async () => {} };
          drop = await createGuestDrop(single, true); signal.throwIfAborted();
          if (!drop.sha256 || !/^[0-9a-f]{64}$/u.test(drop.sha256) || !drop.urls[0]) throw new Error('Missing direct-pull SHA-256');
          sha256 = drop.sha256;
          const sourceUrl = drop.urls[0];
          await box.send(() => client.publishLanStream(peerId, sessionId, transferId, file.fileIndex, sha256, sourceUrl), signal);
        } else {
          timing.execution(file.fileIndex, { path: nativeSourceHandle(tree.sources[file.fileIndex]!) ? 'kotlin-upload' : 'webview-xhr-upload' });
          let nativeTiming: NativeFileTiming | undefined;
          try {
            sha256 = await timing.measure(file.fileIndex, 'networkTransferMs', () => upload(client, tree, file, url, sessionId, signal, (bytes) => tracker?.update({ bytesTransferred: aggregate?.update(file.fileIndex, bytes) ?? 0n, currentFileIndex: file.fileIndex, currentFileName: file.path, state: 'transferring', verifiedFiles: aggregate?.verifiedFiles ?? 0 }), pause, (value) => reconnecting(file.fileIndex, value), hooks.stallMs, (value) => { nativeTiming = value; }));
          } finally { if (nativeTiming) timing.native(file.fileIndex, nativeTiming); }
        }
        const receipt = await timing.measure(file.fileIndex, 'networkTransferMs', () => box.wait('lan-stream.received', file.fileIndex, signal));
        await pause.wait(signal);
        if (receipt.sha256 !== sha256) throw new Error('Receiver SHA-256 mismatch');
      } finally { await drop?.stop().catch(() => undefined); }
      result.completed.push(file.fileIndex);
      const bytesTransferred = aggregate?.complete(file.fileIndex) ?? 0n;
      const verifiedFiles = aggregate?.verifiedFiles ?? 0;
      tracker?.update({ bytesTransferred, currentFileIndex: file.fileIndex, currentFileName: file.path, state: verifiedFiles === files.length ? 'complete' : 'transferring', verifiedFiles }, verifiedFiles === files.length);
    }, concurrent ? 4 : 1, (file, error) => {
      result.failed.push(file.fileIndex); failure ??= error;
      if (!(error instanceof RemoteFileError) && client.currentDevice) client.failLanStream(peerId, sessionId, transferId, file.fileIndex);
    });
    hooks.batch?.(result);
    if (result.failed.length) throw new HttpBatchError(result, failure);
    outcome = 'complete';
  } catch (error) {
    if (signal.aborted && selectedFiles.length) {
      result.canceled = selectedFiles.filter((file) => !result.completed.includes(file.fileIndex) && !result.failed.includes(file.fileIndex)).map((file) => file.fileIndex);
      hooks.batch?.(result);
    } else if (!signal.aborted) outcome = 'failed';
    throw error;
  }
  finally { stopPause(); box.close(); tracker?.dispose(); if (outcome) hooks.timing?.(timing.finish(outcome, aggregate?.transferredBytes ?? 0n)); }
}
export function streamManifest(offer: LanStreamOffer): Manifest {
  const manifest = buildManifest(offer.entries);
  if (manifest.hash !== offer.manifestHash || !manifest.fileCount) throw new Error('Invalid HTTP manifest');
  return manifest;
}
export async function receiveLanHttp(client: SignalingClient, offer: LanStreamOffer, manifest: Manifest, endpoint: string, signal: AbortSignal, consent: () => Promise<false | number[]>, progress: (progress: ProgressSnapshot) => void, ready: (files: HttpDownload[], published?: { uri: string; mime: string }) => void, pause = new HttpPauseController(), onTiming?: (timing: TransferTimingSummary) => void, onReconnecting?: (value: boolean) => void, onBatch?: (result: HttpBatchResult) => void): Promise<void> {
  const timing = new TransferTiming(undefined, manifest.fileCount);
  const result: HttpBatchResult = { completed: [], failed: [], canceled: [] };
  let selectedFiles: FileEntry[] = [];
  let failure: unknown;
  const reconnecting = reconnectState(onReconnecting);
  let outcome: TransferTimingSummary['status'] | undefined;
  let tracker: ProgressTracker | undefined;
  const stopPause = pause.subscribe((paused) => tracker?.setPaused(paused));
  let aggregate: HttpFileProgress | undefined;
  const box = mailbox(client, offer.from, offer.sessionId, signal, pause, (event) => {
    const file = manifest.entries.find((entry) => entry.kind === 'file' && entry.fileIndex === event.fileIndex);
    if (file?.kind === 'file') tracker?.update({ bytesTransferred: aggregate?.update(file.fileIndex, BigInt(event.bytes)) ?? 0n, currentFileIndex: event.fileIndex, currentFileName: file.path, state: 'transferring', verifiedFiles: aggregate?.verifiedFiles ?? 0 });
  }, (value) => reconnecting(-1, value));
  try {
    const base = lanStreamUrl(offer, endpoint);
    const indices = await consent(); signal.throwIfAborted();
    if (indices) await preflightNativeStorage(manifest, indices);
    signal.throwIfAborted();
    const receiverPush = (nativeAndroid() || Boolean(desktopBridge()?.uploadSource)) && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(endpoint).hostname);
    client.respondLanStream(offer.from, offer.sessionId, offer.transferId, indices !== false, indices || undefined, receiverPush);
    if (!indices) return;
    const files = manifest.entries.filter((entry): entry is FileEntry => entry.kind === 'file' && indices.includes(entry.fileIndex));
    selectedFiles = files;
    tracker = new ProgressTracker({ transferId: offer.transferId, totalBytes: files.reduce((sum, file) => sum + BigInt(file.size), 0n), totalFiles: files.length, acceptedFileIndices: indices, onProgress: progress });
    const requestedFolder = nativeAndroid() ? looseBatchFolder(files.map((file) => file.path), readPreference('groupLooseFiles') !== 'false') : undefined;
    const batchFolder = requestedFolder ? (await LanternStorage.reserveReceiveFolder?.({ name: requestedFolder }))?.folder ?? requestedFolder : undefined;
    signal.throwIfAborted();
    const batchTotalBytes = files.reduce((sum, entry) => sum + BigInt(entry.size), 0n).toString();
    const downloads: HttpDownload[] = []; let published: { uri: string; mime: string } | undefined;
    timing.handshakeComplete(files.length);
    aggregate = new HttpFileProgress(files);
    await runHttpFiles(files, signal, pause, async (file, signal) => {
      const complete = await timing.measure(file.fileIndex, 'networkTransferMs', () => box.wait('lan-stream.complete', file.fileIndex, signal));
      await box.send(() => {}, signal);
      const self = client.currentDevice?.id; if (!self) throw new Error('Disconnected');
      const url = complete.sourceUrl ?? attachmentUrl(base, offer.sessionId, self, file.fileIndex);
      if (complete.sourceUrl) {
        const source = new URL(complete.sourceUrl);
        if (!(nativeAndroid() || desktopBridge()) || source.protocol !== 'http:' || source.username || source.password || !/^\/(?:drop|api\/lan-stream)\/[A-Za-z0-9_-]{32}$/u.test(source.pathname) || !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/u.test(source.hostname)) throw new Error('Invalid native direct pull');
      }
      const desktop = desktopBridge();
      if (desktop) {
        timing.execution(file.fileIndex, { path: 'desktop-download' });
        const operationId = `${offer.sessionId}:${file.fileIndex}:download`;
        const cancel = () => { void desktop.cancel(operationId).catch(() => undefined); };
        const stopProgress = desktop.onProgress((event) => {
          if (event.operationId !== operationId) return;
          if (event.reconnecting !== undefined) reconnecting(file.fileIndex, event.reconnecting);
          if (Number.isFinite(event.bytes)) tracker?.update({ bytesTransferred: aggregate?.update(file.fileIndex, BigInt(event.bytes)) ?? 0n, currentFileIndex: file.fileIndex, currentFileName: file.path, state: 'transferring', verifiedFiles: aggregate?.verifiedFiles ?? 0 });
        });
        const unpause = pause.subscribe((paused) => { void desktop.setHttpPaused(operationId, paused).catch(() => undefined); });
        await pause.wait(signal);
        signal.addEventListener('abort', cancel, { once: true });
        try {
          signal.throwIfAborted();
          const receipt = await timing.measure(file.fileIndex, 'networkTransferMs', () => desktop.download({ operationId, url, path: file.path, size: file.size, sha256: complete.sha256, senderName: client.currentDevices?.find((peer) => peer.id === offer.from)?.name ?? '', batchPaths: files.map((entry) => entry.path) }));
          if (receipt.execution) timing.execution(file.fileIndex, receipt.execution);
          signal.throwIfAborted();
          downloads.push({ fileIndex: file.fileIndex, name: file.path, url, sha256: complete.sha256, savedPath: receipt.savedPath, mime: file.mime, size: file.size, ...(receipt.folderPath ? { folderPath: receipt.folderPath } : {}), ...(receipt.skipped ? { skipped: true } : {}) });
        } finally { reconnecting(file.fileIndex, false); unpause(); stopProgress(); signal.removeEventListener('abort', cancel); }
      } else if (nativeAndroid()) {
        timing.execution(file.fileIndex, { path: 'kotlin-download' });
        const operationId = `${offer.sessionId}:${file.fileIndex}:download`;
        let nativeTiming: NativeFileTiming | undefined;
        const cancel = () => { void LanternStorage.cancelHttp({ operationId }).catch(() => undefined); };
        const listener = await LanternStorage.addListener?.('httpProgress', (event) => {
          if (event.operationId !== operationId) return;
          if (event.timing) nativeTiming = event.timing;
          if (event.reconnecting !== undefined) reconnecting(file.fileIndex, event.reconnecting);
          if (/^(0|[1-9][0-9]*)$/u.test(event.bytes) && BigInt(event.bytes) <= BigInt(file.size)) tracker?.update({ bytesTransferred: aggregate?.update(file.fileIndex, BigInt(event.bytes)) ?? 0n, currentFileIndex: file.fileIndex, currentFileName: file.path, state: 'transferring', verifiedFiles: aggregate?.verifiedFiles ?? 0 });
        });
        const unpause = pause.subscribe((paused) => { void LanternStorage.setHttpPaused({ operationId, paused }).catch(() => undefined); });
        await pause.wait(signal);
        signal.addEventListener('abort', cancel, { once: true });
        try {
          signal.throwIfAborted();
          const receipt = await timing.measure(file.fileIndex, 'networkTransferMs', () => LanternStorage.downloadHttp({ bytesPerSecond: transferSpeedLimit(), batchId: offer.sessionId, batchTotalBytes, batchFiles: files.length, operationId, url, path: batchFolder ? `${batchFolder}/${file.path}` : file.path, size: file.size, mime: file.mime, sha256: complete.sha256 }));
          nativeTiming = receipt.timing ?? nativeTiming;
          signal.throwIfAborted();
          if (receipt.sha256 !== complete.sha256 || receipt.size !== file.size) throw new Error('Native download verification failed');
          published = { uri: receipt.uri, mime: file.mime };
          downloads.push({ fileIndex: file.fileIndex, name: file.path, url, sha256: complete.sha256, savedPath: receipt.uri, mime: file.mime, size: file.size, folderPath: receipt.path.slice(0, receipt.path.lastIndexOf('/')) });
        } finally {
          reconnecting(file.fileIndex, false);
          if (nativeTiming) timing.native(file.fileIndex, nativeTiming);
          unpause(); signal.removeEventListener('abort', cancel); await listener?.remove().catch(() => undefined);
        }
      } else {
        timing.execution(file.fileIndex, { path: 'browser-download' });
        downloads.push({ fileIndex: file.fileIndex, name: file.path, url, size: file.size, sha256: complete.sha256 });
      }
      await pause.wait(signal);
      await box.send(() => client.confirmLanStream(offer.from, offer.sessionId, offer.transferId, file.fileIndex, complete.sha256), signal);
      result.completed.push(file.fileIndex);
      const bytesTransferred = aggregate?.complete(file.fileIndex) ?? 0n;
      const verifiedFiles = aggregate?.verifiedFiles ?? 0;
      tracker?.update({ bytesTransferred, currentFileIndex: file.fileIndex, currentFileName: file.path, state: verifiedFiles === files.length ? 'completing' : 'transferring', verifiedFiles }, verifiedFiles === files.length);
    }, nativeAndroid() ? 1 : 4, (file, error) => {
      result.failed.push(file.fileIndex); failure ??= error;
      if (!(error instanceof RemoteFileError) && client.currentDevice) client.failLanStream(offer.from, offer.sessionId, offer.transferId, file.fileIndex);
    });
    onBatch?.(result);
    downloads.sort((a, b) => a.fileIndex - b.fileIndex);
    ready(downloads, published);
    if (result.failed.length) throw new HttpBatchError(result, failure);
    outcome = 'complete';
  } catch (error) {
    if (signal.aborted && selectedFiles.length) {
      result.canceled = selectedFiles.filter((file) => !result.completed.includes(file.fileIndex) && !result.failed.includes(file.fileIndex)).map((file) => file.fileIndex);
      onBatch?.(result);
    } else if (!signal.aborted) outcome = 'failed';
    throw error;
  }
  finally { stopPause(); box.close(); tracker?.dispose(); if (outcome) onTiming?.(timing.finish(outcome, aggregate?.transferredBytes ?? 0n)); }
}
