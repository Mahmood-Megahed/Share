import { readDeviceName, persistDeviceName } from './device-name';
import { cachedLanDiscovery, rememberLanHost } from './last-lan-host';
import { HttpPauseController } from '@lantern/transfer-core';
import { autoCopyReceivedText } from './text-ux';
import { preflightNativeStorage } from './storage-preflight';
import { readTrustedDevices, saveTrustedDevices, shouldAutoAcceptTrusted, type TrustedDevice } from './trusted-devices';
export { shouldAutoAcceptTrusted } from './trusted-devices';
import { HttpBatchError, sendLanHttp, receiveLanHttp, streamManifest, type HttpBatchResult, type HttpDownload, type LanStreamOffer } from './lan-stream';
import type { ReceivedFile } from './storage';
import { PeerPresence } from './peer-presence';
import { measureLanSpeed, LanSpeedTestError, type LanSpeedResult } from './lan-speedtest';
import { desktopBridge } from './desktop-bridge';
import { leaseSourceTree, TransferQueue, type QueuedTransfer, type QueueOutcome, type QueueResult } from './transfer-queue';
import { readLanSavings, recordCompletedLanTransfer, resetLanSavings } from './history';
import { ClientResumeJournal } from './resume-journal';
import { InsufficientStorageError, updateTransferTitle } from './transfer-presentation';
import { LanternStorage } from './android-plugins';
import { SignalingClient, validateEndpoint, type ConnectionStatus, type Device, type DeviceProfile, type ServerMessage } from '@lantern/client-sdk';
import { createSourceTree, connectTransferPeer, sanitizeTransportError, randomTransferId, createTextTree, isTextManifest, TextDestination, TEXT_DROP_MIME, type WritableDestination, type IncomingTransfer, type Manifest, type ProgressSnapshot, type SourceTree, type SourceTreeEntry, type TransferState } from '@lantern/transfer-core';
import { createStorageAdapter } from './platform';
import { createTransferService, type AndroidTransferServiceAdapter } from './android-transfer-service';
import { cloudServerUrl, connectionRoute, defaultServerUrl, nativeAndroid, readConnectionMode, readServerOverride, saveServerUrl, type ConnectionMode, type ConnectionRoute } from './server-url';
import { discoverLanHub } from './discovery';
import { electLanHub } from './lan-hub-election';
import { registerPlugin } from '@capacitor/core';
import { readPreference, savePreference, type words } from './preferences';
import type { TransferTimingSummary } from './transfer-timing';
import { LanternNativeUi } from './android-native-plugins';

interface LocalHostStatus { running: boolean; url?: string; lanUrl?: string; port?: number; addresses?: string[]; }
export const localHost = registerPlugin<{ startLocalHost(options?: { deviceId?: string }): Promise<LocalHostStatus>; stopLocalHost(): Promise<LocalHostStatus>; getLocalHostStatus(): Promise<LocalHostStatus> }>('LanternLocalHost');

export type ProblemKey = keyof typeof words.en;
export type HistoryStatus = 'complete' | 'cancelled' | 'declined' | 'interrupted' | 'partial-failure' | 'failed';
export interface TransferSummary { files?: { path: string; size: string }[]; kind?: 'text'; text?: string; fileCount: number; folderCount: number; primaryName: string; totalBytes: string; }
export interface TransferView extends TransferSummary { batch?: HttpBatchResult; startedAt?: number; finishedAt?: number; retryable?: boolean; autoAccepted?: boolean; savedPaths?: string[]; skippedPaths?: string[]; acceptedFileIndices?: readonly number[]; receivedFiles?: readonly ReceivedFile[]; httpDownloads?: HttpDownload[]; transportKind?: 'p2p' | 'lan-tcp' | 'lan-http' | undefined; id: string; peer: Device; direction: 'send' | 'receive'; state: TransferState | 'connecting'; paused?: boolean; reconnecting?: boolean; resumable?: boolean; detail?: string; progress: ProgressSnapshot | null; verified: boolean; downloadUrl?: string; publishedUri?: string; mimeType?: string; }
export interface IncomingView { offer: IncomingTransfer; peer: Device; expiresAt: number; }
export interface TrustedPeer { token: string; peer: Pick<Device, 'name' | 'type' | 'os'>; }
export interface TransferHistoryEntry extends TransferSummary { transport?: 'LAN HTTP' | 'P2P' | 'LAN TCP'; averageSpeed?: number; savedPaths?: string[]; skippedPaths?: string[]; id: string; direction: 'send' | 'receive'; peerName: string; status: HistoryStatus; verified: boolean; timestamp: number; publishedUri?: string; mimeType?: string; }
export interface ClientSnapshot {
  transfers?: readonly TransferView[];
  lastTransferTiming?: TransferTimingSummary;
  preferLocalTcp?: boolean; lanRelayAvailable?: boolean; lastTransportError?: string | null;
  queue?: readonly QueuedTransfer[];
  queueOutcomes?: readonly QueueOutcome[];
  devices: readonly Device[]; status: ConnectionStatus; profile: DeviceProfile; serverUrl: string; connectionMode?: ConnectionMode; connectionRoute?: ConnectionRoute | null; hubMode?: 'desktop' | 'this-device' | 'nearby-android' | undefined; serverOverride?: string; discovering?: boolean; hostingOffline?: boolean; active: TransferView | null; incoming: IncomingView | null; problem: ProblemKey | null;
  pairTicket: { code: string; expiresAt: number; qrPayload: string } | null;
  pairRequest: { requestId: string; from: Device; expiresAt: number } | null;
  pairPending: { requestId: string; expiresAt: number } | null;
  pairMessage: 'pairPending' | 'pairExpired' | 'pairCancelled' | 'pairRejected' | 'pairSuccess' | 'invalidCode' | 'invalidQr' | 'pairUnavailable' | null;
  trustedDevices?: readonly TrustedDevice[];
  autoCopyTrustedText?: boolean; clipboardNotice?: string; lanBytesSaved?: string; autoAcceptTrusted?: boolean; visibility: 'network' | 'trusted'; trustedPeers: readonly TrustedPeer[]; history: readonly TransferHistoryEntry[];
}
export interface ClientModel {
  recordGuestReceive?(entry: TransferHistoryEntry): void;
  subscribe(listener: () => void): () => void; getSnapshot(): ClientSnapshot; start(): void; stop(): void;
  retry?(id: string): Promise<void>;
  resetLanBytesSaved?(): void; pause?(id?: string): void; resume?(id?: string): Promise<void>; discard?(): Promise<void>;
  sendMany?(tree: SourceTree, peers: readonly Device[]): void; sendTextMany?(text: string, peers: readonly Device[]): void; removeQueued?(id: string): void; clearQueue?(): void;
  setAutoCopyTrustedText?(value: boolean): void;
  sendText?(text: string, peer: Device): Promise<void>; setAutoAcceptTrusted?(value: boolean): void;
  send(tree: SourceTree, peer: Device): Promise<void>; accept(acceptedFileIndices?: number[], alwaysTrust?: boolean): Promise<void>; decline(): void; cancel(id?: string): void; rename(name: string): void; dismiss(): void;
  createPair(): void; joinPairCode(code: string): void; joinPairQr(payload: string): void; respondPair(requestId: string, accept: boolean): void; cancelPair(): void;
  setDeviceTrusted?(deviceId: string, trusted: boolean): void;
  setPreferLocalTcp?(value: boolean): void;
  setConnectionMode?(value: ConnectionMode): void; recoverLan?(): void; rescanLan?(): void; hostOfflineRoom?(): void; testLanSpeed?(): Promise<LanSpeedResult>;
  setVisibility(value: 'network' | 'trusted'): void; setServerUrl(value: string): boolean; forgetTrusted(token: string): void; clearHistory(): void;
}
export interface PlatformAdapter {
  openFile?(entry: TransferHistoryEntry): void | Promise<void>;
  showInFolder?(entry: TransferHistoryEntry): void | Promise<void>;
}
const terminal = new Set<HistoryStatus>(['complete', 'declined', 'cancelled', 'interrupted', 'partial-failure', 'failed']);
const HISTORY_LIMIT = 50;
function profile(): DeviceProfile {
  const ua = navigator.userAgent;
  const os = /Android/u.test(ua) ? 'Android' : /iPhone|iPad/u.test(ua) ? 'iOS' : /Windows/u.test(ua) ? 'Windows' : /Mac/u.test(ua) ? 'macOS' : /Linux/u.test(ua) ? 'Linux' : 'Browser';
  const type = /iPhone|Android.*Mobile/u.test(ua) ? 'phone' : /iPad|Android/u.test(ua) ? 'tablet' : /Mac/u.test(ua) ? 'laptop' : 'desktop';
  return { name: readDeviceName(os + ' ' + type), os, type };
}
function stableDeviceId(): string | undefined {
  const saved = readPreference('deviceId');
  if (saved && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(saved)) return saved;
  try {
    const generated = crypto.randomUUID();
    savePreference('deviceId', generated);
    return generated;
  } catch { return undefined; }
}
function readJson<T>(key: string, fallback: T): T {
  try { const value: unknown = JSON.parse(readPreference(key) || 'null'); return value === null ? fallback : value as T; } catch { return fallback; }
}
function readHistory(): TransferHistoryEntry[] {
  const entries = readJson<unknown>('history', []);
  return Array.isArray(entries) ? entries.filter((entry): entry is TransferHistoryEntry =>
    !!entry && typeof entry.id === 'string' && typeof entry.peerName === 'string' && Number.isFinite(entry.timestamp) && Math.abs(entry.timestamp) <= 8.64e15 &&
    ['send', 'receive'].includes(entry.direction) && terminal.has(entry.status) && typeof entry.totalBytes === 'string' && /^\d{1,30}$/u.test(entry.totalBytes) &&
    typeof entry.primaryName === 'string' && Number.isSafeInteger(entry.fileCount) && entry.fileCount >= 0 && Number.isSafeInteger(entry.folderCount) && entry.folderCount >= 0 &&
    (entry.text === undefined || typeof entry.text === 'string') &&
    (entry.files === undefined || Array.isArray(entry.files) && entry.files.every((file: { path?: unknown; size?: unknown }) => file && typeof file.path === 'string' && typeof file.size === 'string' && /^\d{1,30}$/u.test(file.size))) &&
    (entry.savedPaths === undefined || Array.isArray(entry.savedPaths) && entry.savedPaths.every((path: unknown) => typeof path === 'string'))
  ).slice(0, HISTORY_LIMIT) : [];
}
function readTrustedPeers(): TrustedPeer[] {
  const entries = readJson<unknown>('trustedPeers', []);
  return Array.isArray(entries) ? entries.filter((entry): entry is TrustedPeer =>
    !!entry && typeof entry.token === 'string' && typeof entry.peer?.name === 'string' &&
    ['desktop', 'laptop', 'phone', 'tablet', 'unknown'].includes(entry.peer.type) && typeof entry.peer.os === 'string'
  ).slice(0, 32) : [];
}
export function historyEntryFromTransfer(transfer: TransferView, timestamp = Date.now()): TransferHistoryEntry {
  const status: HistoryStatus = terminal.has(transfer.state as HistoryStatus) ? transfer.state as HistoryStatus : 'failed';
  const finishedAt = transfer.finishedAt ?? timestamp;
  const elapsed = transfer.startedAt === undefined ? 0 : (finishedAt - transfer.startedAt) / 1000;
  const bytes = status === 'complete' ? Number(transfer.totalBytes) : Number(transfer.progress?.bytesTransferred ?? 0n);
  return {
    transport: transfer.transportKind === 'lan-http' ? 'LAN HTTP' : transfer.transportKind === 'lan-tcp' ? 'LAN TCP' : 'P2P',
    averageSpeed: elapsed > 0 && Number.isFinite(bytes / elapsed) ? bytes / elapsed : 0,
    skippedPaths: transfer.httpDownloads?.filter((file) => file.skipped).map((file) => file.name) ?? transfer.skippedPaths ?? [],
    files: transfer.files ?? [], savedPaths: transfer.savedPaths ?? transfer.httpDownloads?.flatMap((file) => file.savedPath ? [file.savedPath] : []) ?? (transfer.publishedUri ? [transfer.publishedUri] : []),
    id: transfer.id, direction: transfer.direction, peerName: transfer.peer.name, primaryName: transfer.primaryName,
    fileCount: transfer.fileCount, folderCount: transfer.folderCount, totalBytes: transfer.totalBytes, status,
    verified: status === 'complete' && transfer.verified, timestamp: finishedAt,
    ...(transfer.kind === 'text' ? { kind: 'text' as const, ...(status === 'complete' && transfer.text !== undefined ? { text: transfer.text } : {}) } : {}),
    ...(transfer.publishedUri ? { publishedUri: transfer.publishedUri, mimeType: transfer.mimeType } : {})
  };
}

// Engines borrow readers; only the session's reference-counted tree owns cleanup.
function borrowSourceTree(tree: SourceTree): SourceTree {
  return { manifest: tree.manifest, sources: tree.sources.map((source) => ({ id: source.id, size: source.size, read: source.read.bind(source), async close() {} })), async close() {} };
}

export class ClientRuntime implements ClientModel {
  private snapshot: ClientSnapshot = {
    devices: [], status: 'stopped', profile: profile(), serverUrl: '', connectionMode: readConnectionMode(), connectionRoute: null, serverOverride: readServerOverride(), discovering: false, active: null, incoming: null, problem: null,
    pairTicket: null, pairRequest: null, pairPending: null, pairMessage: null,
    lanBytesSaved: readLanSavings().lanBytesSaved,
    autoCopyTrustedText: readPreference('autoCopyTrustedText') === 'true',
    trustedDevices: readTrustedDevices(), autoAcceptTrusted: readPreference('autoAcceptTrusted') !== 'false',
    preferLocalTcp: readPreference('preferLocalTcp') !== 'false', lanRelayAvailable: false, lastTransportError: null,
    visibility: readPreference('visibility') === 'trusted' ? 'trusted' : 'network', trustedPeers: readTrustedPeers(), history: readHistory()
  };
  private cleanupBarrier: Promise<unknown> = Promise.resolve();
  private readonly queue = new TransferQueue(async (tree, peer, signal) => {
    return await this.runQueuedSend(tree, peer, signal) ?? { status: 'failed' };
  }, () => this.receivingBusy() || this.snapshot.status !== 'online', (queue) => this.patch({ queue }), (queueOutcomes) => this.patch({ queueOutcomes }));
  private readonly outgoing = new Map<string, ClientRuntime>();
  private readonly outgoingViews = new Map<string, TransferView>();
  private outgoingService: Promise<void> | undefined;
  private outgoingCount = 0;
  private readonly outgoingHttpSessions = new Map<string, string>();
  private listeners = new Set<() => void>();
  private readonly presence = new PeerPresence((devices) => this.patch({ devices }));
  private client: SignalingClient | undefined;
  private endpoint: string | undefined;
  private localLanUrl: string | undefined;
  private fallbackTimer: ReturnType<typeof setTimeout> | undefined;
  private electionTimer: ReturnType<typeof setTimeout> | undefined;
  private selection: AbortController | undefined;
  private unsubscribers: Array<() => void> = [];
  private controller: AbortController | undefined;
  private peer: Awaited<ReturnType<typeof connectTransferPeer>> | undefined;
  private negotiation: { peerId: string; sessionId: string } | undefined;
  private readonly localTcpPeers = new Set<string>();
  private httpPause: HttpPauseController | undefined;
  private httpSession: { sessionId: string; peerId: string; incoming: boolean } | undefined;
  private storage: { destination: WritableDestination; prepare(offer: IncomingTransfer, automatic?: boolean, acceptedFileIndices?: readonly number[]): Promise<void>; cleanup(): Promise<void>; readonly text?: string | undefined; readonly downloadUrl?: string | undefined; readonly historyFile?: { uri: string; mime: string } | undefined } | undefined;
  private readonly transferService: AndroidTransferServiceAdapter | undefined;
  constructor(private readonly owner?: ClientRuntime) { this.transferService = owner ? undefined : createTransferService(); }
  private consent: ((accept: boolean | { acceptedFileIndices: number[] }) => void) | undefined;
  private generation = 0;
  private readonly deviceId = stableDeviceId();
  private sourceTree: SourceTree | undefined;
  private readonly retryPayloads = new Map<string, { tree: SourceTree; peer: Device }>();
  private readonly textSources = new WeakMap<Manifest, string>();
  private resumeDeadline = 0;
  private resumeTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;
  private resuming = false;
  private readonly journal = new ClientResumeJournal(async (record) => {
    if (nativeAndroid()) {
      for (const file of record.files) if (file.status === 'partial') await LanternStorage.abortDestination({ handle: file.sinkId });
    } else if (navigator.storage?.getDirectory) {
      const root = await navigator.storage.getDirectory();
      try { const inbox = await root.getDirectoryHandle('lantern-inbox'); await inbox.removeEntry(`LanShare-${record.transferId}`, { recursive: true }); }
      catch (error) { if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error; }
    }
  });
  private historyRecorded = new Set<string>();
  private pairSafetyTimer: ReturnType<typeof setTimeout> | undefined;
  readonly subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  readonly getSnapshot = (): ClientSnapshot => this.snapshot;
  private patch(update: Partial<ClientSnapshot>): void { this.snapshot = { ...this.snapshot, ...update }; updateTransferTitle(this.snapshot.active); for (const listener of this.listeners) listener(); }
  private active(update: Partial<TransferView>): void {
    const current = this.snapshot.active;
    if (!current) return;
    const next = { ...current, ...update };
    if (next.state === 'transferring' && next.startedAt === undefined) next.startedAt = Date.now();
    if (terminal.has(next.state as HistoryStatus) && (next.finishedAt === undefined || !terminal.has(current.state as HistoryStatus))) next.finishedAt = Date.now();
    this.patch({ active: next });
    if (terminal.has(next.state as HistoryStatus) && !next.resumable) queueMicrotask(() => this.queue.kick());
    if (terminal.has(next.state as HistoryStatus) && (!this.historyRecorded.has(next.id) || next.verified)) this.recordHistory(next);
  }
  private recordHistory(transfer: TransferView): void {
    if (this.owner) { this.owner.recordHistory(transfer); return; }
    const alreadyRecorded = this.historyRecorded.has(transfer.id);
    if (alreadyRecorded && !transfer.publishedUri && !transfer.verified) return;
    this.historyRecorded.add(transfer.id);
    const entry = historyEntryFromTransfer(transfer);
    const history = [entry, ...this.snapshot.history.filter((item) => item.id !== entry.id)].slice(0, HISTORY_LIMIT);
    // The transport validates LAN-only host ICE candidates, including with cloud signaling.
    this.patch({ history, lanBytesSaved: recordCompletedLanTransfer(transfer) });
    savePreference('history', JSON.stringify(history));
  }
  private receivingBusy(): boolean { return !!this.snapshot.active && this.snapshot.active.direction === 'receive' && (!terminal.has(this.snapshot.active.state as HistoryStatus) || this.snapshot.active.resumable === true); }
  private busy(): boolean { return [...this.outgoing.values()].some((session) => session.busy() || session.snapshot.active?.resumable) || !!this.snapshot.active && !terminal.has(this.snapshot.active.state as HistoryStatus); }

  start(): void {
    void this.restoreResume();
    clearTimeout(this.expiryTimer);
    this.expiryTimer = setInterval(() => { if (!this.busy()) void this.expireResume().catch(() => undefined); }, 60_000);
    if (this.client || this.selection) return;
    if (typeof globalThis.crypto?.getRandomValues !== 'function') { this.patch({ problem: 'insecure' }); return; }
    const selection = new AbortController(); this.selection = selection;
    this.patch({ status: 'connecting', problem: null });
    void this.initializeDeviceName();
    void this.selectEndpoint(selection.signal).then((endpoint) => {
      if (selection.signal.aborted || this.selection !== selection) return;
      this.selection = undefined; this.patch({ discovering: false });
      if (!endpoint) { this.patch({ status: 'stopped', problem: this.snapshot.connectionMode === 'cloud' ? 'cloudUnavailable' : 'noServerFound' }); return; }
      if ((!window.isSecureContext || typeof RTCPeerConnection === 'undefined') && connectionRoute(endpoint) !== 'lan') { this.patch({ status: 'stopped', problem: 'insecure' }); return; }
      this.connectSignaling(endpoint);
    }).catch(() => { if (this.selection === selection && !selection.signal.aborted) { this.selection = undefined; this.patch({ status: 'stopped', discovering: false, problem: 'connectionFailed' }); } });
  }
  private async initializeDeviceName(): Promise<void> {
    if (!nativeAndroid() || readPreference('name')) return;
    try {
      const device = await LanternNativeUi.getDeviceName?.();
      if (device?.name && !readPreference('name')) this.rename(device.name);
    } catch { /* Older native bridges retain the browser default. */ }
  }
  private async selectEndpoint(signal: AbortSignal): Promise<string> {
    const { connectionMode: mode, serverOverride: override } = this.snapshot;
    if (override) {
      if (mode === 'cloud' && (!override.startsWith('wss://') || connectionRoute(override) !== 'cloud')) return '';
      if (mode === 'lan' && connectionRoute(override) !== 'lan') return '';
      return override;
    }
    if (mode === 'cloud') return cloudServerUrl();
    if (nativeAndroid()) {
      this.patch({ discovering: true }); const hub = await discoverLanHub(signal);
      if (signal.aborted) return ''; if (hub) { this.patch({ hubMode: hub.role === 'desktop' ? 'desktop' : 'nearby-android' }); return hub.url; }
      const cloud = mode === 'auto' ? cloudServerUrl() : '';
      return cloud || this.startLocalHost(signal);
    }
    const endpoint = defaultServerUrl('web');
    if (connectionRoute(endpoint) === 'lan') return await cachedLanDiscovery(signal, async () => endpoint) ?? endpoint;
    return await cachedLanDiscovery(signal, async () => undefined) ?? (mode === 'lan' ? '' : endpoint);
  }
  private async startLocalHost(signal: AbortSignal): Promise<string> {
    if (signal.aborted) return '';
    const host = await localHost.startLocalHost(this.deviceId ? { deviceId: this.deviceId } : undefined);
    if (signal.aborted) return '';
    if (!host.url || !host.lanUrl) throw new Error('Local host did not return its addresses');
    this.localLanUrl = host.lanUrl;
    this.patch({ hostingOffline: true, hubMode: 'this-device' });
    return validateEndpoint(host.url);
  }
  hostOfflineRoom(): void {
    if (!nativeAndroid() || this.client?.connectionStatus === 'online') return;
    if (this.busy()) { this.patch({ problem: 'busy' }); return; }
    this.stop();
    savePreference('connectionMode', 'lan'); saveServerUrl('');
    this.patch({ connectionMode: 'lan', serverOverride: '', status: 'connecting', problem: null });
    const selection = new AbortController(); this.selection = selection;
    void this.startLocalHost(selection.signal).then((endpoint) => {
      if (selection.signal.aborted || this.selection !== selection) return;
      this.selection = undefined;
      this.connectSignaling(endpoint);
    }).catch(() => {
      if (this.selection === selection && !selection.signal.aborted) {
        this.selection = undefined; this.patch({ status: 'stopped', problem: 'connectionFailed' });
      }
    });
  }
  private armFallback(client: SignalingClient): void {
    if (!nativeAndroid() || this.snapshot.connectionMode === 'cloud' || this.snapshot.serverOverride || this.snapshot.hostingOffline || this.fallbackTimer) return;
    this.fallbackTimer = setTimeout(() => {
      this.fallbackTimer = undefined;
      if (this.client !== client || this.snapshot.status === 'online') return;
      if (this.busy()) { this.armFallback(client); return; }
      // Another phone may have hosted while cloud was attempted.
      this.stop();
      const selection = new AbortController(); this.selection = selection;
      this.patch({ status: 'connecting', discovering: true, problem: null });
      void discoverLanHub(selection.signal).then(async (hub) => {
        if (selection.signal.aborted) return undefined;
        if (hub) { this.patch({ hubMode: hub.role === 'desktop' ? 'desktop' : 'nearby-android' }); return hub.url; }
        return this.startLocalHost(selection.signal);
      }).then((endpoint) => {
        if (selection.signal.aborted || this.selection !== selection) return;
        this.selection = undefined; this.patch({ discovering: false });
        if (endpoint) this.connectSignaling(endpoint);
      }).catch(() => {
        if (this.selection === selection && !selection.signal.aborted) {
          this.selection = undefined; this.patch({ discovering: false, status: 'stopped', problem: 'connectionFailed' });
        }
      });
    }, 2500);
  }
  private scheduleElection(client: SignalingClient): void {
    if (!this.snapshot.hostingOffline || !this.localLanUrl || this.electionTimer) return;
    this.electionTimer = setTimeout(() => {
      this.electionTimer = undefined;
      if (this.client !== client || !this.snapshot.hostingOffline || !this.localLanUrl) return;
      if (this.busy() || this.snapshot.pairTicket || this.snapshot.pairRequest || this.snapshot.pairPending) { this.scheduleElection(client); return; }
      const own = this.localLanUrl;
      const selection = new AbortController(); this.selection = selection;
      void discoverLanHub(selection.signal, [own]).then((hub) => {
        if (selection.signal.aborted || this.client !== client) return;
        this.selection = undefined;
        const currentHub = { url: own, role: 'android' as const, ...(this.deviceId ? { deviceId: this.deviceId } : {}) };
        const winner = electLanHub(hub ? [currentHub, hub] : [currentHub], currentHub, this.busy());
        if (winner && winner.url !== own && !this.busy() && !this.snapshot.pairTicket && !this.snapshot.pairRequest && !this.snapshot.pairPending) {
          this.stop(); this.patch({ problem: null, hubMode: winner.role === 'desktop' ? 'desktop' : 'nearby-android' }); this.connectSignaling(winner.url);
        } else this.scheduleElection(client);
      }).catch(() => { if (this.client === client && !selection.signal.aborted) { this.selection = undefined; this.scheduleElection(client); } });
    }, 5000);
  }
  private connectSignaling(endpoint: string): void {
    try {
      this.endpoint = endpoint; this.patch({ serverUrl: endpoint, connectionRoute: connectionRoute(endpoint) });
      const client = new SignalingClient({ endpoint, device: this.snapshot.profile, ...(this.deviceId ? { deviceId: this.deviceId } : {}), socketFactory: (url) => new WebSocket(url), visibility: this.snapshot.visibility });
      this.client = client;
      this.unsubscribers = [client.onDevices((devices) => this.presence.update(devices, client.currentDevice?.id ?? this.deviceId)), client.onStatus((status) => {
        if (status !== 'online') this.localTcpPeers.clear();
        this.patch({ status, lanRelayAvailable: client.lanRelayAvailable, ...(status === 'online' ? { problem: null } : {}) });
        if (status === 'online') { rememberLanHost(endpoint); this.queue.kick(); clearTimeout(this.fallbackTimer); this.fallbackTimer = undefined; this.scheduleElection(client); }
        else this.armFallback(client);
      }), client.onError((error) => {
        if (this.negotiation && client.lanRelayAvailable) this.patch({ lastTransportError: sanitizeTransportError(error) });
        else this.patch({ problem: 'connectionFailed' });
      }), client.subscribe((message) => this.message(message))];
      this.armFallback(client);
      void client.start().catch(() => { if (this.client === client) this.patch({ problem: 'connectionFailed' }); });
    } catch { this.patch({ status: 'stopped', connectionRoute: null, problem: 'connectionFailed' }); }
  }
  stop(): void {
    for (const session of this.outgoing.values()) {
      session.clearQueue(); session.active({ state: 'cancelled', resumable: false, reconnecting: false });
      session.release(true); void session.discard();
    }
    this.outgoing.clear();
    for (const payload of this.retryPayloads.values()) void payload.tree.close();
    this.retryPayloads.clear();
    this.queue.clear(true); this.presence.clear(); this.localTcpPeers.clear();
    clearInterval(this.expiryTimer); clearTimeout(this.retryTimer); clearTimeout(this.resumeTimer);
    this.resumeDeadline = 0; this.resuming = false;
    if (this.snapshot.active?.resumable || this.busy()) this.active({ state: 'interrupted', resumable: true, reconnecting: false });
    this.selection?.abort(); this.selection = undefined; this.release(this.snapshot.active?.resumable === true);
    clearTimeout(this.pairSafetyTimer); this.pairSafetyTimer = undefined;
    clearTimeout(this.fallbackTimer); this.fallbackTimer = undefined;
    clearTimeout(this.electionTimer); this.electionTimer = undefined;
    if (nativeAndroid()) void localHost.stopLocalHost().catch(() => undefined);
    this.localLanUrl = undefined;
    for (const unsubscribe of this.unsubscribers) unsubscribe(); this.unsubscribers = [];
    this.client?.stop(); this.client = undefined; this.endpoint = undefined;
    this.patch({ status: 'stopped', devices: [], discovering: false, hostingOffline: false, hubMode: undefined, connectionRoute: null, serverUrl: '', lanRelayAvailable: false, pairTicket: null, pairRequest: null, pairPending: null, pairMessage: null });
  }
  setServerUrl(value: string): boolean {
    if (this.busy()) { this.patch({ problem: 'busy' }); return false; }
    try { const serverOverride = saveServerUrl(value); this.stop(); this.patch({ serverOverride, problem: null }); this.start(); return true; } catch { return false; }
  }
  setConnectionMode(connectionMode: ConnectionMode): void {
    if (!['auto', 'lan', 'cloud'].includes(connectionMode)) return;
    if (this.busy()) { this.patch({ problem: 'busy' }); return; }
    this.stop(); savePreference('connectionMode', connectionMode); this.patch({ connectionMode, problem: null }); this.start();
  }
  recoverLan(): void {
    if (this.busy() || this.selection || this.snapshot.connectionMode === 'cloud' || this.snapshot.serverOverride || this.snapshot.pairTicket || this.snapshot.pairRequest || this.snapshot.pairPending) return;
    if (this.snapshot.status !== 'online') { this.rescanLan(); return; }
    const selection = new AbortController(); this.selection = selection;
      const discovery = nativeAndroid() ? (async () => {
        const host = this.snapshot.hostingOffline ? await localHost.getLocalHostStatus().catch(() => undefined) : undefined;
        if (selection.signal.aborted || this.selection !== selection) return undefined;
        if (host?.lanUrl) this.localLanUrl = host.lanUrl;
        return discoverLanHub(selection.signal, host?.lanUrl ? [host.lanUrl] : []);
      })() : cachedLanDiscovery(selection.signal, async () => undefined).then((url) => url ? { url, role: 'desktop' as const } : undefined);
    void discovery.then((endpoint) => {
      if (selection.signal.aborted || this.selection !== selection) return;
      this.selection = undefined;
      if (endpoint?.url && endpoint.url !== this.endpoint && !this.busy()) { this.stop(); this.patch({ hubMode: endpoint.role === 'desktop' ? 'desktop' : 'nearby-android' }); this.connectSignaling(endpoint.url); }
    }).catch(() => { if (this.selection === selection) this.selection = undefined; });
  }
  async testLanSpeed(): Promise<LanSpeedResult> {
    const credential = this.client?.lanSpeedTestCredential;
    if (!credential || this.snapshot.status !== 'online' || this.snapshot.connectionRoute !== 'lan') throw new LanSpeedTestError('notConnected');
    if (this.busy() || this.queue.executing) throw new LanSpeedTestError('busy');
    const endpoint = this.snapshot.serverUrl;
    const hostname = new URL(endpoint).hostname;
    const diagnostics = await desktopBridge()?.getDiagnostics?.().catch(() => undefined);
    const local = this.snapshot.hostingOffline || diagnostics?.addresses.some((entry) => entry.address === hostname) || false;
    return measureLanSpeed(endpoint, credential, local);
  }
  rescanLan(): void { if (this.client?.connectionStatus === 'online') return; if (this.busy()) { this.patch({ problem: 'busy' }); return; } this.stop(); this.start(); }
  rename(value: string): void {
    const name = persistDeviceName(value);
    if (!name) return;
    this.patch({ profile: { ...this.snapshot.profile, name } });
    try { if (this.client?.connectionStatus === 'online') this.client.rename(name); } catch { this.patch({ problem: 'failed' }); }
  }
  dismiss(): void {
    const id = this.snapshot.active?.id;
    const session = id ? this.outgoing.get(id) : undefined;
    if (session && id) { session.dismiss(); this.outgoing.delete(id); }
    if (id) { const payload = this.retryPayloads.get(id); this.retryPayloads.delete(id); void payload?.tree.close(); this.queue.markRetried(id); this.active({ retryable: false }); }
    this.patch({ problem: null });
  }
  decline(): void { this.consent?.(false); }
  async accept(acceptedFileIndices?: number[], alwaysTrust = false): Promise<void> {
    const incoming = this.snapshot.incoming;
    const storage = this.storage;
    const consent = this.consent;
    if (!incoming || !storage && !this.httpSession?.incoming) return;
    const files = incoming.offer.manifest.entries.filter((entry) => entry.kind === 'file');
    if (acceptedFileIndices && (!acceptedFileIndices.length || new Set(acceptedFileIndices).size !== acceptedFileIndices.length || acceptedFileIndices.some((index) => !files.some((file) => file.fileIndex === index)))) return;
    const indices = acceptedFileIndices && files.filter((file) => acceptedFileIndices.includes(file.fileIndex)).map((file) => file.fileIndex);
    try {
      if (storage) await storage.prepare(incoming.offer, false, indices);
      else await preflightNativeStorage(incoming.offer.manifest, indices);
      await this.beginNativeService();
      if (!incoming.offer.signal.aborted && this.consent === consent) {
        this.active({ ...this.summary(incoming.offer.manifest, indices), ...(indices ? { acceptedFileIndices: indices } : {}) });
        if (alwaysTrust) this.setDeviceTrusted(incoming.peer.id, true);
        consent?.(indices ? { acceptedFileIndices: indices } : true);
      }
    }
    catch (error) { if (this.consent !== consent) return; consent?.(false); if (error instanceof InsufficientStorageError) this.active({ detail: error.message }); else if (!(error instanceof DOMException && error.name === 'AbortError')) this.patch({ problem: 'unsupported' }); }
  }
  cancel(id?: string): void {
    const session = id ? this.outgoing.get(id) : this.outgoing.get(this.snapshot.active?.id ?? '');
    if (session) { session.cancel(); return; }
    if (id && id !== this.snapshot.active?.id) return;
    const peer = this.peer;
    if (peer) {
      const controller = this.controller; this.peer = undefined; this.controller = undefined;
      // Finish CANCEL/ACK before closing this peer, without racing engine.close().
      this.cleanupBarrier = this.cleanupBarrier.then(async () => {
        await peer.engine.cancel().catch(() => undefined); await peer.close();
      }).catch(() => undefined).finally(() => controller?.abort());
    }
    this.active({ state: 'cancelled' }); this.release(); void this.discard();
  }
  private armPairSafetyTimer(): void {
    clearTimeout(this.pairSafetyTimer);
    this.pairSafetyTimer = setTimeout(() => {
      this.pairSafetyTimer = undefined;
      if (this.snapshot.pairPending) this.patch({ pairPending: null, pairMessage: 'pairUnavailable' });
    }, 15_000);
  }
  private clearPairSafetyTimer(): void { clearTimeout(this.pairSafetyTimer); this.pairSafetyTimer = undefined; }
  createPair(): void {
    this.patch({ pairMessage: null });
    try { this.client?.createPair(); } catch { this.patch({ pairMessage: 'pairCancelled' }); }
  }
  joinPairCode(value: string): void {
    const code = value.trim();
    if (!/^\d{4}$/u.test(code)) { this.patch({ pairMessage: 'invalidCode' }); return; }
    this.patch({ pairMessage: null });
    try { this.client?.joinPair({ code }); this.patch({ pairPending: { requestId: '', expiresAt: Date.now() + 15_000 }, pairMessage: 'pairPending' }); this.armPairSafetyTimer(); }
    catch { this.clearPairSafetyTimer(); this.patch({ pairPending: null, pairMessage: 'pairUnavailable' }); }
  }
  joinPairQr(payload: string): void {
    try {
      const uri = new URL(payload.trim());
      if (uri.protocol !== 'lantern:' || uri.hostname !== 'pair' || uri.pathname !== '') throw new TypeError();
      const server = uri.searchParams.get('server');
      const token = uri.searchParams.get('token');
      if (!server || !token || !/^[A-Za-z0-9_-]{43}$/u.test(token) || !this.endpoint) throw new TypeError();
      const advertised = new URL(validateEndpoint(server)); const connected = new URL(this.endpoint);
      // Desktop hubs advertise loopback; submit the token only to the already-connected LAN hub.
      const loopbackAlias = ['localhost', '127.0.0.1', '[::1]', '[::ffff:7f00:1]'].includes(advertised.hostname) &&
        advertised.protocol === 'ws:' && connected.protocol === 'ws:' && advertised.port === connected.port && connectionRoute(this.endpoint) === 'lan';
      if (advertised.href !== this.endpoint && advertised.href !== this.localLanUrl && !loopbackAlias) throw new TypeError();
      this.patch({ pairMessage: null });
      this.client?.joinPair({ token });
      this.patch({ pairPending: { requestId: '', expiresAt: Date.now() + 15_000 }, pairMessage: 'pairPending' }); this.armPairSafetyTimer();
    } catch { this.clearPairSafetyTimer(); this.patch({ pairPending: null, pairMessage: 'invalidQr' }); }
  }
  respondPair(requestId: string, accept: boolean): void {
    try { this.client?.respondPair(requestId, accept); } catch { /* The request expires independently. */ }
    this.patch({ pairRequest: null, pairMessage: accept ? null : 'pairCancelled' });
  }
  cancelPair(): void {
    try { this.client?.cancelPair(); } catch { /* The ticket may already have expired. */ }
      this.patch({ pairTicket: null, pairPending: null, pairRequest: null, pairMessage: 'pairCancelled' });
      this.clearPairSafetyTimer();
  }
  setPreferLocalTcp(value: boolean): void { savePreference('preferLocalTcp', String(value)); this.patch({ preferLocalTcp: value }); }
  setDeviceTrusted(deviceId: string, trusted: boolean): void {
    const device = this.snapshot.devices.find((peer) => peer.id === deviceId);
    if (trusted && !device) return;
    const devices = (this.snapshot.trustedDevices ?? []).filter((peer) => peer.deviceId !== deviceId);
    if (trusted && device) devices.unshift({ deviceId, name: device.name, type: device.type, os: device.os });
    const trustedDevices = devices.slice(0, 100);
    saveTrustedDevices(trustedDevices); this.patch({ trustedDevices });
  }
  private autoAccepts(device: Device, totalBytes = 0n): boolean {
    return this.snapshot.devices.some((peer) => peer.id === device.id) && shouldAutoAcceptTrusted(this.snapshot.autoAcceptTrusted, device.id, this.snapshot.trustedDevices ?? [], this.snapshot.connectionMode, this.snapshot.connectionRoute, totalBytes);
  }
  setAutoCopyTrustedText(value: boolean): void { savePreference('autoCopyTrustedText', String(value)); this.patch({ autoCopyTrustedText: value }); }
  setAutoAcceptTrusted(value: boolean): void { savePreference('autoAcceptTrusted', String(value)); this.patch({ autoAcceptTrusted: value }); }
  setVisibility(value: 'network' | 'trusted'): void {
    savePreference('visibility', value);
    this.patch({ visibility: value });
    if (this.client?.connectionStatus === 'online') {
      try { this.client.setVisibility(value); } catch { this.patch({ problem: 'connectionFailed' }); }
    }
  }
  forgetTrusted(token: string): void {
    const trustedPeers = this.snapshot.trustedPeers.filter((item) => item.token !== token);
    this.patch({ trustedPeers });
    savePreference('trustedPeers', JSON.stringify(trustedPeers));
    void this.client?.forgetTrusted(token);
  }
  resetLanBytesSaved(): void { this.patch({ lanBytesSaved: resetLanSavings() }); }
  recordGuestReceive(entry: TransferHistoryEntry): void {
    if (this.historyRecorded.has(entry.id)) return;
    this.historyRecorded.add(entry.id);
    const history = [entry, ...this.snapshot.history.filter((item) => item.id !== entry.id)].slice(0, HISTORY_LIMIT);
    this.patch({ history }); savePreference('history', JSON.stringify(history));
  }
  clearHistory(): void { this.historyRecorded.clear(); this.patch({ history: [] }); savePreference('history', '[]'); }
  private rememberPeer(token: string, peer: Device): void {
    const trustedPeers = [{ token, peer: { name: peer.name, type: peer.type, os: peer.os } }, ...this.snapshot.trustedPeers.filter((item) => item.token !== token)].slice(0, 32);
    this.patch({ trustedPeers });
    savePreference('trustedPeers', JSON.stringify(trustedPeers));
  }
  private message(message: ServerMessage): void {
    if (message.type === 'lan-stream.offer' && this.outgoingHttpSessions.get(message.sessionId) === message.from) return;
    if ('sessionId' in message && message.sessionId) {
      for (const session of this.outgoing.values()) {
        if (session.httpSession?.sessionId === message.sessionId || session.negotiation?.sessionId === message.sessionId) {
          session.message(message); return;
        }
      }
    }
    if (message.type === 'lan-stream.control') {
      if (message.sessionId === this.httpSession?.sessionId && message.from === this.httpSession.peerId && message.transferId === this.snapshot.active?.id) this.setHttpPaused(message.paused);
      return;
    }
    if (message.type === 'lan-stream.offer') {
      if (this.httpSession?.sessionId !== message.sessionId) void this.receiveHttp(message);
      return;
    }
    if (message.type === 'session.closed' && message.sessionId === this.httpSession?.sessionId) return;
    if (message.type === 'pair.created') this.patch({ pairTicket: { code: message.code, expiresAt: message.expiresAt, qrPayload: message.qrPayload }, pairMessage: null });
    else if (message.type === 'pair.request') this.patch({ pairRequest: { requestId: message.requestId, from: message.from, expiresAt: message.expiresAt } });
    else if (message.type === 'pair.pending') this.patch({ pairPending: { requestId: message.requestId, expiresAt: message.expiresAt }, pairMessage: 'pairPending' });
    else if (message.type === 'pair.expired') { this.clearPairSafetyTimer(); this.patch({ pairTicket: null, pairRequest: null, pairPending: null, pairMessage: 'pairExpired' }); }
    else if (message.type === 'pair.cancelled') { this.clearPairSafetyTimer(); this.patch({ pairTicket: null, pairRequest: null, pairPending: null, pairMessage: 'pairCancelled' }); }
    else if (message.type === 'pair.linked') {
      this.clearPairSafetyTimer();
      if (message.trustToken) this.rememberPeer(message.trustToken, message.peer);
      this.patch({ pairTicket: null, pairRequest: null, pairPending: null, pairMessage: 'pairSuccess' });
    } else if (message.type === 'error' && this.snapshot.pairPending) {
      this.clearPairSafetyTimer();
      this.patch({ pairPending: null, pairMessage: message.code === 'PAIR_REJECTED' ? 'pairRejected' : 'pairUnavailable' });
    }
    if (message.type !== 'signal.offer' && message.type !== 'relay.open') return;
    // Core owns RTC-to-TCP fallback for a negotiation already in progress.
    // Closing or restarting the same session here would also close its relay.
    if (this.negotiation?.peerId === message.from && this.negotiation.sessionId === message.sessionId) return;
    if (this.busy() || (this.queue.executing && !this.snapshot.active?.resumable)) { try { this.client?.closeSession(message.from, message.sessionId); } catch { /* Sender has its own deadline. */ } return; }
    const peer = this.snapshot.devices.find((device) => device.id === message.from);
    if (!peer) return;
    if (this.snapshot.active?.resumable && this.snapshot.active.peer.id !== peer.id) { try { this.client?.closeSession(message.from, message.sessionId); } catch { /* Peer has a deadline. */ } return; }
    const pending = this.snapshot.active;
    if (pending?.resumable && pending.direction === 'send' && pending.peer.id === peer.id && this.sourceTree) {
      const tree = this.sourceTree;
      this.release(true); this.journal.setRole('send');
      this.active({ state: 'connecting', reconnecting: true });
      this.armResumeDeadline();
      const token = this.generation;
      void this.connect(peer, false, message).then((connection) => connection.engine.sendTree(borrowSourceTree(tree), { transferId: pending.id, resume: true })).catch(() => { if (token === this.generation) this.interrupted(); });
      return;
    }
    this.release(this.snapshot.active?.resumable === true);
    this.journal.setRole('receive');
    const summary = this.summary(this.snapshot.incoming?.offer.manifest);
    this.patch({ active: pending?.resumable
      ? { ...pending, state: 'connecting', reconnecting: true }
      : { ...summary, id: message.sessionId, peer, direction: 'receive', state: 'connecting', progress: null, verified: false }, problem: null });
    if (pending?.resumable) this.armResumeDeadline();
    const token = this.generation;
    void this.connect(peer, false, message).catch(() => { if (token === this.generation) { if (pending?.resumable) this.interrupted(); else this.fail(); } });
  }
  private async receiveHttp(message: LanStreamOffer): Promise<void> {
    const client = this.client; const endpoint = this.endpoint;
    const device = this.snapshot.devices.find((peer) => peer.id === message.from);
    if (!client || !endpoint || !device) return;
    if (this.busy() || this.queue.executing) { client.respondLanStream(message.from, message.sessionId, message.transferId, false); return; }
    this.release(); await this.cleanupBarrier;
    const controller = new AbortController(); this.controller = controller;
    const generation = this.generation;
    this.httpSession = { sessionId: message.sessionId, peerId: message.from, incoming: true };
    const pause = new HttpPauseController(); this.httpPause = pause;
    try {
      const manifest = streamManifest(message);
      this.patch({ active: { ...this.summary(manifest), id: message.transferId, peer: device, direction: 'receive', state: 'awaiting-consent', transportKind: 'lan-http', progress: null, verified: false }, problem: null });
      const offer: IncomingTransfer = { transferId: message.transferId, manifest, peerIdentity: device.id, resume: false, signal: controller.signal };
      await receiveLanHttp(client, message, manifest, endpoint, controller.signal, async () => {
        if (this.autoAccepts(device, manifest.totalBytes)) {
          await preflightNativeStorage(manifest);
          await this.beginNativeService();
          if (!controller.signal.aborted && generation === this.generation && this.autoAccepts(device, manifest.totalBytes)) {
            this.active({ autoAccepted: true });
            return manifest.entries.filter((entry) => entry.kind === 'file').map((file) => file.fileIndex);
          }
        }
        return new Promise<false | number[]>((resolve) => {
          const finish = (accepted: boolean | { acceptedFileIndices: number[] }) => {
            clearTimeout(timer); controller.signal.removeEventListener('abort', cancel);
            if (this.consent === finish) { this.consent = undefined; this.patch({ incoming: null }); }
            if (accepted === false) this.active({ state: 'declined' });
            resolve(accepted === false ? false : accepted === true ? manifest.entries.filter((entry) => entry.kind === 'file').map((file) => file.fileIndex) : accepted.acceptedFileIndices);
          };
          const cancel = () => finish(false);
          const timer = setTimeout(cancel, 60_000); this.consent = finish;
          controller.signal.addEventListener('abort', cancel, { once: true });
          this.patch({ incoming: { offer, peer: device, expiresAt: Date.now() + 60_000 } });
          if (controller.signal.aborted) cancel();
        });
      }, (progress) => {
        if (generation === this.generation && !this.httpPause?.paused) { this.active({ progress, state: progress.state, ...this.summary(manifest, progress.acceptedFileIndices), ...(progress.acceptedFileIndices ? { acceptedFileIndices: progress.acceptedFileIndices } : {}) }); void this.transferService?.progress(progress).catch(() => undefined); }
      }, (downloads, published) => {
        if (generation === this.generation) this.active({ state: this.snapshot.active?.batch?.failed.length ? 'partial-failure' : 'complete', verified: !this.snapshot.active?.batch?.failed.length, httpDownloads: downloads, ...(published ? { publishedUri: published.uri, mimeType: published.mime } : {}) });
      }, pause, (lastTransferTiming) => { this.patch({ lastTransferTiming }); }, (reconnecting) => { if (generation === this.generation) this.active({ reconnecting }); }, (batch) => { if (generation === this.generation) this.active({ batch }); });
      if (generation === this.generation && this.httpSession?.sessionId === message.sessionId) await this.transferService?.complete(this.snapshot.active?.fileCount ?? 0, this.snapshot.active?.primaryName ?? '').catch(() => undefined);
    } catch (error) { if (generation === this.generation && !controller.signal.aborted) { this.active({ state: error instanceof HttpBatchError && error.result.completed.length ? 'partial-failure' : 'failed', verified: false, reconnecting: false, detail: error instanceof Error ? error.message.slice(0, 240) : 'Direct LAN HTTP failed' }); this.patch({ lastTransportError: sanitizeTransportError(error), problem: 'connectionFailed' }); } }
    finally { if (generation === this.generation) this.release(); }
  }
  private summary(manifest: Manifest | undefined, acceptedFileIndices?: readonly number[]): TransferSummary {
    const entries = manifest?.entries ?? [];
    const files = entries.filter((entry) => entry.kind === 'file' && (!acceptedFileIndices || acceptedFileIndices.includes(entry.fileIndex)));
    return {
      fileCount: acceptedFileIndices ? files.length : manifest?.fileCount ?? 0, folderCount: entries.filter((entry) => entry.kind === 'directory' && (!acceptedFileIndices || files.some((file) => file.path.startsWith(`${entry.path}/`)))).length,
      ...(manifest && isTextManifest(manifest) ? { kind: 'text' as const } : {}),
      files: files.flatMap((file) => file.kind === 'file' ? [{ path: file.path, size: file.size }] : []),
      primaryName: (acceptedFileIndices ? files[0] : entries[0])?.path ?? '', totalBytes: (acceptedFileIndices ? files.reduce((sum, entry) => sum + (entry.kind === 'file' ? BigInt(entry.size) : 0n), 0n) : manifest?.totalBytes ?? 0n).toString()
    };
  }
  private fail(): void { if (this.busy()) { this.active({ state: 'failed' }); this.patch({ problem: 'connectionFailed' }); this.release(); } }
  private async connect(device: Device, initiator: boolean, incoming?: Extract<ServerMessage, { type: 'signal.offer' | 'relay.open' }>): Promise<NonNullable<ClientRuntime['peer']>> {
    const client = this.client;
    if (!client) throw new Error('Offline');
    const token = this.generation;
    const sessionId = incoming?.sessionId ?? randomTransferId();
    this.negotiation = { peerId: device.id, sessionId };
    // Finish the previous peer's teardown before subscribing a new transport.
    await this.cleanupBarrier;
    if (token !== this.generation || this.client !== client) throw new Error('Cancelled');
    const controller = new AbortController(); this.controller = controller;
    const offer = incoming?.type === 'signal.offer' ? incoming : undefined;
    const files = createStorageAdapter();
    const text = new TextDestination();
    let textMode = false;
    let receiveManifest: Manifest | undefined;
    const destination: WritableDestination = {
      get capabilities() { return textMode ? text.capabilities : files.destination.capabilities; },
      createDirectory: (path, signal) => (textMode ? text : files.destination).createDirectory(path, signal),
      openFile: (entry, context, signal) => (textMode ? text : files.destination).openFile(entry, context, signal),
      verifyCommitted: (record, signal) => files.destination.verifyCommitted?.(record, signal) ?? Promise.resolve(false),
    };
    let completed = false;
    const storage = {
      destination,
      async cleanup() { if (!completed && 'cleanup' in files) await files.cleanup(); },
      async prepare(incoming: IncomingTransfer, automatic = false, acceptedFileIndices: readonly number[] | undefined = incoming.acceptedFileIndices) {
        if (textMode) { incoming.signal.throwIfAborted(); return; }
        await files.prepare(incoming, automatic, acceptedFileIndices);
      },
      async completedFiles() { return 'completedFiles' in files ? files.completedFiles() : []; },
      get text() { return text.text; },
      get downloadUrl() { return 'downloadUrl' in files ? files.downloadUrl : undefined; },
      get historyFile() { return 'historyFile' in files ? files.historyFile : undefined; },
      get savedFiles() { return 'savedFiles' in files ? files.savedFiles : undefined; },
    };
    this.storage = storage;
    const peer = await connectTransferPeer({ signaling: client, peerId: device.id, initiator, sessionId, ...(offer ? { offer } : {}), signal: controller.signal, timeoutMs: 25_000,
      preferLocalTcp: (client.lanRelayAvailable && this.snapshot.connectionRoute === 'lan' && this.snapshot.connectionMode !== 'cloud' && this.snapshot.active?.kind === 'text') || incoming?.type === 'relay.open' || !window.isSecureContext || typeof RTCPeerConnection === 'undefined' || this.snapshot.preferLocalTcp === true || this.localTcpPeers.has(device.id),
      onTransportError: (reason) => {
        if (token !== this.generation) return;
        if (client.lanRelayAvailable) this.localTcpPeers.add(device.id);
        this.patch({ lastTransportError: reason });
      },
      engine: {
      journal: this.journal, destination: storage.destination, consentTimeoutMs: 60_000, timeoutMs: 30_000, progressIntervalMs: 150,
      onIncoming: async (incoming) => {
        if ((initiator && this.snapshot.active?.direction !== 'receive') || token !== this.generation) return false;
        receiveManifest = incoming.manifest;
        textMode = isTextManifest(incoming.manifest);
        if (!textMode && incoming.manifest.entries.some((entry) => entry.kind === 'file' && entry.mime === TEXT_DROP_MIME)) return false;
        const active = this.snapshot.active;
        if (active && active.direction === 'receive') this.patch({ active: { ...active, id: incoming.transferId, ...this.summary(incoming.manifest, incoming.acceptedFileIndices), ...(incoming.acceptedFileIndices ? { acceptedFileIndices: incoming.acceptedFileIndices } : {}) } });
        if (incoming.resume) return this.journal.load(incoming.transferId).then(async (record) => {
          if (!record || record.peerIdentity !== device.id || record.manifest.hash !== incoming.manifest.hash) return false;
          await storage.prepare(incoming, true, record.acceptedFileIndices); await this.beginNativeService(); return true;
        });
        if (this.autoAccepts(device, incoming.manifest.totalBytes)) {
          try {
            await storage.prepare(incoming, true); await this.beginNativeService();
            if (incoming.signal.aborted || token !== this.generation) return false;
            if (this.autoAccepts(device, incoming.manifest.totalBytes)) { this.active({ autoAccepted: true }); return true; }
          } catch (error: unknown) {
            if (token === this.generation) { if (error instanceof InsufficientStorageError) this.active({ detail: error.message }); else this.patch({ problem: 'unsupported' }); }
            return false;
          }
        }
        return new Promise<boolean | { acceptedFileIndices: number[] }>((resolve) => {
          const finish = (accepted: boolean | { acceptedFileIndices: number[] }) => { clearTimeout(timer); incoming.signal.removeEventListener('abort', aborted); if (this.consent === finish) { this.consent = undefined; this.patch({ incoming: null }); } resolve(accepted); };
          const aborted = () => finish(false);
          const timer = setTimeout(() => finish(false), 60_000);
          this.consent = finish; incoming.signal.addEventListener('abort', aborted, { once: true });
          this.patch({ incoming: { offer: incoming, peer: device, expiresAt: Date.now() + 60_000 } });
          if (incoming.signal.aborted) finish(false);
        });
      },
      onProgress: (progress) => {
        if (token === this.generation && this.busy()) {
          if (progress.state === 'transferring' && this.snapshot.active?.reconnecting && progress.bytesTransferred > (this.snapshot.active.progress?.bytesTransferred ?? 0n)) {
            clearTimeout(this.retryTimer); clearTimeout(this.resumeTimer); this.resumeDeadline = 0;
            this.active({ reconnecting: false });
          }
          const manifest = this.snapshot.active?.direction === 'send' ? this.sourceTree?.manifest : receiveManifest;
          const indices = progress.acceptedFileIndices;
          this.active({ progress, state: progress.state, ...(indices ? { acceptedFileIndices: indices, ...(manifest ? this.summary(manifest, indices) : {}), fileCount: progress.totalFiles, totalBytes: progress.totalBytes.toString() } : {}) });
          void this.transferService?.progress(progress).catch(() => undefined);
        }
      },
    } }).catch((error: unknown) => {
      if (token === this.generation && !controller.signal.aborted) this.patch({ lastTransportError: sanitizeTransportError(error) });
      throw error;
    });
    if (token !== this.generation) { await peer.close(); throw new Error('Cancelled'); }
    this.peer = peer;
    if (peer.transportKind === 'lan-tcp') this.localTcpPeers.add(device.id);
    this.patch({ problem: null });
    this.active({ transportKind: peer.transportKind });
    peer.engine.subscribe((event) => {
      if (token !== this.generation) return;
      if (event.type === 'result') {
        completed = true;
        clearTimeout(this.retryTimer); clearTimeout(this.resumeTimer); this.resumeDeadline = 0;
        void this.journal.remove(event.result.transferId);
        void this.sourceTree?.close(); this.sourceTree = undefined;
        const downloadUrl = 'downloadUrl' in storage ? storage.downloadUrl : undefined;
        const historyFile = 'historyFile' in storage ? storage.historyFile : undefined;
        this.active({ state: 'complete', verified: true, resumable: false, reconnecting: false, ...(textMode && storage.text !== undefined ? { kind: 'text', text: storage.text } : {}), ...(downloadUrl ? { downloadUrl } : {}), ...(historyFile ? { publishedUri: historyFile.uri, mimeType: historyFile.mime } : {}), ...(storage.savedFiles?.length ? { httpDownloads: [...storage.savedFiles] } : {}) });
        if (textMode && storage.text !== undefined && this.snapshot.active?.direction === 'receive' && this.snapshot.devices.some((peer) => peer.id === device.id)) {
          void autoCopyReceivedText(storage.text, this.snapshot.autoCopyTrustedText, device.id, this.snapshot.trustedDevices ?? [], this.snapshot.connectionMode, this.snapshot.connectionRoute).then((copied) => {
            if (copied && token === this.generation) this.patch({ clipboardNotice: event.result.transferId });
          }).catch(() => undefined);
        }
        if (!textMode && this.snapshot.active?.direction === 'receive') {
          void storage.completedFiles().then((receivedFiles) => {
            if (token === this.generation && this.snapshot.active?.id === event.result.transferId && this.snapshot.active.verified) this.active({ receivedFiles });
          }).catch(() => { if (token === this.generation) this.patch({ problem: 'failed' }); });
        }
        void this.transferService?.complete(this.snapshot.active?.fileCount ?? 0, this.snapshot.active?.primaryName ?? '').catch(() => undefined);
        return;
      }
      if (!this.busy() && event.type !== 'error') return;
      if (event.type === 'state') {
        this.active({ state: event.state });
        if (terminal.has(event.state as HistoryStatus)) {
          if (event.state !== 'complete') void this.transferService?.stop().catch(() => undefined);
          if (event.state !== 'complete' && event.state !== 'interrupted') void storage.cleanup().catch(() => this.patch({ problem: 'failed' }));
        }
      }
      else if (event.type === 'error') {
        const code = 'code' in event.error ? event.error.code : '';
        if (!textMode && (code === 'LINK_INTERRUPTED' || code === 'IO_TIMEOUT')) { this.interrupted(); return; }
        this.active({ state: 'failed', detail: event.error.message.slice(0, 240) }); this.patch({ problem: 'failed' }); this.release();
      }
    });
    return peer;
  }
  async sendText(text: string, device: Device): Promise<void> {
    try { const tree = createTextTree(text); this.textSources.set(tree.manifest, text); await this.send(tree, device); }
    catch { this.patch({ problem: 'textLimit' }); }
  }
  sendMany(tree: SourceTree, peers: readonly Device[]): void { this.queue.enqueue(tree, peers); }
  sendTextMany(text: string, peers: readonly Device[]): void { try { const tree = createTextTree(text); this.textSources.set(tree.manifest, text); this.sendMany(tree, peers); } catch { this.patch({ problem: 'textLimit' }); } }
  removeQueued(id: string): void { this.queue.remove(id); }
  clearQueue(): void {
    this.queue.clear();
    for (const [id, session] of this.outgoing) {
      if (session.snapshot.active && terminal.has(session.snapshot.active.state as HistoryStatus)) {
        session.clearQueue(); session.dismiss(); this.outgoing.delete(id); this.outgoingViews.delete(id);
      }
    }
    this.patch({ transfers: [...this.outgoingViews.values()] });
    for (const payload of this.retryPayloads.values()) void payload.tree.close();
    this.retryPayloads.clear();
    if (this.snapshot.active?.retryable) this.active({ retryable: false });
  }
  async retry(id: string): Promise<void> {
    const session = this.outgoing.get(id);
    const retained = session?.retryPayloads.get(id);
    if (session && retained) {
      const peer = this.snapshot.devices.find((device) => device.id === retained.peer.id);
      if (!peer || this.snapshot.status !== 'online') return;
      this.queue.markRetried(id); session.retryPayloads.delete(id); session.active({ retryable: false });
      const view = this.outgoingViews.get(id);
      if (view) this.outgoingViews.set(id, { ...view, retryable: false });
      this.patch({ transfers: [...this.outgoingViews.values()] }); this.outgoing.delete(id);
      this.queue.enqueue(retained.tree, [peer]); await retained.tree.close(); return;
    }
    const payload = this.retryPayloads.get(id);
    if (!payload || this.snapshot.status !== 'online') return;
    const peer = this.snapshot.devices.find((device) => device.id === payload.peer.id);
    if (!peer) { this.patch({ problem: 'connectionFailed' }); return; }
    this.queue.markRetried(id);
    this.queue.enqueue(payload.tree, [peer]);
    this.retryPayloads.delete(id); await payload.tree.close();
  }
  async send(tree: SourceTree, device: Device): Promise<void> { this.sendMany(tree, [device]); }
  private async runQueuedSend(tree: SourceTree, device: Device, signal: AbortSignal): Promise<QueueResult | void> {
    // Each owner has its own controllers, journal, negotiation, pause and cleanup barrier.
    this.outgoingCount++;
    const session = new ClientRuntime(this);
    session.client = this.client; session.endpoint = this.endpoint;
    const text = this.textSources.get(tree.manifest);
    if (text !== undefined) session.textSources.set(tree.manifest, text);
    session.snapshot = { ...this.snapshot, active: null, incoming: null, transfers: [], history: [] };
    const publish = () => {
      const active = session.snapshot.active;
      if (!active) return;
      this.outgoing.set(active.id, session); this.outgoingViews.set(active.id, active);
      for (const [id, view] of this.outgoingViews) {
        if (this.outgoingViews.size <= 50) break;
        if (terminal.has(view.state as HistoryStatus) && !this.outgoing.has(id)) this.outgoingViews.delete(id);
      }
      const previous = this.snapshot.active;
      const primary = previous?.direction === 'receive' ? previous : [...this.outgoingViews.values()].find((view) => !terminal.has(view.state as HistoryStatus)) ?? active;
      this.patch({ transfers: [...this.outgoingViews.values()], active: primary, ...(session.snapshot.lastTransferTiming ? { lastTransferTiming: session.snapshot.lastTransferTiming } : {}) });
      if (active.progress && active.state === 'transferring') void this.transferService?.progress(active.progress).catch(() => undefined);
    };
    const unsubscribe = session.subscribe(publish);
    try {
      this.outgoingService ??= this.transferService?.start(() => { for (const current of this.outgoing.values()) current.cancel(); }).catch(() => undefined) ?? Promise.resolve();
      await this.outgoingService;
      return await session.runSend(tree, device, signal);
    }
    finally {
      publish();
      if (!session.snapshot.active?.resumable) unsubscribe();
      // Retry and resume retain the owner's lease until retry, dismissal or shutdown.
      const active = session.snapshot.active;
      if (active && !active.retryable && !active.resumable) this.outgoing.delete(active.id);
      if (--this.outgoingCount === 0) { this.outgoingService = undefined; void this.transferService?.stop().catch(() => undefined); }
    }
  }
  private async runSend(tree: SourceTree, device: Device, signal: AbortSignal): Promise<QueueResult | void> {
    if (signal.aborted) return;
    if (this.busy() || this.snapshot.active?.resumable || this.snapshot.status !== 'online') { await tree.close(); this.patch({ problem: 'busy' }); return; }
    await this.cleanupBarrier;
    if (signal.aborted) return;
    this.journal.setRole('send');
    const text = this.textSources.get(tree.manifest);
    const summary = { ...this.summary(tree.manifest), ...(text !== undefined ? { text } : {}) };
    const id = randomTransferId();
    this.release();
    await this.cleanupBarrier;
    if (signal.aborted) return;
    this.patch({ active: { ...summary, id, peer: device, direction: 'send', state: 'connecting', progress: null, verified: false }, problem: null });
    this.sourceTree = tree;
    const token = this.generation;
    let result: QueueResult = { status: 'cancelled' };
    let failedIndices: number[] | undefined;
    const abort = () => { if (this.snapshot.active?.id === id) this.cancel(); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      if (signal.aborted) { abort(); return; }
      await this.beginNativeService();
      signal.throwIfAborted();
      if (token !== this.generation) return;
      const client = this.client;
      if (client?.lanStreamAvailable && this.endpoint && !isTextManifest(tree.manifest) && tree.manifest.fileCount) {
        const controller = new AbortController(); this.controller = controller;
        const sessionId = randomTransferId(); this.httpSession = { sessionId, peerId: device.id, incoming: false };
        const offers = (this.owner ?? this).outgoingHttpSessions; offers.set(sessionId, device.id);
        while (offers.size > 256) { const oldest = offers.keys().next().value; if (oldest) offers.delete(oldest); }
        const pause = new HttpPauseController(); this.httpPause = pause;
        this.active({ transportKind: 'lan-http' });
        await sendLanHttp(client, tree, device.id, id, sessionId, this.endpoint, controller.signal, {
          timing: (lastTransferTiming) => { this.patch({ lastTransferTiming }); },
          state: (state) => this.active({ state }),
          reconnecting: (reconnecting) => { if (token === this.generation) this.active({ reconnecting }); },
          batch: (batch) => { if (token === this.generation) this.active({ batch }); },
          progress: (progress) => {
            if (token === this.generation && !this.httpPause?.paused) { this.active({ progress, state: progress.state, ...this.summary(tree.manifest, progress.acceptedFileIndices), ...(progress.acceptedFileIndices ? { acceptedFileIndices: progress.acceptedFileIndices } : {}) }); void this.transferService?.progress(progress).catch(() => undefined); }
          },
        }, pause);
        if (this.snapshot.active?.state === 'declined') return;
      } else {
        const peer = await this.connect(device, true);
        await peer.engine.sendTree(borrowSourceTree(tree), { transferId: id });
      }
      if (token === this.generation) this.active({ state: 'complete', verified: true });
      void this.transferService?.stop().catch(() => undefined);
    } catch (error) {
      if (token === this.generation && !this.snapshot.active?.resumable) {
        if (error instanceof HttpBatchError) failedIndices = error.result.failed;
        this.active({ state: error instanceof HttpBatchError && error.result.completed.length ? 'partial-failure' : 'failed', reconnecting: false, detail: error instanceof Error ? error.message.slice(0, 240) : 'Direct LAN HTTP failed' });
        this.patch({ lastTransportError: sanitizeTransportError(error), problem: 'connectionFailed' });
      }
    }
    finally {
      if (this.snapshot.active?.id === id && this.snapshot.active.resumable) {
        await new Promise<void>((resolve) => { const unsubscribe = this.subscribe(() => { if (!this.snapshot.active?.resumable) { unsubscribe(); resolve(); } }); });
      }
      if (this.snapshot.active?.id === id && ['failed', 'interrupted', 'partial-failure'].includes(this.snapshot.active.state)) {
        const failedFiles = tree.manifest.entries.filter((entry) => entry.kind === 'file' && failedIndices?.includes(entry.fileIndex));
        const retryTree = failedIndices ? createSourceTree(tree.manifest.entries.flatMap<SourceTreeEntry>((entry) => {
          if (entry.kind === 'directory') return failedFiles.some((file) => file.path.startsWith(entry.path + '/')) ? [{ kind: 'directory' as const, path: entry.path }] : [];
          return failedIndices?.includes(entry.fileIndex) ? [{ kind: 'file' as const, path: entry.path, mime: entry.mime, source: tree.sources[entry.fileIndex]! }] : [];
        })) : tree;
        this.retryPayloads.set(id, { tree: leaseSourceTree(retryTree), peer: device });
        while (this.retryPayloads.size > 8) {
          const oldest = this.retryPayloads.keys().next().value;
          if (!oldest) break;
          const payload = this.retryPayloads.get(oldest); this.retryPayloads.delete(oldest); this.queue.markRetried(oldest); await payload?.tree.close();
        }
        this.active({ retryable: true });
      }
      const active = this.snapshot.active;
      if (active?.id === id) result = { status: active.state === 'complete' ? 'complete' : active.state === 'cancelled' ? 'cancelled' : 'failed', ...(active.retryable ? { retryId: id } : {}) };
      await tree.close();
      // A cancelled send may settle after a new receive has taken ownership.
      if (this.snapshot.active?.id === id) { if (this.sourceTree === tree) this.sourceTree = undefined; this.release(); await this.cleanupBarrier; }
      signal.removeEventListener('abort', abort);
    }
    return result;
  }
  private release(preserve = false): void {
    const http = this.httpSession; this.httpSession = undefined; this.httpPause = undefined;
    if (http) { try { this.client?.closeSession(http.peerId, http.sessionId); } catch { /* The server expires disconnected sessions. */ } }
    this.generation++;
    this.resuming = false;
    this.consent?.(false);
    this.consent = undefined;
    const controller = this.controller;
    this.controller = undefined;
    const peer = this.peer;
    this.peer = undefined;
    this.negotiation = undefined;
    if (!peer) controller?.abort();
    const storage = this.storage;
    this.cleanupBarrier = this.cleanupBarrier.then(() => (peer ? (preserve ? peer.engine.interrupt().then(() => peer.close()) : peer.close()) : Promise.resolve()).finally(() => controller?.abort()).catch(() => undefined).then(() => preserve ? undefined : storage?.cleanup()).catch(() => this.patch({ problem: 'failed' })));
    void this.transferService?.stop().catch(() => undefined);
    this.storage = undefined;
    this.patch({ incoming: null });
  }
  private async expireResume(): Promise<void> {
    await this.journal.prune();
    const active = this.snapshot.active;
    if (active?.resumable && !await this.journal.load(active.id)) {
      clearTimeout(this.retryTimer); clearTimeout(this.resumeTimer); this.resumeDeadline = 0;
      this.release();
      const tree = this.sourceTree; this.sourceTree = undefined;
      this.active({ state: 'cancelled', resumable: false, reconnecting: false });
      await tree?.close();
    }
  }
  private async restoreResume(): Promise<void> {
    try {
      const record = await this.journal.recover();
      if (!record || this.snapshot.active) return;
      const peer = this.snapshot.devices.find((device) => device.id === record.peerIdentity) ?? { id: record.peerIdentity, name: 'LanShare', type: 'unknown' as const, os: '' };
      const indices = record.acceptedFileIndices;
      const summary = this.summary(record.manifest, indices);
      const selectedRecords = record.files.filter((file) => !indices || indices.includes(file.fileIndex));
      const bytes = selectedRecords.reduce((sum, file) => sum + file.offset, 0n);
      const totalBytes = BigInt(summary.totalBytes);
      const completedPercent = totalBytes ? Number(bytes * 100n / totalBytes) : 0;
      this.patch({ active: { ...summary, ...(indices ? { acceptedFileIndices: indices } : {}), id: record.transferId, peer, direction: 'receive', state: 'interrupted', resumable: true, verified: false,
        progress: { transferId: record.transferId, bytesTransferred: bytes, totalBytes, completedPercent, remainingPercent: 100 - completedPercent, speedBytesPerSec: 0, etaSeconds: null, currentFileIndex: -1, totalFiles: summary.fileCount, currentFileName: '', state: 'interrupted', verifiedFiles: selectedRecords.filter((file) => file.status === 'committed').length, ...(indices ? { acceptedFileIndices: indices } : {}) } } });
    } catch { /* A failed recovery must not prevent discovery. */ }
  }
  private armResumeDeadline(): void {
    if (!this.resumeDeadline) this.resumeDeadline = Date.now() + 25_000;
    clearTimeout(this.resumeTimer);
    this.resumeTimer = setTimeout(() => {
      if (!this.snapshot.active?.resumable || !this.snapshot.active.reconnecting) return;
      clearTimeout(this.retryTimer);
      this.active({ state: 'interrupted', reconnecting: false });
      this.release(true);
      this.resuming = false;
    }, Math.max(0, this.resumeDeadline - Date.now()));
  }
  private interrupted(): void {
    this.active({ state: 'interrupted', resumable: true, reconnecting: true });
    this.release(true);
    this.armResumeDeadline();
    this.scheduleResume(500);
  }
  private scheduleResume(delay: number): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      if (!this.snapshot.active?.resumable) return;
      if (Date.now() >= this.resumeDeadline) { this.active({ reconnecting: false }); return; }
      if (this.snapshot.active.direction === 'send' && this.snapshot.status === 'online' && this.snapshot.devices.some((peer) => peer.id === this.snapshot.active?.peer.id)) void this.resume();
      else this.scheduleResume(Math.min(delay * 2, 4000));
    }, delay);
  }
  private setHttpPaused(paused: boolean): void {
    if (!this.httpPause || !this.busy()) return;
    this.httpPause.setPaused(paused); this.active({ paused });
    if (paused) void this.transferService?.stop().catch(() => undefined);
    else void this.beginNativeService();
  }
  pause(id?: string): void {
    const owner = this.outgoing.get(id ?? this.snapshot.active?.id ?? '');
    if (owner) { owner.pause(); return; }
    if (id && id !== this.snapshot.active?.id) return;
    const session = this.httpSession; const active = this.snapshot.active;
    if (!session || !active || active.state !== 'transferring') return;
    this.client?.controlLanStream(session.peerId, session.sessionId, active.id, true);
    this.setHttpPaused(true);
  }
  async resume(id?: string): Promise<void> {
    const session = this.outgoing.get(id ?? this.snapshot.active?.id ?? '');
    if (session) { await session.resume(); return; }
    if (id && id !== this.snapshot.active?.id) return;
    if (this.httpPause?.paused && this.httpSession && this.snapshot.active) {
      this.client?.controlLanStream(this.httpSession.peerId, this.httpSession.sessionId, this.snapshot.active.id, false);
      this.setHttpPaused(false); return;
    }
    const active = this.snapshot.active;
    if (!active?.resumable || this.resuming) return;
    if (active.direction === 'receive') {
      // The sender owns the original sources and initiates RESUME_QUERY.
      this.resuming = true;
      this.resumeDeadline = Date.now() + 25_000; this.active({ reconnecting: true });
      this.armResumeDeadline();
      this.release(true); this.journal.setRole('receive'); this.resuming = true;
      const token = this.generation;
      try { await this.connect(active.peer, true); }
      catch { if (token === this.generation) this.active({ state: 'interrupted', reconnecting: false }); }
      finally { if (token === this.generation) this.resuming = false; }
      if (token === this.generation) this.scheduleResume(500);
      return;
    }
    const tree = this.sourceTree;
    if (!tree) { this.active({ state: 'interrupted', reconnecting: false }); return; }
    this.resuming = true;
    if (!this.resumeDeadline || Date.now() >= this.resumeDeadline) this.resumeDeadline = Date.now() + 25_000;
    this.active({ reconnecting: true, state: 'connecting' });
    this.armResumeDeadline();
    this.release(true); this.journal.setRole('send'); this.resuming = true;
    const token = this.generation;
    try {
      const peer = await this.connect(active.peer, true);
      await this.beginNativeService();
      if (token !== this.generation) return;
      await peer.engine.sendTree(borrowSourceTree(tree), { transferId: active.id, resume: true });
    } catch {
      if (token !== this.generation) return;
      this.active({ state: 'interrupted', resumable: true, reconnecting: Date.now() < this.resumeDeadline });
      this.release(true);
      this.resuming = false;
      if (Date.now() < this.resumeDeadline) this.scheduleResume(2000);
    } finally { if (token === this.generation) this.resuming = false; }
  }
  async discard(): Promise<void> {
    clearTimeout(this.retryTimer); clearTimeout(this.resumeTimer); this.resumeDeadline = 0; this.resuming = false;
    const active = this.snapshot.active;
    if (!active) return;
    const tree = this.sourceTree; this.sourceTree = undefined;
    this.release();
    const cleanup = this.cleanupBarrier.then(async () => {
      await this.journal.discard(active.id); await tree?.close();
      if (this.snapshot.active?.id === active.id) this.active({ state: 'cancelled', resumable: false, reconnecting: false });
    });
    this.cleanupBarrier = cleanup.catch(() => this.patch({ problem: 'failed' }));
    await cleanup;
  }
  private async beginNativeService(): Promise<void> {
    try { await this.transferService?.start(() => this.cancel()); }
    catch { /* The JavaScript transfer remains foreground-only if Android declines the service. */ }
  }
}