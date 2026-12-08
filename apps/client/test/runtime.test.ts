// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildManifest, createSourceTree, connectTransferPeer, type SourceTree } from '@lantern/transfer-core';
import type * as TransferCore from '@lantern/transfer-core';
import type { Device, ServerMessage } from '@lantern/client-sdk';
import { ClientRuntime, shouldAutoAcceptTrusted } from '../src/runtime';
import { ReceiverStorage } from '../src/storage';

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
  vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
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

describe('selective incoming acceptance', () => {
  const manifest = buildManifest([
    { kind: 'file', fileIndex: 0, path: 'first.txt', size: '10', mime: 'text/plain' },
    { kind: 'file', fileIndex: 1, path: 'second.txt', size: '20', mime: 'text/plain' },
    { kind: 'file', fileIndex: 2, path: 'third.txt', size: '30', mime: 'text/plain' },
  ]);
  it('prepares the selected indices before resolving consent and records selected totals', async () => {
    const { value } = online(); connectPeer.mockResolvedValue(connected());
    deliver(value, offer()); await vi.waitFor(() => expect(connectPeer).toHaveBeenCalledOnce());
    const incoming = { transferId: sessionId, manifest, peerIdentity: device.id, resume: false, signal: new AbortController().signal };
    const consent = connectPeer.mock.calls[0]?.[0].engine?.onIncoming?.(incoming);
    const prepare = vi.fn(async () => {});
    Object.assign(value, { storage: { prepare, cleanup: async () => {} } });
    await value.accept([2]);
    expect(prepare).toHaveBeenCalledExactlyOnceWith(incoming, false, [2]);
    expect(await consent).toEqual({ acceptedFileIndices: [2] });
    expect(value.getSnapshot().active).toMatchObject({ fileCount: 1, totalBytes: '30', primaryName: 'third.txt', acceptedFileIndices: [2] });
    expect(value.getSnapshot().incoming).toBeNull();
  });
  it('publishes original file metadata after the engine verifies a selected receive', async () => {
    const { value } = online(); const peer = connected();
    let listener: Parameters<typeof peer.engine.subscribe>[0] = () => {};
    vi.mocked(peer.engine.subscribe).mockImplementation((callback) => { listener = callback; return () => {}; });
    const file = new File(['abc'], 'third.txt', { type: 'text/plain' });
    const receivedFiles = [{ fileIndex: 2, path: 'third.txt', name: 'third.txt', size: 3, mime: 'text/plain', file }];
    vi.spyOn(ReceiverStorage.prototype, 'prepare').mockResolvedValue();
    vi.spyOn(ReceiverStorage.prototype, 'completedFiles').mockResolvedValue(receivedFiles);
    connectPeer.mockResolvedValue(peer); deliver(value, offer());
    await vi.waitFor(() => expect(value.getSnapshot().active?.transportKind).toBe('p2p'));
    const incoming = { transferId: sessionId, manifest, peerIdentity: device.id, resume: false, signal: new AbortController().signal };
    const consent = connectPeer.mock.calls[0]?.[0].engine?.onIncoming?.(incoming);
    await value.accept([2]); await consent;
    listener({ type: 'result', result: { transferId: sessionId, manifestHash: manifest.hash, receipts: [] } });
    await vi.waitFor(() => expect(value.getSnapshot().active?.receivedFiles).toEqual(receivedFiles));
    expect(value.getSnapshot().active).toMatchObject({ state: 'complete', verified: true, fileCount: 1 });
  });
  it('uses engine selection metadata for sender totals while retaining the wire index', async () => {
    const { value } = online(); connectPeer.mockResolvedValue(connected());
    deliver(value, offer()); await vi.waitFor(() => expect(connectPeer).toHaveBeenCalledOnce());
    Object.assign(value, { sourceTree: { manifest, close: async () => {} }, snapshot: { ...value.getSnapshot(), active: { ...value.getSnapshot().active, direction: 'send' } } });
    connectPeer.mock.calls[0]?.[0].engine?.onProgress?.({ transferId: sessionId, acceptedFileIndices: [1, 2], bytesTransferred: 10n, totalBytes: 50n, totalFiles: 2, currentFileIndex: 1, currentFileName: 'second.txt', state: 'transferring', completedPercent: 20, remainingPercent: 80, speedBytesPerSec: 100, etaSeconds: 0.4, verifiedFiles: 0 });
    expect(value.getSnapshot().active).toMatchObject({ acceptedFileIndices: [1, 2], fileCount: 2, totalBytes: '50', primaryName: 'second.txt', progress: { currentFileIndex: 1 } });
  });
  it('restores selected byte totals and original indices from a receive checkpoint', async () => {
    const value = runtime();
    Object.assign(value, { journal: { recover: async () => ({ transferId: sessionId, peerIdentity: device.id, manifest, acceptedFileIndices: [2], files: [{ fileIndex: 2, offset: 15n, status: 'partial' }] }) } });
    await (value as unknown as { restoreResume(): Promise<void> }).restoreResume();
    expect(value.getSnapshot().active).toMatchObject({ fileCount: 1, totalBytes: '30', acceptedFileIndices: [2], progress: { bytesTransferred: 15n, totalBytes: 30n, totalFiles: 1, completedPercent: 50, remainingPercent: 50 } });
  });
  it('refuses empty selection without preparing storage or resolving incoming consent', async () => {
    const { value } = online(); connectPeer.mockResolvedValue(connected());
    deliver(value, offer()); await vi.waitFor(() => expect(connectPeer).toHaveBeenCalledOnce());
    const incoming = { transferId: sessionId, manifest, peerIdentity: device.id, resume: false, signal: new AbortController().signal };
    const consent = connectPeer.mock.calls[0]?.[0].engine?.onIncoming?.(incoming);
    const prepare = vi.fn(async () => {});
    Object.assign(value, { storage: { prepare, cleanup: async () => {} } });
    await value.accept([]);
    expect(prepare).not.toHaveBeenCalled(); expect(value.getSnapshot().incoming).not.toBeNull();
    value.decline(); expect(await consent).toBe(false);
  });
});

describe('client transport preference and session ownership', () => {
  it('defaults TCP preference on and persists explicit true and false across runtimes', () => {
    const value = runtime();
    expect(value.getSnapshot().preferLocalTcp).toBe(true);
    value.setPreferLocalTcp(true);
    expect(localStorage.getItem('lantern.preferLocalTcp')).toBe('true');
    expect(runtime().getSnapshot().preferLocalTcp).toBe(true);
    value.setPreferLocalTcp(false);
    expect(runtime().getSnapshot().preferLocalTcp).toBe(false);
    localStorage.setItem('lantern.preferLocalTcp', 'invalid');
    expect(runtime().getSnapshot().preferLocalTcp).toBe(true);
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
    const { value } = online(); value.setPreferLocalTcp(false);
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

  it('remembers RTC failure even when the first relay attempt fails, then clears a stale banner on TCP success', async () => {
    const { value } = online();
    connectPeer.mockImplementationOnce(async (options) => { options.onTransportError?.('RTC timed out'); throw new Error('relay unavailable'); });
    deliver(value, offer());
    await vi.waitFor(() => expect(value.getSnapshot().active?.state).toBe('failed'));
    expect(value.getSnapshot().problem).toBe('connectionFailed');
    connectPeer.mockResolvedValue(connected('lan-tcp'));
    deliver(value, offer('32345678-1234-4123-8123-123456789012'));
    await vi.waitFor(() => expect(connectPeer).toHaveBeenCalledTimes(2));
    expect(connectPeer.mock.calls[1]?.[0].preferLocalTcp).toBe(true);
    await vi.waitFor(() => expect(value.getSnapshot().active?.transportKind).toBe('lan-tcp'));
    expect(value.getSnapshot().problem).toBeNull();
  });

  it.each(['relay.open', 'signal.offer'] as const)('connects real core after %s even when RTC construction fails before any local offer', async (type) => {
    vi.useFakeTimers();
    vi.stubGlobal('isSecureContext', true);
    const rtc = vi.fn(function () { throw new Error('ICE unavailable wss://host/ws?token=secret'); });
    vi.stubGlobal('RTCPeerConnection', rtc);
    const actual = await vi.importActual<typeof TransferCore>('@lantern/transfer-core');
    connectPeer.mockImplementation(actual.connectTransferPeer);
    const { value, signaling } = online(); value.setPreferLocalTcp(false);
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
    const tree = { sources: [], manifest: { entries: [], fileCount: 0, totalBytes: 0n }, close: vi.fn(async () => {}) } as unknown as SourceTree;
    await (value as unknown as { runSend(tree: SourceTree, peer: Device, signal: AbortSignal): Promise<unknown> }).runSend(tree, device, new AbortController().signal);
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
    const tree = { sources: [], manifest: { entries: [], fileCount: 0, totalBytes: 0n }, close: vi.fn(async () => {}) } as unknown as SourceTree;
    await (value as unknown as { runSend(tree: SourceTree, peer: Device, signal: AbortSignal): Promise<unknown> }).runSend(tree, device, new AbortController().signal);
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
    const tree = { sources: [], manifest: { entries: [], fileCount: 0, totalBytes: 0n }, close: vi.fn(async () => {}) } as unknown as SourceTree;
    const sending = (value as unknown as { runSend(tree: SourceTree, peer: Device, signal: AbortSignal): Promise<unknown> }).runSend(tree, device, new AbortController().signal);
    await vi.waitFor(() => expect(connectPeer).toHaveBeenCalledOnce());
    value.cancel(); await vi.waitFor(() => expect(value.getSnapshot().active?.resumable).toBe(false));
    deliver(value, relay('32345678-1234-4123-8123-123456789012'));
    await vi.waitFor(() => expect(value.getSnapshot().active?.transportKind).toBe('lan-tcp'));
    abandoned.reject(new Error('abandoned send')); await sending;
    expect(next.close).not.toHaveBeenCalled();
    expect(value.getSnapshot().active?.transportKind).toBe('lan-tcp');
  });
});

describe('LAN TCP resume deadlines', () => {
  function interrupted(direction: 'send' | 'receive') {
    const { value } = online();
    const tree = { sources: [], manifest: { entries: [], fileCount: 1, totalBytes: 1000n }, close: vi.fn(async () => {}) } as unknown as SourceTree;
    Object.assign(value, {
      sourceTree: direction === 'send' ? tree : undefined,
      localTcpPeers: new Set([device.id]),
      snapshot: { ...value.getSnapshot(), active: { id: sessionId, peer: device, direction, state: 'interrupted', resumable: true, reconnecting: false,
        fileCount: 1, folderCount: 0, primaryName: 'app.apk', totalBytes: '1000', verified: false,
        progress: { completedPercent: 37, bytesTransferred: 370n, totalBytes: 1000n, state: 'interrupted' } } },
    });
    return value;
  }

  it.each(['send', 'receive'] as const)('re-enables manual %s resume when an established TCP retry never makes progress', async (direction) => {
    vi.useFakeTimers();
    const value = interrupted(direction);
    const stalled = connected('lan-tcp');
    vi.mocked(stalled.engine.sendTree).mockReturnValue(new Promise(() => {}));
    connectPeer.mockResolvedValue(stalled);
    void value.resume();
    await vi.advanceTimersByTimeAsync(1);
    expect(value.getSnapshot().active?.reconnecting).toBe(true);
    expect(connectPeer.mock.calls[0]?.[0].preferLocalTcp).toBe(true);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(value.getSnapshot().active).toMatchObject({ state: 'interrupted', resumable: true, reconnecting: false, progress: { completedPercent: 37 } });
    expect(stalled.close).toHaveBeenCalled();
    void value.resume();
    await vi.advanceTimersByTimeAsync(1);
    expect(connectPeer).toHaveBeenCalledTimes(2);
  });

  it('expires a hanging negotiation and ignores its late failure after a fresh manual retry', async () => {
    vi.useFakeTimers();
    const value = interrupted('send');
    const abandoned = deferred<Awaited<ReturnType<typeof connectTransferPeer>>>();
    const next = deferred<Awaited<ReturnType<typeof connectTransferPeer>>>();
    connectPeer.mockReturnValueOnce(abandoned.promise).mockReturnValueOnce(next.promise);
    void value.resume(); await vi.advanceTimersByTimeAsync(25_000);
    expect(value.getSnapshot().active?.reconnecting).toBe(false);
    void value.resume(); await vi.advanceTimersByTimeAsync(1);
    abandoned.reject(new Error('expired negotiation'));
    await vi.advanceTimersByTimeAsync(1);
    expect(value.getSnapshot().active).toMatchObject({ state: 'connecting', reconnecting: true });
    expect(connectPeer).toHaveBeenCalledTimes(2);
  });

  it('invalidates a pending reconnect when its journal expires', async () => {
    vi.useFakeTimers();
    const value = interrupted('send');
    const pending = deferred<Awaited<ReturnType<typeof connectTransferPeer>>>();
    connectPeer.mockReturnValue(pending.promise);
    void value.resume(); await vi.advanceTimersByTimeAsync(1);
    await (value as unknown as { expireResume(): Promise<void> }).expireResume();
    pending.reject(new Error('late connection failure'));
    await vi.advanceTimersByTimeAsync(1);
    expect(value.getSnapshot().active).toMatchObject({ state: 'cancelled', resumable: false, reconnecting: false });
  });

  it('preserves the transfer ID and receiver offset across a new relay session', async () => {
    const value = interrupted('receive');
    connectPeer.mockResolvedValue(connected('lan-tcp'));
    deliver(value, relay('32345678-1234-4123-8123-123456789012'));
    await vi.waitFor(() => expect(connectPeer).toHaveBeenCalledOnce());
    expect(value.getSnapshot().active).toMatchObject({ id: sessionId, resumable: true, reconnecting: true, progress: { completedPercent: 37, bytesTransferred: 370n } });
  });
});

describe('client runtime pairing and trusted auto-accept', () => {
  it('persists sent text snippets after the sender completes', async () => {
    const { value } = online(); connectPeer.mockResolvedValue(connected());
    await value.sendText('sent snippet', device);
    await vi.waitFor(() => expect(value.getSnapshot().history[0]?.status).toBe('complete'));
    expect(runtime().getSnapshot().history[0]).toMatchObject({ direction: 'send', kind: 'text', text: 'sent snippet', verified: true });
  });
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

  it('auto-accepts only saved stable LAN identities when enabled', () => {
    const saved = [{ deviceId: device.id, name: device.name, type: device.type, os: device.os }];
    expect(shouldAutoAcceptTrusted(true, device.id, saved, 'lan', 'lan')).toBe(true);
    expect(shouldAutoAcceptTrusted(false, device.id, saved, 'lan', 'lan')).toBe(false);
    expect(shouldAutoAcceptTrusted(undefined, device.id, saved, 'lan', 'lan')).toBe(false);
    expect(shouldAutoAcceptTrusted(true, device.id, [], 'lan', 'lan')).toBe(false);
    expect(shouldAutoAcceptTrusted(true, device.id, saved, 'cloud', 'lan')).toBe(false);
  });
});


it('retains failed send sources and retries to the same peer without repicking, then closes the source exactly once', async () => {
  const { value } = online(); const close = vi.fn(async () => {});
  const source = { id: 'retry-source', size: 5n, read: vi.fn(async () => new TextEncoder().encode('hello')), close };
  const tree = createSourceTree([{ kind: 'file', path: 'hello.txt', source }]);
  connectPeer.mockRejectedValueOnce(new Error('hard connection failure')).mockResolvedValueOnce(connected());
  await value.send(tree, device);
  await vi.waitFor(() => expect(value.getSnapshot().active).toMatchObject({ state: 'failed', retryable: true }));
  expect(close).not.toHaveBeenCalled(); const failedId = value.getSnapshot().active?.id;
  expect(failedId).toBeTruthy(); await value.retry(failedId ?? '');
  await vi.waitFor(() => expect(value.getSnapshot().active).toMatchObject({ state: 'complete', verified: true }));
  expect(connectPeer).toHaveBeenCalledTimes(2); expect(connectPeer.mock.calls[1]?.[0].peerId).toBe(device.id);
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
});
it('releases retained retry sources when the runtime stops', async () => {
  const { value } = online(); const close = vi.fn(async () => {});
  const tree = createSourceTree([{ kind: 'file', path: 'empty.txt', source: { id: 'retry-empty', size: 0n, read: async () => new Uint8Array(), close } }]);
  connectPeer.mockRejectedValue(new Error('offline')); await value.send(tree, device);
  await vi.waitFor(() => expect(value.getSnapshot().active?.retryable).toBe(true)); expect(close).not.toHaveBeenCalled();
  value.stop(); await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
});
