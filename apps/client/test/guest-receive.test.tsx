// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { ClientRuntime } from '../src/runtime';
import { words } from '../src/preferences';

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); this.dispatchEvent(new Event('close')); };
});
afterEach(() => { cleanup(); delete window.lanternDesktop; vi.unstubAllGlobals(); vi.restoreAllMocks(); });
function setup(capability = true, options: { android?: boolean; expiresIn?: number; noSpace?: boolean } = {}) {
  const runtime = new ClientRuntime(); vi.spyOn(runtime, 'start').mockImplementation(() => {}); vi.spyOn(runtime, 'stop').mockImplementation(() => {});
  const original = runtime.getSnapshot;
  let previous = original();
  let online = { ...previous, status: 'online' as const, connectionRoute: 'lan' as const, serverUrl: 'ws://127.0.0.1:9876/ws' };
  vi.spyOn(runtime, 'getSnapshot').mockImplementation(() => {
    const current = original();
    if (current !== previous) { previous = current; online = { ...current, status: 'online', connectionRoute: 'lan', serverUrl: 'ws://127.0.0.1:9876/ws' }; }
    return online;
  });
  let state = 'pending'; let receivedBytes = 0; let offers = false; let stopped = false;
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/healthz')) return new Response(JSON.stringify({ status: 'ok', guestReceive: capability }));
    if (url.endsWith('/api/lan-info')) return new Response(JSON.stringify({ urls: [] }));
    if (url.endsWith('/api/guest-receive') && init?.method === 'POST') return new Response(JSON.stringify({ token: 't'.repeat(32), ownerSecret: 'o'.repeat(32), url: 'http://192.168.1.20:9876/guest-receive/' + 't'.repeat(32), expiresAt: Date.now() + (options.expiresIn ?? 600_000) }), { status: 201 });
    if (url.endsWith('/decision')) { state = JSON.parse(String(init?.body)).accept ? 'approved' : 'declined'; return new Response('{}'); }
    if (init?.method === 'DELETE') { stopped = true; return new Response('{}'); }
    if (url.endsWith('/status')) return new Response(JSON.stringify({ offers: offers ? [{ offerId: 'offer', senderLabel: 'Safari iPhone', state, receivedBytes, totalBytes: 4, files: [{ name: 'عربي.txt', size: 4, receivedBytes, ...(state === 'completed' ? { sha256: 'a'.repeat(64), savedPath: 'D:/LanShare/عربي.txt' } : {}) }] }] : [] }));
    return new Response('{}', { status: 404 });
  }));
  render(<App runtime={runtime} />);
  return { runtime, setOffer: () => { offers = true; }, progress: () => { state = 'uploading'; receivedBytes = 2; }, complete: () => { state = 'completed'; receivedBytes = 4; }, stopped: () => stopped };
}
it.each(['en', 'ar'] as const)('renders QR tabs and keeps receiving after X and Escape in %s', async (language) => {
  localStorage.setItem('lantern.language', language); const host = setup(); const t = words[language];
  fireEvent.click(await screen.findByRole('button', { name: t.qrTransfer }));
  expect(screen.getByRole('tab', { name: t.sendQr })).toBeTruthy();
  fireEvent.click(screen.getByRole('tab', { name: t.receiveQr }));
  expect(await screen.findByRole('button', { name: t.stopReceiving })).toBeTruthy();
  expect(screen.getByRole('dialog').textContent).not.toContain(' / ');
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: t.close }));
  expect(host.stopped()).toBe(false); fireEvent.click(screen.getByRole('button', { name: t.activeReceive }));
  fireEvent.keyDown(document, { key: 'Escape' }); expect(screen.queryByRole('dialog')).toBeNull(); expect(host.stopped()).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: t.activeReceive })); fireEvent.click(screen.getByRole('button', { name: t.stopReceiving }));
  await waitFor(() => expect(screen.queryByRole('button', { name: t.activeReceive })).toBeNull()); expect(host.stopped()).toBe(true);
});
it('prompts in the background, approves a guest and records completed receive history', async () => {
  const host = setup(); const t = words.en;
  fireEvent.click(await screen.findByRole('button', { name: t.qrTransfer })); fireEvent.click(screen.getByRole('tab', { name: t.receiveQr }));
  await screen.findByRole('button', { name: t.stopReceiving }); fireEvent.keyDown(document, { key: 'Escape' }); host.setOffer();
  const approval = await screen.findByRole('dialog', { name: t.guestApproval }, { timeout: 2500 });
  expect(within(approval).getByText('Safari iPhone')).toBeTruthy(); expect(within(approval).getByText('عربي.txt')).toBeTruthy();
  fireEvent.click(within(approval).getByRole('button', { name: t.receiveAccept })); host.progress();
  await waitFor(() => expect(screen.getByRole('progressbar', { name: t.receiveUploading }).getAttribute('aria-valuenow')).toBe('50'), { timeout: 2500 });
  host.complete(); await waitFor(() => expect(host.runtime.getSnapshot().history[0]).toMatchObject({ direction: 'receive', primaryName: 'عربي.txt', status: 'complete', savedPaths: ['D:/LanShare/عربي.txt'] }), { timeout: 2500 });
  expect(localStorage.getItem('lantern.history')).toContain('عربي.txt');
});
it('hides receive capability for a legacy LAN host', async () => {
  setup(false); await waitFor(() => expect(fetch).toHaveBeenCalled()); expect(screen.queryByRole('button', { name: words.en.qrTransfer })).toBeNull();
});
