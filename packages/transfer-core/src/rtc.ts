import type { ClientMessage, ServerMessage } from '@lantern/protocol';
import type { TransferChannel, TransferTransport } from './types.js';

export interface PeerSignaling {
  send(message: ClientMessage): void;
  subscribe(listener: (message: ServerMessage) => void): () => void;
  readonly lanRelayAvailable?: boolean;
  openRelay?(peerId: string, sessionId: string, signal?: AbortSignal): Promise<TransferTransport>;
}
export interface LanPeerOptions {
  signaling: PeerSignaling;
  peerId: string;
  sessionId?: string;
  initiator: boolean;
  offer?: Extract<ServerMessage, { type: 'signal.offer' }>;
  createPeerConnection?: (config: RTCConfiguration) => RTCPeerConnection;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const CONTROL = 'lantern.control.v1';
const DATA = 'lantern.data.v1';
const PROTOCOL = 'lantern-v1';
const ICE_QUEUE_LIMIT = 64;
const CONNECTION_CONFIG: RTCConfiguration = { iceServers: [], iceCandidatePoolSize: 0, iceTransportPolicy: 'all' };

export class LanPeerConnection {
  readonly transport: TransferTransport;
  private closed = false;
  private readonly cleanups: Array<() => void> = [];

  private constructor(private readonly pc: RTCPeerConnection, private readonly channels: { control: RTCDataChannel; data: RTCDataChannel }, private readonly unsubscribe: () => void) {
    this.transport = {
      control: channels.control as unknown as TransferChannel,
      data: channels.data as unknown as TransferChannel,
      getMaxMessageSize: () => pc.sctp?.maxMessageSize,
      close: () => this.close(),
    };
  }

  static async connect(options: LanPeerOptions): Promise<LanPeerConnection> {
    const timeoutMs = options.timeoutMs ?? 30_000;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError('Connection timeout must be positive');
    if (options.signal?.aborted) throw connectivityError('Connection aborted before setup');
    const sessionId = options.sessionId ?? options.offer?.sessionId;
    if (!sessionId) throw new TypeError('sessionId is required for a WebRTC signaling session');
    if (!options.initiator && !options.offer) throw new TypeError('Answering peers require the received offer');
    if (options.offer && (options.sessionId !== undefined && options.sessionId !== options.offer.sessionId || options.offer.from !== options.peerId)) throw new TypeError('Offer peer or session does not match connection options');
    const factory = options.createPeerConnection ?? ((config: RTCConfiguration) => new RTCPeerConnection(config));
    let pc: RTCPeerConnection;
    try { pc = factory({ ...CONNECTION_CONFIG, iceServers: [] }); }
    catch (error) { throw connectivityError('Could not create a WebRTC peer connection', error); }

    let unsubscribe = () => {};
    let established = false;
    let localSdpSent = false;
    let remoteDescriptionReady = false;
    let settled = false;
    let livePeer: LanPeerConnection | undefined;
    let disconnectGrace: ReturnType<typeof setTimeout> | undefined;
    const channels: { control?: RTCDataChannel; data?: RTCDataChannel } = {};
    const pendingIce: RTCIceCandidateInit[] = [];
    const queuedLocalIce: RTCIceCandidateInit[] = [];
    let resolveConnect!: (peer: LanPeerConnection) => void;
    let rejectConnect!: (error: Error) => void;
    const connectionPromise = new Promise<LanPeerConnection>((resolve, reject) => { resolveConnect = resolve; rejectConnect = reject; });
    const timer = setTimeout(() => fail('Timed out establishing the direct connection'), timeoutMs);
    const send = (message: ClientMessage) => { if (!settled) options.signaling.send(message); };
    const signalBase = { version: 1 as const, to: options.peerId, sessionId };
    const cleanups: Array<() => void> = [() => {
      if (disconnectGrace !== undefined) clearTimeout(disconnectGrace);
      disconnectGrace = undefined;
    }];
    const cleanupListeners = () => {
      clearTimeout(timer);
      if (disconnectGrace !== undefined) clearTimeout(disconnectGrace);
      for (const cleanup of cleanups.splice(0)) cleanup();
      unsubscribe();
    };
    const fail = (reason: string, cause?: unknown) => {
      if (settled) {
        if (established) livePeer?.close();
        return;
      }
      settled = true;
      cleanupListeners();
      for (const channel of Object.values(channels)) channel?.close();
      pc.close();
      rejectConnect(connectivityError(reason, cause));
    };
    const add = (target: EventTarget, type: string, listener: EventListener) => {
      const guarded: EventListener = (event) => {
        try { listener(event); }
        catch (error) { fail('A WebRTC event handler failed. Check that both devices can communicate directly on the LAN.', error); }
      };
      target.addEventListener(type, guarded);
      cleanups.push(() => target.removeEventListener(type, guarded));
    };
    const flushLocalIce = () => {
      if (!localSdpSent) return;
      for (const candidate of queuedLocalIce.splice(0)) {
        if (candidate.candidate) send({ ...signalBase, type: 'signal.ice', candidate: { candidate: candidate.candidate, sdpMid: candidate.sdpMid ?? null, sdpMLineIndex: candidate.sdpMLineIndex ?? null, ...(candidate.usernameFragment ? { usernameFragment: candidate.usernameFragment } : {}) } });
      }
    };
    const sendLocalDescription = (type: 'signal.offer' | 'signal.answer', sdp: string) => {
      send({ ...signalBase, type, sdp });
      localSdpSent = true;
      flushLocalIce();
    };
    const applyIce = async () => {
      if (!remoteDescriptionReady) return;
      for (const candidate of pendingIce.splice(0)) await pc.addIceCandidate(candidate);
    };
    const receiveSignal = (message: ServerMessage) => {
      if ('sessionId' in message && message.sessionId !== sessionId) return;
      if ('from' in message && message.from !== options.peerId) return;
      if (message.type === 'relay.open') { fail('The peer requested the local TCP transport'); return; }
      if (message.type === 'signal.ice') {
        if (message.candidate === null) return;
        if (!isAllowedHostCandidate(message.candidate.candidate)) return;
        const candidate: RTCIceCandidateInit = { candidate: message.candidate.candidate, sdpMid: message.candidate.sdpMid, sdpMLineIndex: message.candidate.sdpMLineIndex, ...(message.candidate.usernameFragment ? { usernameFragment: message.candidate.usernameFragment } : {}) };
        if (!remoteDescriptionReady) {
          if (pendingIce.length >= ICE_QUEUE_LIMIT) return fail('Too many ICE candidates arrived before the remote description');
          pendingIce.push(candidate);
        } else void pc.addIceCandidate(candidate).catch((error: unknown) => fail('Could not apply a validated LAN ICE candidate', error));
      } else if (message.type === 'signal.answer' && options.initiator) {
        try { validateRemoteSdp(message.sdp); }
        catch (error) { return fail('Received unsafe or malformed answer SDP', error); }
        void pc.setRemoteDescription({ type: 'answer', sdp: message.sdp }).then(() => { remoteDescriptionReady = true; return applyIce(); }).catch((error: unknown) => fail('Could not apply the remote answer', error));
      } else if (message.type === 'signal.offer' && !options.initiator) {
        // The supplied offer is authoritative; a second offer is rejected by the session state.
        fail('Unexpected duplicate remote offer');
      }
      // session.closed and device.left do not affect an established direct data channel.
    };

    const setup = async () => {
      unsubscribe = options.signaling.subscribe(receiveSignal);
      if (options.signal) {
        const onAbort = () => fail('Connection aborted');
        options.signal.addEventListener('abort', onAbort, { once: true });
        cleanups.push(() => options.signal?.removeEventListener('abort', onAbort));
      }
      const onIce = (event: Event) => {
        const candidate = (event as RTCPeerConnectionIceEvent).candidate;
        if (!candidate) {
          if (localSdpSent) send({ ...signalBase, type: 'signal.ice', candidate: null });
          return;
        }
        const json = candidate.toJSON();
        if (!isAllowedHostCandidate(json.candidate ?? '') || !json.candidate) return;
        if (!localSdpSent) {
          if (queuedLocalIce.length < ICE_QUEUE_LIMIT) queuedLocalIce.push({ ...json, candidate: json.candidate });
          return;
        }
        try {
          send({ ...signalBase, type: 'signal.ice', candidate: { candidate: json.candidate, sdpMid: json.sdpMid ?? null, sdpMLineIndex: json.sdpMLineIndex ?? null, ...(json.usernameFragment ? { usernameFragment: json.usernameFragment } : {}) } });
        } catch (error) { fail('Could not send validated LAN ICE signaling', error); }
      };
      add(pc, 'icecandidate', onIce);
      add(pc, 'icecandidateerror', (event) => {
        const error = event as RTCPeerConnectionIceErrorEvent;
        fail(`ICE candidate gathering failed${error.errorCode ? ` (${error.errorCode})` : ''}${error.errorText ? `: ${error.errorText}` : ''}`);
      });
      add(pc, 'iceconnectionstatechange', () => {
        if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'closed') fail(`ICE connection ${pc.iceConnectionState}`);
      });
      const onConnectionState = () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') fail(`WebRTC connection ${pc.connectionState}`);
        if (pc.connectionState === 'disconnected' && !established) fail('WebRTC disconnected before DataChannels opened');
        if (pc.connectionState === 'disconnected' && established && disconnectGrace === undefined) {
          disconnectGrace = setTimeout(() => {
            disconnectGrace = undefined;
            if (pc.connectionState !== 'connected') fail('ICE connection stayed disconnected. Check AP isolation, VPN routing, and firewall rules.');
          }, 5_000);
        }
        if (pc.connectionState === 'connected' && disconnectGrace !== undefined) {
          clearTimeout(disconnectGrace);
          disconnectGrace = undefined;
        }
        maybeEstablish();
      };
      const maybeEstablish = () => {
        if (settled || pc.connectionState !== 'connected' || channels.control?.readyState !== 'open' || channels.data?.readyState !== 'open') return;
        established = true;
        settled = true;
        clearTimeout(timer);
        const peer = new LanPeerConnection(pc, channels as { control: RTCDataChannel; data: RTCDataChannel }, unsubscribe);
        livePeer = peer;
        peer.cleanups.push(...cleanups.splice(0));
        try { options.signaling.send({ ...signalBase, type: 'session.close' }); }
        catch { /* A signaling disconnect does not invalidate an established direct channel. */ }
        resolveConnect(peer);
      };
      add(pc, 'connectionstatechange', onConnectionState);
      const acceptChannel = (channel: RTCDataChannel) => {
        const rejectChannel = (reason: string) => { channel.close(); fail(reason); };
        if (channel.label !== CONTROL && channel.label !== DATA) return rejectChannel(`Unexpected data channel label: ${channel.label}`);
        const key = channel.label === CONTROL ? 'control' : 'data';
        if (channels[key]) return rejectChannel(`Duplicate ${key} data channel`);
        if (channel.protocol !== PROTOCOL || channel.ordered !== true || channel.maxRetransmits != null || channel.maxPacketLifeTime != null) return rejectChannel(`Invalid reliability or protocol for ${key} data channel`);
        channel.binaryType = 'arraybuffer';
        channels[key] = channel;
        const onOpen = () => maybeEstablish();
        add(channel, 'open', onOpen);
        add(channel, 'close', () => fail(`${key} data channel closed`));
        add(channel, 'error', () => fail(`${key} data channel errored`));
        maybeEstablish();
      };
      add(pc, 'datachannel', ((event: Event) => acceptChannel((event as RTCDataChannelEvent).channel)) as EventListener);
      if (options.initiator) {
        const init: RTCDataChannelInit = { ordered: true, protocol: PROTOCOL };
        acceptChannel(pc.createDataChannel(CONTROL, init));
        acceptChannel(pc.createDataChannel(DATA, init));
        const offer = await pc.createOffer();
        if (settled) return;
        const localSdp = sanitizeLocalSdp(offer.sdp ?? '');
        await pc.setLocalDescription({ type: 'offer', sdp: localSdp });
        if (settled) return;
        sendLocalDescription('signal.offer', localSdp);
      } else {
        const remoteSdp = options.offer!.sdp;
        validateRemoteSdp(remoteSdp);
        await pc.setRemoteDescription({ type: 'offer', sdp: remoteSdp });
        if (settled) return;
        remoteDescriptionReady = true;
        await applyIce();
        if (settled) return;
        const answer = await pc.createAnswer();
        if (settled) return;
        const localSdp = sanitizeLocalSdp(answer.sdp ?? '');
        await pc.setLocalDescription({ type: 'answer', sdp: localSdp });
        if (settled) return;
        sendLocalDescription('signal.answer', localSdp);
      }
    };
    void setup().catch((error: unknown) => fail('Unable to establish the direct WebRTC connection', error));
    return await connectionPromise;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    this.unsubscribe();
    this.channels.control.close();
    this.channels.data.close();
    this.pc.close();
  }
}

export function isAllowedHostCandidate(candidate: string): boolean {
  if (candidate.length > 1_024 || /[\r\n\0]/u.test(candidate)) return false;
  const parts = candidate.trim().split(/ +/u);
  const [foundation, component, transport, priority, address, port, typ, kind] = parts;
  if (foundation === undefined || !/^candidate:[a-zA-Z0-9+/]{1,32}$/u.test(foundation)) return false;
  if (component !== '1' || !['udp', 'tcp'].includes(transport?.toLowerCase() ?? '')) return false;
  if (priority === undefined || !/^\d+$/u.test(priority) || Number(priority) > 4_294_967_295) return false;
  if (address === undefined || !(isLocalAddress(address) || address.length <= 253 && M_MDNS.test(address))) return false;
  if (port === undefined || !/^\d+$/u.test(port) || Number(port) < 1 || Number(port) > 65_535) return false;
  if (typ !== 'typ' || kind !== 'host' || (parts.length - 8) % 2 !== 0) return false;
  const seen = new Set<string>();
  for (let index = 8; index < parts.length; index += 2) {
    const key = parts[index];
    const value = parts[index + 1];
    if (key === undefined || value === undefined || seen.has(key)) return false;
    seen.add(key);
    if (key === 'tcptype') {
      if (!['active', 'passive', 'so'].includes(value)) return false;
    } else if (['generation', 'network-id', 'network-cost'].includes(key)) {
      if (!/^\d{1,10}$/u.test(value)) return false;
    } else if (key === 'ufrag') {
      if (!/^[a-zA-Z0-9+/]{4,256}$/u.test(value)) return false;
    } else return false;
  }
  return transport?.toLowerCase() !== 'tcp' || seen.has('tcptype');
}

const M_MDNS = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){1,4}local\.?$/iu;
const ALLOWED_SDP_ATTRIBUTES = [
  /^a=group:BUNDLE [a-zA-Z0-9_-]{1,32}$/u,
  /^a=extmap-allow-mixed$/u,
  /^a=msid-semantic: ?WMS(?: \*)? ?$/u,
  /^a=ice-options:trickle(?: renomination)?$/u,
  /^a=ice-ufrag:[a-zA-Z0-9+/]{4,256}$/u,
  /^a=ice-pwd:[a-zA-Z0-9+/]{22,256}$/u,
  /^a=fingerprint:sha-256 (?:[a-fA-F0-9]{2}:){31}[a-fA-F0-9]{2}$/u,
  /^a=setup:(?:actpass|active|passive)$/u,
  /^a=mid:[a-zA-Z0-9_-]{1,32}$/u,
  /^a=sctp-port:\d{1,5}$/u,
  /^a=max-message-size:\d{1,10}$/u,
  /^a=end-of-candidates$/u,
  /^a=sendrecv$/u,
];

export function sanitizeLocalSdp(sdp: string): string {
  const filtered = normalizeSdpLines(sdp).filter((line) => !line.startsWith('a=candidate:') || isAllowedHostCandidate(line.slice(2)));
  const sanitized = filtered.join('\r\n');
  validateSdpStructure(sanitized);
  return sanitized;
}

export function validateRemoteSdp(sdp: string): void {
  validateSdpStructure(sdp);
  for (const line of normalizeSdpLines(sdp)) {
    if (line.startsWith('a=candidate:') && !isAllowedHostCandidate(line.slice(2))) throw new Error('Remote SDP contains a forbidden non-LAN or non-host ICE candidate');
  }
}

function normalizeSdpLines(sdp: string): string[] {
  if (typeof sdp !== 'string') throw new TypeError('Malformed SDP');
  const lines = sdp.replace(/\r\n/gu, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

function validateSdpStructure(sdp: string): void {
  if (sdp.length > 12_000 || sdp.includes('\0')) throw new TypeError('Malformed SDP');
  const lines = normalizeSdpLines(sdp);
  if (lines.length > 128 || lines[0] !== 'v=0') throw new TypeError('Malformed SDP');
  let mediaCount = 0;
  let fingerprintCount = 0;
  let ufragCount = 0;
  let passwordCount = 0;
  let setupCount = 0;
  for (const line of lines) {
    if (line.length > 1_024 || line.length === 0) throw new TypeError('Malformed SDP line');
    if (line.startsWith('m=')) {
      if (!/^m=application \d{1,5} UDP\/DTLS\/SCTP webrtc-datachannel$/u.test(line)) throw new TypeError('SDP must contain a supported data-channel media section');
      mediaCount++;
    } else if (line.startsWith('a=candidate:')) {
      if (!isAllowedHostCandidate(line.slice(2))) throw new Error('SDP contains a forbidden non-LAN or non-host ICE candidate');
    } else if (line.startsWith('c=')) {
      const address = /^c=IN IP[46] (.+)$/u.exec(line)?.[1];
      if (address === undefined || !['0.0.0.0', '::'].includes(address) && !isLocalAddress(address)) throw new Error('SDP contains a non-local connection address');
    } else if (line.startsWith('o=')) {
      if (!/^o=[a-zA-Z0-9_.-]{1,128} \d{1,24} \d{1,24} IN IP[46] [a-fA-F0-9:.]{2,45}$/u.test(line)) throw new TypeError('Malformed SDP origin');
    } else if (!['v=0', 's=-', 't=0 0'].includes(line) && !/^b=(?:AS|TIAS):\d{1,10}$/u.test(line) && !ALLOWED_SDP_ATTRIBUTES.some((pattern) => pattern.test(line))) {
      throw new TypeError('SDP contains an unsupported attribute');
    }
    if (line.startsWith('a=fingerprint:')) fingerprintCount++;
    if (line.startsWith('a=ice-ufrag:')) ufragCount++;
    if (line.startsWith('a=ice-pwd:')) passwordCount++;
    if (line.startsWith('a=setup:')) setupCount++;
  }
  if (mediaCount !== 1 || fingerprintCount !== 1 || ufragCount !== 1 || passwordCount !== 1 || setupCount !== 1) throw new TypeError('SDP must contain one data media section and complete DTLS/ICE attributes');
}

function isLocalAddress(value: string): boolean {
  const address = value.replace(/^\[|\]$/gu, '').split('%')[0]!.toLowerCase();
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(address)) {
    const octets = address.split('.').map(Number);
    if (octets.some((part) => part > 255)) return false;
    const [first, second] = octets;
    return first === 10 || first === 172 && second! >= 16 && second! <= 31 || first === 192 && second === 168 || first === 169 && second === 254 || first === 127;
  }
  const mapped = address.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/u);
  if (mapped) return isLocalAddress(mapped[1]!);
  if (!address.includes(':') || !isValidIpv6(address)) return false;
  if (address === '::1') return true;
  return /^(fc|fd)[0-9a-f]{2}:/u.test(address) || /^fe[89ab][0-9a-f]:/u.test(address);
}

function isValidIpv6(address: string): boolean {
  if (address.includes(':::') || (address.match(/::/gu) ?? []).length > 1) return false;
  const compressed = address.includes('::');
  if (!compressed && (address.startsWith(':') || address.endsWith(':'))) return false;
  const groups = address.split(':').filter(Boolean);
  if (groups.some((group) => !/^[0-9a-f]{1,4}$/u.test(group))) return false;
  return compressed ? groups.length < 8 : groups.length === 8;
}

export class TransferConnectivityError extends Error {
  readonly code = 'CONNECTIVITY_FAILED' as const;

  constructor(message: string, cause?: unknown) {
    super(`${message} For direct LAN transfers, verify both devices can communicate on the same network and that AP isolation, VPN routing, or firewall rules are not blocking peer traffic.`, cause === undefined ? undefined : { cause });
    this.name = 'TransferConnectivityError';
  }
}

function connectivityError(message: string, cause?: unknown): TransferConnectivityError {
  return new TransferConnectivityError(message, cause);
}
