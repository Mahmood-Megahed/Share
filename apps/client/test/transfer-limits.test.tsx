// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { ClientRuntime } from '../src/runtime';
import { words } from '../src/preferences';

beforeEach(() => { localStorage.clear(); vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} })); HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); }; HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); }; });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
it.each(['en', 'ar'] as const)('persists both transfer limits with single-language Settings in %s', async (language) => {
  localStorage.setItem('lantern.language', language);
  const runtime = new ClientRuntime(); vi.spyOn(runtime, 'start').mockImplementation(() => {}); vi.spyOn(runtime, 'stop').mockImplementation(() => {});
  render(<App runtime={runtime} />); const t = words[language];
  fireEvent.click(within(screen.getByRole('banner')).getByRole('button', { name: t.settings }));
  const speed = screen.getByRole('combobox', { name: t.transferSpeedLimit });
  const size = screen.getByRole('combobox', { name: t.autoAcceptSizeLimit });
  expect((speed as HTMLSelectElement).value).toBe('0'); expect((size as HTMLSelectElement).value).toBe('unlimited');
  fireEvent.change(speed, { target: { value: '10000000' } });
  fireEvent.change(size, { target: { value: '100' } });
  await vi.waitFor(() => expect(localStorage.getItem('lantern.transferSpeedLimit')).toBe('10000000'));
  expect(localStorage.getItem('lantern.autoAcceptSizeLimit')).toBe('100');
  expect(screen.getByRole('dialog').textContent).not.toContain(' / ');
});
