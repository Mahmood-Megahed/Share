// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildManifest, connectTransferPeer, createTextTree, type IncomingTransfer } from '@lantern/transfer-core';
import type * as TransferCore from '@lantern/transfer-core';
import type { Device, ServerMessage } from '@lantern/client-sdk';
import { App } from '../src/App';
import { ClientRuntime, type ClientSnapshot, type TransferView } from '../src/runtime';
import { ReceiverStorage } from '../src/storage';

vi.mock('@lantern/transfer-core', async (original) => ({ ...await original<typeof TransferCore>(), connectTransferPeer: vi.fn() }));
const peer: Device = { id: '12345678-1234-4123-8123-123456789012', name: 'My phone', type: 'phone', os: 'Android' };
const transferId = '22345678-1234-4123-8123-123456789012';
const runtimes: ClientRuntime[] = [];
function runtime() { const value = new ClientRuntime(); runtimes.push(value); return value; }
function patch(value: ClientRuntime, update: Partial<ClientSnapshot>) { (value as unknown as { patch(update: Partial<ClientSnapshot>): void }).patch(update); }
function complete(value: ClientRuntime, update: Partial<TransferView> = {}) {
  patch(value, { active: { id: transferId, peer, direction: 'receive', state: 'transferring', verified: false, progress: null, fileCount: 1, folderCount: 0, primaryName: 'hello.txt', totalBytes: '2000', ...update } });
  (value as unknown as { active(update: Partial<TransferView>): void }).active({ state: 'complete', verified: true });
}
beforeEach(() => {
  localStorage.clear(); vi.mocked(connectTransferPeer).mockReset();
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); this.dispatchEvent(new Event('close')); };
});
afterEach(() => { cleanup(); for (const value of runtimes.splice(0)) value.stop(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('saved LAN device consent', () => {
  async function incoming(value: ClientRuntime, text = false) {
    const connection = { transportKind: 'p2p', engine: { subscribe: () => () => {}, cancel: async () => {}, interrupt: async () => {} }, close: async () => {} } as unknown as Awaited<ReturnType<typeof connectTransferPeer>>;
    vi.mocked(connectTransferPeer).mockResolvedValue(connection);
    Object.assign(value, { client: { stop: () => {}, closeSession: () => {} } });
    const message: ServerMessage = { version: 1, type: 'signal.offer', from: peer.id, sessionId: transferId, sdp: 'offer' };
    (value as unknown as { message(message: ServerMessage): void }).message(message);
    await waitFor(() => expect(vi.mocked(connectTransferPeer)).toHaveBeenCalled());
    const offer: IncomingTransfer = { transferId, manifest: text ? createTextTree('hello').manifest : buildManifest([{ kind: 'file', fileIndex: 0, path: 'hello.txt', size: '5', mime: 'text/plain' }]), peerIdentity: peer.id, resume: false, signal: new AbortController().signal };
    return { consent: vi.mocked(connectTransferPeer).mock.calls.at(-1)?.[0].engine?.onIncoming?.(offer) };
  }
  it.each([false, true])('accepts a saved LAN device without manual consent (text=%s)', async (text) => {
    const value = runtime(); patch(value, { devices: [peer], connectionMode: 'lan', connectionRoute: 'lan' });
    value.setDeviceTrusted(peer.id, true); value.setAutoAcceptTrusted(true);
    vi.spyOn(ReceiverStorage.prototype, 'prepare').mockResolvedValue();
    const { consent } = await incoming(value, text);
    expect(await consent).toBe(true); expect(value.getSnapshot().incoming).toBeNull();
    expect(runtime().getSnapshot().trustedDevices?.[0]?.deviceId).toBe(peer.id);
  });
  it.each(['unknown', 'cloud-mode', 'cloud-route', 'revoked', 'disabled', 'server-trust-only'] as const)('requires manual approval for %s', async (scenario) => {
    const value = runtime(); patch(value, { devices: [{ ...peer, trusted: true }], connectionMode: scenario === 'cloud-mode' ? 'cloud' : 'auto', connectionRoute: scenario === 'cloud-route' ? 'cloud' : 'lan' });
    if (!['unknown', 'server-trust-only'].includes(scenario)) value.setDeviceTrusted(peer.id, true);
    if (scenario === 'revoked') value.setDeviceTrusted(peer.id, false);
    value.setAutoAcceptTrusted(scenario !== 'disabled');
    const { consent } = await incoming(value);
    expect(value.getSnapshot().incoming?.peer.id).toBe(peer.id);
    value.decline(); expect(await consent).toBe(false);
  });
  it('restores manual consent if trust is revoked while destination preparation is pending', async () => {
    const value = runtime(); patch(value, { devices: [peer], connectionMode: 'lan', connectionRoute: 'lan' });
    value.setDeviceTrusted(peer.id, true);
    let prepared: () => void = () => {};
    vi.spyOn(ReceiverStorage.prototype, 'prepare').mockImplementation(() => new Promise<void>((resolve) => { prepared = resolve; }));
    const { consent } = await incoming(value);
    value.setDeviceTrusted(peer.id, false); prepared();
    await waitFor(() => expect(value.getSnapshot().incoming?.peer.id).toBe(peer.id));
    expect(runtime().getSnapshot().trustedDevices).toEqual([]);
    value.decline(); expect(await consent).toBe(false);
  });
  it('marks and unmarks a known device through Settings and persists removal', () => {
    const value = runtime(); vi.spyOn(value, 'start').mockImplementation(() => {});
    patch(value, { devices: [peer] }); render(<App runtime={value} />);
    fireEvent.click(screen.getAllByRole('button', { name: 'Settings & privacy' })[0] as HTMLElement);
    fireEvent.click(screen.getByRole('switch', { name: 'Trusted Device: My phone' }));
    expect(runtime().getSnapshot().trustedDevices?.[0]?.deviceId).toBe(peer.id);
    fireEvent.click(screen.getByRole('switch', { name: 'Trusted Device: My phone' }));
    expect(runtime().getSnapshot().trustedDevices).toEqual([]);
  });
});

describe('persistent fifty-item history', () => {
  it('retains the newest fifty entries and evicts the oldest across restart', () => {
    const value = runtime();
    for (let index = 0; index < 53; index++) complete(value, { id: `transfer-${index}`, direction: index % 2 ? 'send' : 'receive' });
    const history = runtime().getSnapshot().history;
    expect(history).toHaveLength(50); expect(history[0]?.id).toBe('transfer-52'); expect(history.at(-1)?.id).toBe('transfer-3');
  });
  it('persists text, file sizes, transport, average speed, verification and saved path', () => {
    vi.spyOn(Date, 'now').mockReturnValue(3000);
    const value = runtime();
    complete(value, { kind: 'text', text: 'مرحبا hello', startedAt: 1000, transportKind: 'lan-http', files: [{ path: 'hello.txt', size: '2000' }], httpDownloads: [{ fileIndex: 0, name: 'hello.txt', savedPath: 'C:\\Downloads\\hello.txt', url: 'http://temporary', sha256: 'a'.repeat(64) }] });
    expect(runtime().getSnapshot().history[0]).toMatchObject({ text: 'مرحبا hello', transport: 'LAN HTTP', averageSpeed: 1000, verified: true, timestamp: 3000, files: [{ path: 'hello.txt', size: '2000' }], savedPaths: ['C:\\Downloads\\hello.txt'] });
    expect(localStorage.getItem('lantern.history')).not.toContain('http://temporary');
  });
  it('copies received text after reload and clears persisted history through the panel', async () => {
    const writeText = vi.fn(async () => {}); Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    complete(runtime(), { kind: 'text', text: 'persisted snippet' });
    const value = runtime(); render(<App runtime={value} />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    await waitFor(() => expect(screen.getByText('Copied')).toBeTruthy()); expect(writeText).toHaveBeenCalledWith('persisted snippet');
    fireEvent.click(screen.getByRole('button', { name: 'Clear history' }));
    expect(value.getSnapshot().history).toEqual([]); expect(runtime().getSnapshot().history).toEqual([]);
  });
  it('preserves failed transfers without a false verified badge and ignores corrupt storage', () => {
    const value = runtime();
    patch(value, { active: { id: transferId, peer, direction: 'receive', state: 'transferring', verified: false, progress: null, fileCount: 1, folderCount: 0, primaryName: 'hello.txt', totalBytes: '2000' } });
    (value as unknown as { active(update: Partial<TransferView>): void }).active({ state: 'failed', verified: false });
    expect(runtime().getSnapshot().history[0]).toMatchObject({ status: 'failed', verified: false });
    localStorage.setItem('lantern.history', '[{"id":"bad","peerName":"x","timestamp":1,"direction":"receive","status":"complete","totalBytes":"oops"}]');
    expect(runtime().getSnapshot().history).toEqual([]);
  });
});
