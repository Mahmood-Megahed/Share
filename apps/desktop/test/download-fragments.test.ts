import type * as FsPromises from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { mkdtemp, open, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { downloadToDisk } from '../src/downloads';

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof FsPromises>();
  return { ...fs, open: vi.fn(fs.open) };
});

it('batches queued HTTP fragments instead of serializing one disk operation per fragment', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lanshare-fragments-'));
  const payload = Buffer.alloc(1024 * 1024 + 317, 71);
  const sha256 = createHash('sha256').update(payload).digest('hex');
  const writes: number[] = [];
  const fs = await vi.importActual<typeof FsPromises>('node:fs/promises');
  vi.mocked(open).mockImplementation(async (...args: Parameters<typeof open>) => {
    const file = await fs.open(...args);
    const write = file.writeFile.bind(file);
    vi.spyOn(file, 'writeFile').mockImplementation(async (data, options) => {
      writes.push((data as Buffer).byteLength);
      // Model a slow filesystem/AV boundary while real HTTP fragments queue up.
      await new Promise((resolve) => setTimeout(resolve, 15));
      return write(data, options);
    });
    return file;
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
    const saved = await downloadToDisk({ operationId: 'fragments', url, path: 'payload.bin', size: String(payload.length), sha256 }, directory, new AbortController().signal);
    expect(await readFile(saved)).toEqual(payload);
    expect(await readdir(directory)).toEqual(['payload.bin']);
    // HTTP scheduling changes batch sizes; stay well below per-fragment writes.
    expect(writes.length).toBeLessThanOrEqual(16);
    expect(writes.reduce((sum, size) => sum + size, 0)).toBe(payload.length);
  } finally {
    vi.restoreAllMocks();
    await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
    await rm(directory, { recursive: true, force: true });
  }
});
