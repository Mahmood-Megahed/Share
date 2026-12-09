// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { selectFiles } from '../src/sources';
import { appendStaged, removeStaged, ThumbnailUrls } from '../src/staging';
import { DiagnosticsCard, StagingPreview } from '../src/composer-polish';
import { diagnosticSummary, diagnosticsPayload, safeDiagnosticUrl } from '../src/diagnostics';
import { playChime, saveSoundEffects, soundEffectsEnabled } from '../src/sounds';
import type { ClientModel, ClientSnapshot } from '../src/runtime';

beforeEach(() => { localStorage.clear(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const files = () => selectFiles([new File(['abc'], 'a.png', { type: 'image/png' }), new File(['12345'], 'b.txt')]);
describe('batch staging', () => {
  it('removes a file and updates manifest count, indices and total bytes', () => {
    const tree = files();
    const next = removeStaged(tree, 'a.png');
    expect(next?.manifest.fileCount).toBe(1);
    expect(next?.manifest.totalBytes).toBe(5n);
    expect(next?.manifest.entries).toEqual([expect.objectContaining({ path: 'b.txt', fileIndex: 0 })]);
    expect(removeStaged(next!, 'b.txt')).toBeNull();
  });
  it('appends duplicate names without losing either file', () => {
    const tree = appendStaged(files(), files());
    expect(tree.manifest.fileCount).toBe(4); expect(tree.manifest.totalBytes).toBe(16n);
  });
  it('revokes removed URLs once and clears every remaining URL', () => {
    const create = vi.fn().mockReturnValueOnce('blob:a').mockReturnValueOnce('blob:b');
    const revoke = vi.fn(); URL.createObjectURL = create; URL.revokeObjectURL = revoke;
    const urls = new ThumbnailUrls(); urls.create(new Blob()); urls.create(new Blob());
    urls.remove('blob:a'); urls.remove('blob:a'); urls.clear(); urls.clear();
    expect(revoke.mock.calls).toEqual([['blob:a'], ['blob:b']]);
  });
  it('revokes an image preview on removal and unmount, including clear/send lifecycles', async () => {
    URL.createObjectURL = vi.fn(() => 'blob:preview'); URL.revokeObjectURL = vi.fn();
    const tree = files(); const remove = vi.fn();
    const view = render(<StagingPreview tree={tree} language='en' remove={remove} />);
    await waitFor(() => expect(view.container.querySelector('img')?.src).toBe('blob:preview'));
    fireEvent.click(screen.getByRole('button', { name: 'Remove a.png' })); expect(remove).toHaveBeenCalledWith('a.png');
    const next = removeStaged(tree, 'a.png');
    view.rerender(<StagingPreview tree={next!} language='en' remove={remove} />);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview');
    view.rerender(<StagingPreview tree={files()} language='en' remove={remove} />);
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledTimes(2));
    view.unmount(); expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
  });
});
describe('diagnostics privacy', () => {
  it.each(['en', 'ar'] as const)('shows the last stage breakdown and failure status in %s', (language) => {
    const state = { status: 'online', serverUrl: '', devices: [], active: null, lastTransferTiming: { handshakeMs: 12, networkTransferMs: 234, hashAndPublishMs: 56, fileCount: 48, effectiveMBps: 7.89, transport: 'Direct LAN HTTP', status: 'failed', executions: [{ path: 'kotlin-range-download', streams: 4, bufferBytes: 262144, bytesPerSecond: 0, networkReadMs: 123, diskWriteMs: 45 }] } } as unknown as ClientSnapshot;
    render(<DiagnosticsCard state={state} runtime={{} as ClientModel} language={language} copy={async () => {}} />);
    fireEvent.click(screen.getByText(language === 'en' ? 'Connection Diagnostics' : 'فحص الاتصال', { selector: 'summary' }));
    const region = screen.getByRole('region', { name: language === 'en' ? 'Last LAN transfer timing' : 'توقيت آخر نقل محلي' });
    for (const text of ['12.0 ms', '234.0 ms', '56.0 ms', '7.89 MB/s', language === 'en' ? 'Transfer failed' : 'فشل النقل']) expect(region.textContent).toContain(text);
    for (const text of ['kotlin-range-download', '4', '256 KiB', '123.0 ms', '45.0 ms']) expect(region.textContent).toContain(text);
    expect(region.textContent).not.toContain(' / ');
  });
  it('copies only allowlisted health fields and sanitized endpoints', () => {
    const state = { status: 'online', hostingOffline: true, serverUrl: 'wss://user:password@host.example/private-token?token=secret#pair', devices: [{ id: 'private-peer-id' }], pairTicket: { code: '0427', qrPayload: 'private-qr' }, trustedPeers: [{ token: 'trust-secret' }] } as unknown as ClientSnapshot;
    const summary = diagnosticSummary(state, ['http://192.168.1.2:8787/?key=private', 'http://192.168.1.2:8787/'], true);
    expect(summary.route).toBe('Hosting Offline'); expect(summary.peers).toBe(1);
    expect(summary.localIPs).toEqual(['192.168.1.2']);
    expect(summary.websocket).toBe('wss://host.example/ws');
    const payload = diagnosticsPayload(summary);
    for (const secret of ['password', 'private', 'secret', '0427', 'trust-secret']) expect(payload).not.toContain(secret);
    expect(JSON.parse(payload).version).toBe('LanShare v1.9.2');
  });
  it('includes the actual transport and only the sanitized last failure in copied health data', () => {
    const state = { status: 'online', serverUrl: '', devices: [], preferLocalTcp: true, lanRelayAvailable: true, active: { transportKind: 'lan-tcp' }, lastTransportError: 'ICE connection failed: [endpoint] [redacted]' } as unknown as ClientSnapshot;
    expect(JSON.parse(diagnosticsPayload(diagnosticSummary(state, [], false)))).toMatchObject({ transport: 'LAN TCP', preferLocalTcp: true, lanRelayAvailable: true, lastTransportError: 'ICE connection failed: [endpoint] [redacted]' });
    expect(diagnosticSummary({ ...state, active: null }, [], false).transport).toBe('—');
  });
  it('formats LAN/cloud routes and rejects non-network URLs', () => {
    expect(safeDiagnosticUrl('javascript:alert(1)')).toBe('');
    expect(safeDiagnosticUrl('bad url')).toBe('');
    for (const route of ['lan', 'cloud'] as const) expect(diagnosticSummary({ connectionRoute: route, status: 'stopped', devices: [], serverUrl: '' } as unknown as ClientSnapshot, [], false).route).toBe(route === 'lan' ? 'LAN Local' : 'Cloud Signaling');
  });
});
describe('optional chimes', () => {
  it('defaults on and persists both preference values', () => {
    expect(soundEffectsEnabled()).toBe(true); saveSoundEffects(false); expect(soundEffectsEnabled()).toBe(false);
    expect(localStorage.getItem('lantern.soundEffects')).toBe('false'); saveSoundEffects(true); expect(soundEffectsEnabled()).toBe(true);
  });
  it('safely does nothing without AudioContext or when disabled', async () => {
    vi.stubGlobal('AudioContext', undefined); await expect(playChime('offer')).resolves.toBeUndefined();
    const context = vi.fn(); vi.stubGlobal('AudioContext', context); saveSoundEffects(false);
    await playChime('complete'); expect(context).not.toHaveBeenCalled();
  });
  it('closes autoplay-blocked contexts and catches unsupported constructors', async () => {
    const close = vi.fn(async () => {});
    vi.stubGlobal('AudioContext', class { state = 'suspended'; close = close; });
    await playChime('offer'); expect(close).toHaveBeenCalledOnce();
    vi.stubGlobal('AudioContext', class { constructor() { throw new Error('blocked'); } });
    await expect(playChime('complete')).resolves.toBeUndefined();
  });
});

it('synthesizes two quiet sine tones and closes the running audio context', async () => {
  vi.useFakeTimers();
  const oscillators = [0, 1].map(() => ({ type: '', frequency: { value: 0 }, connect: vi.fn(), start: vi.fn(), stop: vi.fn() }));
  const createOscillator = vi.fn().mockReturnValueOnce(oscillators[0]).mockReturnValueOnce(oscillators[1]);
  const close = vi.fn(async () => {});
  const envelope = { setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() };
  vi.stubGlobal('AudioContext', class {
    state = 'running'; currentTime = 1; destination = {}; close = close; createOscillator = createOscillator;
    createGain() { return { gain: envelope, connect: vi.fn() }; }
  });
  try {
    const played = playChime('complete'); await vi.runAllTimersAsync(); await played;
    expect(createOscillator).toHaveBeenCalledTimes(2); expect(envelope.linearRampToValueAtTime).toHaveBeenCalledWith(0.035, 1.015);
    expect(oscillators.map((oscillator) => oscillator.type)).toEqual(['sine', 'sine']);
    expect(close).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

it('reports native LAN IPs independently from the advertised host URL', () => {
  const state = { hostingOffline: true, status: 'online', serverUrl: 'ws://127.0.0.1:32100/ws', devices: [] } as unknown as ClientSnapshot;
  const summary = diagnosticSummary(state, ['ws://192.168.1.4:32100/ws'], true, ['192.168.1.4', '10.0.0.3']);
  expect(summary.localIPs).toEqual(['192.168.1.4', '10.0.0.3']);
  expect(summary.lanUrls).toEqual(['ws://192.168.1.4:32100/ws']);
});
