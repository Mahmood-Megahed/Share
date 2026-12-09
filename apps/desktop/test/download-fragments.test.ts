import type * as DiskStorage from '../../signaling/src/disk-storage.js';
import type * as Fs from 'node:fs';
import { createWriteStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { downloadToDisk } from '../src/downloads';

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof Fs>();
  return { ...fs, createWriteStream: vi.fn(fs.createWriteStream), createReadStream: () => { throw new Error('A healthy receive or reconnect must not reread the part'); } };
});

vi.mock('../../signaling/src/disk-storage.js', async (original) => {
  const storage = await original<typeof DiskStorage>();
  return { ...storage, hashDiskFile: () => { throw new Error('Receive must hash inline without rereading the part'); } };
});

it('batches fragments through a 1 MiB file stream, hashes inline and reports only acknowledged writes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lanshare-fragments-'));
  const payload = Buffer.alloc(1024 * 1024 + 317, 71);
  const sha256 = createHash('sha256').update(payload).digest('hex');
  const writes: number[] = [];
  const progress: number[] = [];
  let streamBuffer = 0;
  const fs = await vi.importActual<typeof Fs>('node:fs');
  vi.mocked(createWriteStream).mockImplementation((path, options) => {
    const output = fs.createWriteStream(path, options);
    streamBuffer = output.writableHighWaterMark;
    const write = output._write.bind(output);
    vi.spyOn(output, '_write').mockImplementation((chunk, encoding, callback) => {
      writes.push(chunk.length);
      // Model a slow filesystem/AV boundary while real HTTP fragments queue up.
      setTimeout(() => write(chunk, encoding, callback), 15);
    });
    return output;
  });
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Length': payload.length });
    let offset = 0;
    const send = () => {
      if (offset >= payload.length) { response.end(); return; }
      const end = Math.min(offset + 8192, payload.length);
      const ready = response.write(payload.subarray(offset, end)); offset = end;
      if (ready) setImmediate(send); else response.once('drain', () => setImmediate(send));
    };
    send();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/drop/${'a'.repeat(32)}`;
    const acknowledged: Array<Promise<void>> = [];
    const saved = await downloadToDisk({ operationId: 'fragments', url, path: 'payload.bin', size: String(payload.length), sha256 }, directory, new AbortController().signal, (bytes) => {
      progress.push(bytes);
      acknowledged.push((async () => {
        const part = (await readdir(directory)).find((name) => name.endsWith('.part'));
        if (part) expect((await stat(join(directory, part))).size).toBeGreaterThanOrEqual(bytes);
      })());
    });
    await Promise.all(acknowledged);
    expect(await readFile(saved)).toEqual(payload);
    expect(await readdir(directory)).toEqual(['payload.bin']);
    expect(streamBuffer).toBe(1024 * 1024);
    expect(progress[0]).toBeGreaterThan(0);
    expect(progress.at(-1)).toBe(payload.length);
    expect(progress.every((value, index) => index === 0 || value > progress[index - 1]!)).toBe(true);
    expect(writes.length).toBeLessThanOrEqual(16);
    expect(writes.reduce((sum, size) => sum + size, 0)).toBe(payload.length);
  } finally {
    vi.restoreAllMocks();
    await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
    await rm(directory, { recursive: true, force: true });
  }
});
