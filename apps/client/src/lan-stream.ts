import { runHttpFiles, HttpFileProgress, HttpPauseController } from '@lantern/transfer-core';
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
export interface HttpDownload { fileIndex: number; name: string; url: string; sha256: string; savedPath?: string; mime?: string; skipped?: boolean; }
interface StreamHooks { progress: (progress: ProgressSnapshot) => void; state: (state: 'awaiting-consent' | 'declined') => void; timing?: (timing: TransferTimingSummary) => void; }
type StreamMessage = Extract<ServerMessage, { type: `lan-stream.${string}` }>;
function mailbox(client: SignalingClient, peer: string, session: string, signal: AbortSignal, pause: HttpPauseController, onProgress?: (message: Extract<StreamMessage, { type: 'lan-stream.progress' }>) => void) {
  const messages = new Map<string, StreamMessage>();
  const waiters = new Set<() => void>();
  const wake = () => { for (const waiter of [...waiters]) waiter(); };
  let closed = false;
  const unsubscribe = client.onMessage((message) => {
    if (message.type === 'error' && message.code === 'SESSION_UNAVAILABLE') { closed = true; wake(); return; }
    if (message.type === 'session.closed' && message.sessionId === session && message.from === peer) { closed = true; wake(); return; }
    if (!message.type.startsWith('lan-stream.') || !('sessionId' in message) || message.sessionId !== session || !('from' in message) || message.from !== peer) return;
    const stream = message as StreamMessage;
    if (stream.type === 'lan-stream.progress') { onProgress?.(stream); return; }
    messages.set(`${stream.type}:${'fileIndex' in stream ? stream.fileIndex : ''}`, stream); wake();
  });
  const offline = client.onStatus((status) => { if (status !== 'online') { closed = true; wake(); } });
  const aborted = () => wake(); signal.addEventListener('abort', aborted);
  return {
    async wait<T extends StreamMessage['type']>(type: T, fileIndex?: number, waitingSignal = signal): Promise<Extract<StreamMessage, { type: T }>> {
      const key = `${type}:${fileIndex ?? ''}`;
      let deadline = Date.now() + 20 * 60_000;
      while (true) {
        waitingSignal.throwIfAborted();
        if (pause.paused) deadline = Date.now() + 20 * 60_000;
        const message = messages.get(key);
        if (message) { messages.delete(key); return message as Extract<StreamMessage, { type: T }>; }
        if (closed || Date.now() >= deadline) throw new Error('Direct LAN HTTP session ended');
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
async function upload(client: SignalingClient, tree: SourceTree, file: FileEntry, url: string, sessionId: string, signal: AbortSignal, progress: (bytes: bigint) => void, pause: HttpPauseController): Promise<string> {
  const source = tree.sources[file.fileIndex];
  const peerId = client.currentDevice?.id;
  if (!source || !peerId) throw new Error('Direct LAN HTTP source is unavailable');
  const handle = nativeSourceHandle(source);
  if (handle) {
    const operationId = `${sessionId}:${file.fileIndex}:upload`;
    const cancel = () => { void LanternStorage.cancelHttp({ operationId }).catch(() => undefined); };
    const listener = await LanternStorage.addListener?.('httpProgress', (event) => {
      if (event.operationId === operationId && /^(0|[1-9][0-9]*)$/u.test(event.bytes) && BigInt(event.bytes) <= BigInt(file.size)) progress(BigInt(event.bytes));
    });
    const unpause = pause.subscribe((paused) => { void LanternStorage.setHttpPaused({ operationId, paused }).catch(() => undefined); });
    await pause.wait(signal);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      signal.throwIfAborted();
      const result = await LanternStorage.uploadHttp({ operationId, handle, url, peerId, sessionId, fileIndex: file.fileIndex });
      signal.throwIfAborted();
      if (result.size !== file.size || !/^[0-9a-f]{64}$/u.test(result.sha256)) throw new Error('Invalid native upload receipt');
      return result.sha256;
    } finally { unpause(); signal.removeEventListener('abort', cancel); await listener?.remove().catch(() => undefined); }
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
  await pause.run(signal, async (streamSignal) => {
  for (let failure = 0; ; failure++) {
  try {
  let head: Response;
  for (let attempt = 0; ; attempt++) {
    head = await fetch(url, { method: 'HEAD', signal: streamSignal, headers: { 'X-LanShare-Peer': peerId, 'X-LanShare-Session': sessionId, 'X-LanShare-File-Index': String(file.fileIndex) } });
    if (head.headers.get('Upload-In-Progress') !== 'true') break;
    if (attempt >= 20) throw new Error('Previous upload did not settle');
    await new Promise((resolve) => setTimeout(resolve, 50)); streamSignal.throwIfAborted();
  }
  const rawOffset = head.headers.get('Upload-Offset') ?? '';
  if (!head.ok || !/^(0|[1-9][0-9]*)$/u.test(rawOffset) || BigInt(rawOffset) > BigInt(file.size)) throw new Error('Invalid upload offset');
  const offset = Number(rawOffset);
  const completedHash = head.headers.get('X-LanShare-SHA256');
  if (completedHash) { if (completedHash !== sha256) throw new Error('Upload SHA-256 mismatch'); return; }
  await new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const cancel = () => { xhr.abort(); reject(new DOMException('Cancelled', 'AbortError')); };
    const finish = (error?: Error) => { streamSignal.removeEventListener('abort', cancel); if (error) reject(error); else resolve(); };
    xhr.open('POST', url); xhr.timeout = 20 * 60_000;
    xhr.setRequestHeader('Upload-Offset', rawOffset);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-LanShare-Peer', peerId); xhr.setRequestHeader('X-LanShare-Session', sessionId);
    xhr.setRequestHeader('X-LanShare-File-Index', String(file.fileIndex)); xhr.setRequestHeader('X-LanShare-SHA256', sha256);
    xhr.upload.onprogress = (event) => progress(BigInt(offset + event.loaded));
    xhr.onerror = () => finish(new Error('Direct LAN HTTP upload failed'));
    xhr.ontimeout = () => finish(new Error('Direct LAN HTTP upload timed out'));
    xhr.onabort = () => finish(new DOMException('Cancelled', 'AbortError'));
    xhr.onload = () => {
      try {
        const receipt = JSON.parse(xhr.responseText) as { size?: string; sha256?: string };
        if (xhr.status !== 201 || receipt.size !== file.size || receipt.sha256 !== sha256) throw new Error('Direct LAN HTTP SHA-256 mismatch');
        finish();
      } catch { finish(new Error('Direct LAN HTTP upload verification failed')); }
    };
    streamSignal.addEventListener('abort', cancel, { once: true });
    if (streamSignal.aborted) cancel(); else xhr.send(blob.slice(offset));
  });
  break;
  } catch (error) {
    streamSignal.throwIfAborted();
    if (failure >= 5) throw error;
    await new Promise<void>((resolve, reject) => {
      const abort = () => { clearTimeout(timer); reject(streamSignal.reason); };
      const timer = setTimeout(() => { streamSignal.removeEventListener('abort', abort); resolve(); }, Math.min(250 * 2 ** failure, 4000));
      streamSignal.addEventListener('abort', abort, { once: true });
      if (streamSignal.aborted) abort();
    });
  }
  }
  });
  return sha256;
}
export async function sendLanHttp(client: SignalingClient, tree: SourceTree, peerId: string, transferId: string, sessionId: string, endpoint: string, signal: AbortSignal, hooks: StreamHooks, pause = new HttpPauseController()): Promise<void> {
  const timing = new TransferTiming(undefined, tree.manifest.fileCount);
  let outcome: TransferTimingSummary['status'] | undefined;
  let tracker: ProgressTracker | undefined;
  const stopPause = pause.subscribe((paused) => tracker?.setPaused(paused));
  let aggregate: HttpFileProgress | undefined;
  const box = mailbox(client, peerId, sessionId, signal, pause, (event) => {
    const file = tree.manifest.entries.find((entry) => entry.kind === 'file' && entry.fileIndex === event.fileIndex);
    if (file?.kind === 'file') tracker?.update({ bytesTransferred: aggregate?.update(file.fileIndex, BigInt(event.bytes)) ?? 0n, currentFileIndex: event.fileIndex, currentFileName: file.path, state: 'transferring', verifiedFiles: aggregate?.verifiedFiles ?? 0 });
  });
  try {
    client.createLanStream(peerId, sessionId, transferId, [...tree.manifest.entries], tree.manifest.hash);
    const offer = await box.wait('lan-stream.offer');
    if (offer.transferId !== transferId || offer.manifestHash !== tree.manifest.hash) throw new Error('HTTP manifest mismatch');
    const url = lanStreamUrl(offer, endpoint); hooks.state('awaiting-consent');
    const response = await box.wait('lan-stream.response');
    if (!response.accept) { hooks.state('declined'); return; }
    const indices = response.acceptedFileIndices;
    const files = tree.manifest.entries.filter((entry): entry is FileEntry => entry.kind === 'file' && (!indices || indices.includes(entry.fileIndex)));
    if (!files.length || indices && (new Set(indices).size !== indices.length || files.length !== indices.length)) throw new Error('Invalid HTTP selection');
    tracker = new ProgressTracker({ transferId, totalBytes: files.reduce((sum, file) => sum + BigInt(file.size), 0n), totalFiles: files.length, acceptedFileIndices: files.map((file) => file.fileIndex), onProgress: hooks.progress });
    timing.handshakeComplete(files.length);
    aggregate = new HttpFileProgress(files);
    const concurrent = files.every((file) => !nativeSourceHandle(tree.sources[file.fileIndex]!));
    await runHttpFiles(files, signal, pause, async (file, signal) => {
      tracker?.update({ bytesTransferred: aggregate?.update(file.fileIndex, 0n) ?? 0n, currentFileIndex: file.fileIndex, currentFileName: file.path, state: 'transferring', verifiedFiles: aggregate?.verifiedFiles ?? 0 });
      let drop: DropSession | undefined;
      try {
        let sha256: string;
        const desktop = desktopBridge();
        const diskFile = tree.sources[file.fileIndex] && sourcePreview(tree.sources[file.fileIndex]!);
        const sourceId = desktopSourceId(tree.sources[file.fileIndex]!);
        if (desktop && (sourceId || diskFile instanceof File && desktop.hasDiskPath(diskFile))) {
          const self = client.currentDevice?.id; if (!self) throw new Error('Disconnected');
          const metadata = { sessionId, peerId: self, receiverId: peerId, fileIndex: file.fileIndex, path: file.path, size: file.size };
          const registered = await timing.measure(file.fileIndex, 'hashAndPublishMs', () => sourceId ? desktop.registerDiskSource(sourceId, metadata) : desktop.registerSource(diskFile as File, metadata));
          signal.throwIfAborted();
          sha256 = registered.sha256;
          client.publishLanStream(peerId, sessionId, transferId, file.fileIndex, sha256, registered.sourceUrl);
        } else if (nativeSourceHandle(tree.sources[file.fileIndex]!) && client.currentDevices.find((peer) => peer.id === peerId)?.os === 'Android') {
          const source = tree.sources[file.fileIndex]!;
          const single: SourceTree = { manifest: buildManifest([...tree.manifest.entries.filter((entry) => entry.kind === 'directory' && file.path.startsWith(entry.path + '/')), { ...file, fileIndex: 0 }]), sources: [source], close: async () => {} };
          drop = await createGuestDrop(single, true, false); signal.throwIfAborted();
          if (!drop.sha256 || !/^[0-9a-f]{64}$/u.test(drop.sha256) || !drop.urls[0]) throw new Error('Missing direct-pull SHA-256');
          sha256 = drop.sha256;
          client.publishLanStream(peerId, sessionId, transferId, file.fileIndex, sha256, drop.urls[0]);
        } else sha256 = await timing.measure(file.fileIndex, 'networkTransferMs', () => upload(client, tree, file, url, sessionId, signal, (bytes) => tracker?.update({ bytesTransferred: aggregate?.update(file.fileIndex, bytes) ?? 0n, currentFileIndex: file.fileIndex, currentFileName: file.path, state: 'transferring', verifiedFiles: aggregate?.verifiedFiles ?? 0 }), pause));
        const receipt = await timing.measure(file.fileIndex, 'networkTransferMs', () => box.wait('lan-stream.received', file.fileIndex, signal));
        await pause.wait(signal);
        if (receipt.sha256 !== sha256) throw new Error('Receiver SHA-256 mismatch');
      } finally { await drop?.stop().catch(() => undefined); }
      const bytesTransferred = aggregate?.complete(file.fileIndex) ?? 0n;
      const verifiedFiles = aggregate?.verifiedFiles ?? 0;
      tracker?.update({ bytesTransferred, currentFileIndex: file.fileIndex, currentFileName: file.path, state: verifiedFiles === files.length ? 'complete' : 'transferring', verifiedFiles }, verifiedFiles === files.length);
    }, concurrent ? 4 : 1);
    outcome = 'complete';
  } catch (error) { if (!signal.aborted) outcome = 'failed'; throw error; }
  finally { stopPause(); box.close(); tracker?.dispose(); if (outcome) hooks.timing?.(timing.finish(outcome, aggregate?.transferredBytes ?? 0n)); }
}
export function streamManifest(offer: LanStreamOffer): Manifest {
  const manifest = buildManifest(offer.entries);
  if (manifest.hash !== offer.manifestHash || !manifest.fileCount) throw new Error('Invalid HTTP manifest');
  return manifest;
}
export async function receiveLanHttp(client: SignalingClient, offer: LanStreamOffer, manifest: Manifest, endpoint: string, signal: AbortSignal, consent: () => Promise<false | number[]>, progress: (progress: ProgressSnapshot) => void, ready: (files: HttpDownload[], published?: { uri: string; mime: string }) => void, pause = new HttpPauseController(), onTiming?: (timing: TransferTimingSummary) => void): Promise<void> {
  const timing = new TransferTiming(undefined, manifest.fileCount);
  let outcome: TransferTimingSummary['status'] | undefined;
  let tracker: ProgressTracker | undefined;
  const stopPause = pause.subscribe((paused) => tracker?.setPaused(paused));
  let aggregate: HttpFileProgress | undefined;
  const box = mailbox(client, offer.from, offer.sessionId, signal, pause, (event) => {
    const file = manifest.entries.find((entry) => entry.kind === 'file' && entry.fileIndex === event.fileIndex);
    if (file?.kind === 'file') tracker?.update({ bytesTransferred: aggregate?.update(file.fileIndex, BigInt(event.bytes)) ?? 0n, currentFileIndex: event.fileIndex, currentFileName: file.path, state: 'transferring', verifiedFiles: aggregate?.verifiedFiles ?? 0 });
  });
  try {
    const base = lanStreamUrl(offer, endpoint);
    const indices = await consent(); signal.throwIfAborted();
    if (indices) await preflightNativeStorage(manifest, indices);
    signal.throwIfAborted();
    client.respondLanStream(offer.from, offer.sessionId, offer.transferId, indices !== false, indices || undefined);
    if (!indices) return;
    const files = manifest.entries.filter((entry): entry is FileEntry => entry.kind === 'file' && indices.includes(entry.fileIndex));
    tracker = new ProgressTracker({ transferId: offer.transferId, totalBytes: files.reduce((sum, file) => sum + BigInt(file.size), 0n), totalFiles: files.length, acceptedFileIndices: indices, onProgress: progress });
    const batchTotalBytes = files.reduce((sum, entry) => sum + BigInt(entry.size), 0n).toString();
    const downloads: HttpDownload[] = []; let published: { uri: string; mime: string } | undefined;
    timing.handshakeComplete(files.length);
    aggregate = new HttpFileProgress(files);
    await runHttpFiles(files, signal, pause, async (file, signal) => {
      const complete = await timing.measure(file.fileIndex, 'networkTransferMs', () => box.wait('lan-stream.complete', file.fileIndex, signal));
      const self = client.currentDevice?.id; if (!self) throw new Error('Disconnected');
      const url = complete.sourceUrl ?? attachmentUrl(base, offer.sessionId, self, file.fileIndex);
      if (complete.sourceUrl) {
        const source = new URL(complete.sourceUrl);
        if (!(nativeAndroid() || desktopBridge()) || source.protocol !== 'http:' || source.username || source.password || !/^\/(?:drop|api\/lan-stream)\/[A-Za-z0-9_-]{32}$/u.test(source.pathname) || !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/u.test(source.hostname)) throw new Error('Invalid native direct pull');
      }
      const desktop = desktopBridge();
      if (desktop) {
        const operationId = `${offer.sessionId}:${file.fileIndex}:download`;
        const cancel = () => { void desktop.cancel(operationId).catch(() => undefined); };
        const stopProgress = desktop.onProgress((event) => {
          if (event.operationId === operationId) tracker?.update({ bytesTransferred: aggregate?.update(file.fileIndex, BigInt(event.bytes)) ?? 0n, currentFileIndex: file.fileIndex, currentFileName: file.path, state: 'transferring', verifiedFiles: aggregate?.verifiedFiles ?? 0 });
        });
        const unpause = pause.subscribe((paused) => { void desktop.setHttpPaused(operationId, paused).catch(() => undefined); });
        await pause.wait(signal);
        signal.addEventListener('abort', cancel, { once: true });
        try {
          signal.throwIfAborted();
          const receipt = await timing.measure(file.fileIndex, 'networkTransferMs', () => desktop.download({ operationId, url, path: file.path, size: file.size, sha256: complete.sha256 }));
          signal.throwIfAborted();
          downloads.push({ fileIndex: file.fileIndex, name: file.path, url, sha256: complete.sha256, savedPath: receipt.savedPath, mime: file.mime, ...(receipt.skipped ? { skipped: true } : {}) });
        } finally { unpause(); stopProgress(); signal.removeEventListener('abort', cancel); }
      } else if (nativeAndroid()) {
        const operationId = `${offer.sessionId}:${file.fileIndex}:download`;
        let nativeTiming: NativeFileTiming | undefined;
        const cancel = () => { void LanternStorage.cancelHttp({ operationId }).catch(() => undefined); };
        const listener = await LanternStorage.addListener?.('httpProgress', (event) => {
          if (event.operationId !== operationId) return;
          if (event.timing) nativeTiming = event.timing;
          if (/^(0|[1-9][0-9]*)$/u.test(event.bytes) && BigInt(event.bytes) <= BigInt(file.size)) tracker?.update({ bytesTransferred: aggregate?.update(file.fileIndex, BigInt(event.bytes)) ?? 0n, currentFileIndex: file.fileIndex, currentFileName: file.path, state: 'transferring', verifiedFiles: aggregate?.verifiedFiles ?? 0 });
        });
        const unpause = pause.subscribe((paused) => { void LanternStorage.setHttpPaused({ operationId, paused }).catch(() => undefined); });
        await pause.wait(signal);
        signal.addEventListener('abort', cancel, { once: true });
        try {
          signal.throwIfAborted();
          const receipt = await timing.measure(file.fileIndex, 'networkTransferMs', () => LanternStorage.downloadHttp({ batchId: offer.sessionId, batchTotalBytes, batchFiles: files.length, operationId, url, path: file.path, size: file.size, mime: file.mime, sha256: complete.sha256 }));
          nativeTiming = receipt.timing ?? nativeTiming;
          signal.throwIfAborted();
          if (receipt.sha256 !== complete.sha256 || receipt.size !== file.size) throw new Error('Native download verification failed');
          published = { uri: receipt.uri, mime: file.mime };
          downloads.push({ fileIndex: file.fileIndex, name: file.path, url, sha256: complete.sha256, savedPath: receipt.uri, mime: file.mime });
        } finally {
          if (nativeTiming) timing.native(file.fileIndex, nativeTiming);
          unpause(); signal.removeEventListener('abort', cancel); await listener?.remove().catch(() => undefined);
        }
      } else downloads.push({ fileIndex: file.fileIndex, name: file.path, url, sha256: complete.sha256 });
      await pause.wait(signal);
      client.confirmLanStream(offer.from, offer.sessionId, offer.transferId, file.fileIndex, complete.sha256);
      const bytesTransferred = aggregate?.complete(file.fileIndex) ?? 0n;
      const verifiedFiles = aggregate?.verifiedFiles ?? 0;
      tracker?.update({ bytesTransferred, currentFileIndex: file.fileIndex, currentFileName: file.path, state: verifiedFiles === files.length ? 'completing' : 'transferring', verifiedFiles }, verifiedFiles === files.length);
    });
    downloads.sort((a, b) => a.fileIndex - b.fileIndex);
    ready(downloads, published);
    outcome = 'complete';
  } catch (error) { if (!signal.aborted) outcome = 'failed'; throw error; }
  finally { stopPause(); box.close(); tracker?.dispose(); if (outcome) onTiming?.(timing.finish(outcome, aggregate?.transferredBytes ?? 0n)); }
}
