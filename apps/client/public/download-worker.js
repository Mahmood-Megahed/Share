/* Files stay in OPFS until the ZIP stream has been consumed successfully. */
self.addEventListener('install', (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('message', (event) => { if (event.data === 'claim') event.waitUntil(self.clients.claim()); });
const encoder = new TextEncoder();
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ value >>> 1 : value >>> 1;
  return value >>> 0;
});
function header(size, fields) {
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  for (const [offset, value, width] of fields) {
    if (width === 8) view.setBigUint64(offset, BigInt(value), true);
    else if (width === 4) view.setUint32(offset, Number(value), true);
    else view.setUint16(offset, Number(value), true);
  }
  return bytes;
}
async function* entries(directory, prefix = '') {
  for await (const [name, handle] of directory.entries()) {
    if (!name || name === '.' || name === '..' || name.length > 180 || /[\p{Cc}\\<>:"|?*]/u.test(name) || /[. ]$/u.test(name) || /^(CON|PRN|AUX|NUL|CLOCK\$|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/iu.test(name)) throw new Error('Unsafe archive name');
    const path = prefix + name;
    if (path.split('/').length > 32) throw new Error('Archive depth exceeded');
    if (handle.kind === 'directory') { yield { path: path + '/', file: null }; yield* entries(handle, path + '/'); }
    else yield { path, file: await handle.getFile() };
  }
}
async function* zip(directory, cleanup) {
  const central = [];
  let position = 0n;
  let count = 0;
  for await (const { path, file } of entries(directory)) {
    if (++count > 4096) throw new Error('Archive entry limit exceeded');
    const name = encoder.encode(path);
    if (name.length > 1024) throw new Error('Archive path too long');
    const size = BigInt(file?.size ?? 0);
    const offset = position;
    const local = header(30, [[0, 0x04034b50, 4], [4, 45, 2], [6, 0x808, 2], [12, 33, 2], [18, 0xffffffff, 4], [22, 0xffffffff, 4], [26, name.length, 2], [28, 20, 2]]);
    const extra = header(20, [[0, 1, 2], [2, 16, 2], [4, size, 8], [12, size, 8]]);
    yield local; yield name; yield extra;
    position += BigInt(local.length + name.length + extra.length);
    let crc = 0xffffffff;
    if (file) {
      const reader = file.stream().getReader();
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          for (const byte of chunk.value) crc = crcTable[(crc ^ byte) & 255] ^ crc >>> 8;
          yield chunk.value; position += BigInt(chunk.value.length);
        }
      } finally { reader.releaseLock(); }
    }
    crc = (crc ^ 0xffffffff) >>> 0;
    const descriptor = header(24, [[0, 0x08074b50, 4], [4, crc, 4], [8, size, 8], [16, size, 8]]);
    yield descriptor; position += 24n;
    central.push(header(46, [[0, 0x02014b50, 4], [4, 45, 2], [6, 45, 2], [8, 0x808, 2], [14, 33, 2], [16, crc, 4], [20, 0xffffffff, 4], [24, 0xffffffff, 4], [28, name.length, 2], [30, 28, 2], [38, file ? 0 : 16, 4], [42, 0xffffffff, 4]]), name, header(28, [[0, 1, 2], [2, 24, 2], [4, size, 8], [12, size, 8], [20, offset, 8]]));
  }
  const start = position;
  for (const part of central) { yield part; position += BigInt(part.length); }
  const centralSize = position - start;
  yield header(56, [[0, 0x06064b50, 4], [4, 44, 8], [12, 45, 2], [14, 45, 2], [24, count, 8], [32, count, 8], [40, centralSize, 8], [48, start, 8]]);
  yield header(20, [[0, 0x07064b50, 4], [8, position, 8], [16, 1, 4]]);
  yield header(22, [[0, 0x06054b50, 4], [8, 0xffff, 2], [10, 0xffff, 2], [12, 0xffffffff, 4], [16, 0xffffffff, 4]]);
  await cleanup();
}
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith('/__lantern_download/')) return;
  event.respondWith((async () => {
    const name = url.pathname.slice('/__lantern_download/'.length);
    if (!/^(?:LanShare|Lantern)-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(name)) return new Response('Invalid download', { status: 400 });
    try {
      const root = await navigator.storage.getDirectory();
      const inbox = await root.getDirectoryHandle('lantern-inbox');
      const directory = await inbox.getDirectoryHandle(name);
      const iterator = zip(directory, () => inbox.removeEntry(name, { recursive: true }));
      const stream = new ReadableStream({
        async pull(controller) { try { const next = await iterator.next(); if (next.done) controller.close(); else controller.enqueue(next.value); } catch (error) { controller.error(error); } },
        async cancel() { await iterator.return(); },
      });
      return new Response(stream, { headers: { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename=LanShare.zip', 'Cache-Control': 'no-store' } });
    } catch { return new Response('Download unavailable. It may already have been exported.', { status: 404 }); }
  })());
});
