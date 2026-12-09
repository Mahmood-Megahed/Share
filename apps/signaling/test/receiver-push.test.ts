import { randomUUID } from 'node:crypto';
import { buildManifest } from '@lantern/transfer-core';
import { expect, it } from 'vitest';
import { registered, startServer } from './helpers.js';

it.each([true, false])('negotiates hosted receiver push only when requested (%s)', async (receiverPush) => {
  const { url } = await startServer({ DISABLE_MDNS: 'true' });
  const sender = await registered(url, 'Sender'); const receiver = await registered(url, 'Receiver');
  const manifest = buildManifest([{ kind: 'file', path: 'file.txt', size: '5', mime: 'text/plain', fileIndex: 0 }]);
  const sessionId = randomUUID(), transferId = randomUUID();
  sender.client.send({ version: 1, type: 'lan-stream.create', to: receiver.id, sessionId, transferId, entries: [...manifest.entries], manifestHash: manifest.hash });
  await sender.client.wait('lan-stream.offer'); await receiver.client.wait('lan-stream.offer');
  receiver.client.send({ version: 1, type: 'lan-stream.respond', to: sender.id, sessionId, transferId, accept: true, acceptedFileIndices: [0], receiverPush });
  const response = await sender.client.wait('lan-stream.response');
  expect(response.receiverPush === true).toBe(receiverPush);
  expect(response.acceptedFileIndices).toEqual([0]);
});
