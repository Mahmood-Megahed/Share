import { createHash } from 'node:crypto';
import { mkdtemp, readdir, realpath, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpPauseController } from '@lantern/transfer-core';
import { expect, it, vi } from 'vitest';
import { downloadToDisk } from '../src/downloads';

it('resumes an existing empty part when paused before the first response byte and cleans it on completion', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'lanshare-empty-pause-')));
  const bytes = Buffer.alloc(1024 * 1024, 37); let requests = 0;
  const server = createServer((_request, response) => {
    requests++;
    response.writeHead(200, { 'Content-Length': bytes.length }); response.flushHeaders();
    if (requests > 1) response.end(bytes);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('No server');
  const pause = new HttpPauseController(); const controller = new AbortController();
  const done = downloadToDisk({ operationId: 'empty-part', url: `http://127.0.0.1:${address.port}/drop/${'a'.repeat(32)}`, path: 'folder/file.bin', size: String(bytes.length), sha256: createHash('sha256').update(bytes).digest('hex') }, directory, controller.signal, () => {}, undefined, pause);
  void done.catch(() => undefined);
  try {
    await vi.waitFor(async () => {
      const part = (await readdir(directory)).find((path) => path.endsWith('.part')); expect(part).toBeTruthy();
      expect((await stat(join(directory, part!))).size).toBe(0);
    });
    pause.setPaused(true);
    pause.setPaused(false);
    expect(await done).toBe(join(directory, 'folder', 'file.bin'));
    expect(requests).toBe(2); expect((await readdir(directory)).some((path) => path.endsWith('.part'))).toBe(false);
  } finally {
    controller.abort(); await done.catch(() => undefined); server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve())); await rm(directory, { recursive: true, force: true });
  }
});
