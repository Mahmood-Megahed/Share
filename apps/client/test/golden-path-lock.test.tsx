// @vitest-environment jsdom
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { connectionRoute } from '../src/server-url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { ClientRuntime, type ClientModel, type ClientSnapshot, type TransferView } from '../src/runtime';
import { words } from '../src/preferences';

const peer = { id: 'remote', name: 'Remote PC', type: 'desktop' as const, os: 'Windows' };
function setup(active: TransferView | null = null) {
  const snapshot: ClientSnapshot = { ...new ClientRuntime().getSnapshot(), active };
  const runtime = { getSnapshot: () => snapshot, subscribe: () => () => {}, start: () => {}, stop: () => {}, pause: vi.fn(), cancel: vi.fn(), retry: vi.fn() } as unknown as ClientModel;
  const view = render(<App runtime={runtime} />);
  return { ...view, runtime };
}
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }));
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); this.dispatchEvent(new Event('close')); };
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function qrHost(urls: string[]) {
  const snapshot: ClientSnapshot = { ...new ClientRuntime().getSnapshot(), status: 'online', connectionRoute: 'lan', serverUrl: 'ws://127.0.0.1:9876/ws' };
  const runtime = { getSnapshot: () => snapshot, subscribe: () => () => {}, start: () => {}, stop: () => {}, cancelPair: () => {} } as unknown as ClientModel;
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    requests.push(input);
    if (input === 'http://127.0.0.1:9876/healthz') return new Response('{"guestReceive":true}');
    if (input.endsWith('/api/lan-info')) return new Response(JSON.stringify({ urls }));
    if (input === 'http://127.0.0.1:9876/api/drops' && init?.method === 'POST') return new Response(JSON.stringify({ token: 'd'.repeat(32), ownerToken: 'o'.repeat(32), urls: urls.map((url) => `${url}/drop/${'d'.repeat(32)}`), expiresAt: Date.now() + 600_000 }), { status: 201 });
    if (input === 'http://127.0.0.1:9876/api/guest-receive' && init?.method === 'POST') return new Response(JSON.stringify({ token: 'r'.repeat(32), ownerSecret: 'o'.repeat(32), url: `${urls[0]}/guest-receive/${'r'.repeat(32)}`, expiresAt: Date.now() + 600_000 }), { status: 201 });
    if (input.endsWith('/status')) return new Response('{"offers":[]}');
    return new Response('{}', { status: 404 });
  });
  return { runtime, requests };
}
describe('Golden Path Lock — QR and session regressions', () => {
  it.each(['ws://[::1]:8787/ws', 'ws://[::ffff:127.0.0.1]:8787/ws'])('classifies %s as LAN without requiring HTTPS', (endpoint) => {
    expect(connectionRoute(endpoint)).toBe('lan');
  });
  it('accepts a loopback-advertised pairing token on the connected LAN hub without accepting another LAN server', () => {
    const runtime = new ClientRuntime(); const joinPair = vi.fn();
    Object.assign(runtime, { endpoint: 'ws://192.168.1.20:8787/ws', client: { joinPair, stop: () => {} } });
    try {
      runtime.joinPairQr(`lantern://pair?server=${encodeURIComponent('ws://127.0.0.1:8787/ws')}&token=${'a'.repeat(43)}`);
      expect(runtime.getSnapshot().pairMessage).toBe('pairPending');
      expect(joinPair).toHaveBeenCalledExactlyOnceWith({ token: 'a'.repeat(43) });
      for (const server of ['ws://192.168.1.30:8787/ws', 'ws://127.0.0.1:9999/ws', 'wss://signal.example/ws']) {
        runtime.joinPairQr(`lantern://pair?server=${encodeURIComponent(server)}&token=${'a'.repeat(43)}`);
        expect(runtime.getSnapshot().pairMessage).toBe('invalidQr');
      }
    } finally { runtime.stop(); }
  });
  it.each([1, 2])('Open on Phone renders a selector only for multiple LAN addresses (%i)', async (count) => {
    const urls = ['http://192.168.1.20:9876', 'http://192.168.1.21:9876'].slice(0, count);
    const { runtime, requests } = qrHost(urls); render(<App runtime={runtime} />);
    fireEvent.click(await screen.findByRole('button', { name: words.en.openPhone }));
    const dialog = screen.getByRole('dialog', { name: words.en.openPhone });
    expect(dialog.querySelectorAll('select')).toHaveLength(count > 1 ? 1 : 0);
    expect(dialog.textContent).not.toContain('Phone browsers need HTTPS');
    expect(requests).toContain('http://127.0.0.1:9876/api/lan-info');
    expect(await within(dialog).findByRole('img', { name: words.en.openPhone })).toBeTruthy();
    if (count > 1) fireEvent.change(within(dialog).getByRole('combobox'), { target: { value: urls[1] + '/' } });
    expect(dialog.textContent).toContain(urls[count - 1]!);
  });
  it('creates a Send link against the active server and switches Receive tabs without closing the dialog', async () => {
    const { runtime, requests } = qrHost(['http://192.168.1.20:9876']); render(<App runtime={runtime} />);
    await screen.findByRole('button', { name: words.en.qrTransfer });
    fireEvent.change(screen.getByTestId('files-input'), { target: { files: [new File(['abcd'], 'phone.txt')] } });
    fireEvent.click(screen.getByRole('button', { name: 'Share via Direct Link' }));
    const dialog = await screen.findByRole('dialog', { name: words.en.qrTransfer });
    expect(requests).toContain('http://127.0.0.1:9876/api/drops');
    expect(dialog.querySelector('select')).toBeNull();
    fireEvent.click(within(dialog).getByRole('tab', { name: words.en.receiveQr }));
    expect(await within(dialog).findByRole('button', { name: words.en.stopReceiving })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('tab', { name: words.en.sendQr }));
    expect(within(dialog).getByRole('button', { name: 'Stop Sharing' })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('tab', { name: words.en.receiveQr }));
    expect(requests.filter((url) => url.endsWith('/api/guest-receive'))).toHaveLength(1);
  });
  it('ignores queued cleanup close events after showModal reopens in StrictMode', async () => {
    const closed: HTMLDialogElement[] = [];
    HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); closed.push(this); };
    const { runtime } = qrHost([]); render(<StrictMode><App runtime={runtime} /></StrictMode>);
    fireEvent.click(screen.getAllByRole('button', { name: words.en.settings })[0]!);
    const dialog = screen.getByRole('dialog'); expect(closed).toContain(dialog);
    act(() => { for (const target of closed.splice(0)) target.dispatchEvent(new Event('close')); });
    expect(screen.getByRole('dialog')).toBe(dialog);
    fireEvent.click(within(dialog).getByRole('button', { name: words.en.close }));
    act(() => { for (const target of closed.splice(0)) target.dispatchEvent(new Event('close')); });
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: words.en.settings })[0]!);
    act(() => { for (const target of closed.splice(0)) target.dispatchEvent(new Event('close')); });
    expect(screen.getByRole('dialog').hasAttribute('open')).toBe(true);
  });
  it('closes with animation and immediately reopens a responsive Sheet', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Desktop');
    const { runtime } = qrHost([]); render(<App runtime={runtime} />);
    fireEvent.click(screen.getAllByRole('button', { name: words.en.settings })[0]!);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: words.en.close }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(screen.getAllByRole('button', { name: words.en.settings })[0]!);
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('Golden Path Lock — home, language and modal structure', () => {
  it('starts in LAN only with local TCP, hides an empty queue and has no redundant device selector', () => {
    const { container } = setup();
    expect(new ClientRuntime().getSnapshot()).toMatchObject({ connectionMode: 'lan', preferLocalTcp: true });
    expect(screen.queryByRole('region', { name: 'Queue' })).toBeNull();
    expect(container.querySelector('select')).toBeNull();
  });
  it.each(['en', 'ar'] as const)('opens Advanced and nested Diagnostics in %s with a fixed header and one language', (language) => {
    localStorage.setItem('lantern.language', language); setup();
    fireEvent.click(screen.getAllByRole('button', { name: words[language].settings })[0]!);
    const dialog = screen.getByRole('dialog');
    const advanced = within(dialog).getByText(words[language].advanced, { selector: 'summary' });
    fireEvent.click(advanced); expect(advanced.parentElement?.hasAttribute('open')).toBe(true);
    const diagnostics = within(dialog).getByText(words[language].diagnostics, { selector: 'summary' });
    fireEvent.click(diagnostics); expect(diagnostics.parentElement?.hasAttribute('open')).toBe(true);
    expect(dialog.textContent).not.toContain(' / ');
    if (language === 'en') expect(dialog.textContent).not.toMatch(/[\u0600-\u06ff]/u);
    const header = dialog.querySelector('.sheet-header'); const body = dialog.querySelector('.sheet-body');
    expect(header?.parentElement).toBe(body?.parentElement); expect(body?.contains(header)).toBe(false);
  });
});

describe('Golden Path Lock — transfer recovery UI', () => {
  it.each(['en', 'ar'] as const)('keeps reconnecting progress, Pause and Cancel visible in %s without a failure flash', (language) => {
    localStorage.setItem('lantern.language', language);
    setup({ id: 'blip', peer, direction: 'send', state: 'transferring', reconnecting: true, transportKind: 'lan-http', fileCount: 48, folderCount: 0, primaryName: 'file.bin', totalBytes: '100', verified: false, progress: null });
    expect(screen.getByRole('region', { name: words[language].reconnecting })).toBeTruthy();
    expect(screen.queryByText(words[language].failed)).toBeNull();
    expect(screen.getByRole('button', { name: words[language].cancel })).toBeTruthy();
    expect(screen.getByRole('button', { name: language === 'en' ? 'Pause' : 'إيقاف مؤقت' })).toBeTruthy();
  });
  it.each(['en', 'ar'] as const)('shows the completed and failed file counts and Retry in %s', (language) => {
    localStorage.setItem('lantern.language', language);
    setup({ id: 'partial', peer, direction: 'send', state: 'partial-failure', retryable: true, batch: { completed: Array.from({ length: 46 }, (_, index) => index), failed: [46, 47], canceled: [] }, fileCount: 48, folderCount: 0, primaryName: 'file.bin', totalBytes: '100', verified: false, progress: null });
    expect(screen.getByText(language === 'en' ? '46 of 48 sent • 2 failed' : 'تم إرسال 46 من 48 • فشل 2')).toBeTruthy();
    expect(screen.getByRole('button', { name: words[language].retry })).toBeTruthy();
  });
});
