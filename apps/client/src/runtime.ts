import { SignalingClient, validateEndpoint, type ConnectionStatus, type Device, type DeviceProfile, type ServerMessage } from '@lantern/client-sdk';
import { connectTransferPeer, type IncomingTransfer, type Manifest, type ProgressSnapshot, type SourceTree, type TransferState } from '@lantern/transfer-core';
import { createStorageAdapter } from './platform';
import { createTransferService, type AndroidTransferServiceAdapter } from './android-transfer-service';
import { cloudServerUrl, connectionRoute, defaultServerUrl, nativeAndroid, readConnectionMode, readServerOverride, saveServerUrl, type ConnectionMode, type ConnectionRoute } from './server-url';
import { discoverLan } from './discovery';
import { registerPlugin } from '@capacitor/core';
import { readPreference, savePreference, type words } from './preferences';

interface LocalHostStatus { running: boolean; url?: string; lanUrl?: string; port?: number; }
const localHost = registerPlugin<{ startLocalHost(): Promise<LocalHostStatus>; stopLocalHost(): Promise<LocalHostStatus>; getLocalHostStatus(): Promise<LocalHostStatus> }>('LanternLocalHost');

export type ProblemKey = keyof typeof words.en;
export type HistoryStatus = 'complete' | 'cancelled' | 'declined' | 'interrupted' | 'partial-failure' | 'failed';
export interface TransferSummary { fileCount: number; folderCount: number; primaryName: string; totalBytes: string; }
export interface TransferView extends TransferSummary { id: string; peer: Device; direction: 'send' | 'receive'; state: TransferState | 'connecting'; progress: ProgressSnapshot | null; verified: boolean; downloadUrl?: string; publishedUri?: string; mimeType?: string; }
export interface IncomingView { offer: IncomingTransfer; peer: Device; expiresAt: number; }
export interface TrustedPeer { token: string; peer: Pick<Device, 'name' | 'type' | 'os'>; }
export interface TransferHistoryEntry extends TransferSummary { id: string; direction: 'send' | 'receive'; peerName: string; status: HistoryStatus; verified: boolean; timestamp: number; publishedUri?: string; mimeType?: string; }
export interface ClientSnapshot {
  devices: readonly Device[]; status: ConnectionStatus; profile: DeviceProfile; serverUrl: string; connectionMode?: ConnectionMode; connectionRoute?: ConnectionRoute | null; serverOverride?: string; discovering?: boolean; hostingOffline?: boolean; active: TransferView | null; incoming: IncomingView | null; problem: ProblemKey | null;
  pairTicket: { code: string; expiresAt: number; qrPayload: string } | null;
  pairRequest: { requestId: string; from: Device; expiresAt: number } | null;
  pairPending: { requestId: string; expiresAt: number } | null;
  pairMessage: 'pairPending' | 'pairExpired' | 'pairCancelled' | 'pairRejected' | 'pairSuccess' | 'invalidCode' | 'invalidQr' | null;
  visibility: 'network' | 'trusted'; trustedPeers: readonly TrustedPeer[]; history: readonly TransferHistoryEntry[];
}
export interface ClientModel {
  subscribe(listener: () => void): () => void; getSnapshot(): ClientSnapshot; start(): void; stop(): void;
  send(tree: SourceTree, peer: Device): Promise<void>; accept(): Promise<void>; decline(): void; cancel(): void; rename(name: string): void; dismiss(): void;
  createPair(): void; joinPairCode(code: string): void; joinPairQr(payload: string): void; respondPair(requestId: string, accept: boolean): void; cancelPair(): void;
  setConnectionMode?(value: ConnectionMode): void; rescanLan?(): void; hostOfflineRoom?(): void;
  setVisibility(value: 'network' | 'trusted'): void; setServerUrl(value: string): boolean; forgetTrusted(token: string): void; clearHistory(): void;
}
export interface PlatformAdapter {
  openFile?(entry: TransferHistoryEntry): void | Promise<void>;
  showInFolder?(entry: TransferHistoryEntry): void | Promise<void>;
}
const terminal = new Set<HistoryStatus>(['complete', 'declined', 'cancelled', 'interrupted', 'partial-failure', 'failed']);
const HISTORY_LIMIT = 40;
function profile(): DeviceProfile {
  const ua = navigator.userAgent;
  const os = /Android/u.test(ua) ? 'Android' : /iPhone|iPad/u.test(ua) ? 'iOS' : /Windows/u.test(ua) ? 'Windows' : /Mac/u.test(ua) ? 'macOS' : /Linux/u.test(ua) ? 'Linux' : 'Browser';
  const type = /iPhone|Android.*Mobile/u.test(ua) ? 'phone' : /iPad|Android/u.test(ua) ? 'tablet' : /Mac/u.test(ua) ? 'laptop' : 'desktop';
  return { name: readPreference('name') || (os + ' ' + type), os, type };
}
function readJson<T>(key: string, fallback: T): T {
  try { const value: unknown = JSON.parse(readPreference(key) || 'null'); return value === null ? fallback : value as T; } catch { return fallback; }
}
function readHistory(): TransferHistoryEntry[] {
  const entries = readJson<unknown>('history', []);
  return Array.isArray(entries) ? entries.filter((entry): entry is TransferHistoryEntry =>
    !!entry && typeof entry.id === 'string' && typeof entry.peerName === 'string' && typeof entry.timestamp === 'number' &&
    ['send', 'receive'].includes(entry.direction) && terminal.has(entry.status) && typeof entry.totalBytes === 'string'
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
  return {
    id: transfer.id, direction: transfer.direction, peerName: transfer.peer.name, primaryName: transfer.primaryName,
    fileCount: transfer.fileCount, folderCount: transfer.folderCount, totalBytes: transfer.totalBytes, status,
    verified: status === 'complete' && transfer.verified, timestamp,
    ...(transfer.publishedUri ? { publishedUri: transfer.publishedUri, mimeType: transfer.mimeType } : {})
  };
}
export class ClientRuntime implements ClientModel {
  private snapshot: ClientSnapshot = {
    devices: [], status: 'stopped', profile: profile(), serverUrl: '', connectionMode: readConnectionMode(), connectionRoute: null, serverOverride: readServerOverride(), discovering: false, active: null, incoming: null, problem: null,
    pairTicket: null, pairRequest: null, pairPending: null, pairMessage: null,
    visibility: readPreference('visibility') === 'trusted' ? 'trusted' : 'network', trustedPeers: readTrustedPeers(), history: readHistory()
  };
  private listeners = new Set<() => void>();
  private client: SignalingClient | undefined;
  private endpoint: string | undefined;
  private localLanUrl: string | undefined;
  private fallbackTimer: ReturnType<typeof setTimeout> | undefined;
  private electionTimer: ReturnType<typeof setTimeout> | undefined;
  private selection: AbortController | undefined;
  private unsubscribers: Array<() => void> = [];
  private controller: AbortController | undefined;
  private peer: Awaited<ReturnType<typeof connectTransferPeer>> | undefined;
  private storage: ReturnType<typeof createStorageAdapter> | undefined;
  private readonly transferService: AndroidTransferServiceAdapter | undefined = createTransferService();
  private consent: ((accept: boolean) => void) | undefined;
  private generation = 0;
  private historyRecorded = new Set<string>();
  readonly subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
  readonly getSnapshot = (): ClientSnapshot => this.snapshot;
  private patch(update: Partial<ClientSnapshot>): void { this.snapshot = { ...this.snapshot, ...update }; for (const listener of this.listeners) listener(); }
  private active(update: Partial<TransferView>): void {
    const current = this.snapshot.active;
    if (!current) return;
    const next = { ...current, ...update };
    this.patch({ active: next });
    if (terminal.has(next.state as HistoryStatus) && !this.historyRecorded.has(next.id)) this.recordHistory(next);
  }
  private recordHistory(transfer: TransferView): void {
    const alreadyRecorded = this.historyRecorded.has(transfer.id);
    if (alreadyRecorded && !transfer.publishedUri) return;
    this.historyRecorded.add(transfer.id);
    const entry = historyEntryFromTransfer(transfer);
    const history = [entry, ...this.snapshot.history.filter((item) => item.id !== entry.id)].slice(0, HISTORY_LIMIT);
    this.patch({ history });
    savePreference('history', JSON.stringify(history));
  }
  private busy(): boolean { return !!this.snapshot.active && !terminal.has(this.snapshot.active.state as HistoryStatus); }

  start(): void {
    if (this.client || this.selection) return;
    if (!window.isSecureContext || typeof RTCPeerConnection === 'undefined') { this.patch({ problem: 'insecure' }); return; }
    const selection = new AbortController(); this.selection = selection;
    this.patch({ status: 'connecting', problem: null });
    void this.selectEndpoint(selection.signal).then((endpoint) => {
      if (selection.signal.aborted || this.selection !== selection) return;
      this.selection = undefined; this.patch({ discovering: false });
      if (!endpoint) { this.patch({ status: 'stopped', problem: this.snapshot.connectionMode === 'cloud' ? 'cloudUnavailable' : 'noServerFound' }); return; }
      this.connectSignaling(endpoint);
    }).catch(() => { if (this.selection === selection && !selection.signal.aborted) { this.selection = undefined; this.patch({ status: 'stopped', discovering: false, problem: 'connectionFailed' }); } });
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
      this.patch({ discovering: true }); const lan = await discoverLan(signal);
      if (signal.aborted) return ''; if (lan) return lan;
      const cloud = mode === 'auto' ? cloudServerUrl() : '';
      return cloud || this.startLocalHost(signal);
    }
    const endpoint = defaultServerUrl('web'); return mode === 'lan' && connectionRoute(endpoint) !== 'lan' ? '' : endpoint;
  }
  private async startLocalHost(signal: AbortSignal): Promise<string> {
    if (signal.aborted) return '';
    const host = await localHost.startLocalHost();
    if (signal.aborted) return '';
    if (!host.url || !host.lanUrl) throw new Error('Local host did not return its addresses');
    this.localLanUrl = host.lanUrl;
    this.patch({ hostingOffline: true });
    return validateEndpoint(host.url);
  }
  hostOfflineRoom(): void {
    if (!nativeAndroid()) return;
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
      void discoverLan(selection.signal).then(async (lan) => {
        if (selection.signal.aborted) return '';
        return lan || this.startLocalHost(selection.signal);
      }).then((endpoint) => {
        if (selection.signal.aborted || this.selection !== selection) return;
        this.selection = undefined; this.patch({ discovering: false });
        if (endpoint) this.connectSignaling(endpoint);
      }).catch(() => {
        if (this.selection === selection && !selection.signal.aborted) {
          this.selection = undefined; this.patch({ discovering: false, status: 'stopped', problem: 'connectionFailed' });
        }
      });
    }, 4500);
  }
  private scheduleElection(client: SignalingClient): void {
    if (!this.snapshot.hostingOffline || !this.localLanUrl || this.electionTimer) return;
    this.electionTimer = setTimeout(() => {
      this.electionTimer = undefined;
      if (this.client !== client || !this.snapshot.hostingOffline || !this.localLanUrl) return;
      if (this.busy() || this.snapshot.pairTicket || this.snapshot.pairRequest || this.snapshot.pairPending) { this.scheduleElection(client); return; }
      const own = this.localLanUrl;
      const selection = new AbortController(); this.selection = selection;
      void discoverLan(selection.signal, [own]).then((lan) => {
        if (selection.signal.aborted || this.client !== client) return;
        this.selection = undefined;
        // Stable ordering merges simultaneous elections without both hosts yielding.
        if (!this.busy() && !this.snapshot.pairTicket && !this.snapshot.pairRequest && !this.snapshot.pairPending && lan && lan.localeCompare(own, 'en', { numeric: true }) < 0) {
          this.stop(); this.patch({ problem: null }); this.connectSignaling(lan);
        } else this.scheduleElection(client);
      }).catch(() => { if (this.client === client && !selection.signal.aborted) { this.selection = undefined; this.scheduleElection(client); } });
    }, 5000);
  }
  private connectSignaling(endpoint: string): void {
    try {
      this.endpoint = endpoint; this.patch({ serverUrl: endpoint, connectionRoute: connectionRoute(endpoint) });
      const client = new SignalingClient({ endpoint, device: this.snapshot.profile, socketFactory: (url) => new WebSocket(url), visibility: this.snapshot.visibility });
      this.client = client;
      this.unsubscribers = [client.onDevices((devices) => this.patch({ devices})), client.onStatus((status) => {
        this.patch({ status, ...(status === 'online' ? { problem: null } : {}) });
        if (status === 'online') { clearTimeout(this.fallbackTimer); this.fallbackTimer = undefined; this.scheduleElection(client); }
        else this.armFallback(client);
      }), client.onError(() => this.patch({ problem: 'connectionFailed' })), client.subscribe((message) => this.message(message))];
      this.armFallback(client);
      void client.start().catch(() => { if (this.client === client) this.patch({ problem: 'connectionFailed' }); });
    } catch { this.patch({ status: 'stopped', connectionRoute: null, problem: 'connectionFailed' }); }
  }
  stop(): void {
    this.selection?.abort(); this.selection = undefined; this.release();
    clearTimeout(this.fallbackTimer); this.fallbackTimer = undefined;
    clearTimeout(this.electionTimer); this.electionTimer = undefined;
    if (nativeAndroid()) void localHost.stopLocalHost().catch(() => undefined);
    this.localLanUrl = undefined;
    for (const unsubscribe of this.unsubscribers) unsubscribe(); this.unsubscribers = [];
    this.client?.stop(); this.client = undefined; this.endpoint = undefined;
    this.patch({ status: 'stopped', devices: [], discovering: false, hostingOffline: false, connectionRoute: null, serverUrl: '', pairTicket: null, pairRequest: null, pairPending: null, pairMessage: null });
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
  rescanLan(): void { if (this.busy()) { this.patch({ problem: 'busy' }); return; } this.stop(); this.start(); }
  rename(value: string): void {
    const name = value.trim();
    if (!name || name.length > 48 || Array.from(name).some((c) => { const n = c.charCodeAt(0); return n < 32 || n === 127 || n >= 0x202a && n <= 0x202e || n >= 0x2066 && n <= 0x2069; })) return;
    try { if (this.client?.connectionStatus === 'online') this.client.rename(name); savePreference('name', name); this.patch({ profile: { ...this.snapshot.profile, name } }); } catch { this.patch({ problem: 'failed' }); }
  }
  dismiss(): void { this.patch({ problem: null }); }
  decline(): void { this.consent?.(false); }
  async accept(): Promise<void> {
    const incoming = this.snapshot.incoming;
    const storage = this.storage;
    if (!incoming || !storage) return;
    try { await storage.prepare(incoming.offer); await this.beginNativeService(); if (!incoming.offer.signal.aborted) this.consent?.(true); }
    catch (error) { this.consent?.(false); if (!(error instanceof DOMException && error.name === 'AbortError')) this.patch({ problem: 'unsupported' }); }
  }
  cancel(): void { this.active({ state: 'cancelled' }); this.release(); }
  createPair(): void {
    this.patch({ pairMessage: null });
    try { this.client?.createPair(); } catch { this.patch({ pairMessage: 'pairCancelled' }); }
  }
  joinPairCode(value: string): void {
    const code = value.trim();
    if (!/^\d{4}$/u.test(code)) { this.patch({ pairMessage: 'invalidCode' }); return; }
    this.patch({ pairMessage: null });
    try { this.client?.joinPair({ code }); this.patch({ pairPending: { requestId: '', expiresAt: Date.now() + 15_000 }, pairMessage: 'pairPending' }); }
    catch { this.patch({ pairMessage: 'pairCancelled' }); }
  }
  joinPairQr(payload: string): void {
    try {
      const uri = new URL(payload.trim());
      if (uri.protocol !== 'lantern:' || uri.hostname !== 'pair' || uri.pathname !== '') throw new TypeError();
      const server = uri.searchParams.get('server');
      const token = uri.searchParams.get('token');
      if (!server || !token || !/^[A-Za-z0-9_-]{43}$/u.test(token) || !this.endpoint || (validateEndpoint(server) !== this.endpoint && validateEndpoint(server) !== this.localLanUrl)) throw new TypeError();
      this.patch({ pairMessage: null });
      this.client?.joinPair({ token });
      this.patch({ pairPending: { requestId: '', expiresAt: Date.now() + 15_000 }, pairMessage: 'pairPending' });
    } catch { this.patch({ pairMessage: 'invalidQr' }); }
  }
  respondPair(requestId: string, accept: boolean): void {
    try { this.client?.respondPair(requestId, accept); } catch { /* The request expires independently. */ }
    this.patch({ pairRequest: null, pairMessage: accept ? null : 'pairCancelled' });
  }
  cancelPair(): void {
    try { this.client?.cancelPair(); } catch { /* The ticket may already have expired. */ }
    this.patch({ pairTicket: null, pairPending: null, pairRequest: null, pairMessage: 'pairCancelled' });
  }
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
  clearHistory(): void { this.historyRecorded.clear(); this.patch({ history: [] }); savePreference('history', '[]'); }
  private rememberPeer(token: string, peer: Device): void {
    const trustedPeers = [{ token, peer: { name: peer.name, type: peer.type, os: peer.os } }, ...this.snapshot.trustedPeers.filter((item) => item.token !== token)].slice(0, 32);
    this.patch({ trustedPeers });
    savePreference('trustedPeers', JSON.stringify(trustedPeers));
  }
  private message(message: ServerMessage): void {
    if (message.type === 'pair.created') this.patch({ pairTicket: { code: message.code, expiresAt: message.expiresAt, qrPayload: message.qrPayload }, pairMessage: null });
    else if (message.type === 'pair.request') this.patch({ pairRequest: { requestId: message.requestId, from: message.from, expiresAt: message.expiresAt } });
    else if (message.type === 'pair.pending') this.patch({ pairPending: { requestId: message.requestId, expiresAt: message.expiresAt }, pairMessage: 'pairPending' });
    else if (message.type === 'pair.expired') this.patch({ pairTicket: null, pairRequest: null, pairPending: null, pairMessage: 'pairExpired' });
    else if (message.type === 'pair.cancelled') this.patch({ pairTicket: null, pairRequest: null, pairPending: null, pairMessage: 'pairCancelled' });
    else if (message.type === 'pair.linked') {
      if (message.trustToken) this.rememberPeer(message.trustToken, message.peer);
      this.patch({ pairTicket: null, pairRequest: null, pairPending: null, pairMessage: 'pairSuccess' });
    } else if (message.type === 'error' && message.code === 'PAIR_REJECTED') this.patch({ pairPending: null, pairMessage: 'pairRejected' });
    if (message.type !== 'signal.offer') return;
    if (this.busy()) { try { this.client?.closeSession(message.from, message.sessionId); } catch { /* Sender has its own deadline. */ } return; }
    const peer = this.snapshot.devices.find((device) => device.id === message.from);
    if (!peer) return;
    this.release();
    const summary = this.summary(this.snapshot.incoming?.offer.manifest);
    this.patch({ active: { ...summary, id: message.sessionId, peer, direction: 'receive', state: 'connecting', progress: null, verified: false }, problem: null });
    void this.connect(peer, false, message).catch(() => this.fail());
  }
  private summary(manifest: Manifest | undefined): TransferSummary {
    const entries = manifest?.entries ?? [];
    return {
      fileCount: manifest?.fileCount ?? 0, folderCount: entries.filter((entry) => entry.kind === 'directory').length,
      primaryName: entries[0]?.path ?? '', totalBytes: (manifest?.totalBytes ?? 0n).toString()
    };
  }
  private fail(): void { if (this.busy()) { this.active({ state: 'failed' }); this.patch({ problem: 'connectionFailed' }); this.release(); } }
  private async connect(device: Device, initiator: boolean, offer?: Extract<ServerMessage, { type: 'signal.offer' }>): Promise<NonNullable<ClientRuntime['peer']>> {
    if (!this.client) throw new Error('Offline');
    const token = this.generation;
    const controller = new AbortController(); this.controller = controller;
    const storage = createStorageAdapter(); this.storage = storage;
    const peer = await connectTransferPeer({ signaling: this.client, peerId: device.id, initiator, sessionId: offer?.sessionId ?? crypto.randomUUID(), ...(offer ? { offer } : {}), signal: controller.signal, timeoutMs: 25_000, engine: {
      destination: storage.destination, consentTimeoutMs: 60_000, timeoutMs: 30_000, progressIntervalMs: 150,
      onIncoming: (incoming) => {
        if (initiator || token !== this.generation) return false;
        const active = this.snapshot.active;
        if (active && active.direction === 'receive') this.patch({ active: { ...active, id: incoming.transferId, ...this.summary(incoming.manifest) } });
        return new Promise<boolean>((resolve) => {
          const finish = (accepted: boolean) => { clearTimeout(timer); incoming.signal.removeEventListener('abort', aborted); if (this.consent === finish) { this.consent = undefined; this.patch({ incoming: null }); } resolve(accepted); };
          const aborted = () => finish(false);
          const timer = setTimeout(() => finish(false), 60_000);
          this.consent = finish; incoming.signal.addEventListener('abort', aborted, { once: true });
          this.patch({ incoming: { offer: incoming, peer: device, expiresAt: Date.now() + 60_000 } });
          if (incoming.signal.aborted) finish(false);
        });
      },
      onProgress: (progress) => {
        if (token === this.generation && this.busy()) {
          this.active({ progress, state: progress.state });
          void this.transferService?.progress(progress).catch(() => undefined);
        }
      },
    } });
    if (token !== this.generation) { await peer.close(); throw new Error('Cancelled'); }
    this.peer = peer;
    peer.engine.subscribe((event) => {
      if (token !== this.generation) return;
      if (event.type === 'result') {
        const downloadUrl = 'downloadUrl' in storage ? storage.downloadUrl : undefined;
        const historyFile = 'historyFile' in storage ? storage.historyFile : undefined;
        this.active({ state: 'complete', verified: true, ...(downloadUrl ? { downloadUrl } : {}), ...(historyFile ? { publishedUri: historyFile.uri, mimeType: historyFile.mime } : {}) });
        void this.transferService?.stop().catch(() => undefined);
        return;
      }
      if (!this.busy()) return;
      if (event.type === 'state') {
        this.active({ state: event.state });
        if (terminal.has(event.state as HistoryStatus)) void this.transferService?.stop().catch(() => undefined);
      }
      else if (event.type === 'error') { this.active({ state: 'failed' }); this.patch({ problem: 'failed' }); this.release(); }
    });
    return peer;
  }
  async send(tree: SourceTree, device: Device): Promise<void> {
    if (this.busy() || this.snapshot.status !== 'online') { await tree.close(); this.patch({ problem: 'busy' }); return; }
    const summary = this.summary(tree.manifest);
    const id = crypto.randomUUID();
    this.release();
    this.patch({ active: { ...summary, id, peer: device, direction: 'send', state: 'connecting', progress: null, verified: false }, problem: null });
    const token = this.generation;
    try {
      await this.beginNativeService();
      const peer = await this.connect(device, true);
      await peer.engine.sendTree(tree);
      if (token === this.generation) this.active({ state: 'complete', verified: true });
      void this.transferService?.stop().catch(() => undefined);
    } catch { if (token === this.generation) this.fail(); }
    finally { await tree.close(); }
  }
  private release(): void {
    this.generation++;
    this.consent?.(false);
    this.consent = undefined;
    this.controller?.abort();
    this.controller = undefined;
    const peer = this.peer;
    this.peer = undefined;
    if (peer) void peer.close().catch(() => undefined);
    void this.transferService?.stop().catch(() => undefined);
    this.storage = undefined;
    this.patch({ incoming: null });
  }
  private async beginNativeService(): Promise<void> {
    try { await this.transferService?.start(() => this.cancel()); }
    catch { /* The JavaScript transfer remains foreground-only if Android declines the service. */ }
  }
}