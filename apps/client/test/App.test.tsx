// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { historyEntryFromTransfer, type ClientModel, type ClientSnapshot, type TransferView } from '../src/runtime';
import { selectFiles } from '../src/sources';

const device = { id: '12345678-1234-4123-8123-123456789012', name: 'Studio laptop', type: 'laptop' as const, os: 'macOS' };
function model(overrides: Partial<ClientSnapshot> = {}): ClientModel {
  const snapshot: ClientSnapshot = {
    devices: [device], profile: { name: 'My desktop', type: 'desktop', os: 'Windows' }, status: 'online', serverUrl: 'ws://localhost/ws',
    active: null, incoming: null, problem: null, pairTicket: null, pairRequest: null, pairPending: null,
    pairMessage: null, visibility: 'network', trustedPeers: [], history: [], ...overrides
  };
  return {
    subscribe: () => () => {}, getSnapshot: () => snapshot, start: vi.fn(), stop: vi.fn(),
    send: vi.fn(async () => {}), accept: vi.fn(async () => {}), decline: vi.fn(), cancel: vi.fn(),
    rename: vi.fn(), setServerUrl: vi.fn(() => true), dismiss: vi.fn(), createPair: vi.fn(), joinPairCode: vi.fn(), joinPairQr: vi.fn(),
    respondPair: vi.fn(), cancelPair: vi.fn(), setVisibility: vi.fn(), forgetTrusted: vi.fn(), clearHistory: vi.fn()
  };
}
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); this.dispatchEvent(new Event('close')); };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
describe('Phase 4B client', () => {
  it('renders live devices and toggles English LTR / Arabic RTL with a real click', async () => {
    render(<App runtime={model()} />);
    expect(screen.getByRole('heading', { name: 'Nearby, instantly.' })).toBeTruthy();
    expect(screen.getByText('Studio laptop')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'العربية' }));
    expect(document.documentElement.dir).toBe('rtl');
    expect(document.documentElement.lang).toBe('ar');
    expect(screen.getByRole('button', { name: 'إرسال' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'English' }));
    expect(document.documentElement.dir).toBe('ltr');
    expect(localStorage.getItem('lantern.language')).toBe('en');
  });
  it('opens Pair Device, generates a code, and submits a four-digit join code', async () => {
    const runtime = model();
    render(<App runtime={runtime} />);
    await userEvent.click(screen.getByRole('button', { name: 'Pair Device' }));
    expect(await screen.findByRole('dialog', { name: 'Pair a device' })).toBeTruthy();
    await waitFor(() => expect(runtime.createPair).toHaveBeenCalledOnce());
    await userEvent.click(screen.getByRole('tab', { name: 'Enter a code' }));
    await userEvent.type(screen.getByLabelText('4-digit pairing code'), '0427');
    const joinButtons = screen.getAllByRole('button', { name: 'Join device' });
    await userEvent.click(joinButtons[0]!);
    expect(runtime.joinPairCode).toHaveBeenCalledWith('0427');
  });
  it('handles expired codes and asks the owner to explicitly approve or reject', async () => {
    const expiredRuntime = model({
      pairTicket: { code: '0427', expiresAt: Date.now() - 1, qrPayload: 'lantern://pair' },
      pairMessage: 'pairExpired'
    });
    render(<App runtime={expiredRuntime} />);
    await userEvent.click(screen.getByRole('button', { name: 'Pair Device' }));
    expect(screen.queryByText('0427')).toBeNull();
    expect(screen.getByRole('button', { name: 'Create pairing code' })).toBeTruthy();
    cleanup();

    const requestId = '12345678-1234-4123-8123-123456789012';
    const runtime = model({ pairRequest: { requestId, from: device, expiresAt: Date.now() + 15_000 } });
    render(<App runtime={runtime} />);
    expect(screen.getByRole('dialog', { name: 'Allow this device to pair?' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(runtime.respondPair).toHaveBeenCalledWith(requestId, true);
  });
  it('defaults to same-Wi-Fi visibility and lets the user remove a trusted peer', async () => {
    const token = 'a'.repeat(43);
    const runtime = model({ trustedPeers: [{ token, peer: { name: device.name, type: device.type, os: device.os } }] });
    render(<App runtime={runtime} />);
    await userEvent.click(screen.getAllByRole('button', { name: 'Settings & privacy' })[0]!);
    const toggle = screen.getByRole('switch', { name: 'Trusted Devices Only' }) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    await userEvent.click(toggle);
    expect(runtime.setVisibility).toHaveBeenCalledWith('trusted');
    await userEvent.click(screen.getByRole('button', { name: 'Remove trust' }));
    expect(runtime.forgetTrusted).toHaveBeenCalledWith(token);
  });
  it('records verified completions and cancelled or failed transfer statuses', () => {
    const makeTransfer = (state: TransferView['state'], verified: boolean): TransferView => ({
      id: 'transfer-id', peer: device, direction: 'send', state, progress: null, verified,
      fileCount: 2, folderCount: 1, primaryName: 'photos', totalBytes: '2048'
    });
    const complete = historyEntryFromTransfer(makeTransfer('complete', true), 100);
    expect(complete).toMatchObject({ status: 'complete', verified: true, fileCount: 2, folderCount: 1, totalBytes: '2048', timestamp: 100 });
    expect(historyEntryFromTransfer(makeTransfer('cancelled', false), 101).status).toBe('cancelled');
    expect(historyEntryFromTransfer(makeTransfer('failed', false), 102).status).toBe('failed');
  });
  it('opens target selection immediately after Send and sends on a single device tap', async () => {
    const runtime = model();
    render(<App runtime={runtime} />);
    const input = screen.getByTestId('files-input');
    const clicked = vi.fn(); input.addEventListener('click', clicked);
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(clicked).toHaveBeenCalledOnce();
    const file = new File(['hello'], 'hello.txt', { type: 'text/plain' });
    fireEvent.change(input, { target: { files: [file] } });
    expect(await screen.findByRole('dialog', { name: 'Send to a device' })).toBeTruthy();
    expect(screen.getByText('5 B')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /Studio laptop/u }));
    await waitFor(() => expect(runtime.send).toHaveBeenCalledOnce());
    const [tree, target] = vi.mocked(runtime.send).mock.calls[0]!;
    expect(tree.manifest.fileCount).toBe(1); expect(target.id).toBe(device.id);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('retains nested relative paths without reading whole files during selection', () => {
    const file = new File(['hello'], 'hello.txt');
    Object.defineProperty(file, 'webkitRelativePath', { value: 'Folder/Nested/hello.txt' });
    const slice = vi.spyOn(file, 'slice');
    const tree = selectFiles([file]);
    expect(tree.manifest.entries.map((entry) => entry.path)).toContain('Folder/Nested/hello.txt');
    expect(tree.manifest.entries.filter((entry) => entry.kind === 'directory')).toHaveLength(2);
    expect(slice).not.toHaveBeenCalled();
  });
  it('shows sender identity, preview, size, consent and timeout', async () => {
    const runtime = model();
    const tree = selectFiles([new File(['hi'], 'message.txt')]);
    const snapshot = { ...runtime.getSnapshot(), incoming: { peer: device, expiresAt: Date.now() + 60_000, offer: { transferId: '12345678-1234-4123-8123-123456789012', manifest: tree.manifest, peerIdentity: device.id, resume: false, signal: new AbortController().signal } } };
    runtime.getSnapshot = () => snapshot;
    render(<App runtime={runtime} />);
    expect(screen.getByRole('dialog', { name: 'Wants to share with you' })).toBeTruthy();
    expect(screen.getByText('message.txt')).toBeTruthy();
    expect(screen.getAllByText('2 B').length).toBeGreaterThan(0);
    expect(screen.getByText(/Request expires in/u)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Accept' }));
    expect(runtime.accept).toHaveBeenCalledOnce();
  });
});