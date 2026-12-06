import { beforeEach, expect, it, vi } from 'vitest';
import { win32 } from 'node:path';
import { mkdir, rm } from 'node:fs/promises';
import { stableExecutablePath, WindowsSendTo } from '../src/windows-integration';

const state = vi.hoisted(() => ({ exists: false }));
vi.mock('node:fs/promises', () => ({
  mkdir: vi.fn(async () => {}),
  rm: vi.fn(async () => { state.exists = false; }),
  stat: vi.fn(async () => { if (!state.exists) throw Object.assign(new Error('Missing'), { code: 'ENOENT' }); return {}; }),
}));
beforeEach(() => { state.exists = false; vi.clearAllMocks(); });
const portable = 'C:/Tools/LanShare.exe';
function fixture(platform = 'win32') {
  let link = { target: '', args: '', icon: '', iconIndex: 0 };
  const shell = {
    writeShortcutLink: vi.fn((_path: string, _operation: 'create' | 'update' | 'replace', value: typeof link) => { state.exists = true; link = value; return true; }),
    readShortcutLink: vi.fn(() => { if (!state.exists) throw new Error('Missing'); return link; }),
  };
  return { shell, integration: new WindowsSendTo('C:/Users/Test/AppData/Roaming', () => portable, shell, platform) };
}
it('prefers the stable portable path and never evaluates the extracted executable fallback', () => {
  const exe = vi.fn(() => 'C:/Temp/extracted/LanShare.exe');
  expect(stableExecutablePath({ PORTABLE_EXECUTABLE_FILE: portable }, exe)).toBe(portable);
  expect(exe).not.toHaveBeenCalled();
});
it.each([{}, { PORTABLE_EXECUTABLE_FILE: '' }])('falls back to app.getPath(exe) for a missing or empty portable variable', (env) => {
  const exe = vi.fn(() => 'C:/Installed/LanShare.exe');
  expect(stableExecutablePath(env, exe)).toBe('C:/Installed/LanShare.exe'); expect(exe).toHaveBeenCalledOnce();
});
it('creates and verifies a per-user SendTo shortcut using the portable target and icon', async () => {
  const { shell, integration } = fixture(); expect(await integration.enabled()).toBe(false);
  expect(await integration.setEnabled(true)).toBe(true);
  expect(integration.path).toBe(win32.join('C:/Users/Test/AppData/Roaming', 'Microsoft/Windows/SendTo/LanShare.lnk'));
  expect(mkdir).toHaveBeenCalledWith(win32.dirname(integration.path), { recursive: true });
  expect(shell.writeShortcutLink).toHaveBeenCalledWith(integration.path, 'create', { target: portable, cwd: 'C:/Tools', args: '', icon: portable, iconIndex: 0, description: 'Send files with LanShare / إرسال الملفات عبر LanShare' });
  expect(await integration.enabled()).toBe(true);
});
it('removes only the fixed SendTo shortcut and verifies absence, including repeat removal', async () => {
  const { integration } = fixture(); await integration.setEnabled(true);
  expect(await integration.setEnabled(false)).toBe(false); expect(await integration.enabled()).toBe(false);
  expect(rm).toHaveBeenCalledWith(integration.path, { force: true }); expect(await integration.setEnabled(false)).toBe(false);
});
it('rejects shortcut write and readback failures instead of reporting enabled', async () => {
  const { shell, integration } = fixture(); shell.writeShortcutLink.mockReturnValueOnce(false);
  await expect(integration.setEnabled(true)).rejects.toThrow('verify');
  shell.readShortcutLink.mockReturnValueOnce({ target: 'C:/Temp/wrong.exe', args: '', icon: portable, iconIndex: 0 });
  await expect(integration.setEnabled(true)).rejects.toThrow('verify');
});
it('does not touch shortcuts on non-Windows platforms', async () => {
  const { shell, integration } = fixture('linux'); expect(await integration.enabled()).toBe(false);
  await expect(integration.setEnabled(true)).rejects.toThrow('unavailable'); expect(shell.writeShortcutLink).not.toHaveBeenCalled();
});
