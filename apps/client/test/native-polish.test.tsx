// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ClientRuntime, type ClientSnapshot, type ClientModel } from '../src/runtime';
import { persistDeviceName, readDeviceName, sanitizeDeviceName } from '../src/device-name';
import { sanitizeSelfCheck, selfCheckPayload } from '../src/self-check';
import { FriendlyNameSettings, QuickSelfCheck, AndroidBackgroundSettings } from '../src/native-polish';
import { LanternStorage } from '../src/android-plugins';
import { LanternNativeUi } from '../src/android-native-plugins';
import type * as ServerUrl from '../src/server-url';
import { nativeAndroid } from '../src/server-url';

vi.mock('../src/server-url', async (original) => ({ ...await original<typeof ServerUrl>(), nativeAndroid: vi.fn(() => false) }));
vi.mock('../src/android-plugins', () => ({ LanternStorage: { getBatteryOptimizationStatus: vi.fn(async () => ({ ignoring: false })), requestBatteryOptimizationExemption: vi.fn(async () => {}) } }));
vi.mock('../src/android-native-plugins', () => ({ LanternNativeUi: { addListener: vi.fn(async () => ({ remove: vi.fn(async () => {}) })) } }));
beforeEach(() => { localStorage.clear(); vi.mocked(nativeAndroid).mockReturnValue(false); });
afterEach(() => { cleanup(); delete window.lanternDesktop; vi.restoreAllMocks(); });

describe('friendly device names', () => {
  it('normalizes names, removes control and directional characters, and persists across runtimes', () => {
    expect(sanitizeDeviceName('  My   PC\u202e\u0000  ')).toBe('My PC');
    expect(sanitizeDeviceName('a'.repeat(100))).toHaveLength(48);
    expect(persistDeviceName('\u0000\u202e ')).toBeUndefined();
    expect(readDeviceName('Desktop')).toBe('Desktop');
    const runtime = new ClientRuntime(); runtime.rename('  My PC\u202e ');
    expect(runtime.getSnapshot().profile.name).toBe('My PC');
    expect(new ClientRuntime().getSnapshot().profile.name).toBe('My PC');
    expect(localStorage.getItem('lantern.name')).toBe('My PC');
  });
  it('broadcasts custom names immediately through the existing online peer rename path', () => {
    const runtime = new ClientRuntime(); const rename = vi.fn();
    Object.assign(runtime, { client: { connectionStatus: 'online', rename } });
    runtime.rename('Tablet'); expect(rename).toHaveBeenCalledExactlyOnceWith('Tablet');
    expect(runtime.getSnapshot().profile.name).toBe('Tablet');
  });
  it('saves a friendly name from Settings without leaving the sheet', () => {
    const rename = vi.fn(); const state = { profile: { name: 'Android model' } } as ClientSnapshot;
    render(<FriendlyNameSettings state={state} runtime={{ rename } as unknown as ClientModel} language='en' />);
    fireEvent.change(screen.getByLabelText('Rename device'), { target: { value: 'My PC' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save name' })); expect(rename).toHaveBeenCalledExactlyOnceWith('My PC');
  });
});

describe('sanitized quick self-check', () => {
  it('allows only boolean checks, private IPv4, generic labels and numeric storage values', () => {
    const personal = 'C:\\Users\\Someone\\Downloads\\private-tax.pdf';
    const input = { health: true, portReady: true, downloadsWritable: true, freeBytes: '1000000000', lanIpv4: ['192.168.1.9', '192.168.1.999', '8.8.8.8', personal], error: personal, filenames: [personal], path: personal };
    const report = sanitizeSelfCheck(input); const payload = selfCheckPayload(report);
    expect(report.checks.every((check) => check.status === 'pass')).toBe(true);
    expect(payload).toContain('192.168.1.9');
    for (const secret of ['Someone', 'private-tax.pdf', 'filenames', '192.168.1.999', '8.8.8.8']) expect(payload).not.toContain(secret);
    report.checks[0]!.detail = personal; report.checks[4]!.detail = personal;
    expect(selfCheckPayload(report)).not.toContain('Someone');
    expect(sanitizeSelfCheck({ freeBytes: personal }).checks.every((check) => check.status === 'warn')).toBe(true);
  });
  it('shows pass/warn badges and copies a report without native paths or errors', async () => {
    const copyText = vi.fn(async () => {}); const runQuickSelfCheck = vi.fn(async () => ({ health: true, portReady: true, lanIpv4: ['10.0.0.2'], downloadsWritable: false, freeBytes: '1', path: 'personal-secret.pdf' }));
    window.lanternDesktop = { runQuickSelfCheck, copyText } as unknown as NonNullable<Window['lanternDesktop']>;
    render(<QuickSelfCheck state={{ serverUrl: '' } as ClientSnapshot} />);
    fireEvent.click(screen.getByRole('button', { name: 'Run Quick Self-Check / فحص سريع للاتصال' }));
    const button = await screen.findByRole('button', { name: 'Copy Sanitized Report / نسخ تقرير الفحص' });
    expect(screen.getAllByText('Pass / ناجح')).toHaveLength(3); expect(screen.getAllByText('Warn / تنبيه')).toHaveLength(2);
    fireEvent.click(button); await waitFor(() => expect(copyText).toHaveBeenCalledOnce());
    expect(JSON.stringify(copyText.mock.calls)).not.toContain('personal-secret.pdf');
    expect(screen.queryByText('personal-secret.pdf')).toBeNull();
  });
});

it('refreshes Android battery status on resume and removes its listener on teardown', async () => {
  vi.mocked(nativeAndroid).mockReturnValue(true);
  const remove = vi.fn(async () => {}); let resume: (() => void) | undefined;
  vi.mocked(LanternNativeUi.addListener).mockImplementation(async (_event, callback) => { resume = callback; return { remove }; });
  const view = render(<AndroidBackgroundSettings />);
  expect(await screen.findByText('Restricted / مقيّد')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Optimize for Background Transfers / تحسين النقل في الخلفية' }));
  await waitFor(() => expect(LanternStorage.requestBatteryOptimizationExemption).toHaveBeenCalledOnce());
  vi.mocked(LanternStorage.getBatteryOptimizationStatus).mockResolvedValue({ ignoring: true }); resume?.();
  expect(await screen.findByText('Exempt / مستثنى')).toBeTruthy(); view.unmount();
  await waitFor(() => expect(remove).toHaveBeenCalledOnce());
});
