// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { ClientRuntime } from '../src/runtime';
import { words } from '../src/preferences';

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); this.dispatchEvent(new Event('close')); };
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function mount(language = 'en') {
  localStorage.setItem('lantern.language', language);
  const runtime = new ClientRuntime(); vi.spyOn(runtime, 'start').mockImplementation(() => {}); vi.spyOn(runtime, 'stop').mockImplementation(() => {});
  return render(<App runtime={runtime} />);
}
it('opens file and folder pickers with Ctrl+O and Ctrl+Shift+O', () => {
  const { container } = mount(); const picked: string[] = [];
  container.querySelectorAll<HTMLInputElement>('input[type=file]').forEach((input) => input.addEventListener('click', () => picked.push(input.hasAttribute('webkitdirectory') ? 'folder' : 'files')));
  fireEvent.keyDown(document.body, { key: 'o', ctrlKey: true });
  fireEvent.keyDown(document.body, { key: 'O', ctrlKey: true, shiftKey: true });
  expect(picked).toEqual(['files', 'folder']);
});
it('opens text, toggles Settings and History, and lets Escape close the top overlay', () => {
  mount();
  fireEvent.keyDown(document.body, { key: 't', ctrlKey: true }); expect(screen.getByRole('dialog', { name: words.en.sendText })).toBeTruthy();
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' }); expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.keyDown(document.body, { key: ',', ctrlKey: true }); expect(screen.getByRole('dialog', { name: words.en.settings })).toBeTruthy();
  fireEvent.keyDown(document.body, { key: ',', ctrlKey: true }); expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.keyDown(document.body, { key: 'h', ctrlKey: true }); expect(screen.getByRole('dialog', { name: words.en.recentTransfers })).toBeTruthy();
  fireEvent.keyDown(document.body, { key: 'h', ctrlKey: true }); expect(screen.queryByRole('dialog')).toBeNull();
});
it.each(['input', 'textarea', 'select', 'contenteditable'])('ignores shortcuts while editing %s and ignores Alt, Meta, repeat and composing events', (tag) => {
  const { container } = mount(); let picked = 0;
  container.querySelectorAll('input[type=file]').forEach((input) => input.addEventListener('click', () => picked++));
  const element = document.createElement(tag === 'contenteditable' ? 'div' : tag); if (tag === 'contenteditable') element.setAttribute('contenteditable', 'true'); document.body.append(element); element.focus();
  for (const key of ['o', 't', 'h', ',']) fireEvent.keyDown(element, { key, ctrlKey: true });
  element.remove();
  for (const modifiers of [{ altKey: true }, { metaKey: true }, { repeat: true }, { isComposing: true }, { shiftKey: true }]) fireEvent.keyDown(document.body, { key: 't', ctrlKey: true, ...modifiers });
  expect(picked).toBe(0); expect(screen.queryByRole('dialog')).toBeNull();
});
it.each(['en', 'ar'] as const)('renders Round 5 and 6 Settings in one language: %s', async (language) => {
  mount(language); const t = words[language];
  fireEvent.click(within(screen.getByRole('banner')).getByRole('button', { name: t.settings }));
  const dialog = screen.getByRole('dialog');
  const organizer = within(dialog).getByRole('combobox', { name: language === 'en' ? 'Organize received files' : 'تنظيم الملفات المستلمة تلقائيًا' });
  expect((organizer as HTMLSelectElement).value).toBe('off'); fireEvent.change(organizer, { target: { value: 'sender' } });
  await vi.waitFor(() => expect(localStorage.getItem('lantern.receiveOrganization')).toBe('sender'));
  expect(within(dialog).getByRole('combobox', { name: t.transferSpeedLimit })).toBeTruthy();
  expect(within(dialog).getByRole('combobox', { name: t.autoAcceptSizeLimit })).toBeTruthy();
  expect(dialog.textContent).not.toContain(' / ');
  if (language === 'en') expect(dialog.textContent).not.toMatch(/[\u0600-\u06ff]/u);
  expect(within(dialog).getByText(language === 'en' ? 'Keyboard shortcuts' : 'اختصارات لوحة المفاتيح')).toBeTruthy();
});
