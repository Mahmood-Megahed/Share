import { openRelay, type RelayTransport } from './relay.js';
import { ClientMessageSchema, MAX_MESSAGE_BYTES, ServerMessageSchema, type ClientMessage, type Device, type DeviceProfile, type ServerMessage } from '@lantern/protocol';

export interface SignalingPort {
  send(message: ClientMessage): void;
  subscribe(listener: (message: ServerMessage) => void): () => void;
}
export interface SocketLike {
  readonly readyState: number;
  readonly bufferedAmount?: number;
  binaryType?: string;
  send(data: string | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: EventListener): void;
  removeEventListener(type: string, listener: EventListener): void;
}
export type WebSocketFactory = (url: string) => SocketLike;
export interface TrustedPeerStore {
  load(endpoint: string): Promise<string[]>;
  save(endpoint: string, tokens: readonly string[]): Promise<void>;
}
export class MemoryTrustedPeerStore implements TrustedPeerStore {
  private readonly values = new Map<string, string[]>();
  async load(endpoint: string): Promise<string[]> { return [...(this.values.get(endpoint) ?? [])]; }
  async save(endpoint: string, tokens: readonly string[]): Promise<void> { this.values.set(endpoint, [...tokens]); }
}
export class BrowserTrustedPeerStore implements TrustedPeerStore {
  constructor(private readonly storage: Storage = globalThis.localStorage, private readonly prefix = 'lantern.trusted.') {}
  async load(endpoint: string): Promise<string[]> {
    const raw = this.storage.getItem(this.prefix + endpoint);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length > MAX_TOKENS || parsed.some((token) => typeof token !== 'string' || !TOKEN_PATTERN.test(token))) throw new Error('Stored trusted peer data is invalid');
    return [...new Set(parsed as string[])];
  }
  async save(endpoint: string, tokens: readonly string[]): Promise<void> {
    this.storage.setItem(this.prefix + endpoint, JSON.stringify(boundedTokens(tokens)));
  }
}
export interface ClientOptions {
  endpoint: string;
  device: DeviceProfile;
  deviceId?: string;
  socketFactory: WebSocketFactory;
  store?: TrustedPeerStore;
  discoveryKey?: string;
  visibility?: 'network' | 'trusted';
  registrationTimeoutMs?: number;
  random?: () => number;
}
export type ConnectionStatus = 'stopped' | 'connecting' | 'registering' | 'online' | 'reconnecting';
type Callback<T> = (value: T) => void;
const MAX_TOKENS = 32;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;
const encoder = new TextEncoder();
const isLocalhost = (hostname: string) => hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
const isPrivateLanIp = (hostname: string) => {
  if (!/^(?:\d{1,3}\.){3}\d{1,3}$/u.test(hostname)) return false;
  const octets = hostname.split('.').map(Number);
  return octets.every((octet) => octet <= 255) && (
    octets[0] === 10 ||
    (octets[0] === 192 && octets[1] === 168) ||
    (octets[0] === 172 && octets[1]! >= 16 && octets[1]! <= 31)
  );
};

function boundedTokens(tokens: readonly string[]): string[] {
  if (tokens.some((token) => typeof token !== 'string' || !TOKEN_PATTERN.test(token))) throw new Error('Stored trusted peer data is invalid');
  return [...new Set(tokens)].slice(-MAX_TOKENS);
}
function defaultStore(): TrustedPeerStore {
  try {
    const storage = globalThis.localStorage;
    if (storage) return new BrowserTrustedPeerStore(storage);
  } catch { /* Sandboxed browsers can deny access to localStorage. */ }
  return new MemoryTrustedPeerStore();
}

export function validateEndpoint(endpoint: string): string {
  const url = new URL(endpoint);
  if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/ws') throw new TypeError('Signaling endpoint must be a ws(s) URL ending in /ws without credentials, query, or fragment');
  if (url.protocol === 'ws:' && !isLocalhost(url.hostname) && !isPrivateLanIp(url.hostname)) throw new TypeError('Insecure ws endpoints are allowed only on localhost or RFC1918 private LAN IPs');
  return url.toString();
}

export class SignalingClient implements SignalingPort {
  private socket: SocketLike | undefined;
  private status: ConnectionStatus = 'stopped';
  private stopped = true;
  private generation = 0;
  private attempts = 0;
  private retryAfterMs = 0;
  private visibility: 'network' | 'trusted';
  private profile: DeviceProfile;
  private tokens: string[] = [];
  private tokenRevision = 0;
  private registeredTokenRevision = 0;
  private pendingSave: Promise<void> = Promise.resolve();
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private ackTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private registrationTimer: ReturnType<typeof setTimeout> | undefined;
  private listeners: Array<[string, EventListener]> = [];
  private readonly subscribers = new Set<Callback<ServerMessage>>();
  private readonly statusSubscribers = new Set<Callback<ConnectionStatus>>();
  private readonly deviceSubscribers = new Set<Callback<readonly Device[]>>();
  private readonly errors = new Set<Callback<Error>>();
  private readonly devices = new Map<string, Device>();
  private readonly store: TrustedPeerStore;
  private readonly endpoint: string;
  private self: Device | undefined;
  private relayEnabled = false;
  private streamEnabled = false;
  private speedTestToken: string | undefined;
  get lanSpeedTestCredential(): string | undefined { return this.status === 'online' ? this.speedTestToken : undefined; }
  get lanStreamAvailable(): boolean { return this.streamEnabled && this.status === 'online'; }
  private readonly binarySubscribers = new Set<Callback<ArrayBuffer>>();
  get lanRelayAvailable(): boolean { return this.relayEnabled && this.status === 'online'; }
  openRelay(peerId: string, sessionId: string, signal?: AbortSignal): Promise<RelayTransport> {
    const socket = this.socket;
    if (!this.lanRelayAvailable || !socket) return Promise.reject(new Error('TCP relay is available only on a local LAN host'));
    return openRelay(socket, peerId, sessionId, (listener) => this.subscribe(listener), (listener) => this.add(this.binarySubscribers, listener), (message) => this.send(message), signal);
  }

  constructor(private readonly options: ClientOptions) {
    this.endpoint = validateEndpoint(options.endpoint);
    this.store = options.store ?? defaultStore();
    this.visibility = options.visibility ?? 'network';
    this.profile = { ...options.device };
  }
  get connectionStatus(): ConnectionStatus { return this.status; }
  get currentDevices(): readonly Device[] { return [...this.devices.values()].filter((device) => device.id !== this.self?.id && device.id !== this.options.deviceId); }
  get currentDevice(): Device | undefined { return this.self; }

  onStatus(listener: Callback<ConnectionStatus>): () => void { return this.add(this.statusSubscribers, listener); }
  onDevices(listener: Callback<readonly Device[]>): () => void { return this.add(this.deviceSubscribers, listener); }
  onMessage(listener: Callback<ServerMessage>): () => void { return this.add(this.subscribers, listener); }
  onError(listener: Callback<Error>): () => void { return this.add(this.errors, listener); }
  subscribe(listener: Callback<ServerMessage>): () => void { return this.onMessage(listener); }
  private add<T>(set: Set<Callback<T>>, listener: Callback<T>): () => void { set.add(listener); return () => set.delete(listener); }

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    const generation = ++this.generation;
    const revision = this.tokenRevision;
    this.attempts = 0;
    try {
      await this.pendingSave;
      if (this.stopped || generation !== this.generation) return;
      const tokens = boundedTokens(await this.store.load(this.endpoint));
      if (this.stopped || generation !== this.generation) return;
      if (revision === this.tokenRevision) this.tokens = tokens;
    } catch (error) {
      if (this.stopped || generation !== this.generation) return;
      if (revision === this.tokenRevision) this.tokens = [];
      this.report(error);
    }
    if (!this.stopped && generation === this.generation) this.connect(false);
  }
  stop(): void {
    this.stopped = true;
    this.generation++;
    this.clearTimers();
    this.detach();
    const socket = this.socket; this.socket = undefined;
    this.self = undefined; this.speedTestToken = undefined; this.retryAfterMs = 0;
    if (socket && socket.readyState < 2) this.closeSocket(socket, 1000, 'Client stopped');
    this.devices.clear(); this.setStatus('stopped'); this.publishDevices();
  }

  register(): void {
    this.registeredTokenRevision = this.tokenRevision;
    this.send({ version: 1, type: 'register', device: this.profile, ...(this.options.deviceId ? { deviceId: this.options.deviceId } : {}), visibility: this.visibility, trustedTokens: this.tokens, ...(this.options.discoveryKey === undefined ? {} : { discoveryKey: this.options.discoveryKey }) });
  }
  rename(name: string): void { this.send({ version: 1, type: 'rename', name }); }
  createPair(): void { this.send({ version: 1, type: 'pair.create' }); }
  joinPair(credential: { code: string } | { token: string }): void { this.send({ version: 1, type: 'pair.join', ...credential }); }
  respondPair(requestId: string, accept: boolean): void { this.send({ version: 1, type: 'pair.respond', requestId, accept }); }
  cancelPair(): void { this.send({ version: 1, type: 'pair.cancel' }); }
  sendSignal(message: Extract<ClientMessage, { type: 'signal.offer' | 'signal.answer' | 'signal.ice' }>): void { this.send(message); }
  closeSession(to: string, sessionId: string): void { this.send({ version: 1, type: 'session.close', to, sessionId }); }
  createLanStream(to: string, sessionId: string, transferId: string, entries: Extract<ClientMessage, { type: 'lan-stream.create' }>['entries'], manifestHash: string): void {
    this.send({ version: 1, type: 'lan-stream.create', to, sessionId, transferId, entries, manifestHash });
  }
  respondLanStream(to: string, sessionId: string, transferId: string, accept: boolean, acceptedFileIndices?: number[], receiverPush = false): void {
    this.send({ version: 1, type: 'lan-stream.respond', to, sessionId, transferId, accept, ...(receiverPush ? { receiverPush } : {}), ...(acceptedFileIndices ? { acceptedFileIndices } : {}) });
  }
  publishLanStream(to: string, sessionId: string, transferId: string, fileIndex: number, sha256: string, sourceUrl: string): void {
    this.send({ version: 1, type: 'lan-stream.publish', to, sessionId, transferId, fileIndex, sha256, sourceUrl });
  }
  failLanStream(to: string, sessionId: string, transferId: string, fileIndex: number): void {
    this.send({ version: 1, type: 'lan-stream.failed', to, sessionId, transferId, fileIndex });
  }
  controlLanStream(to: string, sessionId: string, transferId: string, paused: boolean): void {
    this.send({ version: 1, type: 'lan-stream.control', to, sessionId, transferId, paused });
  }
  confirmLanStream(to: string, sessionId: string, transferId: string, fileIndex: number, sha256: string): void {
    this.send({ version: 1, type: 'lan-stream.received', to, sessionId, transferId, fileIndex, sha256 });
  }
  setVisibility(visibility: 'network' | 'trusted'): void { this.send({ version: 1, type: 'visibility.set', visibility }); }
  async forgetTrusted(token: string): Promise<void> { await this.updateTokens(this.tokens.filter((entry) => entry !== token)); }
  async forgetAllTrusted(): Promise<void> { await this.updateTokens([]); }
  get trustedTokens(): readonly string[] { return [...this.tokens]; }

  send(message: ClientMessage): void {
    const parsed = ClientMessageSchema.safeParse(message);
    if (!parsed.success) throw new TypeError(`Invalid signaling message: ${parsed.error.message}`);
    const text = JSON.stringify(parsed.data);
    if (encoder.encode(text).byteLength > MAX_MESSAGE_BYTES) throw new RangeError(`Signaling message exceeds ${MAX_MESSAGE_BYTES} byte limit`);
    if (!this.socket || this.socket.readyState !== 1) throw new Error('Signaling socket is not open');
    this.socket.send(text);
    if (parsed.data.type === 'rename') this.profile = { ...this.profile, name: parsed.data.name };
    else if (parsed.data.type === 'visibility.set') this.visibility = parsed.data.visibility;
  }
  private async updateTokens(tokens: string[]): Promise<void> {
    const bounded = boundedTokens(tokens);
    this.tokens = bounded; this.tokenRevision++;
    this.pendingSave = this.pendingSave.then(() => this.store.save(this.endpoint, bounded)).catch((error: unknown) => this.report(error));
    if (this.status === 'online') {
      try { this.send({ version: 1, type: 'trusted.set', trustedTokens: bounded }); } catch (error) { this.report(error); }
    }
    await this.pendingSave;
  }
  private current(socket: SocketLike, generation = this.generation): boolean { return !this.stopped && socket === this.socket && generation === this.generation; }
  private connect(retry: boolean): void {
    if (this.stopped || this.socket) return;
    const generation = this.generation;
    this.setStatus(retry ? 'reconnecting' : 'connecting');
    if (this.stopped || generation !== this.generation) return;
    let socket: SocketLike;
    try { socket = this.options.socketFactory(this.endpoint); }
    catch (error) { this.report(error); if (!this.stopped && generation === this.generation) this.scheduleReconnect(); return; }
    if (this.stopped || generation !== this.generation) { this.closeSocket(socket, 1000, 'Client stopped'); return; }
    this.socket = socket; socket.binaryType = 'arraybuffer';
    const open: EventListener = () => {
      if (!this.current(socket, generation) || this.status === 'registering' || this.status === 'online') return;
      this.setStatus('registering');
      if (!this.current(socket, generation)) return;
      try { this.register(); } catch (error) { this.report(error); this.disconnect(socket, 4002, 'Invalid registration'); }
    };
    const message: EventListener = (event) => { if (this.current(socket, generation)) this.receive(socket, event as MessageEvent); };
    const close: EventListener = () => { if (this.current(socket, generation)) this.disconnect(socket); };
    const error: EventListener = () => { if (this.current(socket, generation)) { this.report(new Error('Signaling WebSocket error')); this.disconnect(socket, 4002, 'WebSocket error'); } };
    this.listeners = [['open', open], ['message', message], ['close', close], ['error', error]];
    for (const [name, listener] of this.listeners) socket.addEventListener(name, listener);
    this.registrationTimer = setTimeout(() => {
      if (!this.current(socket, generation)) return;
      this.report(new Error('Signaling registration timed out')); this.disconnect(socket, 4000, 'Registration timeout');
    }, this.options.registrationTimeoutMs ?? 5000);
  }
  private receive(socket: SocketLike, event: MessageEvent): void {
    if (!this.current(socket)) return;
    if (this.lanRelayAvailable && event.data instanceof ArrayBuffer) { for (const listener of this.binarySubscribers) listener(event.data); return; }
    if (typeof event.data !== 'string') { this.report(new Error('Signaling server sent a non-text frame')); this.disconnect(socket, 4003, 'Text frames required'); return; }
    if (event.data.length > MAX_MESSAGE_BYTES || encoder.encode(event.data).byteLength > MAX_MESSAGE_BYTES) { this.report(new Error('Signaling server message exceeds 16384 byte limit')); this.disconnect(socket, 4009, 'Message too large'); return; }
    let raw: unknown;
    try { raw = JSON.parse(event.data); } catch { this.report(new Error('Signaling server sent invalid JSON')); this.disconnect(socket, 4002, 'Invalid JSON'); return; }
    const result = ServerMessageSchema.safeParse(raw);
    if (!result.success) { this.report(new Error(`Invalid signaling server message: ${result.error.message}`)); this.disconnect(socket, 4002, 'Invalid message'); return; }
    const message = result.data;
    clearTimeout(this.ackTimer); this.ackTimer = undefined;
    if (message.type === 'welcome') {
      if (this.status !== 'registering') return;
      const host = new URL(this.endpoint).hostname;
      this.relayEnabled = message.lanRelay === true && (isLocalhost(host) || isPrivateLanIp(host));
      this.streamEnabled = message.lanStream === true && (isLocalhost(host) || isPrivateLanIp(host));
      this.speedTestToken = message.lanSpeedTestCredential;
      this.self = message.self; this.profile = { name: message.self.name, type: message.self.type, os: message.self.os }; this.attempts = 0;
      clearTimeout(this.registrationTimer); this.registrationTimer = undefined;
      // Trust may have changed while the registration reply was in flight.
      if (this.registeredTokenRevision !== this.tokenRevision) {
        try { this.send({ version: 1, type: 'trusted.set', trustedTokens: this.tokens }); }
        catch (error) { this.report(error); this.disconnect(socket, 4002, 'Trust synchronization failed'); return; }
        if (!this.current(socket)) return;
      }
      this.heartbeatTimer = setInterval(() => {
        if (!this.current(socket)) return;
        try { this.armAckWatchdog(socket); this.send({ version: 1, type: 'heartbeat' }); }
        catch (error) { this.report(error); this.disconnect(socket, 4002, 'Heartbeat send failed'); }
      }, message.heartbeatIntervalMs);
      this.setStatus('online');
      if (!this.current(socket)) return;
      this.devices.delete(message.self.id);
      if (this.options.deviceId) this.devices.delete(this.options.deviceId);
      this.publishDevices();
    } else if (message.type === 'presence') {
      this.devices.clear(); for (const device of message.devices) if (device.id !== this.self?.id) this.devices.set(device.id, device); this.publishDevices();
    } else if (message.type === 'device.upsert') {
      if (message.device.id === this.self?.id) { this.self = message.device; this.profile = { name: message.device.name, type: message.device.type, os: message.device.os }; }
      else { this.devices.set(message.device.id, message.device); this.publishDevices(); }
    } else if (message.type === 'device.left') { if (this.devices.delete(message.deviceId)) this.publishDevices(); }
    else if (message.type === 'heartbeat.ack') { clearTimeout(this.ackTimer); this.ackTimer = undefined; }
    else if (message.type === 'pair.linked') {
      if (message.trustToken) void this.remember(message.trustToken);
      if (message.peer.id !== this.self?.id) { this.devices.set(message.peer.id, message.peer); this.publishDevices(); }
    } else if (message.type === 'server.shutdown') {
      this.retryAfterMs = Math.min(message.retryAfterMs, 2_147_483_647);
      for (const listener of [...this.subscribers]) listener(message);
      this.disconnect(socket, 4012, 'Server shutdown'); return;
    } else if (message.type === 'error') this.report(new Error(`${message.code}: ${message.message}`));
    if (!this.current(socket)) return;
    for (const listener of [...this.subscribers]) listener(message);
  }
  private async remember(token: string): Promise<void> { if (!this.tokens.includes(token)) await this.updateTokens([...this.tokens, token]); }
  private armAckWatchdog(socket: SocketLike): void {
    if (this.ackTimer !== undefined) return;
    this.ackTimer = setTimeout(() => { if (this.current(socket)) this.disconnect(socket, 4001, 'Heartbeat acknowledgement timeout'); }, 45_000);
  }
  private disconnect(socket: SocketLike, code?: number, reason?: string): void {
    if (socket !== this.socket) return;
    const generation = this.generation;
    this.detach(); this.socket = undefined; this.clearTimers();
    this.self = undefined; this.devices.clear();
    if (code !== undefined && socket.readyState < 2) this.closeSocket(socket, code, reason);
    this.publishDevices();
    if (!this.stopped && generation === this.generation && !this.socket) this.scheduleReconnect();
  }
  private closeSocket(socket: SocketLike, code: number, reason?: string): void {
    if (socket.readyState === 3) return;
    // Node ws emits an error when a connecting socket is closed. Drain only
    // transport teardown events; retired sockets must never reenter the client.
    const ignoreError: EventListener = () => {};
    const cleanup: EventListener = () => { socket.removeEventListener('error', ignoreError); socket.removeEventListener('close', cleanup); };
    socket.addEventListener('error', ignoreError); socket.addEventListener('close', cleanup);
    try { socket.close(code, reason); } catch (error) { cleanup(new Event('close')); this.report(error); }
  }
  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== undefined) return;
    const generation = this.generation;
    const random = (this.options.random ?? Math.random)();
    const jitter = Number.isFinite(random) ? Math.max(0, Math.min(1, random)) : 0.5;
    const base = Math.min(30_000, 500 * 2 ** Math.min(this.attempts++, 6));
    const delay = Math.max(this.retryAfterMs, Math.min(30_000, Math.round(base * (0.75 + jitter * 0.5))));
    this.retryAfterMs = 0;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (!this.stopped && generation === this.generation) this.connect(true);
    }, delay);
    this.setStatus('reconnecting');
  }
  private setStatus(status: ConnectionStatus): void { this.status = status; for (const listener of this.statusSubscribers) listener(status); }
  private publishDevices(): void { const snapshot = this.currentDevices; for (const listener of this.deviceSubscribers) listener(snapshot); }
  private report(value: unknown): void { const error = value instanceof Error ? value : new Error(String(value)); for (const listener of this.errors) listener(error); }
  private clearTimers(): void {
    clearInterval(this.heartbeatTimer); clearTimeout(this.ackTimer); clearTimeout(this.reconnectTimer); clearTimeout(this.registrationTimer);
    this.heartbeatTimer = this.ackTimer = this.reconnectTimer = this.registrationTimer = undefined;
  }
  private detach(): void { if (this.socket) for (const [name, listener] of this.listeners) this.socket.removeEventListener(name, listener); this.listeners = []; }
}

export type { ClientMessage, Device, DeviceProfile, ServerMessage } from '@lantern/protocol';
