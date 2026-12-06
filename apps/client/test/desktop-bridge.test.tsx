import { desktopSourceTree } from '../src/desktop-sources';
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SignalingClient, ServerMessage } from '@lantern/client-sdk';
import { buildManifest } from '@lantern/transfer-core';
import { App } from '../src/App';
import { desktopBridge, type DesktopBridge } from '../src/desktop-bridge';
import { AutoAcceptedNotice, DesktopDiagnostics, DesktopSavedFile, DesktopSettings } from '../src/desktop-ui';
import { receiveLanHttp, sendLanHttp, type HttpDownload, type LanStreamOffer } from '../src/lan-stream';
import type { ClientModel, ClientSnapshot } from '../src/runtime';

function bridge(): DesktopBridge {
  return {
    runQuickSelfCheck: vi.fn(async () => ({ health: true })), setTaskbarProgress: vi.fn(async () => {}),
    openSavedFile: vi.fn(async () => {}), onNetworkRefresh: vi.fn(() => vi.fn()), onClipboard: vi.fn(() => vi.fn()),
    setDuplicatePolicy: vi.fn(async (duplicatePolicy) => ({ downloadsFolder: 'Downloads', hotkeyEnabled: true, hotkeyRegistered: true, duplicatePolicy })),
    setHttpPaused: vi.fn(async () => {}), setTransferPaused: vi.fn(async () => {}),
    setSendToEnabled: vi.fn(async (enabled: boolean) => ({ downloadsFolder: 'Downloads', hotkeyEnabled: true, hotkeyRegistered: true, sendToAvailable: true, sendToEnabled: enabled })),
    openLink: vi.fn(async () => {}), copyText: vi.fn(async () => {}),
    setHotkeyEnabled: vi.fn(async (enabled: boolean) => ({ downloadsFolder: 'C:', hotkeyEnabled: enabled, hotkeyRegistered: enabled })),
    getFreeSpaceBytes: vi.fn(async () => ({ bytes: '1000000000' })),
    hasDiskPath: vi.fn(() => true), onLaunchFiles: vi.fn(() => vi.fn()),
    readSource: vi.fn(async () => ({ data: '' })), releaseSource: vi.fn(async () => {}), registerDiskSource: vi.fn(),
    getDiagnostics: vi.fn(async () => ({ version: '1.2.1', port: 8787, remoteReachability: 'not-tested' as const, addresses: [{ address: '192.168.1.8', url: 'http://192.168.1.8:8787', reachable: true }] })), copyFirewallFixCommand: vi.fn(async () => {}), cleanTempFiles: vi.fn(async () => ({ reclaimedBytes: 2048, removedFiles: 2, failedFiles: 0 })), getSettings: vi.fn(async () => ({ hotkeyEnabled: true, hotkeyRegistered: true, downloadsFolder: 'C:\\Downloads\\LanShare' })), pickDownloadsFolder: vi.fn(async () => ({ hotkeyEnabled: true, hotkeyRegistered: true, downloadsFolder: 'D:\\Received' })), showInFolder: vi.fn(async () => {}), download: vi.fn(async () => ({ savedPath: 'D:\\Received\\hello.txt' })), registerSource: vi.fn(), cancel: vi.fn(async () => {}), onProgress: vi.fn(() => vi.fn()), setTransferActive: vi.fn(async () => {}), notifyIncoming: vi.fn(async () => {}) };
}
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
});
afterEach(() => { cleanup(); delete window.lanternDesktop; vi.unstubAllGlobals(); });
it('notifies once only after a trusted receive is complete and verified', async () => {
  const desktop = bridge(); window.lanternDesktop = desktop;
  const state = { active: { id: 'one', direction: 'receive', autoAccepted: true, state: 'complete', verified: false, peer: { name: 'Phone' } } } as ClientSnapshot;
  const view = render(<AutoAcceptedNotice state={state} language='en' />);
  expect(screen.queryByRole('status')).toBeNull(); expect(desktop.notifyIncoming).not.toHaveBeenCalled();
  const verified = { ...state, active: { ...state.active, verified: true } } as ClientSnapshot;
  view.rerender(<AutoAcceptedNotice state={verified} language='en' />);
  expect(await screen.findByRole('status')).toHaveProperty('textContent', 'Received from Phone');
  view.rerender(<AutoAcceptedNotice state={{ ...verified, active: { ...verified.active } } as ClientSnapshot} language='en' />);
  expect(desktop.notifyIncoming).toHaveBeenCalledExactlyOnceWith('Received from Phone');
});
it('loads the default desktop folder, chooses a custom folder and opens the saved file location with one click', async () => {
  const desktop = bridge(); window.lanternDesktop = desktop;
  render(<><DesktopSettings /><DesktopSavedFile path={'D:\\Received\\hello.txt'} /></>);
  expect(await screen.findByText('C:\\Downloads\\LanShare')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Change save folder / تغيير مجلد الحفظ' }));
  expect(await screen.findByText('D:\\Received')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Open Folder / فتح المجلد' }));
  expect(desktop.showInFolder).toHaveBeenCalledExactlyOnceWith('D:\\Received\\hello.txt');
});
it('keeps desktop-only folder controls absent in a browser', () => {
  expect(desktopBridge()).toBeUndefined(); render(<><DesktopSettings /><DesktopSavedFile path='file.txt' /></>);
  expect(screen.queryByRole('button')).toBeNull();
});
it.each([true, false])('auto-saves only with the desktop bridge present: %s', async (native) => {
  const desktop = bridge(); if (native) window.lanternDesktop = desktop;
  const manifest = buildManifest([{ kind: 'file', path: 'hello.txt', size: '5', fileIndex: 0, mime: 'text/plain' }]);
  const offer: LanStreamOffer = { version: 1, type: 'lan-stream.offer', from: 'sender', sessionId: 'session', transferId: 'transfer', token: 'a'.repeat(32), urls: [`http://127.0.0.1:8787/api/lan-stream/${'a'.repeat(32)}`], entries: [...manifest.entries], manifestHash: manifest.hash };
  let onMessage: ((message: ServerMessage) => void) | undefined;
  const client = { currentDevice: { id: 'receiver' }, onMessage: (callback: typeof onMessage) => { onMessage = callback; return vi.fn(); }, onStatus: () => vi.fn(), respondLanStream: () => onMessage?.({ version: 1, type: 'lan-stream.complete', from: 'sender', sessionId: 'session', transferId: 'transfer', fileIndex: 0, sha256: 'b'.repeat(64) }), confirmLanStream: vi.fn() };
  let files: HttpDownload[] = [];
  await receiveLanHttp(client as unknown as SignalingClient, offer, manifest, 'ws://127.0.0.1:8787/ws', new AbortController().signal, async () => [0], vi.fn(), (value) => { files = value; });
  expect(files).toHaveLength(1); expect(client.confirmLanStream).toHaveBeenCalledOnce();
  if (native) {
    expect(desktop.download).toHaveBeenCalledWith(expect.objectContaining({ path: 'hello.txt', size: '5', sha256: 'b'.repeat(64) }));
    expect(files[0]?.savedPath).toBe('D:\\Received\\hello.txt');
  } else { expect(desktop.download).not.toHaveBeenCalled(); expect(files[0]?.savedPath).toBeUndefined(); expect(files[0]?.url).toContain('peer=receiver'); }
});
it.each([['en', 'Copy'], ['ar', 'نسخ']] as const)('copies received text exactly with one click in %s on desktop', async (language, label) => {
  window.lanternDesktop = bridge(); localStorage.setItem('lantern.language', language);
  const writeText = vi.fn(async () => {}); Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  const snapshot = { devices: [], profile: { name: 'PC', type: 'desktop', os: 'Windows' }, status: 'online', serverUrl: '', active: null, incoming: null, problem: null, pairTicket: null, pairRequest: null, pairPending: null, pairMessage: null, visibility: 'network', trustedPeers: [], history: [{ id: 'text', direction: 'receive', peerName: 'Phone', primaryName: 'text.txt', fileCount: 1, folderCount: 0, totalBytes: '20', status: 'complete', verified: true, timestamp: 1, kind: 'text', text: 'مرحبا\nhello' }] } as ClientSnapshot;
  const model = { getSnapshot: () => snapshot, subscribe: () => vi.fn(), start: vi.fn(), stop: vi.fn() } as unknown as ClientModel;
  render(<App runtime={model} />); fireEvent.click(screen.getByRole('button', { name: label }));
  await waitFor(() => expect(window.lanternDesktop?.copyText).toHaveBeenCalledExactlyOnceWith('مرحبا\nhello'));
});

it('shows desktop LAN reachability, copies the explicit firewall fix, and reports reclaimed bytes', async () => {
  const desktop = bridge(); window.lanternDesktop = desktop;
  render(<><DesktopSettings /><DesktopDiagnostics /></>);
  expect(await screen.findByText('http://192.168.1.8:8787')).toBeTruthy();
  expect(screen.getByText(/Reachable locally/)).toBeTruthy();
  expect(screen.getByText(/not verified/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Copy Firewall Fix Command / نسخ أمر فتح الجدار الناري' }));
  expect(await screen.findByText(/Command copied/)).toBeTruthy();
  expect(desktop.copyFirewallFixCommand).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: 'Clean Temp Files / تنظيف الملفات المؤقتة' }));
  expect(await screen.findByText(/2048 bytes/)).toBeTruthy();
});

it('persists the summon toggle and reports a shortcut conflict without hiding the app settings', async () => {
  const desktop = bridge(); window.lanternDesktop = desktop;
  vi.mocked(desktop.getSettings).mockResolvedValue({ downloadsFolder: 'C:', hotkeyEnabled: true, hotkeyRegistered: false });
  render(<DesktopSettings />);
  expect(await screen.findByText(/Shortcut unavailable/)).toBeTruthy();
  fireEvent.click(screen.getByRole('switch', { name: 'Global summon hotkey / اختصار إظهار التطبيق' }));
  await waitFor(() => expect(desktop.setHotkeyEnabled).toHaveBeenCalledExactlyOnceWith(false));
});
it('blocks native HTTP acceptance before responding when the 50 MiB reserve is unavailable', async () => {
  const desktop = bridge(); window.lanternDesktop = desktop;
  vi.mocked(desktop.getFreeSpaceBytes).mockResolvedValue({ bytes: String(50 * 1024 * 1024 + 4) });
  const manifest = buildManifest([{ kind: 'file', path: 'hello.txt', size: '5', fileIndex: 0, mime: 'text/plain' }]);
  const offer: LanStreamOffer = { version: 1, type: 'lan-stream.offer', from: 'sender', sessionId: 'session', transferId: 'transfer', token: 'a'.repeat(32), urls: [`http://127.0.0.1:8787/api/lan-stream/${'a'.repeat(32)}`], entries: [...manifest.entries], manifestHash: manifest.hash };
  const client = { onMessage: () => vi.fn(), onStatus: () => vi.fn(), respondLanStream: vi.fn() };
  await expect(receiveLanHttp(client as unknown as SignalingClient, offer, manifest, 'ws://127.0.0.1:8787/ws', new AbortController().signal, async () => [0], vi.fn(), vi.fn())).rejects.toThrow('Not enough storage');
  expect(client.respondLanStream).not.toHaveBeenCalled(); expect(desktop.download).not.toHaveBeenCalled();
});
it('registers CLI source handles for zero-copy direct LAN HTTP and releases them on close', async () => {
  const desktop = bridge(); window.lanternDesktop = desktop;
  const tree = desktopSourceTree([{ id: 'source', name: 'hello.txt', size: '5', mime: 'text/plain' }], desktop);
  const sha256 = 'b'.repeat(64);
  vi.mocked(desktop.registerDiskSource).mockResolvedValue({ sha256, sourceUrl: `http://192.168.1.8:8787/api/lan-stream/${'b'.repeat(32)}` });
  let message: ((message: ServerMessage) => void) | undefined;
  const common = { version: 1 as const, from: 'receiver', sessionId: 'session', transferId: 'transfer' };
  const client = { currentDevice: { id: 'sender' }, onMessage: (callback: typeof message) => { message = callback; return vi.fn(); }, onStatus: () => vi.fn(),
    createLanStream: () => {
      message?.({ ...common, type: 'lan-stream.offer', token: 'a'.repeat(32), urls: [`http://127.0.0.1:8787/api/lan-stream/${'a'.repeat(32)}`], entries: [...tree.manifest.entries], manifestHash: tree.manifest.hash });
      message?.({ ...common, type: 'lan-stream.response', accept: true, acceptedFileIndices: [0] });
    },
    publishLanStream: vi.fn(() => message?.({ ...common, type: 'lan-stream.received', fileIndex: 0, sha256 })),
  };
  await sendLanHttp(client as unknown as SignalingClient, tree, 'receiver', 'transfer', 'session', 'ws://127.0.0.1:8787/ws', new AbortController().signal, { progress: vi.fn(), state: vi.fn() });
  expect(desktop.registerDiskSource).toHaveBeenCalledWith('source', expect.objectContaining({ path: 'hello.txt', size: '5' }));
  expect(desktop.readSource).not.toHaveBeenCalled(); expect(desktop.registerSource).not.toHaveBeenCalled();
  await tree.close(); expect(desktop.releaseSource).toHaveBeenCalledExactlyOnceWith('source');
});

it('warns in the incoming modal and enables acceptance after selecting a subset that fits', async () => {
  const desktop = bridge(); window.lanternDesktop = desktop;
  vi.mocked(desktop.getFreeSpaceBytes).mockResolvedValue({ bytes: String(50 * 1024 * 1024 + 5) });
  const manifest = buildManifest([{ kind: 'file', path: 'large.bin', size: '1000', fileIndex: 0, mime: '' }, { kind: 'file', path: 'small.bin', size: '5', fileIndex: 1, mime: '' }]);
  const peer = { id: 'sender', name: 'Phone', type: 'phone', os: 'Android' };
  const snapshot = { devices: [], profile: { name: 'PC', type: 'desktop', os: 'Windows' }, status: 'online', serverUrl: '', active: null, incoming: { peer, expiresAt: Date.now() + 60000, offer: { transferId: 'space', manifest, peerIdentity: 'sender', resume: false, signal: new AbortController().signal } }, problem: null, pairTicket: null, pairRequest: null, pairPending: null, pairMessage: null, visibility: 'network', trustedPeers: [], history: [] } as ClientSnapshot;
  const model = { getSnapshot: () => snapshot, subscribe: () => vi.fn(), start: vi.fn(), stop: vi.fn(), accept: vi.fn(async () => {}) } as unknown as ClientModel;
  render(<App runtime={model} />);
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', expect.stringContaining('Not enough storage'));
  expect((screen.getByRole('button', { name: /^Accept/ }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('checkbox', { name: 'large.bin' }));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  const accept = screen.getByRole('button', { name: /^Accept/ });
  await waitFor(() => expect((accept as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(accept); await waitFor(() => expect(model.accept).toHaveBeenCalledExactlyOnceWith([1]));
});

it('shows the Windows SendTo toggle and forwards a one-click opt-in', async () => {
  const desktop = bridge(); window.lanternDesktop = desktop;
  vi.mocked(desktop.getSettings).mockResolvedValue({ downloadsFolder: 'Downloads', hotkeyEnabled: true, hotkeyRegistered: true, sendToAvailable: true, sendToEnabled: false });
  render(<DesktopSettings />);
  const toggle = await screen.findByRole('switch', { name: /Add to Windows Send to Menu/ });
  expect((toggle as HTMLInputElement).checked).toBe(false); fireEvent.click(toggle);
  await waitFor(() => expect(desktop.setSendToEnabled).toHaveBeenCalledExactlyOnceWith(true));
  await waitFor(() => expect((toggle as HTMLInputElement).checked).toBe(true));
});


it('opens a saved file with one click and persists the explicit duplicate policy', async () => {
  const desktop = bridge(); window.lanternDesktop = desktop;
  render(<><DesktopSettings /><DesktopSavedFile path={'D:/Received/photo.png'} /></>);
  fireEvent.click(screen.getByRole('button', { name: 'Open / فتح' })); expect(desktop.openSavedFile).toHaveBeenCalledExactlyOnceWith('D:/Received/photo.png');
  const policy = await screen.findByRole('combobox', { name: 'Duplicate files / الملفات المكررة' });
  await waitFor(() => expect((policy as HTMLSelectElement).disabled).toBe(false));
  expect((policy as HTMLSelectElement).value).toBe('auto-rename'); fireEvent.change(policy, { target: { value: 'skip-identical' } });
  await waitFor(() => expect(desktop.setDuplicatePolicy).toHaveBeenCalledExactlyOnceWith('skip-identical'));
  await waitFor(() => expect((policy as HTMLSelectElement).value).toBe('skip-identical'));
});
