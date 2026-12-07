// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { DesktopLifecycle } from '../src/desktop-ui';
import { ClientRuntime, type ClientModel, type ClientSnapshot } from '../src/runtime';
import type { DesktopBridge, DesktopClipboardPayload } from '../src/desktop-bridge';

const peer = { id: 'peer-one', name: 'Phone', type: 'phone' as const, os: 'Android' };
function setup() {
  let clipboard: ((payload: DesktopClipboardPayload) => void) | undefined;
  const desktop = {
    setTaskbarProgress: vi.fn(async () => {}), setTransferActive: vi.fn(async () => {}), setTransferPaused: vi.fn(async () => {}), reportOnlinePeers: vi.fn(async () => {}),
    onClipboard: (callback: typeof clipboard) => { clipboard = callback; return () => {}; }, onLaunchFiles: () => () => {}, onNetworkRefresh: () => () => {},
  } as unknown as DesktopBridge;
  window.lanternDesktop = desktop;
  let snapshot = { ...new ClientRuntime().getSnapshot(), status: 'online', connectionRoute: 'lan', connectionMode: 'lan', devices: [peer] } as ClientSnapshot;
  const model = { getSnapshot: () => snapshot, subscribe: () => () => {}, start: () => {}, stop: () => {}, sendText: vi.fn(async () => {}), send: vi.fn(async () => {}) } as unknown as ClientModel;
  return { desktop, model, snapshot, update: (next: Partial<ClientSnapshot>) => { snapshot = { ...snapshot, ...next }; return snapshot; }, clipboard: (payload: DesktopClipboardPayload) => act(() => clipboard?.(payload)) };
}
beforeEach(() => {
  localStorage.clear(); vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })));
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); this.dispatchEvent(new Event('close')); };
});
afterEach(() => { cleanup(); delete window.lanternDesktop; vi.restoreAllMocks(); vi.unstubAllGlobals(); });
it('reports sanitized online LAN peers, clears on disconnect, cloud, pagehide and unmount', () => {
  const test = setup();
  const peers = Array.from({ length: 10 }, (_, index) => ({ ...peer, id: `peer-${index}`, name: `Phone&\n${index}` }));
  const view = render(<DesktopLifecycle state={test.update({ devices: peers })} language='en' />);
  expect(test.desktop.reportOnlinePeers).toHaveBeenLastCalledWith(Array.from({ length: 6 }, (_, index) => ({ deviceId: `peer-${index}`, name: `Phone${index}` })));
  view.rerender(<DesktopLifecycle state={test.update({ status: 'reconnecting' })} language='en' />); expect(test.desktop.reportOnlinePeers).toHaveBeenLastCalledWith([]);
  view.rerender(<DesktopLifecycle state={test.update({ status: 'online', connectionMode: 'cloud' })} language='en' />); expect(test.desktop.reportOnlinePeers).toHaveBeenLastCalledWith([]);
  view.rerender(<DesktopLifecycle state={test.update({ connectionMode: 'lan' })} language='en' />);
  fireEvent(window, new Event('pagehide')); expect(test.desktop.reportOnlinePeers).toHaveBeenLastCalledWith([]);
  view.unmount(); expect(test.desktop.reportOnlinePeers).toHaveBeenLastCalledWith([]);
});
it('stages target-peer text and uses the existing consent-aware transfer action', () => {
  const test = setup(); render(<App runtime={test.model} />);
  test.clipboard({ text: 'Exact clipboard text', targetPeerId: peer.id });
  expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('Exact clipboard text');
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Send to Phone' }));
  expect(test.model.sendText).toHaveBeenCalledExactlyOnceWith('Exact clipboard text', peer);
});
it('stages a target-peer image and dispatches its real source tree', () => {
  const test = setup(); render(<App runtime={test.model} />);
  test.clipboard({ png: btoa('image'), targetPeerId: peer.id });
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Send to Phone' }));
  expect(test.model.send).toHaveBeenCalledWith(expect.objectContaining({ manifest: expect.objectContaining({ fileCount: 1 }) }), peer);
});
it.each([{ devices: [] }, { status: 'reconnecting' }, { connectionMode: 'cloud' }])('rejects stale or non-LAN clipboard targets %j', (next) => {
  const test = setup(); test.update(next as Partial<ClientSnapshot>); render(<App runtime={test.model} />);
  test.clipboard({ text: 'Do not send', targetPeerId: peer.id });
  expect(screen.queryByRole('dialog')).toBeNull(); expect(screen.getByRole('status').textContent).toContain('Device offline');
  expect(test.model.sendText).not.toHaveBeenCalled(); expect(test.model.send).not.toHaveBeenCalled();
});
