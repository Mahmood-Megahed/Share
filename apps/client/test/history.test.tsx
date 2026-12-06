// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { canForwardHistory, filterHistory, forwardHistory, formatLanSavings, readLanSavings, recordCompletedLanTransfer, resetLanSavings } from '../src/history';
import { ClientRuntime, type ClientModel, type ClientSnapshot, type TransferHistoryEntry, type TransferView } from '../src/runtime';
import type { AndroidStoragePlugin } from '../src/android-plugins';
import type { AndroidClientBridge } from '../src/android-shares';

const peer = { id: 'peer', name: 'Studio', type: 'laptop' as const, os: 'Windows' };
const file: TransferHistoryEntry = { id: 'file', direction: 'receive', peerName: 'Studio', status: 'complete', verified: true, timestamp: 1, fileCount: 1, folderCount: 0, primaryName: 'Photo.PNG', totalBytes: '5', publishedUri: 'content://downloads/1' };
const text: TransferHistoryEntry = { ...file, id: 'text', kind: 'text', text: 'مرحبا hello', primaryName: 'text.txt', peerName: 'Phone' };
function model(history = [file, text]): ClientModel {
  const snapshot: ClientSnapshot = { devices: [peer], profile: peer, status: 'online', serverUrl: '', active: null, incoming: null, problem: null, pairTicket: null, pairRequest: null, pairPending: null, pairMessage: null, visibility: 'network', trustedPeers: [], history, lanBytesSaved: '1420000000' };
  return { getSnapshot: () => snapshot, subscribe: () => () => {}, start: vi.fn(), stop: vi.fn(), send: vi.fn(async () => {}), sendText: vi.fn(async () => {}), accept: vi.fn(async () => {}), decline: vi.fn(), cancel: vi.fn(), rename: vi.fn(), dismiss: vi.fn(), createPair: vi.fn(), joinPairCode: vi.fn(), joinPairQr: vi.fn(), respondPair: vi.fn(), cancelPair: vi.fn(), setVisibility: vi.fn(), setServerUrl: () => true, forgetTrusted: vi.fn(), clearHistory: vi.fn(), resetLanBytesSaved: vi.fn() };
}
function bridge(storage: Partial<AndroidStoragePlugin>): AndroidClientBridge {
  return { storage, share: { addListener: async () => ({ remove: async () => {} }), getPendingSharedFiles: async () => ({ batches: [] }) }, ui: { addListener: async () => ({ remove: async () => {} }), setBackHandlerEnabled: async () => {}, haptic: async () => {} } } as unknown as AndroidClientBridge;
}
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); this.dispatchEvent(new Event('close')); };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('searchable history and forwarding', () => {
  it.each(['all', 'files', 'text'] as const)('filters %s entries', (filter) => {
    expect(filterHistory([file, text], filter, '').map((entry) => entry.id)).toEqual(filter === 'all' ? ['file', 'text'] : filter === 'files' ? ['file'] : ['text']);
  });
  it.each([[' photo.png ', 'file'], ['STUDIO', 'file'], ['HELLO', 'text'], ['مرحبا', 'text']] as const)('matches filename, peer or snippet: %s', (query, id) => {
    expect(filterHistory([file, text], 'all', query).map((entry) => entry.id)).toEqual([id]);
  });
  it('combines type and query and finds entries beyond the previous eight-row limit', () => {
    expect(filterHistory([file, text], 'files', 'hello')).toEqual([]);
    const history = Array.from({ length: 12 }, (_, i) => ({ ...file, id: String(i), primaryName: `item-${i}` }));
    render(<App runtime={model(history)} />);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search history' }), { target: { value: 'item-11' } });
    expect(screen.getByText('item-11')).toBeTruthy();
    expect(screen.queryByText('item-0')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Text' }));
    expect(screen.getByText('No matching transfers')).toBeTruthy();
  });
  it('pre-fills text exactly and waits for a peer tap before sending', async () => {
    const runtime = model([text]); render(<App runtime={runtime} />);
    fireEvent.click(screen.getByRole('button', { name: 'Load in Composer' }));
    const input = await screen.findByRole('textbox');
    expect((input as HTMLTextAreaElement).value).toBe(text.text);
    expect(runtime.sendText).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Studio/u }));
    expect(runtime.sendText).toHaveBeenCalledWith(text.text, peer);
  });
  it('excludes sent, failed, unverified and missing-URI files from forwarding', async () => {
    for (const entry of [{ ...file, direction: 'send' as const }, { ...file, status: 'failed' as const }, { ...file, verified: false }, { ...file, publishedUri: '' }]) expect(canForwardHistory(entry, true)).toBe(false);
    expect(canForwardHistory(file, false)).toBe(false);
    await expect(forwardHistory({ ...file, publishedUri: '' }, {} as AndroidStoragePlugin)).rejects.toThrow('unavailable');
  });
  it('stages the published Android URI directly in the file composer', async () => {
    const registerSharedFiles = vi.fn(async () => ({ entries: [{ kind: 'file' as const, handle: 'source', path: 'Photo.PNG', size: '5', mime: 'image/png' }] }));
    const releaseSource = vi.fn(async () => {});
    const runtime = model([file]);
    render(<App runtime={runtime} androidBridge={bridge({ registerSharedFiles, releaseSource })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Forward' }));
    expect(await screen.findByRole('dialog', { name: 'Send to a device' })).toBeTruthy();
    expect(registerSharedFiles).toHaveBeenCalledWith({ uris: [file.publishedUri] });
    expect(runtime.send).not.toHaveBeenCalled();
  });
  it('reports moved or deleted Android files without opening a composer', async () => {
    render(<App runtime={model([file])} androidBridge={bridge({ registerSharedFiles: vi.fn(async () => { throw new Error('FileNotFound'); }) })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Forward' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('moved or deleted'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('offers Arabic controls, localized savings and a Settings reset', () => {
    const runtime = model(); render(<App runtime={runtime} />);
    expect(screen.getByText('1.42 GB transferred offline • 0 MB mobile data')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'العربية' }));
    expect(screen.getByRole('button', { name: 'الكل' })).toBeTruthy();
    expect(screen.getByRole('searchbox', { name: 'البحث في السجل' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'إعادة إرسال' })).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: /الإعدادات/u })[0] as HTMLElement);
    fireEvent.click(screen.getByRole('button', { name: 'إعادة تعيين العداد' }));
    expect(runtime.resetLanBytesSaved).toHaveBeenCalledOnce();
  });
});

describe('persistent LAN savings', () => {
  const completed = { id: 'one', direction: 'send' as const, state: 'complete' as const, verified: true, totalBytes: '1000' };
  it('counts verified sent and received payload bytes exactly once across module reloads', async () => {
    expect(recordCompletedLanTransfer(completed)).toBe('1000');
    expect(recordCompletedLanTransfer(completed)).toBe('1000');
    vi.resetModules();
    const reloaded = await import('../src/history');
    expect(reloaded.readLanSavings().lanBytesSaved).toBe('1000');
    expect(reloaded.recordCompletedLanTransfer(completed)).toBe('1000');
    expect(reloaded.recordCompletedLanTransfer({ ...completed, direction: 'receive', totalBytes: '23' })).toBe('1023');
  });
  it.each(['interrupted', 'cancelled', 'failed', 'partial-failure', 'transferring'] as const)('ignores %s until verified completion', (state) => {
    expect(recordCompletedLanTransfer({ ...completed, state })).toBe('0');
    expect(recordCompletedLanTransfer({ ...completed, verified: false })).toBe('0');
    expect(recordCompletedLanTransfer(completed)).toBe('1000');
  });
  it('retains deduplication receipts after reset and history clearing', () => {
    recordCompletedLanTransfer(completed); resetLanSavings();
    new ClientRuntime().clearHistory();
    expect(recordCompletedLanTransfer(completed)).toBe('0');
    expect(recordCompletedLanTransfer({ ...completed, id: 'two' })).toBe('1000');
  });
  it('counts file, folder and UTF-8 text totals through actual runtime completion hooks', () => {
    const runtime = new ClientRuntime();
    const hooks = runtime as unknown as { patch(update: Partial<ClientSnapshot>): void; active(update: Partial<TransferView>): void };
    for (const [index, summary] of [{ fileCount: 1, folderCount: 0, totalBytes: '1000' }, { fileCount: 2, folderCount: 1, totalBytes: '2000' }, { fileCount: 1, folderCount: 0, kind: 'text' as const, totalBytes: String(new TextEncoder().encode('مرحبا').byteLength) }].entries()) {
      hooks.patch({ active: { ...summary, id: String(index), peer, primaryName: 'payload', direction: index === 1 ? 'receive' : 'send', state: 'interrupted', verified: false, progress: null } });
      hooks.active({ state: 'complete', verified: false }); hooks.active({ verified: true }); hooks.active({ verified: true });
    }
    expect(runtime.getSnapshot().lanBytesSaved).toBe('3010');
    expect(new ClientRuntime().getSnapshot().lanBytesSaved).toBe('3010');
    runtime.resetLanBytesSaved(); expect(runtime.getSnapshot().lanBytesSaved).toBe('0');
  });
  it('handles corrupt storage, invalid byte totals and totals beyond safe integers', () => {
    localStorage.setItem('lantern.lanBytesSaved', '{bad'); expect(readLanSavings().lanBytesSaved).toBe('0');
    expect(recordCompletedLanTransfer({ ...completed, totalBytes: '-1' })).toBe('0');
    expect(recordCompletedLanTransfer({ ...completed, totalBytes: '9007199254740993' })).toBe('9007199254740993');
  });
  it('formats English and Arabic and zero cleanly', () => {
    expect(formatLanSavings('1420000000', 'en')).toBe('1.42 GB transferred offline • 0 MB mobile data');
    expect(formatLanSavings('1420000000', 'ar')).toBe('تم نقل 1.42 GB محليًا • 0 MB من الباقة');
    expect(formatLanSavings('0', 'en')).toBe('0 B transferred offline • 0 MB mobile data');
  });
});

describe('installable web manifest', () => {
  const publicPath = `${process.cwd()}/apps/client/public`;
  const manifest = JSON.parse(readFileSync(`${publicPath}/manifest.webmanifest`, 'utf8'));
  it('declares standalone LanShare identity, scope and matching theme colors', () => {
    expect(manifest).toMatchObject({ id: '/', name: 'LanShare', short_name: 'LanShare', start_url: '/', scope: '/', display: 'standalone', theme_color: '#101619', background_color: '#101619' });
  });
  it('ships correctly sized real PNGs and a scalable SVG', () => {
    for (const size of [192, 512]) {
      const icon = manifest.icons.find((item: { sizes: string }) => item.sizes === `${size}x${size}`);
      expect(icon).toMatchObject({ type: 'image/png', purpose: 'any' });
      const png = readFileSync(`${publicPath}${icon.src}`);
      expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      expect(png.readUInt32BE(16)).toBe(size); expect(png.readUInt32BE(20)).toBe(size);
    }
    const svg = manifest.icons.find((item: { type: string }) => item.type === 'image/svg+xml');
    expect(svg.sizes).toBe('any');
    expect(readFileSync(`${publicPath}${svg.src}`, 'utf8')).toContain('<svg');
  });
  it('links manifest and touch icon in the HTML with a matching theme', () => {
    const html = readFileSync(`${process.cwd()}/apps/client/index.html`, 'utf8');
    const document = new DOMParser().parseFromString(html, 'text/html');
    expect(document.querySelector('link[rel="manifest"]')?.getAttribute('href')).toBe('/manifest.webmanifest');
    expect(document.querySelector('meta[name="theme-color"]')?.getAttribute('content')).toBe(manifest.theme_color);
    expect(document.querySelector('link[rel="apple-touch-icon"]')?.getAttribute('href')).toBe('/icons/lanshare-192.png');
  });
});
