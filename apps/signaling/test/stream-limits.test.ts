import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { expect, it } from 'vitest';
import { createSignalingServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';

it('aborts a stalled upload, retains its offset, and accepts its exact resumed suffix', async () => {
  const server = createSignalingServer(loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', DISABLE_MDNS: 'true', LOG_LEVEL: 'silent' }), { stallMs: 80 });
  const { port } = await server.listen();
  const bytes = Buffer.alloc(128 * 1024, 47); const digest = createHash('sha256').update(bytes).digest('hex');
  const prepared = await server.streams.prepare('sender', 'receiver', 'stall', 'transfer', [{ fileIndex: 0, path: 'file.bin', size: String(bytes.length), mime: 'application/octet-stream' }]);
  server.streams.respond('stall', 'receiver', 'transfer', [0]);
  const url = `http://127.0.0.1:${port}/api/lan-stream/${prepared.token}?sessionId=stall&fileIndex=0&peer=sender`;
  const outgoing = request(url, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes.length, 'X-LanShare-SHA256': digest } });
  let disconnected = false; outgoing.on('error', () => { disconnected = true; }); outgoing.write(bytes.subarray(0, 32768));
  try {
    await expect.poll(() => disconnected).toBe(true);
    await server.streams.settle();
    const head = await fetch(url, { method: 'HEAD' }); expect(head.headers.get('Upload-Offset')).toBe('32768'); expect(head.headers.get('Upload-In-Progress')).toBe('false');
    const resumed = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'Upload-Offset': '32768', 'X-LanShare-SHA256': digest }, body: bytes.subarray(32768) });
    expect(resumed.status).toBe(201); expect(await resumed.json()).toEqual({ size: String(bytes.length), sha256: digest });
    const received = await fetch(url.replace('peer=sender', 'peer=receiver'));
    expect(createHash('sha256').update(Buffer.from(await received.arrayBuffer())).digest('hex')).toBe(digest);
  } finally { outgoing.destroy(); await server.close(); }
});

it('enforces the configured LAN HTTP cap on upload and download with exact SHA-256', async () => {
  const server = createSignalingServer(loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', DISABLE_MDNS: 'true', LOG_LEVEL: 'silent' }), { bytesPerSecond: () => 10_000_000 });
  const { port } = await server.listen();
  const bytes = Buffer.alloc(4_000_000, 19); const digest = createHash('sha256').update(bytes).digest('hex');
  const prepared = await server.streams.prepare('sender', 'receiver', 'paced', 'transfer', [{ fileIndex: 0, path: 'file.bin', size: String(bytes.length), mime: 'application/octet-stream' }]);
  server.streams.respond('paced', 'receiver', 'transfer', [0]);
  const url = `http://127.0.0.1:${port}/api/lan-stream/${prepared.token}?sessionId=paced&fileIndex=0&peer=sender`;
  try {
    const started = performance.now();
    const upload = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-LanShare-SHA256': digest }, body: bytes });
    expect(upload.status).toBe(201); await upload.text(); expect(performance.now() - started).toBeGreaterThanOrEqual(380);
    const downloading = performance.now(); const download = await fetch(url.replace('peer=sender', 'peer=receiver'));
    expect(createHash('sha256').update(Buffer.from(await download.arrayBuffer())).digest('hex')).toBe(digest);
    expect(performance.now() - downloading).toBeGreaterThanOrEqual(380);
  } finally { await server.close(); }
});
