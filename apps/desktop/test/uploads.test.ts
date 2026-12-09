import { afterEach, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { uploadFromDisk } from '../src/uploads.js';
import { createSignalingServer } from '../../signaling/src/server.js';
import { loadConfig } from '../../signaling/src/config.js';

const directories: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});
it('pushes a disk file to the receiver server with one POST and a verified local saved file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lantern-push-')); directories.push(directory);
  const bytes = Buffer.alloc(700_001, 83); const path = join(directory, 'source.bin'); await writeFile(path, bytes);
  const server = createSignalingServer(loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', LOG_LEVEL: 'silent', DISABLE_MDNS: 'true' }), { downloadsDirectory: () => join(directory, 'received') });
  try {
    await server.listen();
    const prepared = await server.streams.prepare('sender', 'receiver', 'session', 'transfer', [{ fileIndex: 0, path: 'file.bin', size: String(bytes.length), mime: 'application/octet-stream' }]);
    server.streams.respond('session', 'receiver', 'transfer', [0]);
    const methods: string[] = []; server.http.on('request', (request) => { methods.push(request.method ?? ''); });
    const receipt = await uploadFromDisk({ url: prepared.urls.find((url) => url.includes('127.0.0.1'))!, sessionId: 'session', peerId: 'sender', fileIndex: 0, size: String(bytes.length) }, path, new AbortController().signal);
    expect(receipt).toEqual({ size: '700001', sha256: createHash('sha256').update(bytes).digest('hex') });
    const saved = server.streams.savedFile(prepared.token, 0, receipt.sha256);
    expect(await readFile(saved!)).toEqual(bytes);
    expect(methods).toEqual(['POST']);
  } finally { await server.close(); }
});
it('rejects a receiver receipt with the wrong digest', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lantern-push-')); directories.push(directory);
  const path = join(directory, 'source.bin'); await writeFile(path, 'hello');
  const server = createServer((request, response) => { request.resume(); request.on('end', () => { response.writeHead(201); response.end(JSON.stringify({ size: '5', sha256: '0'.repeat(64) })); }); }); servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('No server');
  await expect(uploadFromDisk({ url: `http://127.0.0.1:${address.port}/api/lan-stream/${'a'.repeat(32)}`, sessionId: 'session', peerId: 'sender', fileIndex: 0, size: '5' }, path, new AbortController().signal)).rejects.toThrow('Upload SHA-256 mismatch');
});
