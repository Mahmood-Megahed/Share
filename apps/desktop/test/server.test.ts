import { expect, it } from 'vitest';
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { protectDownloadPart, releaseDownloadPart } from '../../signaling/src/temp-cleanup.js';
import { startDesktopServer } from '../src/server.js';

it('defers startup sweeping while retaining recent, leased, journaled and user files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lanshare-idle-'));
  const stale = new Date(Date.now() - 25 * 60 * 60_000);
  for (const name of ['.lanshare-stale.part', '.lanshare-recent.part', '.lanshare-active.part', '.lanshare-paused.part', 'user.part', 'photo.jpg']) {
    await writeFile(join(directory, name), 'keep');
    if (!name.includes('recent')) await utimes(join(directory, name), stale, stale);
  }
  await protectDownloadPart(join(directory, '.lanshare-active.part'));
  await writeFile(join(directory, '.lanshare-paused.part.journal.json'), JSON.stringify({ part: '.lanshare-paused.part', expiresAt: Date.now() + 60_000 }));
  const server = await startDesktopServer({ port: 0, disableMdns: true, downloadsDirectory: () => directory, startupSweepDelayMs: 20 });
  try {
    expect(await readFile(join(directory, '.lanshare-stale.part'), 'utf8')).toBe('keep');
    await expect.poll(async () => (await readdir(directory)).includes('.lanshare-stale.part')).toBe(false);
    for (const name of ['.lanshare-recent.part', '.lanshare-active.part', '.lanshare-paused.part', 'user.part', 'photo.jpg']) expect(await readFile(join(directory, name), 'utf8')).toBe('keep');
  } finally { await server.close(); await releaseDownloadPart(join(directory, '.lanshare-active.part')); await rm(directory, { recursive: true, force: true }); }
});

it('reports the desktop release version through healthz', async () => {
  const server = await startDesktopServer({ port: 0, disableMdns: true });
  try {
    const address = server.http.address();
    if (!address || typeof address === 'string') throw new Error('Missing server address');
    const response = await fetch(`http://127.0.0.1:${address.port}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok', version: '1.9.2', guestReceive: true });
  } finally { await server.close(); }
});
