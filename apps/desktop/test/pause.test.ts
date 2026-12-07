import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpPauseController } from '@lantern/transfer-core';
import { expect, it, vi } from 'vitest';
import { downloadToDisk } from '../src/downloads';

it('recovers a silently wedged stream through Range resume with exact SHA-256', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'lanshare-stall-')));
  const bytes = Buffer.alloc(128 * 1024, 91); const ranges: string[] = []; const states: boolean[] = [];
  const server = createServer((request, response) => {
    const range = request.headers.range ?? ''; ranges.push(range); const offset = range ? Number(range.slice(6, -1)) : 0;
    response.writeHead(offset ? 206 : 200, { 'Content-Length': bytes.length - offset, ...(offset ? { 'Content-Range': `bytes ${offset}-${bytes.length - 1}/${bytes.length}` } : {}) });
    if (ranges.length === 1) response.write(bytes.subarray(0, 32768)); else response.end(bytes.subarray(offset));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('No server');
  const controller = new AbortController();
  try {
    const saved = await downloadToDisk({ operationId: 'stall', url: `http://127.0.0.1:${address.port}/drop/${'a'.repeat(32)}`, path: 'file.bin', size: String(bytes.length), sha256: createHash('sha256').update(bytes).digest('hex') }, directory, controller.signal, () => {}, undefined, new HttpPauseController(), 'auto-rename', (value) => states.push(value), { stallMs: 80 });
    expect(states).toContain(true); expect(states.at(-1)).toBe(false); expect(ranges).toEqual(['', 'bytes=32768-']);
    expect(await readFile(saved)).toEqual(bytes); expect(await readdir(directory)).toEqual(['file.bin']);
  } finally { controller.abort(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); await rm(directory, { recursive: true, force: true }); }
});

it('announces reconnection after a TCP reset, resumes the retained offset and verifies the final bytes', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'lanshare-blip-')));
  const bytes = Buffer.alloc(1024 * 1024, 73); const ranges: string[] = []; const states: boolean[] = [];
  const server = createServer((request, response) => {
    const range = request.headers.range ?? ''; ranges.push(range);
    const offset = range ? Number(range.slice(6, -1)) : 0;
    response.writeHead(offset ? 206 : 200, { 'Content-Length': bytes.length - offset, ...(offset ? { 'Content-Range': `bytes ${offset}-${bytes.length - 1}/${bytes.length}` } : {}) });
    if (ranges.length === 1) response.write(bytes.subarray(0, 65536)); else response.end(bytes.subarray(offset));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('No server');
  const controller = new AbortController();
  try {
    const saved = await downloadToDisk({ operationId: 'blip', url: `http://127.0.0.1:${address.port}/drop/${'a'.repeat(32)}`, path: 'file.bin', size: String(bytes.length), sha256: createHash('sha256').update(bytes).digest('hex') }, directory, controller.signal, (received) => { if (ranges.length === 1 && received === 65536) server.closeAllConnections(); }, undefined, new HttpPauseController(), 'auto-rename', (value) => states.push(value));
    expect(states).toContain(true); expect(states.at(-1)).toBe(false);
    expect(ranges).toEqual(['', 'bytes=65536-']);
    expect(await readFile(saved)).toEqual(bytes);
    expect((await readdir(directory)).filter((path) => path.endsWith('.part'))).toEqual([]);
  } finally {
    controller.abort(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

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
