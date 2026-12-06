import { mkdir, rm, stat } from 'node:fs/promises';
import { win32 } from 'node:path';

export function stableExecutablePath(env: NodeJS.ProcessEnv, executable: () => string): string {
  return env['PORTABLE_EXECUTABLE_FILE'] || executable();
}
interface ShortcutShell {
  writeShortcutLink(path: string, operation: 'create' | 'update' | 'replace', options: { target: string; cwd: string; args: string; description: string; icon: string; iconIndex: number }): boolean;
  readShortcutLink(path: string): { target: string; args?: string; icon?: string; iconIndex?: number };
}
export class WindowsSendTo {
  readonly path: string;
  constructor(appData: string, private readonly executable: () => string, private readonly shell: ShortcutShell, private readonly platform: string = process.platform) {
    this.path = win32.join(appData, 'Microsoft', 'Windows', 'SendTo', 'LanShare.lnk');
  }
  async enabled(): Promise<boolean> {
    if (this.platform !== 'win32') return false;
    try { const link = this.shell.readShortcutLink(this.path); return link.target === this.executable() && (link.args ?? '') === '' && link.icon === this.executable() && link.iconIndex === 0; } catch { return false; }
  }
  async setEnabled(enabled: boolean): Promise<boolean> {
    if (this.platform !== 'win32' || typeof enabled !== 'boolean') throw new Error('Windows SendTo is unavailable');
    if (!enabled) {
      await rm(this.path, { force: true });
      if (await stat(this.path).then(() => true, (error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return false; throw error; })) throw new Error('Could not remove SendTo shortcut');
      return false;
    }
    await mkdir(win32.dirname(this.path), { recursive: true });
    const target = this.executable();
    if (!this.shell.writeShortcutLink(this.path, 'create', { target, cwd: win32.dirname(target), args: '', description: 'Send files with LanShare / إرسال الملفات عبر LanShare', icon: target, iconIndex: 0 }) || !await this.enabled()) throw new Error('Could not verify SendTo shortcut');
    return true;
  }
}
