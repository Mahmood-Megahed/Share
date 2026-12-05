import { describe, expect, it } from 'vitest';
import type { ServerMessage } from '@lantern/protocol';
import { openRelay, type RelayTransport } from '../src/relay.js';

const peerId = '00000000-0000-4000-8000-000000000001';
const sessionId = '00000000-0000-4000-8000-000000000002';
function frame(channel: number, payload: Uint8Array) {
  const bytes = new Uint8Array(37 + payload.byteLength);
  bytes.set(new TextEncoder().encode(sessionId)); bytes[36] = channel; bytes.set(payload, 37);
  return bytes.buffer;
}
function opening() {
  let message: ((message: ServerMessage) => void) | undefined;
  let binary: ((data: ArrayBuffer) => void) | undefined;
  const sent: ArrayBuffer[] = [];
  const socket = { readyState: 1, send(data: string | ArrayBuffer) { if (data instanceof ArrayBuffer) sent.push(data); } };
  const pending = openRelay(socket, peerId, sessionId,
    (listener) => { message = listener; return () => { message = undefined; }; },
    (listener) => { binary = listener; return () => { binary = undefined; }; }, () => {});
  return { pending, sent, ready: () => message?.({ version: 1, type: 'relay.ready', from: peerId, sessionId }), binary: (data: ArrayBuffer) => binary?.(data) };
}

describe('LAN relay readiness', () => {
  it('retains frames arriving in the ready turn until the receiving engine subscribes', async () => {
    const relay = opening();
    relay.ready();
    relay.binary(frame(0, new Uint8Array([1, 2, 3])));
    relay.binary(frame(0, new Uint8Array([4, 5])));
    const transport = await relay.pending;
    try {
      const received: number[][] = [];
      transport.control.addEventListener('message', (event) => received.push([...new Uint8Array((event as MessageEvent<ArrayBuffer>).data)]));
      await Promise.resolve();
      expect(received).toEqual([[1, 2, 3], [4, 5]]);
    } finally { transport.close(); }
  });

  it('does not expose channels before ready and supports an entire 128 KiB payload', async () => {
    const relay = opening();
    let transport: RelayTransport | undefined;
    void relay.pending.then((value) => { transport = value; });
    await Promise.resolve(); expect(transport).toBeUndefined();
    relay.ready(); transport = await relay.pending;
    try {
      const payload = new Uint8Array(131_072).fill(251);
      transport.data.send(payload.buffer);
      expect(relay.sent[0]?.byteLength).toBe(131_109);
      const received = new Promise<ArrayBuffer>((resolve) => transport?.data.addEventListener('message', (event) => resolve((event as MessageEvent<ArrayBuffer>).data), { once: true }));
      relay.binary(relay.sent[0]!);
      expect(new Uint8Array(await received)).toEqual(payload);
    } finally { transport.close(); }
  });
});
