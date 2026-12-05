import { describe, expect, it, vi } from 'vitest';
import { isAllowedHostCandidate, sanitizeLocalSdp, validateRemoteSdp, LanPeerConnection, TransferConnectivityError, type PeerSignaling } from '../src/rtc.js';
import type { ClientMessage, ServerMessage } from '@lantern/protocol';

class FakeDataChannel extends EventTarget {
  readyState = 'connecting';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  binaryType: BinaryType = 'blob';
  get protocol() { return this.options.protocol ?? ''; }
  get ordered() { return this.options.ordered ?? true; }
  maxRetransmits: number | null = null;
  maxPacketLifeTime: number | null = null;
  constructor(readonly label: string, readonly options: RTCDataChannelInit) { super(); }
  send() {}
  close() { this.readyState = 'closed'; this.dispatchEvent(new Event('close')); }
  open() { this.readyState = 'open'; this.dispatchEvent(new Event('open')); }
}

class FakePeerConnection extends EventTarget {
  static lastConfig?: RTCConfiguration;
  sctp = { maxMessageSize: 65_536 };
  connectionState: RTCPeerConnectionState = 'new';
  iceConnectionState: RTCIceConnectionState = 'new';
  signalingState: RTCSignalingState = 'stable';
  localDescription: RTCSessionDescription | null = null;
  remoteDescription: RTCSessionDescription | null = null;
  channels: FakeDataChannel[] = [];
  constructor(config: RTCConfiguration) { super(); FakePeerConnection.lastConfig = config; created.push(this); }
  dispatchChannel(label: string) {
    const channel = new FakeDataChannel(label, { ordered: true, protocol: 'lantern-v1' });
    const event = Object.assign(new Event('datachannel'), { channel: channel as unknown as RTCDataChannel });
    this.dispatchEvent(event);
    this.channels.push(channel);
    return channel;
  }
  createDataChannel(label: string, options: RTCDataChannelInit) { const channel = new FakeDataChannel(label, options); this.channels.push(channel); return channel as unknown as RTCDataChannel; }
  async createOffer() { return { type: 'offer', sdp: validSdp() } as RTCSessionDescriptionInit; }
  async createAnswer() { return { type: 'answer', sdp: validSdp() } as RTCSessionDescriptionInit; }
  async setLocalDescription(description?: RTCSessionDescriptionInit) { this.localDescription = description as RTCSessionDescription; }
  async setRemoteDescription(description: RTCSessionDescriptionInit) { this.remoteDescription = description as RTCSessionDescription; }
  async addIceCandidate(candidate?: RTCIceCandidateInit | null) { this.applied.push(candidate ?? null); }
  applied: Array<RTCIceCandidateInit | null> = [];
  close() { this.connectionState = 'closed'; }
  getStats() { return Promise.resolve(new Map()); }
}

function signaling() {
  let receive: ((message: ServerMessage) => void) | undefined;
  const send = vi.fn<(message: ClientMessage) => void>();
  const api: PeerSignaling = { send, subscribe(listener) { receive = listener; return () => { receive = undefined; }; } };
  return { api, send, deliver(message: ServerMessage) { receive?.(message); } };
}
const signalId = '00112233-4455-4677-8899-aabbccddeeff';
const base = { version: 1 as const, from: signalId, sessionId: signalId };
function validSdp(extraLines: string[] = []): string {
  const fingerprint = Array.from({ length: 32 }, (_, index) => index.toString(16).padStart(2, '0')).join(':');
  return [
    'v=0', 'o=- 1 1 IN IP4 192.168.1.5', 's=-', 't=0 0', 'a=group:BUNDLE 0',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0', 'a=ice-ufrag:abcd',
    'a=ice-pwd:abcdefghijklmnopqrstuv', `a=fingerprint:sha-256 ${fingerprint}`, 'a=setup:actpass',
    'a=mid:0', 'a=sctp-port:5000', ...extraLines,
  ].join('\r\n') + '\r\n';
}

describe('LAN-only WebRTC peer', () => {
  it('allows private host candidates only and removes unsafe candidates from SDP', () => {
    expect(isAllowedHostCandidate('candidate:1 1 udp 1 192.168.1.5 5000 typ host')).toBe(true);
    expect(isAllowedHostCandidate('candidate:1 1 udp 1 8.8.8.8 5000 typ host')).toBe(false);
    expect(isAllowedHostCandidate('candidate:1 1 udp 1 192.168.1.5 5000 typ srflx')).toBe(false);
    expect(isAllowedHostCandidate('candidate:bad! 1 udp 1 192.168.1.5 5000 typ host')).toBe(false);
    expect(isAllowedHostCandidate('candidate:1 1 udp 1 192.168.1.5 70000 typ host')).toBe(false);
    expect(isAllowedHostCandidate('candidate:1 1 udp 1 2001:db8::1 5000 typ host')).toBe(false);
    const sdp = validSdp([
      'a=candidate:1 1 udp 1 192.168.1.5 5000 typ host',
      'a=candidate:2 1 udp 1 8.8.8.8 5000 typ host',
      'a=end-of-candidates',
    ]);
    const clean = sanitizeLocalSdp(sdp);
    expect(clean).toContain('192.168.1.5');
    expect(clean).not.toContain('8.8.8.8');
    expect(() => validateRemoteSdp(sdp)).toThrow();
    expect(() => sanitizeLocalSdp('v=0\r\na=candidate:1 1 udp 1 192.168.1.5 5000 typ host\r\n')).toThrow();
  });

  it('uses fixed no-STUN configuration and creates reliable ordered protocol channels', async () => {
    const sig = signaling();
    const connecting = LanPeerConnection.connect({ signaling: sig.api, peerId: signalId, sessionId: signalId, initiator: true, createPeerConnection: (config) => new FakePeerConnection(config) as unknown as RTCPeerConnection, timeoutMs: 500 });
    await Promise.resolve();
    const pc = lastPc();
    expect(FakePeerConnection.lastConfig).toMatchObject({ iceServers: [], iceCandidatePoolSize: 0, iceTransportPolicy: 'all' });
    expect(pc.channels.map(({ label, options }) => [label, options.ordered, options.protocol])).toEqual([
      ['lantern.control.v1', true, 'lantern-v1'], ['lantern.data.v1', true, 'lantern-v1'],
    ]);
    pc.dispatchEvent(Object.assign(new Event('icecandidate'), { candidate: { toJSON: () => ({ candidate: 'candidate:3 1 udp 1 192.168.1.5 6000 typ srflx', sdpMid: '0', sdpMLineIndex: 0 }) } }));
    expect(sig.send.mock.calls.flat().some((message) => message.type === 'signal.ice')).toBe(false);
    pc.connectionState = 'connected';
    pc.dispatchEvent(new Event('connectionstatechange'));
    pc.channels.forEach((channel) => channel.open());
    const peer = await connecting;
    expect(peer.transport.getMaxMessageSize()).toBe(65_536);
    pc.sctp.maxMessageSize = 16_384;
    expect(peer.transport.getMaxMessageSize()).toBe(16_384);
    peer.close();
    expect(sig.send).toHaveBeenCalledWith({ version: 1, type: 'session.close', to: signalId, sessionId: signalId });
  });

  it('never applies or forwards forbidden trickled ICE candidates', async () => {
    const sig = signaling();
    const offer = { ...base, type: 'signal.offer' as const, sdp: validSdp() };
    const connecting = LanPeerConnection.connect({ signaling: sig.api, peerId: signalId, sessionId: signalId, initiator: false, offer, createPeerConnection: (config) => new FakePeerConnection(config) as unknown as RTCPeerConnection, timeoutMs: 500 });
    await Promise.resolve();
    const pc = lastPc();
    sig.deliver({ ...base, type: 'signal.ice', candidate: { candidate: 'candidate:1 1 udp 1 8.8.8.8 5000 typ srflx', sdpMid: '0', sdpMLineIndex: 0 } });
    await Promise.resolve();
    expect(pc.applied).toEqual([]);
    expect(sig.send.mock.calls.flat().some((message) => message.type === 'signal.ice')).toBe(false);
    pc.connectionState = 'connected';
    pc.dispatchEvent(new Event('connectionstatechange'));
    pc.dispatchChannel('lantern.control.v1').open();
    pc.dispatchChannel('lantern.data.v1').open();
    await connecting;
  });
  it.each(['closed', 'disconnected', 'failed'] as const)('rejects pre-open %s states immediately', async (state) => {
    const sig = signaling();
    const connecting = LanPeerConnection.connect({ signaling: sig.api, peerId: signalId, sessionId: signalId, initiator: true, createPeerConnection: (config) => new FakePeerConnection(config) as unknown as RTCPeerConnection });
    const rejection = expect(connecting).rejects.toBeInstanceOf(TransferConnectivityError);
    const pc = lastPc();
    pc.connectionState = state;
    pc.dispatchEvent(new Event('connectionstatechange'));
    await rejection;
  });

  it('times out a hung SDP operation and suppresses its late offer', async () => {
    vi.useFakeTimers();
    try {
      const sig = signaling();
      let resolveOffer: ((offer: RTCSessionDescriptionInit) => void) | undefined;
      const connecting = LanPeerConnection.connect({ signaling: sig.api, peerId: signalId, sessionId: signalId, initiator: true, timeoutMs: 4000, createPeerConnection: (config) => {
        const pc = new FakePeerConnection(config);
        pc.createOffer = () => new Promise((resolve) => { resolveOffer = resolve; });
        return pc as unknown as RTCPeerConnection;
      } });
      const rejection = expect(connecting).rejects.toThrow('Timed out');
      await vi.advanceTimersByTimeAsync(4000);
      await rejection;
      resolveOffer?.({ type: 'offer', sdp: validSdp() });
      await Promise.resolve();
      expect(sig.send).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it.each(['icecandidateerror', 'iceconnectionstatechange', 'channel-close', 'channel-error'] as const)('rejects %s before opening channels', async (event) => {
    const sig = signaling();
    const connecting = LanPeerConnection.connect({ signaling: sig.api, peerId: signalId, sessionId: signalId, initiator: true, createPeerConnection: (config) => new FakePeerConnection(config) as unknown as RTCPeerConnection });
    const rejection = expect(connecting).rejects.toBeInstanceOf(TransferConnectivityError);
    const pc = lastPc();
    if (event === 'channel-close') pc.channels[0]?.close();
    else if (event === 'channel-error') pc.channels[0]?.dispatchEvent(new Event('error'));
    else { pc.iceConnectionState = 'failed'; pc.dispatchEvent(new Event(event)); }
    await rejection;
  });

  it('surfaces a typed actionable error when host-only ICE cannot connect', async () => {
    const sig = signaling();
    const offer = { ...base, type: 'signal.offer' as const, sdp: validSdp() };
    const connecting = LanPeerConnection.connect({ signaling: sig.api, peerId: signalId, sessionId: signalId, initiator: false, offer, createPeerConnection: (config) => new FakePeerConnection(config) as unknown as RTCPeerConnection, timeoutMs: 500 });
    await Promise.resolve();
    await Promise.resolve();
    const pc = lastPc();
    pc.connectionState = 'failed';
    pc.dispatchEvent(new Event('connectionstatechange'));
    const error = await connecting.catch((value: unknown) => value);
    expect(error).toBeInstanceOf(TransferConnectivityError);
    expect(error).toMatchObject({ name: 'TransferConnectivityError', code: 'CONNECTIVITY_FAILED' });
    expect((error as Error).message).toMatch(/AP isolation/u);
  });
});

function lastPc(): FakePeerConnection {
  // The factory stores the connection indirectly through the channel registry used by the focused tests.
  return created[created.length - 1]!;
}
const created: FakePeerConnection[] = [];
