import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { SignalingClient, MemoryTrustedPeerStore, type SocketLike } from '@lantern/client-sdk';
import { startServer } from './helpers.js';

const clients: SignalingClient[] = [];
afterEach(() => { for (const client of clients.splice(0)) client.stop(); });

async function online(url: string, name: string): Promise<SignalingClient> {
  const client = new SignalingClient({
    endpoint: url,
    device: { name, type: 'desktop', os: 'Test' },
    store: new MemoryTrustedPeerStore(),
    socketFactory: (endpoint) => new WebSocket(endpoint, { origin: 'http://localhost:5173' }) as unknown as SocketLike,
  });
  clients.push(client);
  const ready = new Promise<void>((resolve) => {
    const off = client.onStatus((status) => { if (status === 'online') { off(); resolve(); } });
  });
  await client.start();
  await ready;
  return client;
}

describe('LAN relay binary frame boundary', () => {
  it('round-trips one maximum 128 KiB payload through the real WebSocket server', async () => {
    const { url } = await startServer({ HOST: '127.0.0.1' });
    const sender = await online(url, 'Sender');
    const receiver = await online(url, 'Receiver');
    const senderId = sender.currentDevice?.id;
    const receiverId = receiver.currentDevice?.id;
    if (!senderId || !receiverId) throw new Error('Missing registered identities');
    const sessionId = randomUUID();
    const incoming = new Promise<Awaited<ReturnType<typeof receiver.openRelay>>>((resolve, reject) => {
      const off = receiver.subscribe((message) => {
        if (message.type !== 'relay.open' || message.from !== senderId || message.sessionId !== sessionId) return;
        off();
        void receiver.openRelay(senderId, sessionId).then(resolve, reject);
      });
    });
    const senderTransportPromise = sender.openRelay(receiverId, sessionId);
    const [senderTransport, receiverTransport] = await Promise.all([senderTransportPromise, incoming]);
    const payload = Uint8Array.from({ length: 131_072 }, (_, index) => index % 251);
    const received = new Promise<ArrayBuffer>((resolve) => {
      receiverTransport.data.addEventListener('message', (event: Event) => resolve((event as MessageEvent).data as ArrayBuffer), { once: true });
    });
    senderTransport.data.send(payload.buffer);
    expect(new Uint8Array(await received)).toEqual(payload);
    senderTransport.close();
    receiverTransport.close();
  });
});
