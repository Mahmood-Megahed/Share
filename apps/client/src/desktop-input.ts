import type { SourceTree } from '@lantern/transfer-core';
import { droppedFiles, selectFiles } from './sources';

interface DesktopInput {
  busy: boolean;
  files(tree: SourceTree): void;
  text(value: string): void;
  dragging(active: boolean): void;
  error(): void;
}

export function watchDesktopInput(handlers: DesktopInput): () => void {
  let disposed = false;
  let depth = 0;
  let revision = 0;
  const editable = (target: EventTarget | null) => {
    if (!(target instanceof Element)) return false;
    const content = target.closest('[contenteditable]');
    return Boolean(target.closest('input, textarea') || content && content.getAttribute('contenteditable') !== 'false');
  };
  const reset = () => { depth = 0; handlers.dragging(false); };
  const paste = (event: ClipboardEvent) => {
    if (handlers.busy || event.defaultPrevented || event.composedPath().some(editable) || editable(document.activeElement)) return;
    const clipboard = event.clipboardData;
    if (!clipboard) return;
    const files = Array.from(clipboard.files);
    if (!files.length) for (const item of Array.from(clipboard.items ?? [])) {
      if (item.kind === 'file') { const file = item.getAsFile(); if (file) files.push(file); }
    }
    if (files.length) {
      event.preventDefault(); revision++;
      try {
        const now = new Date();
        const pad = (value: number) => String(value).padStart(2, '0');
        const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
        handlers.files(selectFiles(files.map((file, index) => {
          if (!file.type.startsWith('image/')) return file;
          const extension = file.type === 'image/jpeg' ? 'jpg' : file.type.split('/')[1]?.replace(/[^a-z0-9]/gu, '') || 'png';
          return new File([file], `clipboard-${stamp}${index ? `-${index + 1}` : ''}.${extension}`, { type: file.type, lastModified: now.getTime() });
        })));
      } catch { handlers.error(); }
    } else {
      const text = clipboard.getData('text/plain');
      if (text.trim()) { event.preventDefault(); revision++; handlers.text(text); }
    }
  };
  const hasFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes('Files') ||
    Boolean(event.dataTransfer?.files.length) || Array.from(event.dataTransfer?.items ?? []).some((item) => item.kind === 'file');
  const enter = (event: DragEvent) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (!handlers.busy) { depth++; handlers.dragging(true); }
  };
  const over = (event: DragEvent) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = handlers.busy ? 'none' : 'copy';
    if (!handlers.busy) handlers.dragging(true);
  };
  const leave = (event: DragEvent) => { if (depth > 0 && (--depth === 0 || event.relatedTarget === null)) reset(); };
  const drop = (event: DragEvent) => {
    event.preventDefault(); reset();
    if (!hasFiles(event)) return;
    if (handlers.busy || !event.dataTransfer) return;
    const current = ++revision;
    void droppedFiles(event.dataTransfer.items, event.dataTransfer.files).then((tree) => {
      if (disposed || current !== revision) void tree.close(); else handlers.files(tree);
    }).catch(() => { if (!disposed && current === revision) handlers.error(); });
  };
  window.addEventListener('paste', paste);
  window.addEventListener('dragenter', enter, true);
  window.addEventListener('dragover', over, true);
  window.addEventListener('dragleave', leave, true);
  window.addEventListener('drop', drop, true);
  window.addEventListener('blur', reset);
  return () => {
    disposed = true; reset();
    window.removeEventListener('paste', paste);
    window.removeEventListener('dragenter', enter, true);
    window.removeEventListener('dragover', over, true);
    window.removeEventListener('dragleave', leave, true);
    window.removeEventListener('drop', drop, true);
    window.removeEventListener('blur', reset);
  };
}

export function keepScreenAwake(): () => void {
  let disposed = false;
  let pending = false;
  let lock: WakeLockSentinel | undefined;
  const release = () => { const held = lock; lock = undefined; void held?.release().catch(() => undefined); };
  const acquire = async () => {
    if (disposed || pending || lock && !lock.released || document.visibilityState !== 'visible') return;
    pending = true;
    try {
      const next = await navigator.wakeLock?.request('screen');
      if (disposed || document.visibilityState !== 'visible') await next?.release();
      else lock = next;
    } catch { /* Wake locks are optional and may be denied. */ }
    finally { pending = false; }
  };
  const visibility = () => { if (document.visibilityState === 'visible') void acquire(); else release(); };
  const hide = () => release();
  document.addEventListener('visibilitychange', visibility);
  window.addEventListener('pagehide', hide);
  void acquire();
  return () => { disposed = true; document.removeEventListener('visibilitychange', visibility); window.removeEventListener('pagehide', hide); release(); };
}
