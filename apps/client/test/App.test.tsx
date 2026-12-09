// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App, safeHttpLink } from '../src/App';
import { historyEntryFromTransfer, type ClientModel, type ClientSnapshot, type TransferView } from '../src/runtime';
import { selectFiles } from '../src/sources';
import { TransferQueue } from '../src/transfer-queue';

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
describe('transport settings and indicator', () => {
  it.each([['en', 'Settings & privacy', 'Prefer Local TCP on LAN (Skip WebRTC wait)'], ['ar', 'الإعدادات والخصوصية', 'تفضيل النقل المحلي المباشر (أكثر استقرارًا)']] as const)('shows an on-by-default transport switch in %s and forwards changes', async (language, settings, label) => {
    localStorage.setItem('lantern.language', language);
    const runtime = model(); runtime.setPreferLocalTcp = vi.fn();
    render(<App runtime={runtime} />);
    fireEvent.click(screen.getAllByRole('button', { name: settings })[0]!);
    const toggle = screen.getByRole('switch', { name: label }) as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    fireEvent.click(toggle);
    expect(runtime.setPreferLocalTcp).toHaveBeenCalledExactlyOnceWith(false);
    expect(screen.getByText('LanShare v1.9.2')).toBeTruthy();
  });

  it('makes manual LAN TCP resume clickable after automatic reconnect expires', async () => {
    localStorage.setItem('lantern.language', 'en');
    const active: TransferView = { id: 'active', peer: device, direction: 'receive', state: 'interrupted', primaryName: 'file', fileCount: 1, folderCount: 0, totalBytes: '1000', verified: false, progress: null, transportKind: 'lan-tcp', resumable: true, reconnecting: true };
    const pending = model({ active }); pending.resume = vi.fn(async () => {});
    const view = render(<App runtime={pending} />);
    expect((screen.getByRole('button', { name: 'Resume from 0%' }) as HTMLButtonElement).disabled).toBe(true);
    const expired = model({ active: { ...active, reconnecting: false } }); expired.resume = vi.fn(async () => {});
    view.rerender(<App runtime={expired} />);
    const resume = screen.getByRole('button', { name: 'Resume from 0%' }) as HTMLButtonElement;
    expect(resume.disabled).toBe(false);
    await userEvent.click(resume);
    expect(expired.resume).toHaveBeenCalledOnce();
  });

  it.each([['p2p', 'P2P'], ['lan-tcp', 'LAN TCP']] as const)('shows the actual %s transport on the active transfer', (transportKind, label) => {
    const active: TransferView = { id: 'active', peer: device, direction: 'send', state: 'transferring', primaryName: 'file', fileCount: 1, folderCount: 0, totalBytes: '3', verified: false, progress: null, transportKind };
    render(<App runtime={model({ active })} />);
    expect(screen.getByText(label).closest('.transfer-panel')).toBeTruthy();
  });
});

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
  it('validates text-drop links and updates copy status after a completed receive', async () => {
    expect(safeHttpLink(' https://example.com/path ')).toBe('https://example.com/path');
    expect(safeHttpLink('http://127.0.0.1:8080/')).toBe('http://127.0.0.1:8080/');
    expect(safeHttpLink('javascript:alert(1)')).toBeUndefined();
    expect(safeHttpLink('data:text/html,hello')).toBeUndefined();
    expect(safeHttpLink('https://user:pass@example.com')).toBeUndefined();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const runtime = model({ history: [{ id: 'text-1', direction: 'receive', peerName: device.name, primaryName: 'text.txt', fileCount: 1, folderCount: 0, totalBytes: '19', status: 'complete', verified: true, timestamp: 1, kind: 'text', text: 'https://example.com' }] });
    render(<App runtime={runtime} />);
    expect(screen.getByRole('link', { name: 'https://example.com/' }).getAttribute('href')).toBe('https://example.com/');
    await userEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(writeText).toHaveBeenCalledWith('https://example.com');
    expect(screen.getByRole('status').textContent).toBe('Copied');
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
    expect(screen.getAllByText('5 B')).toHaveLength(2);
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
    expect(screen.queryByRole('checkbox', { name: 'Select all' })).toBeNull();
    expect((screen.getByRole('checkbox', { name: 'message.txt' }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getAllByText('2 B').length).toBeGreaterThan(0);
    expect(screen.getByText(/Request expires in/u)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Accept 1 of 1 files (2 B)' }));
    expect(runtime.accept).toHaveBeenCalledExactlyOnceWith([0], false);
  });
});
describe('receive file selection and downloads', () => {
  it.each([['en', 'Select all', '3 of 3 files selected', 'Accept', 'of', 'files'], ['ar', 'تحديد الكل', '3 من 3 ملفات محددة', 'قبول', 'من', 'ملفات']] as const)('selects every file initially and submits original indices in %s', async (language, selectAll, summary, accept, of, files) => {
    localStorage.setItem('lantern.language', language);
    const tree = selectFiles([new File(['aa'], 'a.txt'), new File(['bbb'], 'b.txt'), new File(['cccc'], 'c.txt')]);
    const runtime = model({ incoming: { peer: device, expiresAt: Date.now() + 60000, offer: { transferId: 'selection', manifest: tree.manifest, peerIdentity: device.id, resume: false, signal: new AbortController().signal } } });
    render(<App runtime={runtime} />);
    expect(screen.getByText(summary)).toBeTruthy();
    expect((screen.getByRole('checkbox', { name: 'a.txt' }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByRole('button', { name: `${accept} 3 ${of} 3 ${files} (9 B)` })).toBeTruthy();
    await userEvent.click(screen.getByRole('checkbox', { name: selectAll }));
    expect((screen.getByRole('button', { name: `${accept} 0 ${of} 3 ${files} (0 B)` }) as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(screen.getByRole('checkbox', { name: 'c.txt' }));
    expect(screen.getByText(language === 'en' ? '1 of 3 files selected' : '1 من 3 ملفات محددة')).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('4 B');
    await userEvent.click(screen.getByRole('button', { name: `${accept} 1 ${of} 3 ${files} (4 B)` }));
    expect(runtime.accept).toHaveBeenCalledExactlyOnceWith([2], false);
  });
  it.each([['en', 'image/png', 'original.png', 'Download File'], ['ar', 'image/svg+xml', 'original.svg', 'تنزيل الملف']] as const)('offers one completed %s image with its original filename and cleans its object URL', async (language, mime, name, downloadFile) => {
    localStorage.setItem('lantern.language', language);
    const create = vi.fn(() => 'blob:photo'); const revoke = vi.fn();
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: create, revokeObjectURL: revoke }));
    const file = new File(['img'], name, { type: mime });
    const active = { id: 'complete', peer: device, direction: 'receive', state: 'complete', primaryName: name, fileCount: 1, folderCount: 0, totalBytes: '3', verified: true, progress: null, downloadUrl: '/zip', receivedFiles: [{ fileIndex: 2, path: `photos/${name}`, name, size: 3, mime, file }] } as TransferView;
    const view = render(<App runtime={model({ active })} />);
    const link = await screen.findByRole('link', { name: `${downloadFile} ${name}` });
    expect(link.textContent).toBe(downloadFile);
    expect(link.getAttribute('href')).toBe('blob:photo');
    expect(link.getAttribute('download')).toBe(name);
    expect(link.getAttribute('type')).toBe(mime);
    expect(screen.getByRole('img', { name }).getAttribute('src')).toBe('blob:photo');
    expect(screen.queryByRole('link', { name: language === 'en' ? 'Download All as ZIP' : 'تنزيل الكل (ZIP)' })).toBeNull();
    view.rerender(<App runtime={model()} />);
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:photo');
    view.unmount(); expect(revoke).toHaveBeenCalledTimes(1);
  });
  it.each([['en', 'Download All as ZIP', 'Download File b.txt'], ['ar', 'تنزيل الكل (ZIP)', 'تنزيل الملف b.txt']] as const)('keeps a ZIP action for multiple files and individual compact original downloads in %s', async (language, downloadAll, downloadFile) => {
    localStorage.setItem('lantern.language', language);
    let index = 0; const revoke = vi.fn();
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: () => `blob:${++index}`, revokeObjectURL: revoke }));
    const active = { id: 'multiple', peer: device, direction: 'receive', state: 'complete', primaryName: 'a.txt', fileCount: 2, folderCount: 0, totalBytes: '2', verified: true, progress: null, downloadUrl: '/zip', receivedFiles: ['a.txt', 'b.txt'].map((name, fileIndex) => ({ fileIndex, path: name, name, size: 1, mime: 'text/plain', file: new File(['x'], name, { type: 'text/plain' }) })) } as TransferView;
    const view = render(<App runtime={model({ active })} />);
    expect(screen.getByRole('link', { name: downloadAll }).getAttribute('href')).toBe('/zip');
    fireEvent.click(screen.getByRole('button', { name: language === 'en' ? 'View received files (2)' : 'عرض الملفات المستلمة (2)' }));
    expect((await screen.findByRole('link', { name: downloadFile })).getAttribute('download')).toBe('b.txt');
    view.unmount(); expect(revoke).toHaveBeenCalledTimes(2);
  });
});

describe('composer keyboard controls', () => {
  it('appends more files and submits the chosen peer with Ctrl+Enter', async () => {
    const runtime = model(); render(<App runtime={runtime} />);
    const input = screen.getByTestId('files-input');
    fireEvent.change(input, { target: { files: [new File(['abc'], 'first.txt')] } });
    fireEvent.change(input, { target: { files: [new File(['12345'], 'second.txt')] } });
    expect(screen.getByText('8 B')).toBeTruthy();
    screen.getByRole('dialog').querySelector<HTMLButtonElement>('button.device-card')?.focus();
    fireEvent.keyDown(document, { key: 'Enter', ctrlKey: true });
    expect(runtime.send).toHaveBeenCalledOnce();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('submits staged text with Cmd+Enter and closes only the topmost sheet with Escape', async () => {
    const runtime = model(); runtime.sendText = vi.fn(async () => {});
    render(<App runtime={runtime} />);
    await userEvent.click(screen.getByRole('button', { name: 'Send Text' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'hello' } });
    screen.getByRole('dialog').querySelector<HTMLButtonElement>('button.device-card')?.focus();
    fireEvent.keyDown(document, { key: 'Enter', metaKey: true });
    expect(runtime.sendText).toHaveBeenCalledWith('hello', device);
    fireEvent.change(screen.getByTestId('files-input'), { target: { files: [new File(['a'], 'a.txt')] } });
    await userEvent.click(screen.getAllByRole('button', { name: 'Settings & privacy' })[0]!);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Settings & privacy' })).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Send to a device' })).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' }); expect(screen.queryByRole('dialog')).toBeNull();
  });
});

 describe('LAN Guest Drop and multi-peer composer', () => {
  it.each(['en', 'ar'] as const)('queues both peers with checked cards and blocks single-peer shortcuts in %s', async (language) => {
    localStorage.setItem('lantern.language', language);
    const runtime = model({ devices: [device, { ...device, id: 'second', name: 'Phone' }], active: { id: 'busy', peer: device, direction: 'send', state: 'connecting', primaryName: 'old', fileCount: 1, folderCount: 0, totalBytes: '3', verified: false, progress: null } });
    const executed: string[] = [];
    const queue = new TransferQueue(async (_tree, peer) => { executed.push(peer.id); }, () => false, () => {});
    runtime.sendMany = vi.fn((tree, peers) => queue.enqueue(tree, peers)); render(<App runtime={runtime} />);
    fireEvent.change(screen.getByTestId('files-input'), { target: { files: [new File(['new'], 'new.txt')] } });
    const first = screen.getByRole('dialog').querySelector<HTMLButtonElement>('button.device-card')!;
    fireEvent.contextMenu(first);
    await userEvent.click(screen.getByRole('button', { name: /Phone/u }));
    for (const metaKey of [true, false]) fireEvent.keyDown(document, { key: 'Enter', ctrlKey: !metaKey, metaKey });
    expect(runtime.send).not.toHaveBeenCalled(); expect(runtime.sendMany).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /Studio laptop/u }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: /Phone/u }).classList.contains('peer-checked')).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: language === 'ar' ? 'إرسال إلى 2 أجهزة' : 'Send to 2 devices' }));
    expect(runtime.sendMany).toHaveBeenCalledWith(expect.objectContaining({ manifest: expect.objectContaining({ fileCount: 1 }) }), runtime.getSnapshot().devices);
    expect(runtime.send).not.toHaveBeenCalled();
    await waitFor(() => expect(executed).toEqual([device.id, 'second']));
  });
  it('creates a LAN drop, displays its URL and countdown, and revokes on Stop Sharing', async () => {
    const request = vi.fn(async (_url: string, options?: RequestInit) => new Response(JSON.stringify(options?.method === 'POST' ? { token: 'token', ownerToken: 'owner-secret', urls: ['http://192.168.1.2:3000/drop/token'], expiresAt: Date.now() + 600000 } : {}), { status: 200 }));
    vi.stubGlobal('fetch', request);
    render(<App runtime={model({ connectionMode: 'lan', connectionRoute: 'lan' })} />);
    fireEvent.change(screen.getByTestId('files-input'), { target: { files: [new File(['hello'], 'hello.txt')] } });
    await userEvent.click(screen.getByRole('button', { name: 'Share via Direct Link' }));
    expect(await screen.findByRole('dialog', { name: 'Share via Direct Link' })).toBeTruthy();
    expect(screen.getByText('http://192.168.1.2:3000/drop/token')).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByText(/Ready to download/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Copy Link' })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Stop Sharing' }));
    await waitFor(() => expect(request).toHaveBeenCalledWith('http://localhost/api/drops/token', expect.objectContaining({ method: 'DELETE', headers: { 'X-LanShare-Owner': 'owner-secret' } })));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
  it('hides Direct Link in cloud mode and exposes queue removal and clear controls', async () => {
    const runtime = model({ connectionMode: 'cloud', connectionRoute: 'cloud', queue: [{ id: 'q', peer: device, name: 'queued.txt' }] });
    runtime.removeQueued = vi.fn(); runtime.clearQueue = vi.fn(); render(<App runtime={runtime} />);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel Studio laptop' })); expect(runtime.removeQueued).toHaveBeenCalledWith('q');
    await userEvent.click(screen.getByRole('button', { name: 'Clear queue' })); expect(runtime.clearQueue).toHaveBeenCalledOnce();
    fireEvent.change(screen.getByTestId('files-input'), { target: { files: [new File(['x'], 'x.txt')] } }); expect(screen.queryByRole('button', { name: 'Share via Direct Link' })).toBeNull();
  });
});

it.each([['en', 'send', 'Pause', 'Resume'], ['ar', 'receive', 'إيقاف مؤقت', 'استكمال']] as const)('exposes manual HTTP pause and resume in %s for %s', (language, direction, pauseLabel, resumeLabel) => {
  localStorage.setItem('lantern.language', language);
  const active: TransferView = { id: 'http', peer: device, direction, state: 'transferring', primaryName: 'folder/file', fileCount: 1, folderCount: 1, totalBytes: '1000', verified: false, progress: null, transportKind: 'lan-http' };
  const runtime = model({ active }); runtime.pause = vi.fn();
  const view = render(<App runtime={runtime} />);
  fireEvent.click(screen.getByRole('button', { name: pauseLabel })); expect(runtime.pause).toHaveBeenCalledOnce();
  const paused = model({ active: { ...active, paused: true } }); paused.resume = vi.fn(async () => {});
  view.rerender(<App runtime={paused} />);
  expect(screen.queryByRole('button', { name: pauseLabel })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: resumeLabel })); expect(paused.resume).toHaveBeenCalledOnce();
});


it.each([['en', 'Retry'], ['ar', 'إعادة المحاولة']] as const)('retries a failed outgoing payload with one click in %s', (language, label) => {
  localStorage.setItem('lantern.language', language);
  const active: TransferView = { id: 'retry-id', peer: device, direction: 'send', state: 'failed', retryable: true, primaryName: 'file.txt', fileCount: 1, folderCount: 0, totalBytes: '5', verified: false, progress: null };
  const runtime = model({ active }); runtime.retry = vi.fn(async () => {}); render(<App runtime={runtime} />);
  fireEvent.click(screen.getByRole('button', { name: label })); expect(runtime.retry).toHaveBeenCalledExactlyOnceWith('retry-id');
});

it('shows independent progress cards and targets pause, resume and cancel to the selected transfer', () => {
  const base: TransferView = { id: 'first', peer: { ...device, name: 'Peer One' }, direction: 'send', state: 'transferring', primaryName: 'file.bin', fileCount: 1, folderCount: 0, totalBytes: '100', verified: false, progress: null, transportKind: 'lan-http' };
  const runtime = model({ transfers: [base, { ...base, id: 'second', peer: { ...device, id: 'other', name: 'Peer Two' }, paused: true }] });
  runtime.pause = vi.fn(); runtime.resume = vi.fn(async () => {});
  render(<App runtime={runtime} />);
  const first = screen.getByText('Peer One').closest('section')!;
  const second = screen.getByText('Peer Two').closest('section')!;
  expect(first.querySelector('[role="progressbar"]')).toBeTruthy(); expect(second.querySelector('[role="progressbar"]')).toBeTruthy();
  fireEvent.click([...first.querySelectorAll('button')].find((button) => button.textContent === 'Pause')!);
  fireEvent.click([...second.querySelectorAll('button')].find((button) => button.textContent === 'Resume')!);
  fireEvent.click([...first.querySelectorAll('button')].find((button) => button.textContent === 'Cancel')!);
  expect(runtime.pause).toHaveBeenCalledExactlyOnceWith('first'); expect(runtime.resume).toHaveBeenCalledExactlyOnceWith('second'); expect(runtime.cancel).toHaveBeenCalledExactlyOnceWith('first');
});
