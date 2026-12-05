// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compareVersions, checkForUpdates, UpdateSettings } from '../src/updates';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
describe('manual release checks', () => {
  it.each([
    ['1.3.0', 'v1.3.1', 'newer'], ['1.3.0', '1.10.0', 'newer'], ['1.3.0', '2.0.0', 'newer'],
    ['1.3.0', 'v1.3.0', 'up-to-date'], ['1.3.0', '1.2.9', 'up-to-date'], ['1.3.0', '1.3.0+build.9', 'up-to-date'],
    ['1.3.0-rc.2', '1.3.0', 'newer'], ['1.3.0-rc.2', '1.3.0-rc.10', 'newer'], ['1.3.0', '1.3.0-rc.1', 'up-to-date'],
    ['1.3.0', 'garbage', 'error'], ['1.3.0', '1.03.1', 'error'], ['1.3.0', '1.3.0-01', 'error'],
  ] as const)('compares %s to %s as %s', (current, latest, expected) => { expect(compareVersions(current, latest)).toBe(expected); });
  it('handles offline, HTTP failure and malformed release responses gracefully', async () => {
    for (const fetcher of [vi.fn(async () => { throw new Error('offline'); }), vi.fn(async () => new Response('', { status: 403 })), vi.fn(async () => Response.json({ tag_name: 'invalid' }))]) {
      expect(await checkForUpdates('1.3.0', fetcher)).toEqual({ status: 'error' });
    }
  });
  it('reports the newer release version from the fixed GitHub repository', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ tag_name: 'v1.3.1' }));
    expect(await checkForUpdates('1.3.0', fetcher)).toEqual({ status: 'newer', version: 'v1.3.1' });
    expect(fetcher.mock.calls[0]?.[0]).toBe('https://api.github.com/repos/Mahmood-Megahed/Share/releases/latest');
  });
  it('falls back to the newest valid tag when GitHub has no published release', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('', { status: 404 })).mockResolvedValueOnce(Response.json([{ name: 'v1.3.1' }, { name: 'v1.10.0' }, { name: 'junk' }]));
    expect(await checkForUpdates('1.3.0', fetcher)).toEqual({ status: 'newer', version: 'v1.10.0' });
    expect(fetcher.mock.calls[1]?.[0]).toBe('https://api.github.com/repos/Mahmood-Megahed/Share/tags?per_page=100');
  });
  it('handles a repository with no releases or tags without claiming it is up to date', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('', { status: 404 })).mockResolvedValueOnce(Response.json([]));
    expect(await checkForUpdates('1.3.0', fetcher)).toEqual({ status: 'error' });
  });
  it('does not request anything on mount and checks only after an explicit click', async () => {
    const fetcher = vi.fn(async () => Response.json({ tag_name: 'v1.3.0' })); vi.stubGlobal('fetch', fetcher);
    render(<UpdateSettings language='en' />);
    expect(fetcher).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Check for Updates' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('up to date'));
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it('offers Arabic manual controls and a retryable offline message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    render(<UpdateSettings language='ar' />);
    const button = screen.getByRole('button', { name: 'التحقق من التحديثات' }); fireEvent.click(button);
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('تعذر'));
    expect((button as HTMLButtonElement).disabled).toBe(false);
  });
});
