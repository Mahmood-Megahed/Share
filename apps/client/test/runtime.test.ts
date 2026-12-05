// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectTransferPeer, type SourceTree } from '@lantern/transfer-core';
import type * as TransferCore from '@lantern/transfer-core';
import type { Device, ServerMessage } from '@lantern/client-sdk';
import { ClientRuntime, shouldAutoAcceptTrusted } from '../src/runtime';

vi.mock('@lantern/transfer-core', async (original) => ({
  ...await original<typeof TransferCore>(),
  connectTransferPeer: vi.fn(),
}));
const connectPeer = vi.mocked(connectTransferPeer);
beforeEach(() => { localStorage.clear(); connectPeer.mockReset(); vi.stubGlobal('isSecureContext', true); vi.stubGlobal('RTCPeerConnection', class {}); });

const runtimes: ClientRuntime[] = [];
function runtime(): ClientRuntime {
  const value = new ClientRuntime();
  runtimes.push(value);
  return value;
}
afterEach(() => {
  for (const value of runtimes.splice(0)) value.stop();
  vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals();
});

function message(value: ClientRuntime, code: string): void {
  (value as unknown as { message(message: unknown): void }).message({ version: 1, type: 'error', code, message: 'Pairing failed' });
}

const device: Device = { id: '12345678-1234-4123-8123-123456789012', name: 'Phone', type: 'phone', os: 'Android' };
const sessionId = '22345678-1234-4123-8123-123456789012';
function deliver(value: ClientRuntime, incoming: ServerMessage): void {
  (value as unknown as { message(message: ServerMessage): void }).message(incoming);
}
function deferred<T>() {
  let resolve!: (value: T) => void; let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function connected(transportKind: 'p2p' | 'lan-tcp' = 'p2p') {
  return { transportKind, engine: { subscribe: vi.fn(), cancel: vi.fn(async () => {}), interrupt: vi.fn(async () => {}), sendTree: vi.fn(async () => {}) }, close: vi.fn(async () => {}) } as unknown as Awaited<ReturnType<typeof connectTransferPeer>>;
}
function online(value = runtime()) {
  const signaling = { lanRelayAvailable: true, closeSession: vi.fn(), stop: vi.fn() };
  Object.assign(value, { client: signaling, snapshot: { ...value.getSnapshot(), status: 'online', devices: [device] } });
  return { value, signaling };
}
const relay = (id = sessionId): ServerMessage => ({ version: 1, type: 'relay.open', from: device.id, sessionId: id });
const offer = (id = sessionId): ServerMessage => ({ version: 1, type: 'signal.offer', from: device.id, sessionId: id, sdp: 'test offer' });

describe('client transport preference and session ownership', () => {
  it('defaults TCP preference off and persists explicit true and false across runtimes', () => {
    const value = runtime();
    expect(value.getSnapshot().preferLocalTcp).toBe(false);
    value.setPreferLocalTcp(true);
    expect(localStorage.getItem('lantern.preferLocalTcp')).toBe('true');
    expect(runtime().getSnapshot().preferLocalTcp).toBe(true);
    value.setPreferLocalTcp(false);
    expect(runtime().getSnapshot().preferLocalTcp).toBe(false);
    localStorage.setItem('lantern.preferLocalTcp', 'invalid');
    expect(runtime().getSnapshot().preferLocalTcp).toBe(false);
  });

  it('answers relay.open with TCP, without inventing a WebRTC offer or duplicating negotiation', async () => {
    const { value, signaling } = online();
    const pending = deferred<Awaited<ReturnType<typeof connectTransferPeer>>>();
    connectPeer.mockReturnValue(pending.promise);
    deliver(value, relay()); deliver(value, relay()); deliver(value, offer());
    await vi.waitFor(() => expect(connectPeer).toHaveBeenCalledOnce());
    expect(connectPeer.mock.calls[0]?.[0]).toMatchObject({ initiator: false, sessionId, preferLocalTcp: true });
    expect(connectPeer.mock.calls[0]?.[0]).not.toHaveProperty('offer');
    expect(signaling.closeSession).not.toHaveBeenCalled();
    pending.resolve(connected('lan-tcp'));
    await vi.waitFor(() => expect(value.getSnapshot().active?.transportKind).toBe('lan-tcp'));
    deliver(value, relay()); expect(signaling.closeSession).not.toHaveBeenCalled();
  });

  it('lets the existing RTC attempt handle relay fallback without closing its signaling session', async () => {
    const { value, signaling } = online();
    const pending = deferred<Awaited<ReturnType<typeof connectTransferPeer>>>();
    connectPeer.mockReturnValue(pending.promise);
    deliver(value, offer());
    await vi.waitFor(() => expect(connectPeer).toHaveBeenCalledOnce());
    deliver(value, relay()); deliver(value, offer());
    expect(signaling.closeSession).not.toHaveBeenCalled();
    expect(connectPeer).toHaveBeenCalledOnce();
    deliver(value, relay('32345678-1234-4123-8123-123456789012'));
    expect(signaling.closeSession).toHaveBeenCalledExactlyOnceWith(device.id, '32345678-1234-4123-8123-123456789012');
    pending.resolve(connected('lan-tcp'));
    await vi.waitFor(() => expect(value.getSnapshot().active?.transportKind).toBe('lan-tcp'));
  });

  it('keeps the sanitized RTC reason and remembers successful TCP fallback for this signaling session only', async () => {
    const { value } = online();
    connectPeer.mockImplementation(async (options) => { options.onTransportError?.('ICE failed at [endpoint] [redacted]'); return connected('lan-tcp'); });
    deliver(value, offer());
    await vi.waitFor(() => expect(value.getSnapshot().active?.transportKind).toBe('lan-tcp'));
    expect(value.getSnapshot().lastTransportError).toBe('ICE failed at [endpoint] [redacted]');
    expect(value.getSnapshot().preferLocalTcp).toBe(false);
    value.cancel(); await vi.waitFor(() => expect(value.getSnapshot().active?.resumable).toBe(false));
    deliver(value, offer('32345678-1234-4123-8123-123456789012'));
    await vi.waitFor(() => expect(connectPeer).toHaveBeenCalledTimes(2));
    expect(connectPeer.mock.calls[1]?.[0].preferLocalTcp).toBe(true);
    value.stop(); online(value);
    deliver(value, offer('42345678-1234-4123-8123-123456789012'));
    await vi.waitFor(() => expect(connectPeer).toHaveBeenCalledTimes(3));
    expect(connectPeer.mock.calls[2]?.[0].preferLocalTcp).toBe(false);
  });

  it.each(['relay.open', 'signal.offer'] as const)('connects real core after %s even when RTC construction fails before any local offer', async (type) => {
    vi.useFakeTimers();
    vi.stubGlobal('isSecureContext', true);
    const rtc = vi.fn(function () { throw new Error('ICE unavailable wss://host/ws?token=secret'); });
    vi.stubGlobal('RTCPeerConnection', rtc);
    const actual = await vi.importActual<typeof TransferCore>('@lantern/transfer-core');
    connectPeer.mockImplementation(actual.connectTransferPeer);
    const { value, signaling } = online();
    const channel = () => Object.assign(new EventTarget(), { readyState: 'open', bufferedAmount: 0, bufferedAmountLowThreshold: 0, send: () => {}, close: () => {} });
    const close = vi.fn();
    const openRelay = vi.fn(async () => ({ control: channel(), data: channel(), close, getMaxMessageSize: () => 65536 }));
    Object.assign(signaling, { openRelay });
    deliver(value, type === 'relay.open' ? relay() : offer());
    await vi.waitFor(() => expect(value.getSnapshot().active?.transportKind).toBe('lan-tcp'));
    expect(rtc).toHaveBeenCalledTimes(type === 'relay.open' ? 0 : 1);
    expect(openRelay).toHaveBeenCalledExactlyOnceWith(device.id, sessionId, expect.any(AbortSignal));
    expect(value.getSnapshot().lastTransportError ?? '').not.toContain('token=secret');
    expect(value.getSnapshot().lastTransportError ?? '').not.toContain('wss://host');
    expect(signaling.closeSession).not.toHaveBeenCalled();
    value.stop(); await vi.runAllTimersAsync();
  });

  it('passes a persisted TCP preference to outgoing transfers', async () => {
    const { value } = online(); value.setPreferLocalTcp(true);
    connectPeer.mockResolvedValue(connected('lan-tcp'));
    const tree = { manifest: { entries: [], fileCount: 0, totalBytes: 0n }, close: vi.fn(async () => {}) } as unknown as SourceTree;
    await (value as unknown as { runSend(tree: SourceTree, peer: Device): Promise<void> }).runSend(tree, device);
    expect(connectPeer.mock.calls[0]?.[0]).toMatchObject({ initiator: true, preferLocalTcp: true });
  });

  it('closes the sender transport after a verified result clears its source ownership', async () => {
    const { value } = online(); const peer = connected('lan-tcp');
    let listener: Parameters<typeof peer.engine.subscribe>[0] = () => {};
    vi.mocked(peer.engine.subscribe).mockImplementation((callback) => { listener = callback; return () => {}; });
    vi.mocked(peer.engine.sendTree).mockImplementation(async (_tree, options) => {
      const result = { transferId: options?.transferId ?? '', manifestHash: 'hash', receipts: [] };
      listener({ type: 'result', result }); return result;
    });
    connectPeer.mockResolvedValue(peer);
    const tree = { manifest: { entries: [], fileCount: 0, totalBytes: 0n }, close: vi.fn(async () => {}) } as unknown as SourceTree;
    await (value as unknown as { runSend(tree: SourceTree, peer: Device): Promise<void> }).runSend(tree, device);
    expect(value.getSnapshot().active).toMatchObject({ state: 'complete', verified: true });
    expect(peer.close).toHaveBeenCalledOnce();
  });

  it('ignores late errors and transport diagnostics from a cancelled receive attempt', async () => {
    const { value } = online();
    const abandoned = deferred<Awaited<ReturnType<typeof connectTransferPeer>>>();
    connectPeer.mockReturnValueOnce(abandoned.promise).mockResolvedValue(connected('lan-tcp'));
    deliver(value, offer());
    await vi.waitFor(() => expect(connectPeer).toHaveBeenCalledOnce());
    value.cancel(); await vi.waitFor(() => expect(value.getSnapshot().active?.resumable).toBe(false));
    deliver(value, relay('32345678-1234-4123-8123-123456789012'));
    await vi.waitFor(() => expect(value.getSnapshot().active?.transportKind).toBe('lan-tcp'));
    connectPeer.mock.calls[0]?.[0].onTransportError?.('Stale failure');
    abandoned.reject(new Error('old RTC attempt failed'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(value.getSnapshot().active).toMatchObject({ id: '32345678-1234-4123-8123-123456789012', state: 'connecting', transportKind: 'lan-tcp' });
    expect(value.getSnapshot().lastTransportError).not.toBe('Stale failure');
    expect(value.getSnapshot().problem).toBeNull();
  });

  it('does not release a newer relay when an abandoned sender finishes', async () => {
    const { value } = online();
    const abandoned = deferred<Awaited<ReturnType<typeof connectTransferPeer>>>();
    const next = connected('lan-tcp');
    connectPeer.mockReturnValueOnce(abandoned.promise).mockResolvedValue(next);
    const tree = { manifest: { entries: [], fileCount: 0, totalBytes: 0n }, close: vi.fn(async () => {}) } as unknown as SourceTree;
    const sending = (value as unknown as { runSend(tree: SourceTree, peer: Device): Promise<void> }).runSend(tree, device);
    await vi.waitFor(() => expect(connectPeer).toHaveBeenCalledOnce());
    value.cancel(); await vi.waitFor(() => expect(value.getSnapshot().active?.resumable).toBe(false));
    deliver(value, relay('32345678-1234-4123-8123-123456789012'));
    await vi.waitFor(() => expect(value.getSnapshot().active?.transportKind).toBe('lan-tcp'));
    abandoned.reject(new Error('abandoned send')); await sending;
    expect(next.close).not.toHaveBeenCalled();
    expect(value.getSnapshot().active?.transportKind).toBe('lan-tcp');
  });
});

describe('client runtime pairing and trusted auto-accept', () => {
  it('clears pairing waiting state immediately on server error', () => {
    const value = runtime();
    value.joinPairCode('0427');
    expect(value.getSnapshot().pairPending).not.toBeNull();
    message(value, 'PAIR_REJECTED');
    expect(value.getSnapshot().pairPending).toBeNull();
    expect(value.getSnapshot().pairMessage).toBe('pairRejected');
  });

  it('clears pairing waiting state after the 15 second safety timeout', () => {
    vi.useFakeTimers();
    const value = runtime();
    value.joinPairCode('0427');
    vi.advanceTimersByTime(15_000);
    expect(value.getSnapshot().pairPending).toBeNull();
    expect(value.getSnapshot().pairMessage).toBe('pairUnavailable');
  });

  it('auto-accepts only when enabled and the peer is verified trusted', () => {
    expect(shouldAutoAcceptTrusted(true, true)).toBe(true);
    expect(shouldAutoAcceptTrusted(false, true)).toBe(false);
    expect(shouldAutoAcceptTrusted(undefined, true)).toBe(false);
    expect(shouldAutoAcceptTrusted(true, false)).toBe(false);
  });
});
