// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import type { ClientModel, ClientSnapshot } from '../src/runtime';
import { useAnimatedPresence } from '../src/use-animated-presence';

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function PresenceProbe({ open }: { open: boolean }) {
  const { present, phase } = useAnimatedPresence(open);
  return present ? <div role='status' data-phase={phase}>Visible</div> : null;
}

describe('useAnimatedPresence', () => {
  it('mounts immediately and unmounts synchronously in JSDOM when closed', () => {
    const view = render(<PresenceProbe open={false} />);
    expect(screen.queryByRole('status')).toBeNull();
    view.rerender(<PresenceProbe open />);
    expect(screen.getByRole('status').textContent).toBe('Visible');
    view.rerender(<PresenceProbe open={false} />);
    expect(screen.queryByRole('status')).toBeNull();
  });
});

it.each(['en', 'ar'] as const)('keeps the %s client UI free of bilingual slash mashups', (language) => {
  localStorage.setItem('lantern.language', language);
  const snapshot = {
    devices: [], profile: { name: 'Device', type: 'desktop', os: 'Windows' }, status: 'online', serverUrl: '',
    active: null, incoming: null, problem: null, pairTicket: null, pairRequest: null, pairPending: null,
    pairMessage: null, visibility: 'network', trustedPeers: [], history: []
  } as unknown as ClientSnapshot;
  const runtime = { subscribe: () => () => {}, getSnapshot: () => snapshot, start: vi.fn(), stop: vi.fn() } as unknown as ClientModel;
  const { container } = render(<App runtime={runtime} />);
  expect(container.textContent).not.toContain(' / ');
});
