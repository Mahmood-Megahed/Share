import { AndroidStorageAdapter } from '../src/android-storage';
import type { AndroidStoragePlugin } from '../src/android-plugins';
import { buildManifest } from '@lantern/transfer-core';
import { preferredClipboardPeer } from '../src/home-clipboard';
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { ClientRuntime, type ClientModel, type ClientSnapshot, type TransferView } from '../src/runtime';
import type { DesktopBridge } from '../src/desktop-bridge';
import { words } from '../src/preferences';

const peer = { id: 'remote', name: 'Remote PC', type: 'desktop' as const, os: 'Windows' };
function setup(patch: Partial<ClientSnapshot> = {}) {
  const snapshot = { ...new ClientRuntime().getSnapshot(), ...patch };
  const runtime = { getSnapshot: () => snapshot, subscribe: () => () => {}, start: () => {}, stop: () => {}, send: vi.fn(async () => {}), sendText: vi.fn(async () => {}), pause: vi.fn(), resume: vi.fn(), cancel: vi.fn() } as unknown as ClientModel;
  return { ...render(<App runtime={runtime} />), runtime };
}
function bridge(payload?: { text?: string; png?: string }) {
  const desktop = { readClipboard: vi.fn(async () => payload), openSavedFile: vi.fn(async () => {}), openFolder: vi.fn(async () => {}), onClipboard: () => () => {}, onLaunchFiles: () => () => {}, onNetworkRefresh: () => () => {}, setTaskbarProgress: async () => {}, setTransferActive: async () => {}, setTransferPaused: async () => {}, getSettings: async () => ({ groupLooseFiles: true, downloadsFolder: 'D:/LanShare', hotkeyEnabled: false, hotkeyRegistered: false }) } as unknown as DesktopBridge;
  window.lanternDesktop = desktop; return desktop;
}
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); this.dispatchEvent(new Event('close')); };
});
afterEach(() => { cleanup(); delete window.lanternDesktop; vi.unstubAllGlobals(); });

it.each(['en', 'ar'] as const)('expands completed received files and opens a single saved item safely in %s', async (language) => {
  localStorage.setItem('lantern.language', language); const desktop = bridge();
  const active: TransferView = { id: 'received', peer, direction: 'receive', state: 'complete', verified: true, progress: null, fileCount: 2, folderCount: 0, primaryName: 'a.png', totalBytes: '30', httpDownloads: [
    { fileIndex: 0, name: 'a.png', size: '10', mime: 'image/png', url: '', sha256: 'a'.repeat(64), savedPath: 'D:/LanShare/batch/a.png', folderPath: 'D:/LanShare/batch' },
    { fileIndex: 1, name: 'b.pdf', size: '20', mime: 'application/pdf', url: '', sha256: 'b'.repeat(64), savedPath: 'D:/LanShare/batch/b.pdf', folderPath: 'D:/LanShare/batch' },
  ] };
  setup({ active });
  const label = language === 'en' ? 'View received files (2)' : 'عرض الملفات المستلمة (2)';
  const expand = screen.getByRole('button', { name: label }); expect(expand.getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByText('a.png')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: words[language].openFolder }));
  await waitFor(() => expect(desktop.openFolder).toHaveBeenCalledExactlyOnceWith('D:/LanShare/batch'));
  fireEvent.click(expand); expect(expand.getAttribute('aria-expanded')).toBe('true');
  const list = screen.getByRole('list', { name: label }); expect(within(list).getByText('10 B')).toBeTruthy();
  expect(within(list).getByText('a.png').getAttribute('dir')).toBe('ltr');
  fireEvent.click(within(list).getAllByRole('button', { name: words[language].openSavedFile })[1]!);
  await waitFor(() => expect(desktop.openSavedFile).toHaveBeenCalledExactlyOnceWith('D:/LanShare/batch/b.pdf'));
  fireEvent.click(expand); expect(screen.queryByRole('list', { name: label })).toBeNull();
});
it('stages clipboard text with a one-tap send to the sole online trusted LAN peer', async () => {
  const desktop = bridge({ text: 'https://example.test/hello' });
  const { runtime } = setup({ status: 'online', connectionRoute: 'lan', devices: [peer], trustedDevices: [{ deviceId: peer.id, name: peer.name, type: peer.type, os: peer.os }] });
  fireEvent.click(screen.getByRole('button', { name: 'Send Clipboard' }));
  const textbox = await screen.findByRole('textbox'); expect((textbox as HTMLTextAreaElement).value).toBe('https://example.test/hello');
  expect(desktop.readClipboard).toHaveBeenCalledOnce(); expect(runtime.sendText).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Send to Remote PC' }));
  await waitFor(() => expect(runtime.sendText).toHaveBeenCalledExactlyOnceWith('https://example.test/hello', peer));
});
it('stages a clipboard screenshot as a timestamped PNG', async () => {
  bridge({ png: btoa('png-bytes') }); const { runtime } = setup({ devices: [peer], status: 'online' });
  fireEvent.click(screen.getByRole('button', { name: 'Send Clipboard' }));
  expect(await screen.findByText(/^clipboard-.*\.png$/u)).toBeTruthy(); expect(runtime.send).not.toHaveBeenCalled();
});
it.each(['en', 'ar'] as const)('handles an empty clipboard with a localized toast in %s', async (language) => {
  localStorage.setItem('lantern.language', language); bridge(); setup();
  fireEvent.click(screen.getByRole('button', { name: words[language].sendClipboard }));
  expect(await screen.findByText(language === 'en' ? 'Clipboard is empty' : 'الحافظة فارغة')).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
});
it('uses the client clipboard API when no desktop bridge is present', async () => {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { readText: async () => 'browser clipboard' } });
  setup(); fireEvent.click(screen.getByRole('button', { name: 'Send Clipboard' }));
  expect((await screen.findByRole('textbox') as HTMLTextAreaElement).value).toBe('browser clipboard');
});
it.each(['en', 'ar'] as const)('shows a default-on grouping toggle and persists its choice in %s', async (language) => {
  localStorage.setItem('lantern.language', language); setup();
  fireEvent.click(screen.getAllByRole('button', { name: words[language].settings })[0]!);
  const name = language === 'en' ? 'Group loose multi-file receives into a dated folder' : 'تجميع الملفات المتعددة في مجلد مؤرخ';
  const toggle = screen.getByRole('switch', { name }) as HTMLInputElement;
  expect(toggle.checked).toBe(true); fireEvent.click(toggle);
  await waitFor(() => expect(toggle.checked).toBe(false)); expect(localStorage.getItem('lantern.groupLooseFiles')).toBe('false');
});
it.each(['en', 'ar'] as const)('keeps dictionary messages in one language without slash mashups in %s', (language) => {
  for (const [key, value] of Object.entries(words[language])) {
    expect(value, key).not.toContain(' / ');
    if (language === 'en' && key !== 'language') expect(value, key).not.toMatch(/[\u0600-\u06ff]/u);
  }
});

it.each([{ count: 5, nested: false, enabled: true, grouped: true }, { count: 4, nested: false, enabled: true, grouped: false }, { count: 5, nested: true, enabled: true, grouped: false }, { count: 5, nested: false, enabled: false, grouped: false }])('groups native adapter files only for the loose batch threshold: %j', async ({ count, nested, enabled, grouped }) => {
  localStorage.setItem('lantern.groupLooseFiles', String(enabled));
  const plugin = { getAvailableStorageBytes: async () => ({ bytes: '1000000000' }), reserveReceiveFolder: vi.fn(async () => ({ folder: 'LanShare-2026-12-07_14-05 (1)' })), createDestination: vi.fn(async ({ path }: { path: string }) => ({ handle: 'sink', path })) } as unknown as AndroidStoragePlugin;
  const adapter = new AndroidStorageAdapter(plugin);
  const entries = Array.from({ length: count }, (_, fileIndex) => ({ kind: 'file' as const, path: `${nested ? 'oled/' : ''}${fileIndex}.png`, fileIndex, size: '0', mime: 'image/png' }));
  const manifest = buildManifest([...(nested ? [{ kind: 'directory' as const, path: 'oled' }] : []), ...entries]);
  await adapter.prepare({ transferId: 'native-batch', manifest, peerIdentity: 'remote', resume: false, signal: new AbortController().signal });
  await adapter.openFile(entries[0]!, { transferId: 'native-batch', attempt: 0, startOffset: 0n, resume: undefined });
  expect(plugin.createDestination).toHaveBeenCalledWith({ path: grouped ? 'LanShare-2026-12-07_14-05 (1)/0.png' : nested ? 'oled/0.png' : '0.png', size: '0', mime: 'image/png' });
  expect(plugin.reserveReceiveFolder).toHaveBeenCalledTimes(grouped ? 1 : 0);
});
it('prefers the most recently used online trusted LAN peer and ignores offline or cloud peers', () => {
  const other = { ...peer, id: 'other', name: 'Other PC' };
  const snapshot: ClientSnapshot = { ...new ClientRuntime().getSnapshot(), status: 'online', connectionRoute: 'lan', devices: [peer, other], trustedDevices: [peer, other].map((device) => ({ deviceId: device.id, name: device.name, type: device.type, os: device.os })), history: [
    { id: 'one', peerName: peer.name, direction: 'send', timestamp: 10, fileCount: 1, folderCount: 0, primaryName: 'a.txt', totalBytes: '1', status: 'complete', verified: true },
    { id: 'two', peerName: other.name, direction: 'send', timestamp: 20, fileCount: 1, folderCount: 0, primaryName: 'b.txt', totalBytes: '1', status: 'complete', verified: true },
  ] };
  expect(preferredClipboardPeer(snapshot)).toEqual(other);
  expect(preferredClipboardPeer({ ...snapshot, devices: [peer] })).toEqual(peer);
  expect(preferredClipboardPeer({ ...snapshot, connectionRoute: 'cloud' })).toBeUndefined();
  expect(preferredClipboardPeer({ ...snapshot, history: [] })).toBeUndefined();
});
it('reports unreadable clipboard content without opening a composer', async () => {
  const desktop = bridge(); vi.mocked(desktop.readClipboard!).mockRejectedValue(new Error('denied')); setup();
  fireEvent.click(screen.getByRole('button', { name: 'Send Clipboard' }));
  expect(await screen.findByText(words.en.clipboardUnavailable)).toBeTruthy(); expect(screen.queryByRole('dialog')).toBeNull();
});
