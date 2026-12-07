// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { randomTransferId } from '@lantern/transfer-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { ClientRuntime } from '../src/runtime';

const getRandomValues = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
});

describe('HTTP LAN guest capabilities', () => {
  it.each([false, true])('allows LAN signaling without WebRTC when secure context is %s', async (secure) => {
    vi.stubGlobal('isSecureContext', secure);
    vi.stubGlobal('crypto', { getRandomValues });
    vi.stubGlobal('RTCPeerConnection', undefined);
    const socket = vi.fn(function () { return Object.assign(new EventTarget(), { readyState: 0, close: () => {}, send: () => {} }); });
    vi.stubGlobal('WebSocket', socket);
    localStorage.setItem('lantern.serverUrl', 'ws://192.168.1.2:8787/ws');
    const runtime = new ClientRuntime();
    try {
      runtime.start();
      await waitFor(() => expect(socket).toHaveBeenCalledOnce());
      expect(runtime.getSnapshot()).toMatchObject({ connectionRoute: 'lan', problem: null, status: 'connecting' });
      const connection = socket.mock.results[0]!.value;
      connection.readyState = 1; connection.dispatchEvent(new Event('open'));
      connection.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ version: 1, type: 'welcome', self: { id: '12345678-1234-4123-8123-123456789012', name: 'Self', type: 'desktop', os: 'Windows' }, heartbeatIntervalMs: 1000, presenceTimeoutMs: 3000, lanRelay: true }) }));
      expect(runtime.getSnapshot()).toMatchObject({ status: 'online', lanRelayAvailable: true });
      runtime.stop(); expect(runtime.getSnapshot().lanRelayAvailable).toBe(false);
    } finally { runtime.stop(); }
  });

  it('renders the HTTPS/APK explanation for cloud without randomUUID, subtle, or WebRTC', async () => {
    localStorage.setItem('lantern.connectionMode', 'cloud');
    localStorage.setItem('lantern.serverUrl', 'wss://signal.example/ws');
    vi.stubGlobal('isSecureContext', false);
    vi.stubGlobal('crypto', { getRandomValues });
    vi.stubGlobal('RTCPeerConnection', undefined);
    const runtime = new ClientRuntime();
    render(<App runtime={runtime} />);
    await waitFor(() => expect(runtime.getSnapshot().problem).toBe('insecure'));
    expect(runtime.getSnapshot().status).toBe('stopped');
    expect(screen.getByText(/install the LanShare Android APK or use HTTPS/u)).toBeTruthy();
  });

  it('generates distinct valid v4 UUIDs using getRandomValues without randomUUID or subtle', () => {
    vi.stubGlobal('crypto', { getRandomValues });
    const ids = Array.from({ length: 64 }, () => randomTransferId());
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  });

  it('reports unsupported capabilities without throwing when crypto is entirely absent', () => {
    vi.stubGlobal('isSecureContext', true);
    vi.stubGlobal('RTCPeerConnection', class {});
    vi.stubGlobal('crypto', undefined);
    const runtime = new ClientRuntime();
    expect(() => runtime.start()).not.toThrow();
    expect(runtime.getSnapshot().problem).toBe('insecure');
    expect(() => randomTransferId()).toThrow('Secure random UUID generation is unavailable');
  });
});
