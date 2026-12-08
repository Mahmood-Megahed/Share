// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildManifest, type SourceTree } from '@lantern/transfer-core';
import { App } from '../src/App';
import { DiagnosticsCard, StagingPreview } from '../src/composer-polish';
import { formatBytes, formatSpeed, words } from '../src/preferences';
import { sourcePreview, selectFiles } from '../src/sources';
import type { ClientModel, ClientSnapshot, TransferView } from '../src/runtime';

const peer = { id: 'peer', name: 'PC', type: 'desktop' as const, os: 'Windows' };
function model(overrides: Partial<ClientSnapshot> = {}): ClientModel {
  const state: ClientSnapshot = { devices: [peer], profile: peer, status: 'online', serverUrl: 'ws://192.168.1.8:8787/ws', active: null, incoming: null, problem: null, pairTicket: null, pairRequest: null, pairPending: null, pairMessage: null, visibility: 'network', trustedPeers: [], history: [], ...overrides };
  return { getSnapshot: () => state, subscribe: () => vi.fn(), start: vi.fn(), stop: vi.fn(), send: vi.fn(async () => {}), accept: vi.fn(async () => {}), decline: vi.fn(), cancel: vi.fn(), rename: vi.fn(), dismiss: vi.fn(), createPair: vi.fn(), joinPairCode: vi.fn(), joinPairQr: vi.fn(), respondPair: vi.fn(), cancelPair: vi.fn(), setVisibility: vi.fn(), setServerUrl: vi.fn(() => true), forgetTrusted: vi.fn(), clearHistory: vi.fn() };
}
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
function isolated(element: Element | null) {
  expect(element?.getAttribute('dir')).toBe('ltr');
  expect(element?.classList.contains('bidi-isolate')).toBe(true);
}
it('loads a timestamped clipboard PNG into the actual send composer', async () => {
  const runtime = model(); render(<App runtime={runtime} />);
  vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 11, 5, 9, 8, 7));
  const image = new File(['pixels'], 'image.png', { type: 'image/png' });
  const event = new Event('paste', { cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { files: [image], items: [], getData: () => 'text fallback' } });
  fireEvent(window, event);
  expect(screen.getByText('clipboard-20261205-090807.png')).toBeTruthy();
  expect(screen.queryByRole('textbox', { name: /text/i })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /PC.*Windows/ }));
  expect(runtime.send).toHaveBeenCalledOnce();
  const tree = vi.mocked(runtime.send).mock.calls[0]?.[0] as SourceTree;
  expect(sourcePreview(tree.sources[0]!)).toMatchObject({ name: 'clipboard-20261205-090807.png', type: 'image/png' });
});
it('isolates Arabic filenames with Latin extensions and sizes in the composer', () => {
  const tree = selectFiles([new File(['video'], 'مسار افتتاحية.mp4', { type: 'video/mp4' })]);
  render(<div dir='rtl'><StagingPreview tree={tree} language='ar' remove={vi.fn()} /></div>);
  isolated(screen.getByText('مسار افتتاحية.mp4'));
  for (const size of screen.getAllByText('5 B')) isolated(size);
});
it('isolates active ratios, speeds, current filenames, and history metadata in Arabic mode', () => {
  localStorage.setItem('lantern.language', 'ar');
  const active: TransferView = { id: 'active', peer, state: 'transferring', direction: 'receive', primaryName: 'مسار افتتاحية.mp4', fileCount: 1, folderCount: 0, totalBytes: '543330000', verified: false, progress: { transferId: 'active', state: 'transferring', bytesTransferred: 12840000n, totalBytes: 543330000n, completedPercent: 2, remainingPercent: 98, speedBytesPerSec: 18400000, etaSeconds: 30, currentFileName: 'مسار افتتاحية.mp4', currentFileIndex: 0, totalFiles: 1, verifiedFiles: 0 } };
  render(<App runtime={model({ active, history: [{ id: 'old', direction: 'receive', peerName: 'PC', primaryName: 'تسجيل.mp3', fileCount: 1, folderCount: 0, totalBytes: '1234', status: 'complete', verified: true, timestamp: 1, averageSpeed: 18400000, files: [{ path: 'تسجيل.mp3', size: '1234' }] }] })} />);
  isolated(screen.getByText('مسار افتتاحية.mp4'));
  const ratio = document.querySelector('.progress-heading strong'); isolated(ratio);
  expect(ratio?.textContent).toBe(`${formatBytes(12840000n)} / ${formatBytes(543330000n)}`);
  for (const speed of screen.getAllByText(formatSpeed(18400000, 'ar'))) isolated(speed);
  for (const name of screen.getAllByText('تسجيل.mp3')) isolated(name);
  expect(document.documentElement.dir).toBe('rtl');
});
it('isolates offer filenames and selected sizes before accepting in Arabic', () => {
  localStorage.setItem('lantern.language', 'ar');
  const manifest = buildManifest([{ kind: 'file', path: 'مسار افتتاحية.mp4', size: '1234', fileIndex: 0, mime: 'video/mp4' }]);
  render(<App runtime={model({ incoming: { peer, expiresAt: Date.now() + 60000, offer: { transferId: 'incoming', manifest, peerIdentity: peer.id, resume: false, signal: new AbortController().signal } } })} />);
  isolated(screen.getByText('مسار افتتاحية.mp4'));
  for (const size of screen.getAllByText(formatBytes(1234n))) isolated(size);
});

it.each(['en', 'ar'] as const)('keeps queued filename and status in spaced flex elements in %s', (language) => {
  localStorage.setItem('lantern.language', language);
  render(<App runtime={model({ queue: [{ id: 'queued', peer, name: 'Head & neck revision 2025.pptx' }] })} />);
  const name = screen.getByText('Head & neck revision 2025.pptx');
  const status = screen.getByText(language === 'ar' ? 'في الانتظار' : 'Queued');
  expect(name.parentElement).toBe(status.parentElement);
  expect(name.classList.contains('truncate')).toBe(true);
  expect(name.classList.contains('min-w-0')).toBe(true);
  expect(status.classList.contains('shrink-0')).toBe(true);
  expect(status.classList.contains('status-badge')).toBe(true);
  expect(status.parentElement?.classList.contains('queue-label')).toBe(true);
  expect(status.parentElement?.textContent).toBe(`Head & neck revision 2025.pptx ${status.textContent}`);
});

it.each(['en', 'ar'] as const)('shows an HTTP speed-test reason and local-host caveat in %s', async (language) => {
  const runtime = model({ connectionRoute: 'lan' });
  runtime.testLanSpeed = vi.fn(async () => { throw Object.assign(new Error('HTTP 403'), { reason: 'http', status: 403 }); });
  const { rerender } = render(<DiagnosticsCard state={runtime.getSnapshot()} runtime={runtime} language={language} copy={async () => {}} />);
  fireEvent.click(screen.getByRole('button', { name: words[language].testLanSpeed }));
  expect(await screen.findByText(/403/u)).toBeTruthy();
  runtime.testLanSpeed = vi.fn(async () => ({ megabytesPerSecond: 600, latencyMs: 1, target: 'local' as const }));
  rerender(<DiagnosticsCard state={runtime.getSnapshot()} runtime={runtime} language={language} copy={async () => {}} />);
  fireEvent.click(screen.getByRole('button', { name: words[language].testLanSpeed }));
  expect(await screen.findByText(language === 'ar' ? /الجهاز نفسه/u : /same machine/u)).toBeTruthy();
});

it('shows individual successful, cancelled and failed queue peers and retries the failed peer in one click', () => {
  const runtime = model({ queueOutcomes: [
    { id: '1', peer: { ...peer, id: 'a', name: 'Phone A' }, name: 'file.pdf', status: 'complete' },
    { id: '2', peer: { ...peer, id: 'b', name: 'Phone B' }, name: 'file.pdf', status: 'cancelled' },
    { id: '3', peer: { ...peer, id: 'c', name: 'Phone C' }, name: 'file.pdf', status: 'failed', retryId: 'failed-c' },
  ], queue: [{ id: '4', peer: { ...peer, name: 'Phone D' }, name: 'file.pdf' }] });
  runtime.retry = vi.fn(async () => {}); runtime.removeQueued = vi.fn();
  render(<App runtime={runtime} />);
  expect(screen.getByText('Succeeded')).toBeTruthy(); expect(screen.getByText('Cancelled')).toBeTruthy(); expect(screen.getByText('Failed')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' })); expect(runtime.retry).toHaveBeenCalledWith('failed-c');
  fireEvent.click(screen.getByRole('button', { name: 'Cancel Phone D' })); expect(runtime.removeQueued).toHaveBeenCalledWith('4');
});
