import { expect, it } from 'vitest';
import { buildPeerClipboardMenu, sanitizeTrayPeers, dispatchPeerClipboard } from '../src/tray-peers';

it('caps and deduplicates valid peers and removes control characters and menu accelerators', () => {
  expect(sanitizeTrayPeers([{ deviceId: 'one', name: 'Work\n&PC\u202e' }, { deviceId: 'one', name: 'Duplicate' }, { deviceId: '', name: 'Invalid' }, ...Array.from({ length: 10 }, (_, i) => ({ deviceId: `p${i}`, name: `Peer ${i}` }))])).toEqual([{ deviceId: 'one', name: 'WorkPC' }, ...Array.from({ length: 5 }, (_, i) => ({ deviceId: `p${i}`, name: `Peer ${i}` }))]);
  expect(sanitizeTrayPeers(null)).toEqual([]);
});
it.each(['en', 'ar'] as const)('builds a localized disabled empty peer item in %s', (language) => {
  const menu = buildPeerClipboardMenu([], language, () => {});
  expect(menu).toEqual([{ label: language === 'en' ? 'No nearby devices' : 'لا توجد أجهزة قريبة', enabled: false }]);
});
it('routes a sanitized menu selection to its stable peer id', () => {
  const selected: string[] = [];
  const menu = buildPeerClipboardMenu([{ deviceId: 'peer-1', name: 'Phone & Tablet' }], 'en', (id) => selected.push(id));
  expect(menu[0]?.label).toBe('Phone  Tablet'); menu[0]?.click?.(); expect(selected).toEqual(['peer-1']);
});
it('reads the clipboard at selection time and rechecks online peers before dispatch', async () => {
  let online = [{ deviceId: 'one', name: 'Phone' }]; const delivered: unknown[] = []; let focused = 0;
  const dispatch = (read: () => Promise<{ text?: string; png?: string } | undefined>) => dispatchPeerClipboard('one', () => online, read, () => focused++, (value) => delivered.push(value));
  await dispatch(async () => ({ png: 'aW1hZ2U=' }));
  expect(delivered).toEqual([{ png: 'aW1hZ2U=', targetPeerId: 'one' }]); expect(focused).toBe(1);
  await expect(dispatch(async () => undefined)).rejects.toThrow('empty');
  await expect(dispatch(async () => { online = []; return { text: 'late' }; })).rejects.toThrow('offline');
  expect(delivered).toHaveLength(1);
});
