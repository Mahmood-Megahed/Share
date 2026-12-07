// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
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
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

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
