import { realpath, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

export async function parseFileArguments(argv: readonly string[], cwd: string, packaged: boolean): Promise<string[]> {
  const files = new Set<string>();
  for (const argument of argv.slice(packaged ? 1 : 2).slice(0, 256)) {
    if (!argument || argument.startsWith('-') || argument.length > 4096 || argument.includes('\0')) continue;
    try {
      const path = await realpath(resolve(cwd, argument));
      const info = await stat(path);
      if (info.isFile() && Number.isSafeInteger(info.size) && info.size <= 2 ** 40) files.add(path);
    } catch { /* Missing, inaccessible and non-file arguments are not sources. */ }
  }
  return [...files];
}

export class LaunchFileQueue {
  private paths = new Set<string>();
  add(paths: readonly string[]): void { for (const path of paths) if (this.paths.size < 256) this.paths.add(path); }
  flush(forward: (paths: string[]) => void): void {
    if (!this.paths.size) return;
    const paths = [...this.paths]; forward(paths); this.paths.clear();
  }
}

interface Shortcuts { register(accelerator: string, callback: () => void): boolean; unregister(accelerator: string): void; }
export class SummonHotkey {
  private enabled = true;
  private registered = false;
  private readonly accelerator = 'CommandOrControl+Shift+L';
  constructor(private readonly shortcuts: Shortcuts, private readonly focus: () => void) {}
  get status(): { hotkeyEnabled: boolean; hotkeyRegistered: boolean } { return { hotkeyEnabled: this.enabled, hotkeyRegistered: this.registered }; }
  setEnabled(enabled: boolean): typeof this.status {
    this.dispose(); this.enabled = enabled;
    if (enabled) {
      try { this.registered = this.shortcuts.register(this.accelerator, this.focus); }
      catch { this.registered = false; }
    }
    return this.status;
  }
  dispose(): void { if (this.registered) this.shortcuts.unregister(this.accelerator); this.registered = false; }
}
