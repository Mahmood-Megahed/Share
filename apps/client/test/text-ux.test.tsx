// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { autoCopyReceivedText, copyText, openReceivedLink, safeHttpLink } from '../src/text-ux';
import { ClientRuntime } from '../src/runtime';
import { TextCard } from '../src/App';
import { words } from '../src/preferences';
import type { DesktopBridge } from '../src/desktop-bridge';

const deviceId = '11111111-1111-4111-8111-111111111111';
const devices = [{ deviceId, name: 'My PC', type: 'desktop' as const, os: 'Windows' }];
beforeEach(() => { localStorage.clear(); });
afterEach(() => { cleanup(); delete window.lanternDesktop; vi.restoreAllMocks(); });
it.each(['http://example.com/a', 'https://example.com/', 'HTTPS://example.com/path?q=1', ' https://example.com/ '])('allows safe HTTP(S) link %s', (value) => { expect(safeHttpLink(value)).toBe(new URL(value.trim()).href); });
it.each(['javascript:alert(1)', 'file:///C:/secret', 'data:text/html,hi', 'ftp://example.com', '//example.com', 'https://user:pass@example.com', 'https://example.com/a\nb', 'https://example.com/with space', 'https://', 'https://example.com/\u202eexe', 'https://example.com/\\evil'])('rejects unsafe received link %s', async (value) => {
  expect(safeHttpLink(value)).toBeUndefined(); await expect(openReceivedLink(value)).rejects.toThrow('HTTP(S)');
});
it('opens desktop links using the restricted native bridge and keeps Copy alongside Open Link', async () => {
  const openLink = vi.fn(async () => {}); const write = vi.fn(async () => {});
  window.lanternDesktop = { openLink, copyText: write } as unknown as DesktopBridge;
  render(<TextCard text='https://example.com' t={words.en} />);
  fireEvent.click(screen.getByRole('link', { name: words.en.openLink }));
  await waitFor(() => expect(openLink).toHaveBeenCalledWith('https://example.com/'));
  fireEvent.click(screen.getByRole('button', { name: words.en.copy }));
  await waitFor(() => expect(write).toHaveBeenCalledWith('https://example.com'));
});
it('copies desktop snippets through the native clipboard bridge', async () => {
  const write = vi.fn(async () => {}); window.lanternDesktop = { copyText: write } as unknown as DesktopBridge;
  await copyText('a snippet'); expect(write).toHaveBeenCalledWith('a snippet');
});
it.each([undefined, false])('never auto-copies without explicit opt-in (%s)', async (enabled) => {
  const write = vi.fn(async () => {}); expect(await autoCopyReceivedText('secret', enabled, deviceId, devices, 'lan', 'lan', write)).toBe(false); expect(write).not.toHaveBeenCalled();
});
it('auto-copies only a trusted device on the LAN route', async () => {
  const write = vi.fn(async () => {}); expect(await autoCopyReceivedText('snippet', true, deviceId, devices, 'lan', 'lan', write)).toBe(true); expect(write).toHaveBeenCalledExactlyOnceWith('snippet');
});
it('blocks unknown, revoked and cloud senders even with opt-in', async () => {
  const write = vi.fn(async () => {});
  expect(await autoCopyReceivedText('secret', true, 'unknown', devices, 'lan', 'lan', write)).toBe(false);
  expect(await autoCopyReceivedText('secret', true, deviceId, [], 'lan', 'lan', write)).toBe(false);
  expect(await autoCopyReceivedText('secret', true, deviceId, devices, 'cloud', 'lan', write)).toBe(false);
  expect(await autoCopyReceivedText('secret', true, deviceId, devices, 'lan', 'cloud', write)).toBe(false);
  expect(await autoCopyReceivedText('secret', true, deviceId, devices, 'lan', null, write)).toBe(false); expect(write).not.toHaveBeenCalled();
});
it('persists the trusted clipboard toggle with a default of false', () => {
  const runtime = new ClientRuntime(); expect(runtime.getSnapshot().autoCopyTrustedText).toBe(false);
  runtime.setAutoCopyTrustedText(true); expect(new ClientRuntime().getSnapshot().autoCopyTrustedText).toBe(true);
  runtime.setAutoCopyTrustedText(false); expect(new ClientRuntime().getSnapshot().autoCopyTrustedText).toBe(false);
});
