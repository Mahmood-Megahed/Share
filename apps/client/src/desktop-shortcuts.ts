export function desktopShortcut(event: KeyboardEvent): 'files' | 'folders' | 'text' | 'history' | 'settings' | undefined {
  if (event.defaultPrevented || !event.ctrlKey || event.metaKey || event.altKey || event.repeat || event.isComposing) return;
  const target = event.target instanceof Element ? event.target : document.activeElement;
  if (target?.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]') || document.activeElement?.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) return;
  const key = event.key.toLowerCase();
  if (key === 'o') return event.shiftKey ? 'folders' : 'files';
  if (event.shiftKey) return;
  if (key === 't') return 'text';
  if (key === 'h') return 'history';
  if (key === ',') return 'settings';
  return undefined;
}
