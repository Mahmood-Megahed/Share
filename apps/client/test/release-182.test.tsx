// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { ClientRuntime, type ClientModel, type ClientSnapshot } from '../src/runtime';
import type { DesktopBridge } from '../src/desktop-bridge';
import { nativeAndroid } from '../src/server-url';
import type * as ServerUrl from '../src/server-url';

vi.mock('../src/server-url', async (original) => ({ ...await original<typeof ServerUrl>(), nativeAndroid: vi.fn(() => false) }));
vi.mock('../src/android-plugins', () => ({ LanternStorage: { getBatteryOptimizationStatus: vi.fn(async () => ({ ignoring: false })) } }));
vi.mock('../src/android-native-plugins', () => ({ LanternNativeUi: { addListener: vi.fn(async () => ({ remove: vi.fn(async () => {}) })) } }));
const peer = { id: 'pc', name: 'PC', type: 'desktop' as const, os: 'Windows' };
function setup(patch: Partial<ClientSnapshot> = {}) {
  const state: ClientSnapshot = { ...new ClientRuntime().getSnapshot(), profile: peer, ...patch };
  const model = { getSnapshot: () => state, subscribe: () => () => {}, start: vi.fn(), stop: vi.fn(), createPair: vi.fn(), cancelPair: vi.fn() } as unknown as ClientModel;
  render(<App runtime={model} />);
}
beforeEach(() => {
  localStorage.clear();
  vi.mocked(nativeAndroid).mockReturnValue(false);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); this.dispatchEvent(new Event('close')); };
  window.lanternDesktop = {
    getSettings: async () => ({ downloadsFolder: 'Downloads', hotkeyEnabled: false, hotkeyRegistered: false, sendToAvailable: true, sendToEnabled: false }),
    getDiagnostics: async () => ({ version: '1.8.3', port: 8787, addresses: [], remoteReachability: 'not-tested' }),
    runQuickSelfCheck: async () => ({ health: true, downloadsWritable: false }),
    setTransferPaused: async () => {}, setTransferActive: async () => {},
    onLaunchFiles: () => () => {}, onNetworkRefresh: () => () => {}, onClipboard: () => () => {},
  } as unknown as DesktopBridge;
});
afterEach(() => { cleanup(); delete window.lanternDesktop; vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it.each(['en', 'ar'] as const)('renders all desktop Settings and diagnostic controls in %s only', async (language) => {
  localStorage.setItem('lantern.language', language); setup();
  fireEvent.click(screen.getAllByRole('button', { name: language === 'en' ? 'Settings & privacy' : 'الإعدادات والخصوصية' })[0]!);
  const dialog = screen.getByRole('dialog');
  await within(dialog).findByText('Downloads');
  for (const details of dialog.querySelectorAll('details')) fireEvent.click(details.querySelector('summary')!);
  const selfCheck = within(dialog).getByRole('heading', { name: language === 'en' ? 'Quick System Self-Check' : 'فحص سريع للاتصال' }).closest('section')!;
  fireEvent.click(within(selfCheck).getByRole('button', { name: language === 'en' ? 'Run Quick Self-Check' : 'فحص سريع للاتصال' }));
  await within(selfCheck).findByRole('button', { name: language === 'en' ? 'Copy Diagnostic Report' : 'نسخ تقرير التشخيص' });
  expect(dialog.textContent).not.toContain(' / ');
  const labels = [dialog.textContent, ...Array.from(dialog.querySelectorAll('[aria-label]'), (node) => node.getAttribute('aria-label'))].join(' ');
  if (language === 'en') expect(labels).not.toMatch(/[\u0600-\u06ff]/u);
  else for (const label of ['Duplicate files', 'Global summon hotkey', 'Check for Updates', 'Unavailable', 'Responding']) expect(labels).not.toContain(label);
  const server = within(dialog).getByLabelText(language === 'en' ? 'Signaling server URL' : 'عنوان خادم الإشارة');
  expect(server.closest('details')).toBeTruthy();
  expect(within(dialog).getAllByText(language === 'en' ? 'Signaling server URL' : 'عنوان خادم الإشارة')).toHaveLength(1);
  for (const toggle of dialog.querySelectorAll('.toggle-row')) expect(toggle.querySelectorAll('input')).toHaveLength(1);
  expect(within(dialog).queryByText(/Shortcut unavailable/u)).toBeNull();
});
it.each(['en', 'ar'] as const)('renders Android battery settings in %s only', async (language) => {
  delete window.lanternDesktop; vi.mocked(nativeAndroid).mockReturnValue(true);
  localStorage.setItem('lantern.language', language); setup();
  fireEvent.click(screen.getAllByRole('button', { name: language === 'en' ? 'Settings & privacy' : 'الإعدادات والخصوصية' })[0]!);
  const dialog = screen.getByRole('dialog');
  await within(dialog).findByText(language === 'en' ? 'Restricted' : 'مقيّد');
  expect(dialog.textContent).not.toContain(' / ');
  if (language === 'en') expect(dialog.textContent).not.toMatch(/[\u0600-\u06ff]/u);
});
it('keeps native desktop dialogs in the selected UI language', async () => {
  const setLanguage = vi.fn(async () => {});
  Object.assign(window.lanternDesktop!, { setLanguage });
  localStorage.setItem('lantern.language', 'ar'); setup();
  await waitFor(() => expect(setLanguage).toHaveBeenCalledWith('ar'));
});
it('starts fresh installs in LAN mode with immediate local TCP and preserves explicit preferences', () => {
  expect(new ClientRuntime().getSnapshot()).toMatchObject({ connectionMode: 'lan', preferLocalTcp: true });
  localStorage.setItem('lantern.connectionMode', 'auto'); localStorage.setItem('lantern.preferLocalTcp', 'false');
  expect(new ClientRuntime().getSnapshot()).toMatchObject({ connectionMode: 'auto', preferLocalTcp: false });
});
it('hides the queue when empty even when completed outcomes exist', () => {
  setup({ queue: [], queueOutcomes: [{ id: 'done', peer, name: 'done.txt', status: 'complete' }] });
  expect(screen.queryByRole('region', { name: 'Queue' })).toBeNull();
});
it.each(['Settings & privacy', 'Pair Device', 'Send Text'] as const)('keeps the %s header outside its scrolling body and closes on Escape', async (name) => {
  setup(); fireEvent.click(screen.getAllByRole('button', { name })[0]!);
  const dialog = screen.getByRole('dialog');
  const header = dialog.querySelector('.sheet-header'); const body = dialog.querySelector('.sheet-body');
  expect(header).toBeTruthy(); expect(body).toBeTruthy();
  expect(header?.parentElement).toBe(body?.parentElement);
  expect(header?.contains(within(dialog).getByRole('button', { name: 'Close' }))).toBe(true);
  expect(body?.contains(header)).toBe(false);
  fireEvent.keyDown(document, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});
it('closes only the top sheet on a backdrop click', () => {
  setup(); fireEvent.click(screen.getAllByRole('button', { name: 'Settings & privacy' })[0]!);
  const dialog = screen.getByRole('dialog');
  fireEvent.click(dialog.querySelector('.sheet-content')!); expect(screen.getByRole('dialog')).toBeTruthy();
  fireEvent.click(dialog); expect(screen.queryByRole('dialog')).toBeNull();
});
