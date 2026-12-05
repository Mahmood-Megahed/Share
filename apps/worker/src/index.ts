import { DurableObject } from 'cloudflare:workers';
import { Buffer } from 'node:buffer';
import { randomBytes, randomInt, randomUUID, createHash } from 'node:crypto';
import ipaddr from 'ipaddr.js';
import {
  ClientMessageSchema, HEARTBEAT_INTERVAL_MS, MAX_MESSAGE_BYTES, PAIR_REQUEST_TTL_MS,
  PAIR_TTL_MS, PRESENCE_TIMEOUT_MS,
  type ClientMessage, type Device, type ServerMessage,
} from '@lantern/protocol';
import { validDataChannelSdp, validHostCandidate } from '../../signaling/src/ice.js';

interface Env {
  ASSETS: Fetcher;
  SIGNALING_HUB: DurableObjectNamespace<LanternSignalingHub>;
  ALLOWED_ORIGINS?: string;
}

function json(request: Request, status: number, value: object, headers: HeadersInit = {}): Response {
  return new Response(request.method === 'HEAD' ? null : JSON.stringify(value), {
    status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', ...headers },
  });
}

function allowedOrigin(request: Request, env: Env): boolean {
  const origin = request.headers.get('Origin');
  if (origin === null) return false;
  const origins = env.ALLOWED_ORIGINS === undefined
    ? [new URL(request.url).origin, 'http://localhost', 'https://localhost']
    : env.ALLOWED_ORIGINS.split(',').map((entry) => entry.trim()).filter(Boolean);
  try {
    const url = new URL(origin);
    return ['http:', 'https:'].includes(url.protocol) && url.origin === origin && origins.includes(origin);
  } catch { return false; }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/healthz' || url.pathname === '/readyz') {
      if (!['GET', 'HEAD'].includes(request.method)) return json(request, 405, { error: 'method_not_allowed' }, { Allow: 'GET, HEAD' });
      if (url.pathname === '/readyz') return env.SIGNALING_HUB.get(env.SIGNALING_HUB.idFromName('lantern-hub')).fetch(request);
      return json(request, 200, { status: 'ok', version: 1 });
    }
    if (url.pathname !== '/ws') {
      const asset = await env.ASSETS.fetch(request);
      const response = new Response(asset.body, { status: asset.status, statusText: asset.statusText, headers: asset.headers });
      response.headers.set('X-Content-Type-Options', 'nosniff');
      response.headers.set('X-Frame-Options', 'DENY');
      response.headers.set('Referrer-Policy', 'no-referrer');
      return response;
    }
    if (url.search) return json(request, 404, { error: 'not_found' });
    if (request.method !== 'GET') return json(request, 405, { error: 'method_not_allowed' }, { Allow: 'GET' });
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return json(request, 426, { error: 'websocket_required' }, { Upgrade: 'websocket' });
    if (!allowedOrigin(request, env)) return json(request, 403, { error: 'origin_not_allowed' });
    return env.SIGNALING_HUB.get(env.SIGNALING_HUB.idFromName('lantern-hub')).fetch(request);
  },
} satisfies ExportedHandler<Env>;

type ErrorCode = Extract<ServerMessage, { type: 'error' }>['code'];
interface Peer {
  id: string; socket: WebSocket; address: string; joinedAt: number; lastSeen: number; publicWsUrl: string;
  device: Device | undefined; room: string | undefined; links: Set<string>; trustHashes: Set<string>; visibility: 'network' | 'trusted';
  visibleIds: Set<string>; limiter: RateLimiter; violations: number;
}
interface Ticket { ownerId: string; code: string; token: string; expiresAt: number; }
interface PendingPair { id: string; ticket: Ticket; joinerId: string; expiresAt: number; }
interface Session { id: string; initiator: string; receiver: string; answered: boolean; updatedAt: number; }
interface Attachment { id: string; lastSeen: number; violations: number; limiter: [string, Bucket][]; }
interface StoredPeer {
  id: string; address: string; joinedAt: number; publicWsUrl: string; device?: Device; room?: string;
  links: string[]; trustHashes: string[]; visibility: 'network' | 'trusted'; visibleIds: string[];
}
interface StoredHub {
  tickets: Ticket[]; pending: { id: string; code: string; joinerId: string; expiresAt: number }[]; sessions: Session[];
  joins: [string, Bucket][]; creates: [string, Bucket][]; admission: [string, Bucket][];
}
const tokenHash = (token: string): string => createHash('sha256').update(token).digest('hex');

interface Bucket { tokens: number; updatedAt: number; }

class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly capacity: number,
    private readonly intervalMs: number,
    private readonly maxKeys = 20000,
    saved: [string, Bucket][] = [],
  ) { for (const [key, bucket] of saved) this.buckets.set(key, bucket); }

  snapshot(): [string, Bucket][] { return [...this.buckets]; }

  take(key: string, now = Date.now()): boolean {
    let bucket = this.buckets.get(key);
    if (bucket === undefined) {
      if (this.buckets.size >= this.maxKeys) return false;
      bucket = { tokens: this.capacity, updatedAt: now };
      this.buckets.set(key, bucket);
    }
    bucket.tokens = Math.min(this.capacity, bucket.tokens + Math.max(0, now - bucket.updatedAt) * this.capacity / this.intervalMs);
    bucket.updatedAt = now;
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  sweep(now = Date.now()): void {
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.updatedAt > this.intervalMs * 2) this.buckets.delete(key);
    }
  }
}

export class LanternSignalingHub extends DurableObject<Env> {
  private readonly peers = new Map<string, Peer>();
  private readonly rooms = new Map<string, Set<string>>();
  private readonly tickets = new Map<string, Ticket>();
  private readonly tokens = new Map<string, Ticket>();
  private readonly pending = new Map<string, PendingPair>();
  private readonly sessions = new Map<string, Session>();
  private readonly saved = new Map<string, string>();
  private joins: RateLimiter;
  private creates: RateLimiter;
  private admission: RateLimiter;
  private nextAlarm: number | undefined;
  private lastLimiterSweep = 0;
  private readonly config = { maxRoomSize: 128, maxLinksPerDevice: 16, maxSessionsPerDevice: 8, maxPendingPairs: 512 };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS signaling_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    for (const row of ctx.storage.sql.exec<{ key: string; value: string }>('SELECT key, value FROM signaling_state')) this.saved.set(row.key, row.value);
    const stored = this.saved.get('hub');
    const hub = stored === undefined ? undefined : JSON.parse(stored) as StoredHub;
    this.joins = new RateLimiter(5, 60000, 20000, hub?.joins);
    this.creates = new RateLimiter(3, 60000, 20000, hub?.creates);
    this.admission = new RateLimiter(30, 60000, 20000, hub?.admission);
    for (const socket of ctx.getWebSockets()) {
      const meta = socket.deserializeAttachment() as Attachment | null;
      const value = meta === null ? undefined : this.saved.get(`peer:${meta.id}`);
      if (meta === null || value === undefined) { socket.close(1011, 'Connection state unavailable'); continue; }
      const data = JSON.parse(value) as StoredPeer;
      const peer: Peer = { ...data, socket, device: data.device, room: data.room, lastSeen: meta.lastSeen, violations: meta.violations,
        links: new Set(data.links), trustHashes: new Set(data.trustHashes), visibleIds: new Set(data.visibleIds), limiter: new RateLimiter(80, 1000, 1, meta.limiter) };
      this.peers.set(peer.id, peer);
      if (peer.room !== undefined && peer.visibility === 'network') {
        let members = this.rooms.get(peer.room);
        if (members === undefined) { members = new Set(); this.rooms.set(peer.room, members); }
        members.add(peer.id);
      }
    }
    for (const ticket of hub?.tickets ?? []) { this.tickets.set(ticket.code, ticket); this.tokens.set(tokenHash(ticket.token), ticket); }
    for (const entry of hub?.pending ?? []) {
      const ticket = this.tickets.get(entry.code);
      if (ticket !== undefined) this.pending.set(entry.id, { id: entry.id, ticket, joinerId: entry.joinerId, expiresAt: entry.expiresAt });
    }
    for (const session of hub?.sessions ?? []) this.sessions.set(session.id, session);
    void ctx.blockConcurrencyWhile(async () => { this.nextAlarm = (await ctx.storage.getAlarm()) ?? undefined; });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/readyz') return json(request, 200, { status: 'ok', version: 1 });
    if (url.pathname !== '/ws' || url.search) return json(request, 404, { error: 'not_found' });
    if (request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return json(request, 426, { error: 'websocket_required' });
    if (!allowedOrigin(request, this.env)) return json(request, 403, { error: 'origin_not_allowed' });
    let address: string;
    try {
      // Never trust X-Forwarded-For or a caller-supplied network/discovery identifier.
      const ip = request.headers.get('CF-Connecting-IP');
      if (ip === null || ip.length > 64) return json(request, 400, { error: 'missing_client_ip' });
      address = tokenHash(ipaddr.process(ip).toString());
    } catch { return json(request, 400, { error: 'invalid_client_ip' }); }
    this.sweep();
    if (!this.admission.take(address)) { await this.persist(); return json(request, 429, { error: 'rate_limited' }, { 'Retry-After': '60' }); }
    if (this.peers.size >= 1000 || [...this.peers.values()].filter((peer) => peer.address === address).length >= 32) {
      await this.persist(); return json(request, 503, { error: 'capacity' });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const socket = pair[1];
    const now = Date.now();
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const peer: Peer = { id: randomUUID(), socket, address, joinedAt: now, lastSeen: now, publicWsUrl: url.toString(),
      device: undefined, room: undefined, links: new Set(), trustHashes: new Set(), visibleIds: new Set(), visibility: 'network',
      limiter: new RateLimiter(80, 1000, 1), violations: 0 };
    this.ctx.acceptWebSocket(socket, [peer.id]);
    this.peers.set(peer.id, peer);
    this.saveAttachment(peer);
    await this.persist();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    this.sweep();
    const peer = this.findPeer(socket);
    if (peer !== undefined) {
      this.receive(peer, message);
      if (this.peers.has(peer.id)) this.saveAttachment(peer);
    }
    await this.persist();
  }

  async webSocketClose(socket: WebSocket, code: number): Promise<void> {
    const peer = this.findPeer(socket);
    if (peer !== undefined) this.remove(peer);
    try { socket.close(code === 1005 || code === 1006 || code === 1015 ? 1000 : code, 'Connection closed'); } catch { /* Already closed. */ }
    await this.persist();
  }

  async webSocketError(socket: WebSocket): Promise<void> {
    const peer = this.findPeer(socket);
    if (peer !== undefined) this.evict(peer, 1011, 'Socket error');
    await this.persist();
  }

  async alarm(): Promise<void> {
    this.nextAlarm = undefined;
    this.sweep();
    await this.persist();
  }

  private findPeer(socket: WebSocket): Peer | undefined {
    const meta = socket.deserializeAttachment() as Attachment | null;
    return meta === null ? undefined : this.peers.get(meta.id);
  }

  private saveAttachment(peer: Peer): void {
    peer.socket.serializeAttachment({ id: peer.id, lastSeen: peer.lastSeen, violations: peer.violations, limiter: peer.limiter.snapshot() } satisfies Attachment);
  }

  private async persist(): Promise<void> {
    const values = new Map<string, string>();
    for (const peer of this.peers.values()) {
      values.set(`peer:${peer.id}`, JSON.stringify({ id: peer.id, address: peer.address, joinedAt: peer.joinedAt, publicWsUrl: peer.publicWsUrl,
        device: peer.device, room: peer.room, links: [...peer.links], trustHashes: [...peer.trustHashes], visibility: peer.visibility, visibleIds: [...peer.visibleIds] }));
    }
    values.set('hub', JSON.stringify({ tickets: [...this.tickets.values()],
      pending: [...this.pending.values()].map((entry) => ({ id: entry.id, code: entry.ticket.code, joinerId: entry.joinerId, expiresAt: entry.expiresAt })),
      sessions: [...this.sessions.values()], joins: this.joins.snapshot(), creates: this.creates.snapshot(), admission: this.admission.snapshot() } satisfies StoredHub));
    this.ctx.storage.transactionSync(() => {
      for (const [key, value] of values) if (value !== this.saved.get(key)) {
        this.ctx.storage.sql.exec('INSERT INTO signaling_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
      }
      for (const key of this.saved.keys()) if (!values.has(key)) this.ctx.storage.sql.exec('DELETE FROM signaling_state WHERE key = ?', key);
    });
    this.saved.clear();
    for (const [key, value] of values) this.saved.set(key, value);
    const deadlines = [
      ...[...this.peers.values()].map((peer) => peer.device === undefined ? peer.joinedAt + 5001 : peer.lastSeen + PRESENCE_TIMEOUT_MS + 1),
      ...[...this.tickets.values()].map((ticket) => ticket.expiresAt),
      ...[...this.pending.values()].map((entry) => entry.expiresAt),
      ...[...this.sessions.values()].map((session) => session.updatedAt + 90001),
    ];
    const deadline = deadlines.length === 0 ? undefined : Math.max(Date.now() + 1, Math.min(...deadlines));
    if (deadline === undefined) {
      if (this.nextAlarm !== undefined) { this.nextAlarm = undefined; await this.ctx.storage.deleteAlarm(); }
    } else if (this.nextAlarm === undefined || deadline < this.nextAlarm) {
      this.nextAlarm = deadline;
      await this.ctx.storage.setAlarm(deadline);
    }
  }

  private send(peer: Peer, message: ServerMessage, onSent?: () => void): boolean {
    if (!this.peers.has(peer.id) || peer.socket.readyState !== WebSocket.OPEN) return false;
    if (message.type === 'device.left' && !peer.visibleIds.has(message.deviceId)) return true;
    const annotate = (device: Device): Device => {
      const other = this.peers.get(device.id);
      const trusted = !!other && peer.links.has(other.id) && other.links.has(peer.id) && [...peer.trustHashes].some((hash) => other.trustHashes.has(hash));
      return { ...device, trusted };
    };
    if (message.type === 'presence') message = { ...message, devices: message.devices.map(annotate) };
    else if (message.type === 'device.upsert') message = { ...message, device: annotate(message.device) };
    else if (message.type === 'pair.linked') message = { ...message, peer: annotate(message.peer) };
    const text = JSON.stringify(message);
    if (Buffer.byteLength(text) > MAX_MESSAGE_BYTES) { this.evict(peer, 1011, 'Server message exceeds protocol limit'); return false; }
    if (message.type === 'presence') peer.visibleIds = new Set(message.devices.map((device) => device.id));
    else if (message.type === 'device.upsert' && message.device.id !== peer.id) peer.visibleIds.add(message.device.id);
    else if (message.type === 'pair.linked') peer.visibleIds.add(message.peer.id);
    else if (message.type === 'device.left') peer.visibleIds.delete(message.deviceId);
    try { peer.socket.send(text); } catch { this.evict(peer, 1011, 'Socket write failed'); return false; }
    if (this.peers.has(peer.id)) onSent?.();
    return true;
  }

  private fail(peer: Peer, code: ErrorCode, message: string): void {
    this.send(peer, { version: 1, type: 'error', code, message });
  }

  private receive(peer: Peer, data: string | ArrayBuffer): void {
    if (!this.peers.has(peer.id)) return;
    if (!peer.limiter.take('messages')) { this.evict(peer, 1008, 'Rate limited'); return; }
    if (typeof data !== 'string') { this.evict(peer, 1003, 'Only signaling JSON is supported'); return; }
    if (Buffer.byteLength(data) > MAX_MESSAGE_BYTES) { this.evict(peer, 1009, 'Message too large'); return; }
    let json: unknown;
    try { json = JSON.parse(data); } catch { this.invalid(peer); return; }
    const parsed = ClientMessageSchema.safeParse(json);
    if (!parsed.success) { this.invalid(peer); return; }
    const message = parsed.data;
    if (message.type === 'register') { this.register(peer, message); return; }
    if (peer.device === undefined) { this.fail(peer, 'NOT_REGISTERED', 'Register before sending messages'); return; }
    switch (message.type) {
      case 'heartbeat':
        peer.lastSeen = Date.now();
        this.send(peer, { version: 1, type: 'heartbeat.ack', serverTime: peer.lastSeen });
        break;
      case 'rename':
        peer.device = { ...peer.device, name: message.name };
        this.send(peer, { version: 1, type: 'device.upsert', device: peer.device });
        this.broadcastDevice(peer);
        break;
      case 'pair.create': this.createPair(peer); break;
      case 'pair.join': this.joinPair(peer, message); break;
      case 'pair.respond': this.respondPair(peer, message.requestId, message.accept); break;
      case 'pair.cancel': this.cancelPeerPairs(peer.id, 'pair.cancelled'); break;
      case 'trusted.set': this.setTrustedTokens(peer, message.trustedTokens); break;
      case 'visibility.set': this.setVisibility(peer, message.visibility); break;
      case 'signal.offer': case 'signal.answer': case 'signal.ice': this.signal(peer, message); break;
      case 'session.close': this.closeSession(peer, message.to, message.sessionId); break;
    }
  }

  private invalid(peer: Peer): void {
    peer.violations += 1;
    this.fail(peer, 'INVALID_MESSAGE', 'Expected a bounded version 1 signaling message');
    if (peer.violations >= 3) this.evict(peer, 1008, 'Invalid messages');
  }

  private register(peer: Peer, message: Extract<ClientMessage, { type: 'register' }>): void {
    if (peer.device !== undefined) { this.fail(peer, 'ALREADY_REGISTERED', 'This connection is already registered'); return; }
    const room = message.discoveryKey === undefined ? `network:${peer.address}` : `key:${tokenHash(message.discoveryKey)}`;
    if (room !== undefined && (message.visibility ?? 'network') === 'network' && (this.rooms.get(room)?.size ?? 0) >= this.config.maxRoomSize) {
      this.fail(peer, 'CAPACITY', 'Discovery room is full; use a separate shared discovery key or retry later');
      return;
    }
    peer.device = { id: peer.id, ...message.device };
    peer.room = room;
    peer.visibility = message.visibility ?? 'network';
    peer.trustHashes = new Set((message.trustedTokens ?? []).map(tokenHash));
    peer.lastSeen = Date.now();
    if (room !== undefined && peer.visibility === 'network') {
      let members = this.rooms.get(room);
      if (members === undefined) { members = new Set(); this.rooms.set(room, members); }
      members.add(peer.id);
    }
    this.restoreTrustedLinks(peer);
    this.send(peer, { version: 1, type: 'welcome', self: peer.device, heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS, presenceTimeoutMs: PRESENCE_TIMEOUT_MS });
    const devices = this.visible(peer).flatMap((entry) => entry.device === undefined ? [] : [entry.device]);
    this.sendPresence(peer, devices);
    this.broadcastDevice(peer);
  }

  private sendPresence(peer: Peer, devices: Device[]): void {
    const snapshot: Device[] = [];
    let bytes = Buffer.byteLength(JSON.stringify({ version: 1, type: 'presence', devices: snapshot }));
    for (const device of devices) {
      const size = Buffer.byteLength(JSON.stringify(device)) + 20 + (snapshot.length === 0 ? 0 : 1);
      if (bytes + size > MAX_MESSAGE_BYTES) break;
      snapshot.push(device); bytes += size;
    }
    let index = snapshot.length;
    const next = (): void => {
      if (!this.peers.has(peer.id)) return;
      while (index < devices.length) {
        const device = devices[index++];
        const other = device === undefined ? undefined : this.peers.get(device.id);
        if (other?.device !== undefined && this.canReach(peer, other)) {
          this.send(peer, { version: 1, type: 'device.upsert', device: other.device }, next);
          return;
        }
      }
    };
    this.send(peer, { version: 1, type: 'presence', devices: snapshot }, next);
  }

  private restoreTrustedLinks(peer: Peer): void {
    for (const other of this.peers.values()) {
      if (other.id === peer.id || other.device === undefined || peer.links.size >= this.config.maxLinksPerDevice || other.links.size >= this.config.maxLinksPerDevice) continue;
      if ([...peer.trustHashes].some((hash) => other.trustHashes.has(hash))) {
        peer.links.add(other.id); other.links.add(peer.id);
      }
    }
  }

  private setTrustedTokens(peer: Peer, tokens: string[]): void {
    peer.trustHashes = new Set(tokens.map(tokenHash));
    for (const other of this.peers.values()) {
      if (other.id === peer.id || other.device === undefined) continue;
      const linked = [...peer.trustHashes].some((hash) => other.trustHashes.has(hash));
      if (linked && peer.links.size < this.config.maxLinksPerDevice && other.links.size < this.config.maxLinksPerDevice) {
        peer.links.add(other.id); other.links.add(peer.id);
      } else if (!linked) { peer.links.delete(other.id); other.links.delete(peer.id); }
    }
    this.publishVisibilityChanges(peer);
  }

  private setVisibility(peer: Peer, visibility: 'network' | 'trusted'): void {
    if (peer.visibility === visibility) return;
    if (peer.room !== undefined) {
      const members = this.rooms.get(peer.room);
      if (visibility === 'network') {
        if ((members?.size ?? 0) >= this.config.maxRoomSize) { this.fail(peer, 'CAPACITY', 'Discovery room is full'); return; }
        let roomMembers = members;
        if (roomMembers === undefined) { roomMembers = new Set(); this.rooms.set(peer.room, roomMembers); }
        roomMembers.add(peer.id);
      } else {
        members?.delete(peer.id);
        if (members?.size === 0) this.rooms.delete(peer.room);
      }
    }
    peer.visibility = visibility;
    this.publishVisibilityChanges(peer);
  }

  private publishVisibilityChanges(peer: Peer): void {
    if (peer.device === undefined) return;
    for (const other of this.peers.values()) {
      if (other.id === peer.id || other.device === undefined) continue;
      if (!this.peers.has(peer.id)) break;
      if (this.canReach(peer, other)) this.send(peer, { version: 1, type: 'device.upsert', device: other.device });
      else if (peer.visibleIds.has(other.id)) this.send(peer, { version: 1, type: 'device.left', deviceId: other.id });
      if (!this.peers.has(peer.id)) break;
      if (!this.peers.has(other.id)) continue;
      if (this.canReach(other, peer)) this.send(other, { version: 1, type: 'device.upsert', device: peer.device });
      else if (other.visibleIds.has(peer.id)) this.send(other, { version: 1, type: 'device.left', deviceId: peer.id });
    }
  }

  private visible(peer: Peer): Peer[] {
    const ids = new Set(peer.links);
    if (peer.visibility === 'network' && peer.room !== undefined) for (const id of this.rooms.get(peer.room) ?? []) ids.add(id);
    ids.delete(peer.id);
    return [...ids].flatMap((id) => { const other = this.peers.get(id); return other !== undefined && this.canReach(peer, other) ? [other] : []; });
  }

  private canReach(a: Peer, b: Peer): boolean {
    return a.id !== b.id && a.device !== undefined && b.device !== undefined &&
      (a.links.has(b.id) && b.links.has(a.id) || a.visibility === 'network' && b.visibility === 'network' && a.room !== undefined && a.room === b.room);
  }

  private broadcastDevice(peer: Peer): void {
    if (peer.device === undefined || !this.peers.has(peer.id)) return;
    for (const other of this.visible(peer)) {
      if (!this.peers.has(peer.id)) break;
      this.send(other, { version: 1, type: 'device.upsert', device: peer.device });
    }
  }

  private createPair(peer: Peer): void {
    if (!this.creates.take(peer.address)) { this.fail(peer, 'RATE_LIMITED', 'Pair creation limit reached; try again later'); return; }
    this.cancelPeerPairs(peer.id, 'pair.cancelled');
    if (this.tickets.size >= this.config.maxPendingPairs) { this.fail(peer, 'PAIR_CAPACITY', 'Pairing is temporarily at capacity'); return; }
    let code: string | undefined;
    for (let index = 0; index < 100; index += 1) {
      const value = randomInt(0, 10000).toString().padStart(4, '0');
      if (!this.tickets.has(value)) { code = value; break; }
    }
    if (code === undefined) { this.fail(peer, 'PAIR_CAPACITY', 'Pairing is temporarily at capacity'); return; }
    const token = randomBytes(32).toString('base64url');
    const ticket = { ownerId: peer.id, code, token, expiresAt: Date.now() + PAIR_TTL_MS };
    this.tickets.set(code, ticket);
    this.tokens.set(tokenHash(token), ticket);
    const qr = new URL('lantern://pair');
    qr.searchParams.set('server', peer.publicWsUrl);
    qr.searchParams.set('token', token);
    this.send(peer, { version: 1, type: 'pair.created', code, token, expiresAt: ticket.expiresAt, qrPayload: qr.toString() });
  }

  private pendingFor(id: string): PendingPair | undefined {
    return [...this.pending.values()].find((pair) => pair.ticket.ownerId === id || pair.joinerId === id);
  }

  private joinPair(peer: Peer, message: Extract<ClientMessage, { type: 'pair.join' }>): void {
    if (!this.joins.take(peer.address)) { this.fail(peer, 'RATE_LIMITED', 'Pairing attempt limit reached; try again later'); return; }
    const ticket = message.code !== undefined ? this.tickets.get(message.code) : message.token !== undefined ? this.tokens.get(tokenHash(message.token)) : undefined;
    const owner = ticket === undefined ? undefined : this.peers.get(ticket.ownerId);
    if (ticket === undefined || owner?.device === undefined || owner.id === peer.id || ticket.expiresAt <= Date.now()) {
      this.fail(peer, 'PAIR_UNAVAILABLE', 'Pairing is unavailable; check the code or request a new one'); return;
    }
    if (this.pendingFor(peer.id) !== undefined || this.pendingFor(owner.id) !== undefined) {
      this.fail(peer, 'PAIR_PENDING', 'A pairing confirmation is already pending'); return;
    }
    if (peer.links.size >= this.config.maxLinksPerDevice || owner.links.size >= this.config.maxLinksPerDevice) {
      this.fail(peer, 'CAPACITY', 'Device pairing limit reached'); return;
    }
    if (peer.device === undefined) return;
    const pending = { id: randomUUID(), ticket, joinerId: peer.id, expiresAt: Math.min(ticket.expiresAt, Date.now() + PAIR_REQUEST_TTL_MS) };
    this.pending.set(pending.id, pending);
    if (!this.send(peer, { version: 1, type: 'pair.pending', requestId: pending.id, expiresAt: pending.expiresAt })) return;
    if (!this.pending.has(pending.id) || !this.peers.has(owner.id)) return;
    this.send(owner, { version: 1, type: 'pair.request', requestId: pending.id, from: peer.device, expiresAt: pending.expiresAt });
  }

  private respondPair(owner: Peer, requestId: string, accept: boolean): void {
    const pending = this.pending.get(requestId);
    if (pending === undefined || pending.ticket.ownerId !== owner.id || pending.expiresAt <= Date.now()) {
      this.fail(owner, 'REQUEST_EXPIRED', 'Pairing request expired or does not belong to this device'); return;
    }
    const joiner = this.peers.get(pending.joinerId);
    this.dropTicket(pending.ticket);
    if (joiner?.device === undefined || owner.device === undefined) { this.fail(owner, 'PEER_UNAVAILABLE', 'The other device went offline'); return; }
    if (!accept) {
      this.fail(joiner, 'PAIR_REJECTED', 'The other device declined pairing');
      this.send(owner, { version: 1, type: 'pair.cancelled' });
      return;
    }
    if (owner.links.size >= this.config.maxLinksPerDevice || joiner.links.size >= this.config.maxLinksPerDevice) {
      this.fail(owner, 'CAPACITY', 'Device pairing limit reached');
      this.fail(joiner, 'CAPACITY', 'Device pairing limit reached');
      return;
    }
    const trustToken = randomBytes(32).toString('base64url');
    const trustHash = tokenHash(trustToken);
    owner.trustHashes.add(trustHash); joiner.trustHashes.add(trustHash);
    owner.links.add(joiner.id); joiner.links.add(owner.id);
    if (!this.send(owner, { version: 1, type: 'pair.linked', peer: joiner.device, trustToken })) return;
    if (!this.send(joiner, { version: 1, type: 'pair.linked', peer: owner.device, trustToken })) return;
    if (!this.send(owner, { version: 1, type: 'device.upsert', device: joiner.device })) return;
    this.send(joiner, { version: 1, type: 'device.upsert', device: owner.device });
  }

  private dropTicket(ticket: Ticket): void {
    this.tickets.delete(ticket.code); this.tokens.delete(tokenHash(ticket.token));
    for (const [id, pending] of this.pending) if (pending.ticket === ticket) this.pending.delete(id);
  }

  private cancelPeerPairs(peerId: string, type: 'pair.cancelled' | 'pair.expired'): void {
    const tickets = new Set<Ticket>();
    for (const ticket of this.tickets.values()) if (ticket.ownerId === peerId) tickets.add(ticket);
    for (const pending of this.pending.values()) if (pending.joinerId === peerId) tickets.add(pending.ticket);
    for (const ticket of tickets) {
      const targets = new Set([ticket.ownerId]);
      for (const pending of this.pending.values()) if (pending.ticket === ticket) targets.add(pending.joinerId);
      this.dropTicket(ticket);
      for (const target of targets) { const peer = this.peers.get(target); if (peer !== undefined) this.send(peer, { version: 1, type }); }
    }
  }

  private sessionCount(peerId: string): number {
    let count = 0;
    for (const session of this.sessions.values()) if (session.initiator === peerId || session.receiver === peerId) count += 1;
    return count;
  }

  private signal(peer: Peer, message: Extract<ClientMessage, { type: 'signal.offer' | 'signal.answer' | 'signal.ice' }>): void {
    const other = this.peers.get(message.to);
    if (other === undefined || !this.canReach(peer, other)) { this.fail(peer, 'PEER_UNAVAILABLE', 'Peer is offline or not discovered or paired'); return; }
    if (message.type === 'signal.ice' ? message.candidate !== null && !validHostCandidate(message.candidate.candidate) : !validDataChannelSdp(message.sdp)) {
      this.fail(peer, 'INVALID_SIGNAL', 'Only bounded DTLS data-channel SDP and local host ICE candidates are allowed'); return;
    }
    let session = this.sessions.get(message.sessionId);
    if (message.type === 'signal.offer') {
      if (session !== undefined || this.sessionCount(peer.id) >= this.config.maxSessionsPerDevice || this.sessionCount(other.id) >= this.config.maxSessionsPerDevice) {
        this.fail(peer, 'SESSION_UNAVAILABLE', 'Session already exists or negotiation limit reached'); return;
      }
      const existing = [...this.sessions.values()].some((entry) => entry.initiator === peer.id && entry.receiver === other.id || entry.initiator === other.id && entry.receiver === peer.id);
      if (existing) { this.fail(peer, 'SESSION_UNAVAILABLE', 'A negotiation with this peer is already active'); return; }
      session = { id: message.sessionId, initiator: peer.id, receiver: other.id, answered: false, updatedAt: Date.now() };
      this.sessions.set(session.id, session);
      this.send(other, { version: 1, type: 'signal.offer', from: peer.id, sessionId: session.id, sdp: message.sdp });
      return;
    }
    if (session === undefined || !((session.initiator === peer.id && session.receiver === other.id) || (session.receiver === peer.id && session.initiator === other.id))) {
      this.fail(peer, 'SESSION_UNAVAILABLE', 'No matching negotiation exists'); return;
    }
    if (message.type === 'signal.answer') {
      if (session.receiver !== peer.id || session.answered) { this.fail(peer, 'SESSION_UNAVAILABLE', 'Only the invited peer may answer once'); return; }
      session.answered = true;
      this.send(other, { version: 1, type: 'signal.answer', from: peer.id, sessionId: session.id, sdp: message.sdp });
    } else {
      this.send(other, { version: 1, type: 'signal.ice', from: peer.id, sessionId: session.id, candidate: message.candidate });
    }
    session.updatedAt = Date.now();
  }

  private closeSession(peer: Peer, to: string, sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session === undefined || !(session.initiator === peer.id && session.receiver === to || session.receiver === peer.id && session.initiator === to)) {
      this.fail(peer, 'SESSION_UNAVAILABLE', 'No matching negotiation exists'); return;
    }
    this.sessions.delete(sessionId);
    const other = this.peers.get(to);
    if (other !== undefined) this.send(other, { version: 1, type: 'session.closed', from: peer.id, sessionId });
  }

  sweep(now = Date.now()): void {
    for (const peer of this.peers.values()) {
      if (peer.device === undefined ? now - peer.joinedAt > 5000 : now - peer.lastSeen > PRESENCE_TIMEOUT_MS) {
        this.evict(peer, 1001, 'Presence heartbeat expired'); continue;
      }
    }
    for (const ticket of [...this.tickets.values()]) {
      const pending = this.pendingFor(ticket.ownerId);
      if (now >= ticket.expiresAt || pending !== undefined && now >= pending.expiresAt) this.cancelPeerPairs(ticket.ownerId, 'pair.expired');
    }
    for (const session of this.sessions.values()) {
      if (now - session.updatedAt > 90000) {
        this.sessions.delete(session.id);
        for (const [targetId, from] of [[session.initiator, session.receiver], [session.receiver, session.initiator]] as const) {
          const target = this.peers.get(targetId);
          if (target !== undefined) this.send(target, { version: 1, type: 'session.closed', from, sessionId: session.id });
        }
      }
    }
    if (now - this.lastLimiterSweep > 60000) { this.joins.sweep(now); this.creates.sweep(now); this.admission.sweep(now); this.lastLimiterSweep = now; }
  }

  private evict(peer: Peer, code: number, reason: string): void {
    this.remove(peer);
    try { peer.socket.close(code, reason); } catch { /* The runtime may already have closed the socket. */ }
  }

  private remove(peer: Peer): void {
    if (!this.peers.has(peer.id)) return;
    this.peers.delete(peer.id);
    this.cancelPeerPairs(peer.id, 'pair.cancelled');
    if (peer.room !== undefined) {
      const members = this.rooms.get(peer.room); members?.delete(peer.id);
      if (members?.size === 0) this.rooms.delete(peer.room);
    }
    for (const other of this.peers.values()) {
      other.links.delete(peer.id);
      if (other.visibleIds.has(peer.id)) this.send(other, { version: 1, type: 'device.left', deviceId: peer.id });
    }
    for (const session of this.sessions.values()) {
      if (session.initiator === peer.id || session.receiver === peer.id) {
        this.sessions.delete(session.id);
        const other = this.peers.get(session.initiator === peer.id ? session.receiver : session.initiator);
        if (other !== undefined) this.send(other, { version: 1, type: 'session.closed', from: peer.id, sessionId: session.id });
      }
    }
  }

}
