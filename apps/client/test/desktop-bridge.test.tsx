// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SignalingClient, ServerMessage } from '@lantern/client-sdk';
import { buildManifest } from '@lantern/transfer-core';
import { App } from '../src/App';
import { desktopBridge, type DesktopBridge } from '../src/desktop-bridge';
import { AutoAcceptedNotice, DesktopDiagnostics, DesktopSavedFile, DesktopSettings } from '../src/desktop-ui';
import { receiveLanHttp, type HttpDownload, type LanStreamOffer } from '../src/lan-stream';
import type { ClientModel, ClientSnapshot } from '../src/runtime';

function bridge(): DesktopBridge {
  return { getDiagnostics: vi.fn(async () => ({ version: '1.2.1', port: 8787, remoteReachability: 'not-tested' as const, addresses: [{ address: '192.168.1.8', url: 'http://192.168.1.8:8787', reachable: true }] })), copyFirewallFixCommand: vi.fn(async () => {}), cleanTempFiles: vi.fn(async () => ({ reclaimedBytes: 2048, removedFiles: 2, failedFiles: 0 })), getSettings: vi.fn(async () => ({ downloadsFolder: 'C:\\Downloads\\LanShare' })), pickDownloadsFolder: vi.fn(async () => ({ downloadsFolder: 'D:\\Received' })), showInFolder: vi.fn(async () => {}), download: vi.fn(async () => ({ savedPath: 'D:\\Received\\hello.txt' })), registerSource: vi.fn(), cancel: vi.fn(async () => {}), onProgress: vi.fn(() => vi.fn()), setTransferActive: vi.fn(async () => {}), notifyIncoming: vi.fn(async () => {}) };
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
  await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith('مرحبا\nhello'));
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
