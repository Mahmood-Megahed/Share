import { createHash, randomUUID } from 'node:crypto';
import { buildManifest } from '@lantern/transfer-core';
import { expect, it } from 'vitest';
import { connect, registered, startServer } from './helpers.js';

it('Golden Path Lock: retains an accepted HTTP session across a signaling blip and replays verified completion', async () => {
  const { url } = await startServer({ DISABLE_MDNS: 'true' });
  const sender = await registered(url, 'Sender'); const receiver = await registered(url, 'Receiver');
  const manifest = buildManifest([{ kind: 'file', path: 'file.txt', size: '5', mime: 'text/plain', fileIndex: 0 }]);
  const sessionId = randomUUID(), transferId = randomUUID();
  sender.client.send({ version: 1, type: 'lan-stream.create', to: receiver.id, sessionId, transferId, entries: [...manifest.entries], manifestHash: manifest.hash });
  const offer = await sender.client.wait('lan-stream.offer'); await receiver.client.wait('lan-stream.offer');
  receiver.client.send({ version: 1, type: 'lan-stream.respond', to: sender.id, sessionId, transferId, accept: true, acceptedFileIndices: [0] });
  await sender.client.wait('lan-stream.response');
  receiver.client.socket.terminate(); await receiver.client.closed; await sender.client.barrier();
  const sha256 = createHash('sha256').update('hello').digest('hex');
  const upload = await fetch(offer.urls[0]!, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'Upload-Offset': '0', 'X-LanShare-Peer': sender.id, 'X-LanShare-Session': sessionId, 'X-LanShare-File-Index': '0', 'X-LanShare-SHA256': sha256 }, body: 'hello' });
  expect(upload.status).toBe(201); await upload.body?.cancel();
  const resumed = await connect(url);
  resumed.send({ version: 1, type: 'register', deviceId: receiver.id, device: { name: 'Receiver', type: 'laptop', os: 'Test OS' } });
  await resumed.wait('welcome');
  const complete = await resumed.wait('lan-stream.complete'); expect(complete).toMatchObject({ sessionId, transferId, fileIndex: 0, sha256 });
  const download = new URL(offer.urls[0]!); download.searchParams.set('sessionId', sessionId); download.searchParams.set('peer', receiver.id); download.searchParams.set('fileIndex', '0');
  expect(await (await fetch(download)).text()).toBe('hello');
  resumed.send({ version: 1, type: 'lan-stream.received', to: sender.id, sessionId, transferId, fileIndex: 0, sha256 });
  expect(await sender.client.wait('lan-stream.received')).toMatchObject({ sha256 });
  expect(sender.client.messages.filter((message) => message.type === 'session.closed')).toEqual([]);
  sender.client.send({ version: 1, type: 'session.close', to: receiver.id, sessionId });
});
