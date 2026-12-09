// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildManifest } from '@lantern/transfer-core';
import { App } from '../src/App';
import type { AndroidClientBridge } from '../src/android-shares';
import type { ClientModel, ClientSnapshot, TransferHistoryEntry } from '../src/runtime';
import { completionFeedback, saveSoundEffects, soundEffectsEnabled } from '../src/sounds';
import { sourcePreview } from '../src/sources';
import { createGuestDrop } from '../src/guest-drop';

vi.mock('../src/guest-drop', () => ({ createGuestDrop: vi.fn() }));

const peer = { id: 'peer', name: 'Studio', type: 'laptop' as const, os: 'Windows' };
const text: TransferHistoryEntry = { id: 'sent-text', direction: 'send', peerName: 'هاتف المكتب', status: 'complete', verified: true, timestamp: 1, fileCount: 1, folderCount: 0, primaryName: 'text.txt', totalBytes: '12', kind: 'text', text: 'مرحبا https://Example.com/Note' };
const file: TransferHistoryEntry = { id: 'file', direction: 'receive', peerName: 'هاتف المكتب', status: 'complete', verified: true, timestamp: 1, fileCount: 1, folderCount: 0, totalBytes: '12', primaryName: 'Report.PDF', files: [{ path: 'folder/ملاحظات.TXT', size: '12' }] };
function setup(overrides: Partial<ClientSnapshot> = {}, android = false) {
  let state: ClientSnapshot = { devices: [peer], profile: peer, status: 'online', serverUrl: '', active: null, incoming: null, problem: null, pairTicket: null, pairRequest: null, pairPending: null, pairMessage: null, visibility: 'network', trustedPeers: [], history: [], ...overrides };
  const listeners = new Set<() => void>();
  const runtime: ClientModel = { getSnapshot: () => state, subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, start: vi.fn(), stop: vi.fn(), send: vi.fn(async () => {}), sendText: vi.fn(async () => {}), accept: vi.fn(async () => {}), decline: vi.fn(), cancel: vi.fn(), rename: vi.fn(), dismiss: vi.fn(), createPair: vi.fn(), joinPairCode: vi.fn(), joinPairQr: vi.fn(), respondPair: vi.fn(), cancelPair: vi.fn(), setVisibility: vi.fn(), setServerUrl: () => true, forgetTrusted: vi.fn(), clearHistory: vi.fn() };
  let back: (() => void) | undefined;
  const ui = { setBackHandlerEnabled: vi.fn(async () => {}), haptic: vi.fn(async () => {}), addListener: vi.fn(async (_event: string, callback: () => void) => { back = callback; return { remove: vi.fn(async () => {}) }; }) };
  const bridge = { ui, storage: {}, share: { addListener: async () => ({ remove: async () => {} }), getPendingSharedFiles: async () => ({ batches: [] }) } } as unknown as AndroidClientBridge;
  render(<App runtime={runtime} {...(android ? { androidBridge: bridge } : {})} />);
  return { runtime, ui, back: () => act(() => back?.()), update: (patch: Partial<ClientSnapshot>) => act(() => { state = { ...state, ...patch }; listeners.forEach((listener) => listener()); }) };
}
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('PointerEvent', MouseEvent);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); this.dispatchEvent(new Event('close')); };
});
afterEach(() => { vi.useRealTimers(); cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('composer gestures and background links', () => {
  it('isolates the UTF-8 byte counter in Arabic without a target dropdown', () => {
    localStorage.setItem('lantern.language', 'ar'); setup();
    fireEvent.click(screen.getByRole('button', { name: 'إرسال نص' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '1234567890123456789012345' } });
    const counter = screen.getByText('25 / 65,536 B');
    expect(counter.getAttribute('dir')).toBe('ltr');
    expect(within(screen.getByRole('dialog')).queryByRole('combobox')).toBeNull();
  });
  it('removes the background pill when the link expires', async () => {
    const stop = vi.fn(async () => {});
    vi.mocked(createGuestDrop).mockResolvedValue({ token: 'expiring', urls: ['http://192.168.1.2/drop/expiring'], expiresAt: Date.now() + 2000, status: async () => ({ running: true }), stop });
    setup({ connectionMode: 'lan', connectionRoute: 'lan' });
    fireEvent.change(screen.getByTestId('files-input'), { target: { files: [new File(['hello'], 'hello.txt')] } });
    vi.useFakeTimers();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Share via Direct Link' })); });
    const qr = screen.getByRole('dialog', { name: 'Share via Direct Link' });
    fireEvent.click(within(qr).getByRole('button', { name: 'Close' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(screen.queryByRole('button', { name: 'Active Share Link' })).toBeNull();
    expect(stop).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  it('has no target dropdown and sends files on a single tap', () => {
    const model = setup();
    fireEvent.change(screen.getByTestId('files-input'), { target: { files: [new File(['hello'], 'hello.txt')] } });
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).queryByRole('combobox')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: /Studio/u }));
    expect(model.runtime.send).toHaveBeenCalledWith(expect.anything(), peer);
  });
  it('long-press selects once, suppresses the following click and cancels on scroll slop', () => {
    setup({ devices: [peer, { ...peer, id: 'second', name: 'Phone' }] });
    fireEvent.click(screen.getByRole('button', { name: 'Send Text' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'hello' } });
    const card = within(screen.getByRole('dialog')).getByRole('button', { name: /Studio/u });
    vi.useFakeTimers();
    fireEvent.pointerDown(card, { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(card, { pointerId: 1, clientX: 10, clientY: 35 });
    act(() => vi.advanceTimersByTime(450));
    expect(screen.queryByRole('button', { name: 'Send to 1 devices' })).toBeNull();
    fireEvent.pointerUp(card, { pointerId: 1 });
    fireEvent.pointerDown(card, { button: 0, pointerId: 2, clientX: 10, clientY: 10 });
    act(() => vi.advanceTimersByTime(400));
    fireEvent.pointerUp(card, { pointerId: 2 }); fireEvent.click(card);
    expect(screen.getByRole('button', { name: 'Send to 1 devices' })).toBeTruthy();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Phone/u }));
    expect(screen.getByRole('button', { name: 'Send to 2 devices' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('button', { name: /Send to \d devices/u })).toBeNull();
    vi.useRealTimers();
  });
  it('dismisses QR with X, reopens the same token from the pill and stops only explicitly', async () => {
    const stop = vi.fn(async () => {});
    vi.mocked(createGuestDrop).mockResolvedValue({ token: 'same-token', urls: ['http://192.168.1.2/drop/same-token'], expiresAt: Date.now() + 600000, status: async () => ({ running: true }), stop });
    setup({ connectionMode: 'lan', connectionRoute: 'lan' });
    fireEvent.change(screen.getByTestId('files-input'), { target: { files: [new File(['hello'], 'hello.txt')] } });
    fireEvent.click(screen.getByRole('button', { name: 'Share via Direct Link' }));
    const qr = await screen.findByRole('dialog', { name: 'Share via Direct Link' });
    fireEvent.click(within(qr).getByRole('button', { name: 'Close' }));
    expect(stop).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId('files-input'), { target: { files: [new File(['next'], 'next.txt')] } });
    fireEvent.click(screen.getByRole('button', { name: 'Active Share Link' }));
    const reopened = within(screen.getByRole('dialog', { name: 'Share via Direct Link' }));
    expect(reopened.getByText('http://192.168.1.2/drop/same-token')).toBeTruthy();
    expect(reopened.queryByRole('combobox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Stop Sharing' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Active Share Link' })).toBeNull());
    expect(stop).toHaveBeenCalledOnce();
    expect(screen.getByText('next.txt')).toBeTruthy();
  });
});

describe('Android LIFO Back navigation', () => {
  it('dismisses sheets by opening order, including a sheet opened above an incoming offer', async () => {
    const offer = { peer, expiresAt: Date.now() + 60000, offer: { transferId: 'offer', manifest: buildManifest([{ kind: 'file', path: 'file.txt', size: '1', fileIndex: 0, mime: 'text/plain' }]), peerIdentity: peer.id, resume: false, signal: new AbortController().signal } };
    const model = setup({ incoming: offer }, true);
    await waitFor(() => expect(model.ui.addListener).toHaveBeenCalled());
    fireEvent.click(screen.getAllByRole('button', { name: 'Settings & privacy' })[0]!);
    model.back();
    expect(screen.queryByRole('dialog', { name: 'Settings & privacy' })).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Wants to share with you' })).toBeTruthy();
    expect(model.runtime.decline).not.toHaveBeenCalled();
    model.back();
    expect(model.runtime.decline).toHaveBeenCalledOnce();
  });
  it('closes the top overlay, exits multi-select, then clears staged files before allowing root Back', async () => {
    const model = setup({}, true);
    await waitFor(() => expect(model.ui.addListener).toHaveBeenCalled());
    fireEvent.change(screen.getByTestId('files-input'), { target: { files: [new File(['hello'], 'hello.txt')] } });
    fireEvent.contextMenu(within(screen.getByRole('dialog')).getByRole('button', { name: /Studio/u }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Settings & privacy' })[0]!);
    model.back();
    expect(screen.queryByRole('dialog', { name: 'Settings & privacy' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Send to 1 devices' })).toBeTruthy();
    model.back();
    expect(screen.queryByRole('button', { name: 'Send to 1 devices' })).toBeNull();
    expect(screen.getByText('hello.txt')).toBeTruthy();
    model.back();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(model.ui.setBackHandlerEnabled).toHaveBeenLastCalledWith({ enabled: false });
    expect(model.runtime.cancel).not.toHaveBeenCalled();
  });
  it('closes the text overlay before multi-select and clears the retained draft before root exit', async () => {
    const model = setup({}, true);
    fireEvent.click(screen.getByRole('button', { name: 'Send Text' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'keep this draft' } });
    fireEvent.contextMenu(within(screen.getByRole('dialog')).getByRole('button', { name: /Studio/u }));
    await waitFor(() => expect(model.ui.addListener).toHaveBeenCalled());
    model.back();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(model.ui.setBackHandlerEnabled).toHaveBeenLastCalledWith({ enabled: true });
    model.back(); model.back();
    expect(model.ui.setBackHandlerEnabled).toHaveBeenLastCalledWith({ enabled: false });
    fireEvent.click(screen.getByRole('button', { name: 'Send Text' }));
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
  });
  it('guards active transfers at root without cancelling or stopping them, then permits clean-root Back', async () => {
    const model = setup({ active: { id: 'active', peer, direction: 'send', state: 'transferring', primaryName: 'large.bin', fileCount: 1, folderCount: 0, totalBytes: '999', verified: false, progress: null } }, true);
    await waitFor(() => expect(model.ui.addListener).toHaveBeenCalled());
    expect(model.ui.setBackHandlerEnabled).toHaveBeenLastCalledWith({ enabled: true });
    model.back();
    expect(screen.getByRole('dialog', { name: 'Transfer in progress' })).toBeTruthy();
    model.back();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(model.runtime.cancel).not.toHaveBeenCalled(); expect(model.runtime.stop).not.toHaveBeenCalled();
    model.update({ active: null });
    expect(model.ui.setBackHandlerEnabled).toHaveBeenLastCalledWith({ enabled: false });
  });
  it('dismisses Guest Drop with Back and keeps its token active', async () => {
    const stop = vi.fn(async () => {});
    vi.mocked(createGuestDrop).mockResolvedValue({ token: 'drop', ownerToken: 'owner', urls: ['http://192.168.1.2/drop/test'], expiresAt: Date.now() + 600000, status: async () => ({ running: true, downloads: 0 }), stop });
    const model = setup({ connectionMode: 'lan', connectionRoute: 'lan' }, true);
    fireEvent.change(screen.getByTestId('files-input'), { target: { files: [new File(['hello'], 'keep.txt')] } });
    fireEvent.click(screen.getByRole('button', { name: 'Share via Direct Link' }));
    await screen.findByRole('dialog', { name: 'Share via Direct Link' });
    model.back();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(stop).not.toHaveBeenCalled(); expect(screen.getByRole('button', { name: 'Active Share Link' })).toBeTruthy();
  });
  it('also protects queued work at root', async () => {
    const model = setup({ queue: [{ id: 'queued', peer, name: 'next.txt' }] }, true);
    await waitFor(() => expect(model.ui.addListener).toHaveBeenCalled());
    model.back(); expect(screen.getByRole('dialog', { name: 'Transfer in progress' })).toBeTruthy();
    expect(model.runtime.cancel).not.toHaveBeenCalled();
  });
});

describe('history filter and text resend', () => {
  it.each([['All', 2], ['Files', 1], ['Text', 1]] as const)('filters the visible %s chip', (name, count) => {
    setup({ history: [text, file] }); fireEvent.click(screen.getByRole('button', { name }));
    expect(document.querySelectorAll('.history-item')).toHaveLength(count);
    expect(screen.getByRole('button', { name }).getAttribute('aria-pressed')).toBe('true');
  });
  it.each(['REPORT.pdf', 'ملاحظات', 'هاتف', 'example.COM'])('instantly searches English and Arabic filenames, text and peers: %s', (query) => {
    setup({ history: [text, file] });
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: query } });
    expect(document.querySelectorAll('.history-item').length).toBeGreaterThan(0);
  });
  it('loads sent text verbatim into the composer in one tap and waits for a target', async () => {
    const model = setup({ history: [text] });
    fireEvent.click(screen.getByRole('button', { name: 'Load in Composer' }));
    const dialog = await screen.findByRole('dialog', { name: 'Send Text' });
    expect((within(dialog).getByRole('textbox') as HTMLTextAreaElement).value).toBe(text.text);
    expect(model.runtime.sendText).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: /Studio/u }));
    expect(model.runtime.sendText).toHaveBeenCalledWith(text.text, peer);
  });
  it('uses the requested Arabic chips and resend label', () => {
    localStorage.setItem('lantern.language', 'ar'); setup({ history: [text, file] });
    for (const name of ['الكل', 'ملفات', 'نصوص', 'إعادة إرسال']) expect(screen.getByRole('button', { name })).toBeTruthy();
  });
});

describe('full-window drop and optional feedback', () => {
  it('intercepts drops before a child can stop propagation and retains the original disk File', async () => {
    const model = setup();
    const target = screen.getByRole('heading', { name: 'Nearby, instantly.' });
    target.addEventListener('drop', (event) => event.stopPropagation());
    const diskFile = new File(['disk contents'], 'disk.txt');
    for (const type of ['dragenter', 'dragover', 'drop']) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: { types: [], items: [], files: [diskFile] } });
      fireEvent(target, event); expect(event.defaultPrevented).toBe(true);
      if (type === 'dragenter') expect(screen.getByText('Drop files or folders to send')).toBeTruthy();
    }
    const dialog = await screen.findByRole('dialog', { name: 'Send to a device' });
    fireEvent.click(within(dialog).getByRole('button', { name: /Studio/u }));
    const tree = vi.mocked(model.runtime.send).mock.calls[0]![0];
    expect(sourcePreview(tree.sources[0]!)).toBe(diskFile);
  });
  it('persists the completion toggle across settings reopen and suppresses feedback when muted', async () => {
    setup();
    fireEvent.click(screen.getAllByRole('button', { name: 'Settings & privacy' })[0]!);
    const toggle = screen.getByRole('switch', { name: 'Completion Sound' }) as HTMLInputElement;
    expect(toggle.checked).toBe(true); fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Settings & privacy' })[0]!);
    expect((screen.getByRole('switch', { name: 'Completion Sound' }) as HTMLInputElement).checked).toBe(false);
    const haptic = vi.fn(); const audio = vi.fn(); vi.stubGlobal('AudioContext', audio);
    await completionFeedback(true, haptic); await completionFeedback(false);
    expect(haptic).not.toHaveBeenCalled(); expect(audio).not.toHaveBeenCalled();
  });
  it('defaults Android completion feedback off and offers a gentle 25ms fallback when enabled', async () => {
    expect(soundEffectsEnabled(true)).toBe(false); expect(soundEffectsEnabled(false)).toBe(true);
    saveSoundEffects(true); const vibrate = vi.fn(); vi.stubGlobal('navigator', { vibrate });
    await completionFeedback(true, async () => { throw new Error('native unavailable'); });
    expect(vibrate).toHaveBeenCalledWith(25);
    vi.stubGlobal('navigator', { vibrate: () => { throw new Error('restricted'); } });
    await expect(completionFeedback(true)).resolves.toBeUndefined();
  });
  it('does not throw when Web Audio is absent or blocked', async () => {
    vi.stubGlobal('AudioContext', undefined); await expect(completionFeedback(false)).resolves.toBeUndefined();
    vi.stubGlobal('AudioContext', class { constructor() { throw new Error('blocked'); } });
    await expect(completionFeedback(false)).resolves.toBeUndefined();
  });
});
