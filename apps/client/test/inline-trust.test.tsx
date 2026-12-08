// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTextTree, buildManifest } from '@lantern/transfer-core';
import { App } from '../src/App';
import { ClientRuntime } from '../src/runtime';
import { words } from '../src/preferences';
import { readTrustedDevices } from '../src/trusted-devices';
const peer = { id: '12345678-1234-4123-8123-123456789012', name: 'Laptop', type: 'laptop' as const, os: 'Windows' };
let runtime: ClientRuntime;
beforeEach(() => {
  localStorage.clear(); runtime = new ClientRuntime(); vi.spyOn(runtime, 'start').mockImplementation(() => {}); vi.spyOn(runtime, 'recoverLan').mockImplementation(() => {});
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); this.dispatchEvent(new Event('close')); };
});
afterEach(() => { cleanup(); runtime.stop(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
it.each(['en', 'ar'] as const)('saves inline trust only when accepting in %s, and the next offer uses the existing size cap', async (language) => {
  localStorage.setItem('lantern.language', language); localStorage.setItem('lantern.autoAcceptSizeLimit', '100');
  const t = words[language]; const tree = createTextTree('hello');
  const consent = vi.fn(); const internal = runtime as unknown as { patch(value: object): void; autoAccepts(device: typeof peer, bytes: bigint): boolean };
  Object.assign(runtime, { storage: { prepare: async () => {}, cleanup: async () => {} }, consent });
  internal.patch({ status: 'online', devices: [peer], connectionMode: 'lan', connectionRoute: 'lan', incoming: { peer, offer: { transferId: 'offer', manifest: tree.manifest, peerIdentity: peer.id, resume: false, signal: new AbortController().signal }, expiresAt: Date.now() + 60_000 } });
  render(<App runtime={runtime} />); const dialog = screen.getByRole('dialog', { name: t.incoming });
  const toggle = within(dialog).getByRole('checkbox', { name: language === 'en' ? 'Always accept from this device' : 'قبول تلقائي دائمًا من هذا الجهاز' }) as HTMLInputElement;
  expect(toggle.checked).toBe(false); expect(dialog.textContent).not.toContain(' / ');
  fireEvent.click(toggle); expect(readTrustedDevices()).toEqual([]); fireEvent.click(within(dialog).getByRole('button', { name: new RegExp('^' + t.accept) }));
  await vi.waitFor(() => expect(readTrustedDevices().map((device) => device.deviceId)).toEqual([peer.id]));
  expect(consent).toHaveBeenCalledWith({ acceptedFileIndices: [0] });
  expect(internal.autoAccepts(peer, 5n)).toBe(true); expect(internal.autoAccepts(peer, 100_000_001n)).toBe(false);
  await tree.close();
});
it.each(['en', 'ar'] as const)('checking then declining an offer in %s never saves trust or bilingual labels', async (language) => {
  localStorage.setItem('lantern.language', language); const t = words[language];
  const manifest = buildManifest([{ kind: 'file', fileIndex: 0, path: 'file.txt', size: '5', mime: 'text/plain' }]); const consent = vi.fn();
  Object.assign(runtime, { consent });
  (runtime as unknown as { patch(value: object): void }).patch({ status: 'online', devices: [peer], incoming: { peer, offer: { transferId: 'offer', manifest, peerIdentity: peer.id, resume: false, signal: new AbortController().signal }, expiresAt: Date.now() + 60_000 } });
  render(<App runtime={runtime} />); const dialog = screen.getByRole('dialog', { name: t.incoming });
  expect(dialog.textContent).not.toContain(' / '); fireEvent.click(within(dialog).getByRole('checkbox', { name: language === 'en' ? 'Always accept from this device' : 'قبول تلقائي دائمًا من هذا الجهاز' }));
  fireEvent.click(within(dialog).getByRole('button', { name: t.decline })); expect(consent).toHaveBeenCalledWith(false); expect(readTrustedDevices()).toEqual([]);
});
