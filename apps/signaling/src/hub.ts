import { randomBytes, randomInt, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { WebSocket, type RawData } from 'ws';
import {
  ClientMessageSchema, HEARTBEAT_INTERVAL_MS, MAX_MESSAGE_BYTES, PAIR_REQUEST_TTL_MS,
  PAIR_TTL_MS, PRESENCE_TIMEOUT_MS,
  type ClientMessage, type Device, type ServerMessage,
} from '@lantern/protocol';
import type { Config } from './config.js';
import { discoveryRoom, isLocalAddress } from './network.js';
import { validDataChannelSdp, validHostCandidate } from './ice.js';
import { RateLimiter } from './rate-limit.js';
import type { LanStreamManager, StreamEvent } from './lan-stream.js';

type ErrorCode = Extract<ServerMessage, { type: 'error' }>['code'];
interface Peer {
  id: string; socket: WebSocket; address: string; localAddress: string; joinedAt: number; lastSeen: number; lanSpeedTestHash: string;
  device: Device | undefined; room: string | undefined; links: Set<string>; trustHashes: Set<string>; visibility: 'network' | 'trusted';
  visibleIds: Set<string>;
  limiter: RateLimiter; violations: number; awaitingPong: boolean; lastPing: number;
  relayPendingBytes: number; relaySources: Set<Peer>; relayBlockedBy: Set<Peer>;
}
interface Ticket { ownerId: string; code: string; token: string; expiresAt: number; }
interface PendingPair { id: string; ticket: Ticket; joinerId: string; expiresAt: number; }
interface Session { id: string; initiator: string; receiver: string; answered: boolean; updatedAt: number; relayPeers?: Set<string>; streamTransferId?: string; disconnectedAt?: number; paused?: boolean; }

const tokenHash = (token: string): string => createHash('sha256').update(token).digest('hex');
const decoder = new TextDecoder('utf-8', { fatal: true });
export const RELAY_HEADER_BYTES = 37;
export const RELAY_MAX_PAYLOAD_BYTES = 131_072;
export const RELAY_MAX_FRAME_BYTES = RELAY_HEADER_BYTES + RELAY_MAX_PAYLOAD_BYTES;

export class SignalingHub {
  private readonly peers = new Map<string, Peer>();
  private readonly rooms = new Map<string, Set<string>>();
  private readonly tickets = new Map<string, Ticket>();
  private readonly tokens = new Map<string, Ticket>();
  private readonly pending = new Map<string, PendingPair>();
  private readonly sessions = new Map<string, Session>();
  private readonly closedSessions = new Map<string, { members: Set<string>; expiresAt: number; streamTransferId?: string }>();
  private readonly joins = new RateLimiter(5, 60000);
  private readonly creates = new RateLimiter(3, 60000);
  private stopping = false;
  private lastLimiterSweep = 0;

  constructor(private readonly config: Config, private readonly streams?: LanStreamManager) {}

  private relayAllowed(peer: Peer): boolean {
    return this.config.discoveryMode === 'lan' && isLocalAddress(peer.address) && (new URL(this.config.publicWsUrl).hostname === 'localhost' || isLocalAddress(new URL(this.config.publicWsUrl).hostname.replace(/^\[|\]$/gu, '')));
  }

  hasActiveLanSpeedTestCredential(value: string, address: string): boolean {
    if (!/^[A-Za-z0-9_-]{43}$/u.test(value)) return false;
    const supplied = Buffer.from(tokenHash(value), 'hex');
    return [...this.peers.values()].some((peer) => {
      if (!peer.device || peer.address !== address || !peer.lanSpeedTestHash) return false;
      return timingSafeEqual(supplied, Buffer.from(peer.lanSpeedTestHash, 'hex'));
    });
  }

  get size(): number { return this.peers.size; }

  countAddress(address: string): number {
    let count = 0;
    for (const peer of this.peers.values()) if (peer.address === address) count += 1;
    return count;
  }

  attach(socket: WebSocket, address: string, localAddress = ''): void {
    const now = Date.now();
    const peer: Peer = {
      id: randomUUID(), socket, address, localAddress: localAddress.replace(/^::ffff:/u, ''), joinedAt: now, lastSeen: now, lanSpeedTestHash: '', device: undefined, room: undefined,
      links: new Set(), trustHashes: new Set(), visibleIds: new Set(), visibility: 'network', limiter: new RateLimiter(80, 1000, 1), violations: 0, awaitingPong: false, lastPing: now,
      relayPendingBytes: 0, relaySources: new Set(), relayBlockedBy: new Set(),
    };
    this.peers.set(peer.id, peer);
    socket.on('message', (data, binary) => this.receive(peer, data, binary));
    socket.on('close', () => this.remove(peer));
    socket.on('error', () => this.remove(peer));
    socket.on('pong', () => {
      if (!peer.limiter.take('messages')) { this.evict(peer, 1008, 'Rate limited'); return; }
      peer.awaitingPong = false; peer.lastSeen = Date.now();
    });
    socket.on('ping', () => { if (!peer.limiter.take('messages')) this.evict(peer, 1008, 'Rate limited'); });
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
    const bytes = Buffer.byteLength(text);
    if (bytes > MAX_MESSAGE_BYTES) { this.evict(peer, 1011, 'Server message exceeds protocol limit'); return false; }
    // Relay data shares this socket, but has its own bounded, paced queue.
    if (Math.max(0, peer.socket.bufferedAmount - peer.relayPendingBytes) + bytes > this.config.maxOutboundBytes) {
      this.evict(peer, 1013, 'Slow consumer');
      return false;
    }
    // Track enqueued frames before send: write callbacks can run synchronously.
    if (message.type === 'presence') peer.visibleIds = new Set(message.devices.map((device) => device.id));
    else if (message.type === 'device.upsert' && message.device.id !== peer.id) peer.visibleIds.add(message.device.id);
    else if (message.type === 'pair.linked') peer.visibleIds.add(message.peer.id);
    else if (message.type === 'device.left') peer.visibleIds.delete(message.deviceId);
    peer.socket.send(text, (error) => {
      if (error) this.evict(peer, 1011, 'Socket write failed');
      else if (this.peers.has(peer.id)) onSent?.();
    });
    return true;
  }

  private fail(peer: Peer, code: ErrorCode, message: string, sessionId?: string): void {
    this.send(peer, { version: 1, type: 'error', code, message, ...(sessionId ? { sessionId } : {}) });
  }

  private receive(peer: Peer, data: RawData, binary: boolean): void {
    if (!this.peers.has(peer.id)) return;
    if (this.stopping) { this.fail(peer, 'SERVER_SHUTDOWN', 'Server is restarting'); return; }
    if (binary) { this.relayBinary(peer, data); return; }
    if (!peer.limiter.take('messages')) { this.evict(peer, 1008, 'Rate limited'); return; }
    const bytes = Array.isArray(data) ? Buffer.concat(data) : data instanceof ArrayBuffer ? Buffer.from(data) : data;
    if (bytes.byteLength > MAX_MESSAGE_BYTES) { this.evict(peer, 1009, 'Message too large'); return; }
    let json: unknown;
    try { json = JSON.parse(decoder.decode(bytes)); }
    catch { this.invalid(peer); return; }
    const parsed = ClientMessageSchema.safeParse(json);
    if (!parsed.success) { this.invalid(peer); return; }
    peer.lastSeen = Date.now();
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
      case 'lan-stream.create': void this.createStream(peer, message); break;
      case 'lan-stream.respond': this.respondStream(peer, message); break;
      case 'lan-stream.publish': this.publishStream(peer, message); break;
      case 'lan-stream.failed': this.failedStream(peer, message); break;
      case 'lan-stream.control': this.controlStream(peer, message); break;
      case 'lan-stream.received': this.receivedStream(peer, message); break;
      case 'relay.open': this.openRelay(peer, message.to, message.sessionId); break;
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
    const requestedId = message.deviceId ?? peer.id;
    const previous = this.peers.get(requestedId);
    const room = discoveryRoom(peer.address, message.discoveryKey, this.config);
    const existingMembers = this.rooms.get(room ?? '')?.size ?? 0;
    const replacingMember = previous?.room === room && previous?.visibility === 'network' ? 1 : 0;
    if (room !== undefined && (message.visibility ?? 'network') === 'network' && existingMembers - replacingMember >= this.config.maxRoomSize) {
      this.fail(peer, 'CAPACITY', 'Discovery room is full; use a separate shared discovery key or retry later');
      return;
    }
    if (previous !== undefined && previous !== peer) this.evict(previous, 1000, 'Device reconnected');
    this.peers.delete(peer.id);
    peer.id = requestedId;
    this.peers.set(peer.id, peer);
    peer.device = { id: peer.id, ...message.device };
    peer.room = room;
    peer.visibility = message.visibility ?? 'network';
    peer.trustHashes = new Set((message.trustedTokens ?? []).map(tokenHash));
    const lanSpeedTestCredential = randomBytes(32).toString('base64url');
    peer.lanSpeedTestHash = tokenHash(lanSpeedTestCredential);
    peer.lastSeen = Date.now();
    if (room !== undefined && peer.visibility === 'network') {
      let members = this.rooms.get(room);
      if (members === undefined) { members = new Set(); this.rooms.set(room, members); }
      members.add(peer.id);
    }
    this.restoreTrustedLinks(peer);
    this.send(peer, { version: 1, type: 'welcome', self: peer.device, heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS, presenceTimeoutMs: PRESENCE_TIMEOUT_MS, lanRelay: this.relayAllowed(peer), lanStream: !!this.streams && this.relayAllowed(peer), lanSpeedTestCredential });
    const devices = this.visible(peer).flatMap((entry) => entry.device === undefined ? [] : [entry.device]);
    this.sendPresence(peer, devices);
    this.broadcastDevice(peer);
    for (const session of this.sessions.values()) if (session.streamTransferId && [session.initiator, session.receiver].includes(peer.id) && this.peers.has(session.initiator) && this.peers.has(session.receiver)) delete session.disconnectedAt;
    for (const message of this.streams?.replay(peer.id) ?? []) if (this.sessions.has('sessionId' in message ? message.sessionId ?? '' : '')) this.send(peer, message);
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
    qr.searchParams.set('server', this.config.publicWsUrl);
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

  private async createStream(peer: Peer, message: Extract<ClientMessage, { type: 'lan-stream.create' }>): Promise<void> {
    const other = this.peers.get(message.to);
    if (!this.streams || !other || !this.relayAllowed(peer) || !this.relayAllowed(other) || !this.canReach(peer, other) || this.sessions.has(message.sessionId) || this.sessionCount(peer.id) >= this.config.maxSessionsPerDevice || this.sessionCount(other.id) >= this.config.maxSessionsPerDevice) {
      this.fail(peer, 'SESSION_UNAVAILABLE', 'Direct HTTP requires an authorized LAN session', message.sessionId); return;
    }
    const session: Session = { id: message.sessionId, initiator: peer.id, receiver: other.id, answered: false, updatedAt: Date.now(), streamTransferId: message.transferId };
    this.sessions.set(session.id, session);
    try {
      const prepared = await this.streams.prepare(peer.id, other.id, session.id, message.transferId, message.entries.filter((entry) => entry.kind === 'file'), false, peer.device?.name);
      if (this.sessions.get(session.id) !== session || this.peers.get(peer.id) !== peer || this.peers.get(other.id) !== other) { this.streams.cancel(session.id); return; }
      const offer = { version: 1 as const, type: 'lan-stream.offer' as const, sessionId: session.id, transferId: message.transferId, entries: message.entries, manifestHash: message.manifestHash, ...prepared };
      const urlsFor = (target: Peer) => target.address === '127.0.0.1' || target.address === '::1' ? prepared.urls : prepared.urls.filter((value) => !['localhost', '127.0.0.1', '[::1]'].includes(new URL(value).hostname));
      if (!this.send(peer, { ...offer, urls: urlsFor(peer), from: other.id }) || !this.send(other, { ...offer, urls: urlsFor(other), from: peer.id })) this.streams.cancel(session.id);
    } catch { this.sessions.delete(session.id); this.fail(peer, 'SESSION_UNAVAILABLE', 'Could not prepare direct HTTP', message.sessionId); }
  }

  private respondStream(peer: Peer, message: Extract<ClientMessage, { type: 'lan-stream.respond' }>): void {
    const session = this.sessions.get(message.sessionId);
    const sender = this.peers.get(message.to);
    if (!session || session.receiver !== peer.id || session.initiator !== message.to || session.streamTransferId !== message.transferId || session.answered || !sender || !this.canReach(peer, sender)) { this.fail(peer, 'SESSION_UNAVAILABLE', 'No pending direct HTTP session', message.sessionId); return; }
    try {
      const indices = message.accept ? this.streams?.respond(session.id, peer.id, message.transferId, message.acceptedFileIndices) : undefined;
      session.answered = true; session.updatedAt = Date.now();
      this.send(sender, { version: 1, type: 'lan-stream.response', from: peer.id, sessionId: session.id, transferId: message.transferId, accept: message.accept, ...(message.accept && message.receiverPush && ['127.0.0.1', '::1'].includes(peer.address) ? { receiverPush: true } : {}), ...(indices ? { acceptedFileIndices: indices } : {}) });
      if (!message.accept) { this.sessions.delete(session.id); this.streams?.cancel(session.id); }
    } catch { this.fail(peer, 'SESSION_UNAVAILABLE', 'Invalid direct HTTP selection', message.sessionId); }
  }

  private publishStream(peer: Peer, message: Extract<ClientMessage, { type: 'lan-stream.publish' }>): void {
    const session = this.sessions.get(message.sessionId); const receiver = this.peers.get(message.to);
    const url = new URL(message.sourceUrl);
    const host = url.hostname;
    const nativeDrop = receiver?.device?.os === 'Android' && peer.device?.os === 'Android' && /^\/drop\/[A-Za-z0-9_-]{32}$/u.test(url.pathname);
    const registeredDisk = this.streams?.diskSource(message.sourceUrl, peer.id, message.to, message.fileIndex, message.sha256) === true;
    const diskSource = registeredDisk || /^\/api\/lan-stream\/[A-Za-z0-9_-]{32}$/u.test(url.pathname) && host === peer.address && url.searchParams.get('peer') === message.to && url.searchParams.get('fileIndex') === String(message.fileIndex) && /^[0-9a-f-]{36}$/u.test(url.searchParams.get('sessionId') ?? '');
    const validSource = url.protocol === 'http:' && !url.username && !url.password && !url.hash && !['127.0.0.1', 'localhost', '[::1]'].includes(host) && isLocalAddress(host) && (nativeDrop || diskSource);
    if (!session || session.initiator !== peer.id || session.receiver !== message.to || !receiver || !this.canReach(peer, receiver) || !validSource || !this.streams?.publish(session.id, peer.id, message.transferId, message.fileIndex, message.sha256, url.href)) { this.fail(peer, 'SESSION_UNAVAILABLE', 'Invalid native direct pull', message.sessionId); return; }
    session.updatedAt = Date.now();
    if (registeredDisk && receiver.localAddress && !['127.0.0.1', '::1'].includes(receiver.localAddress)) url.hostname = receiver.localAddress;
    this.send(receiver, { version: 1, type: 'lan-stream.complete', from: peer.id, sessionId: session.id, transferId: message.transferId, fileIndex: message.fileIndex, sha256: message.sha256, sourceUrl: url.href });
  }

  private failedStream(peer: Peer, message: Extract<ClientMessage, { type: 'lan-stream.failed' }>): void {
    const session = this.sessions.get(message.sessionId); const other = this.peers.get(message.to);
    if (!session && this.wasClosedHttpSession(peer.id, message.to, message.sessionId)) return;
    if (!session?.answered || session.streamTransferId !== message.transferId || !other || !this.canReach(peer, other) || !((session.initiator === peer.id && session.receiver === other.id) || (session.receiver === peer.id && session.initiator === other.id)) || !this.streams?.fail(session.id, peer.id, message.transferId, message.fileIndex)) { this.fail(peer, 'SESSION_UNAVAILABLE', 'Invalid HTTP file failure', message.sessionId); return; }
    session.updatedAt = Date.now();
    this.send(other, { version: 1, type: 'lan-stream.failed', from: peer.id, sessionId: session.id, transferId: message.transferId, fileIndex: message.fileIndex });
  }

  private controlStream(peer: Peer, message: Extract<ClientMessage, { type: 'lan-stream.control' }>): void {
    const session = this.sessions.get(message.sessionId); const other = this.peers.get(message.to);
    if (!session?.answered || session.streamTransferId !== message.transferId || !other || !this.canReach(peer, other) || !((session.initiator === peer.id && session.receiver === other.id) || (session.receiver === peer.id && session.initiator === other.id))) { this.fail(peer, 'SESSION_UNAVAILABLE', 'Invalid HTTP control', message.sessionId); return; }
    session.updatedAt = Date.now();
    session.paused = message.paused; this.streams?.setPaused(session.id, message.paused);
    this.send(other, { version: 1, type: 'lan-stream.control', from: peer.id, sessionId: session.id, transferId: message.transferId, paused: message.paused });
  }

  private receivedStream(peer: Peer, message: Extract<ClientMessage, { type: 'lan-stream.received' }>): void {
    const session = this.sessions.get(message.sessionId);
    if (!session || session.receiver !== peer.id || session.initiator !== message.to || !this.streams?.received(session.id, peer.id, message.transferId, message.fileIndex, message.sha256)) { this.fail(peer, 'SESSION_UNAVAILABLE', 'Invalid direct HTTP receipt', message.sessionId); return; }
    const sender = this.peers.get(message.to);
    if (sender) this.send(sender, { version: 1, type: 'lan-stream.received', from: peer.id, sessionId: message.sessionId, transferId: message.transferId, fileIndex: message.fileIndex, sha256: message.sha256 });
    session.updatedAt = Date.now();
  }

  streamEvent(event: StreamEvent): void {
    const session = this.sessions.get(event.sessionId);
    if (!session || session.streamTransferId !== event.transferId) return;
    session.updatedAt = Date.now();
    for (const [targetId, from] of [[event.receiverId, event.senderId], [event.senderId, event.receiverId]] as const) {
      const target = this.peers.get(targetId);
      if (!target) continue;
      const base = { version: 1 as const, from, sessionId: event.sessionId, transferId: event.transferId, fileIndex: event.fileIndex };
      if (event.sha256) this.send(target, { ...base, type: 'lan-stream.complete', sha256: event.sha256 });
      else if (event.bytes) this.send(target, { ...base, type: 'lan-stream.progress', bytes: event.bytes });
    }
  }

  private openRelay(peer: Peer, to: string, sessionId: string): void {
    const other = this.peers.get(to);
    if (!this.relayAllowed(peer) || !other || !this.relayAllowed(other) || !this.canReach(peer, other)) {
      this.fail(peer, 'SESSION_UNAVAILABLE', 'Local relay requires an authorized LAN negotiation'); return;
    }
    let session = this.sessions.get(sessionId);
    if (session === undefined) {
      if (this.sessionCount(peer.id) >= this.config.maxSessionsPerDevice || this.sessionCount(other.id) >= this.config.maxSessionsPerDevice) {
        this.fail(peer, 'SESSION_UNAVAILABLE', 'Session already exists or negotiation limit reached'); return;
      }
      const existing = [...this.sessions.values()].some((entry) => entry.initiator === peer.id && entry.receiver === other.id || entry.initiator === other.id && entry.receiver === peer.id);
      if (existing) { this.fail(peer, 'SESSION_UNAVAILABLE', 'A negotiation with this peer is already active'); return; }
      session = { id: sessionId, initiator: peer.id, receiver: other.id, answered: false, updatedAt: Date.now() };
      this.sessions.set(sessionId, session);
    } else if (!(session.initiator === peer.id && session.receiver === to || session.receiver === peer.id && session.initiator === to)) {
      this.fail(peer, 'SESSION_UNAVAILABLE', 'Local relay requires an authorized LAN negotiation'); return;
    }
    if (session.streamTransferId) { this.fail(peer, 'SESSION_UNAVAILABLE', 'HTTP sessions cannot relay binary frames'); return; }
    session.relayPeers ??= new Set();
    const wasMember = session.relayPeers.has(peer.id);
    session.relayPeers.add(peer.id); session.updatedAt = Date.now();
    if (!wasMember && !this.send(other, { version: 1, type: 'relay.open', from: peer.id, sessionId })) return;
    if (session.relayPeers.size === 2 && !wasMember) {
      this.send(peer, { version: 1, type: 'relay.ready', from: to, sessionId });
      this.send(other, { version: 1, type: 'relay.ready', from: peer.id, sessionId });
    }
  }

  private relayBinary(peer: Peer, raw: RawData): void {
    const bytes = Array.isArray(raw) ? Buffer.concat(raw) : raw instanceof ArrayBuffer ? Buffer.from(raw) : raw;
    if (!this.relayAllowed(peer) || bytes.length <= RELAY_HEADER_BYTES || bytes.length > RELAY_MAX_FRAME_BYTES || bytes[36] === undefined || bytes[36] > 1) { this.evict(peer, 1003, 'Invalid local relay frame'); return; }
    const sessionId = bytes.toString('ascii', 0, 36);
    const session = this.sessions.get(sessionId);
    // A peer's final in-flight ACK/checkpoint may cross session.close on the
    // other TCP connection. Discard only frames from that closed relay's members.
    const closed = this.closedSessions.get(sessionId);
    if (!session && closed && closed.expiresAt > Date.now() && closed.members.has(peer.id)) return;
    const other = session && this.peers.get(session.initiator === peer.id ? session.receiver : session.initiator);
    if (!session || !session.relayPeers?.has(peer.id) || session.relayPeers.size !== 2 || !other || !this.relayAllowed(other) || !this.canReach(peer, other)) { this.evict(peer, 1008, 'Unauthorized relay session'); return; }
    if (other.relayPendingBytes + bytes.length > 4 * 1024 * 1024) { this.evict(peer, 1013, 'Relay capacity exceeded'); return; }
    session.updatedAt = peer.lastSeen = Date.now();
    other.relayPendingBytes += bytes.length;
    if (other.relayPendingBytes >= 2 * 1024 * 1024) {
      other.relaySources.add(peer);
      peer.relayBlockedBy.add(other);
      peer.socket.pause();
    }
    other.socket.send(bytes, { binary: true }, (error) => {
      other.relayPendingBytes -= bytes.length;
      if (other.relayPendingBytes <= 512 * 1024) this.resumeRelaySources(other);
      if (error) this.evict(other, 1011, 'Relay write failed');
    });
  }

  private resumeRelaySources(destination: Peer): void {
    for (const source of destination.relaySources) {
      source.relayBlockedBy.delete(destination);
      if (source.relayBlockedBy.size === 0 && this.peers.has(source.id) && source.socket.readyState === WebSocket.OPEN) source.socket.resume();
    }
    destination.relaySources.clear();
  }

  private rememberClosedSession(session: Session): void {
    const now = Date.now();
    for (const [id, relay] of this.closedSessions) if (relay.expiresAt <= now) this.closedSessions.delete(id);
    if (session.relayPeers?.size || session.streamTransferId) {
      this.closedSessions.set(session.id, { members: new Set([session.initiator, session.receiver]), expiresAt: now + 10_000, ...(session.streamTransferId ? { streamTransferId: session.streamTransferId } : {}) });
      while (this.closedSessions.size > 256) {
        const oldest = this.closedSessions.keys().next().value;
        if (oldest === undefined) break;
        this.closedSessions.delete(oldest);
      }
    }
  }

  private wasClosedHttpSession(peerId: string, otherId: string, sessionId: string): boolean {
    const closed = this.closedSessions.get(sessionId);
    return !!closed?.streamTransferId && closed.expiresAt > Date.now() && closed.members.has(peerId) && closed.members.has(otherId);
  }

  private closeSession(peer: Peer, to: string, sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session && this.wasClosedHttpSession(peer.id, to, sessionId)) return;
    if (session === undefined || !(session.initiator === peer.id && session.receiver === to || session.receiver === peer.id && session.initiator === to)) {
      this.fail(peer, 'SESSION_UNAVAILABLE', 'No matching negotiation exists', sessionId); return;
    }
    this.rememberClosedSession(session);
    this.sessions.delete(sessionId);
    this.streams?.cancel(sessionId, true);
    const other = this.peers.get(to);
    if (other !== undefined) this.send(other, { version: 1, type: 'session.closed', from: peer.id, sessionId });
  }

  sweep(now = Date.now()): void {
    for (const peer of this.peers.values()) {
      if (peer.device === undefined ? now - peer.joinedAt > 5000 : now - peer.lastSeen > PRESENCE_TIMEOUT_MS) {
        this.evict(peer, 1001, 'Presence heartbeat expired'); continue;
      }
      if (now - peer.lastPing >= HEARTBEAT_INTERVAL_MS) {
        peer.awaitingPong = true; peer.lastPing = now;
        if (peer.socket.readyState === WebSocket.OPEN) peer.socket.ping();
      }
    }
    for (const ticket of [...this.tickets.values()]) {
      const pending = this.pendingFor(ticket.ownerId);
      if (now >= ticket.expiresAt || pending !== undefined && now >= pending.expiresAt) this.cancelPeerPairs(ticket.ownerId, 'pair.expired');
    }
    for (const session of this.sessions.values()) {
      if (session.disconnectedAt !== undefined && now - session.disconnectedAt >= 25_000 || !session.paused && !session.relayPeers?.size && now - session.updatedAt > (session.streamTransferId ? 20 * 60_000 : 90000)) {
        this.sessions.delete(session.id);
        this.streams?.cancel(session.id, true);
        for (const [targetId, from] of [[session.initiator, session.receiver], [session.receiver, session.initiator]] as const) {
          const target = this.peers.get(targetId);
          if (target !== undefined) this.send(target, { version: 1, type: 'session.closed', from, sessionId: session.id });
        }
      }
    }
    if (now - this.lastLimiterSweep > 60000) { this.joins.sweep(now); this.creates.sweep(now); this.lastLimiterSweep = now; }
  }

  private evict(peer: Peer, code: number, reason: string): void {
    this.remove(peer);
    if (peer.socket.readyState === WebSocket.OPEN) {
      peer.socket.close(code, reason);
      const timer = setTimeout(() => peer.socket.terminate(), 500);
      timer.unref();
      peer.socket.once('close', () => clearTimeout(timer));
    } else if (peer.socket.readyState !== WebSocket.CLOSED) peer.socket.terminate();
  }

  private remove(peer: Peer): void {
    if (this.peers.get(peer.id) !== peer) return;
    this.peers.delete(peer.id);
    this.resumeRelaySources(peer);
    for (const destination of peer.relayBlockedBy) destination.relaySources.delete(peer);
    peer.relayBlockedBy.clear();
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
        if (!this.stopping && session.streamTransferId && session.answered) { session.disconnectedAt ??= Date.now(); continue; }
        this.rememberClosedSession(session);
        this.sessions.delete(session.id);
        this.streams?.cancel(session.id, true);
        const other = this.peers.get(session.initiator === peer.id ? session.receiver : session.initiator);
        if (other !== undefined) this.send(other, { version: 1, type: 'session.closed', from: peer.id, sessionId: session.id });
      }
    }
  }

  shutdown(): void {
    this.stopping = true;
    for (const peer of [...this.peers.values()]) {
      this.send(peer, { version: 1, type: 'server.shutdown', retryAfterMs: 1000 });
      this.evict(peer, 1012, 'Service restart');
    }
  }
}
