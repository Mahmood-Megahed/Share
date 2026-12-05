import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { createConnection, type Socket } from 'node:net';
import { performance } from 'node:perf_hooks';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_MESSAGE_BYTES, ServerMessageSchema, type ClientMessage, type Device, type ServerMessage } from '@lantern/protocol';
import { loadConfig } from '../src/config.js';
import { SignalingHub } from '../src/hub.js';
import { validDataChannelSdp } from '../src/ice.js';
import { offer, registered, sdp, startServer } from './helpers.js';

type MessageOf<T extends ServerMessage['type']> = Extract<ServerMessage, { type: T }>;
type SendCallback = (error?: Error) => void;
type SendData = Parameters<WebSocket['send']>[0];
type SendOptions = Parameters<WebSocket['send']>[1];

// The hub's public transport surface, without TCP or ws constructor internals.
class MemorySocket extends EventEmitter implements Pick<WebSocket, 'send' | 'close' | 'terminate' | 'readyState' | 'bufferedAmount'> {
  readonly messages: ServerMessage[] = [];
  readonly wireBytes: number[] = [];
  readonly callbacks: (() => void)[] = [];
  readonly binaryFrames: Buffer[] = [];
  pauseCount = 0;
  resumeCount = 0;
  holdBinary = false;
  closeCode: number | undefined;
  blocked = false;
  holdFrom: ServerMessage['type'] | undefined;
  private holding = false;
  private queuedBytes = 0;
  private state: WebSocket['readyState'] = WebSocket.OPEN;

  constructor(private readonly outboundLimit: number) { super(); }

  get readyState(): WebSocket['readyState'] { return this.state; }
  get bufferedAmount(): number { return this.blocked ? this.outboundLimit : this.queuedBytes; }

  send(data: SendData, optionsOrCallback?: SendOptions | SendCallback, callback?: SendCallback): void {
    if (typeof data !== 'string') {
      if (!Buffer.isBuffer(data)) throw new Error('Expected a bounded binary relay buffer');
      this.binaryFrames.push(Buffer.from(data));
      this.queuedBytes += data.length;
      const onSent = typeof optionsOrCallback === 'function' ? optionsOrCallback : callback;
      const complete = () => { this.queuedBytes -= data.length; onSent?.(); };
      if (this.holdBinary) this.callbacks.push(complete); else complete();
      return;
    }
    const json: unknown = JSON.parse(data);
    const message = ServerMessageSchema.parse(json);
    const bytes = Buffer.byteLength(data);
    this.messages.push(message);
    this.wireBytes.push(bytes);
    this.queuedBytes += bytes;
    const onSent = typeof optionsOrCallback === 'function' ? optionsOrCallback : callback;
    const complete = (): void => { this.queuedBytes -= bytes; onSent?.(); };
    if (message.type === this.holdFrom) this.holding = true;
    if (this.holding) this.callbacks.push(complete);
    else complete();
  }

  close(code = 1000, reason: string | Buffer = ''): void {
    if (this.state === WebSocket.CLOSED) return;
    this.closeCode = code;
    this.state = WebSocket.CLOSED;
    // ws emits close asynchronously, after the hub installs eviction cleanup.
    queueMicrotask(() => this.emit('close', code, Buffer.from(reason)));
  }

  pause(): void { this.pauseCount++; }
  resume(): void { this.resumeCount++; }
  ping(): void {}
  terminate(): void { this.close(1006); }

  receive(message: ClientMessage): void { this.emit('message', Buffer.from(JSON.stringify(message)), false); }

  last<T extends ServerMessage['type']>(type: T): MessageOf<T> {
    const message = this.messages.findLast((entry) => entry.type === type);
    if (message === undefined) throw new Error(`No ${type} frame was sent`);
    return message as MessageOf<T>;
  }

  acknowledge(): void {
    const callback = this.callbacks.shift();
    if (callback === undefined) throw new Error('No queued write callback');
    callback();
  }
}

const hubs: SignalingHub[] = [];
const rawSockets: Socket[] = [];

function memoryHub(env: NodeJS.ProcessEnv = {}) {
  const config = loadConfig({ NODE_ENV: 'test', PORT: '0', MAX_OUTBOUND_BYTES: String(MAX_MESSAGE_BYTES), ...env });
  const hub = new SignalingHub(config);
  hubs.push(hub);
  const add = (name: string, os = 'Test OS', holdFrom?: ServerMessage['type']) => {
    const socket = new MemorySocket(config.maxOutboundBytes);
    socket.holdFrom = holdFrom;
    // attach requires the full ws class; this boundary adapts its checked public transport subset.
    hub.attach(socket as unknown as WebSocket, '192.168.1.20');
    socket.receive({ version: 1, type: 'register', device: { name, type: 'laptop', os } });
    return { socket, device: socket.last('welcome').self };
  };
  return { hub, add };
}

afterEach(async () => {
  for (const socket of rawSockets) socket.destroy();
  rawSockets.length = 0;
  for (const hub of hubs) hub.shutdown();
  hubs.length = 0;
  await Promise.resolve();
});

describe('reviewed reliability regressions', () => {
  it('pauses relay source reads until destination writes drain without charging data to the signaling queue', async () => {
    const { hub, add } = memoryHub({ HOST: '127.0.0.1' });
    const sender = add('Relay sender'), receiver = add('Slow relay receiver');
    const sessionId = randomUUID();
    sender.socket.receive({ version: 1, type: 'relay.open', to: receiver.device.id, sessionId });
    receiver.socket.receive({ version: 1, type: 'relay.open', to: sender.device.id, sessionId });
    receiver.socket.holdBinary = true;
    const frame = Buffer.alloc(37 + 131_072, 1);
    frame.write(sessionId, 0, 'ascii'); frame[36] = 1;
    for (let index = 0; index < 16; index++) sender.socket.emit('message', frame, true);
    expect(sender.socket.pauseCount).toBe(1);
    expect(sender.socket.resumeCount).toBe(0);
    receiver.socket.receive({ version: 1, type: 'heartbeat' });
    expect(receiver.socket.last('heartbeat.ack')).toBeDefined();
    expect(hub.size).toBe(2);
    for (let index = 0; index < 12; index++) receiver.socket.acknowledge();
    expect(sender.socket.resumeCount).toBe(0);
    receiver.socket.acknowledge();
    expect(sender.socket.resumeCount).toBe(1);
    while (receiver.socket.callbacks.length) receiver.socket.acknowledge();
    expect(receiver.socket.binaryFrames).toEqual(Array.from({ length: 16 }, () => frame));
    for (let index = 0; index < 16; index++) sender.socket.emit('message', frame, true);
    expect(sender.socket.pauseCount).toBe(2);
    receiver.socket.close(); await Promise.resolve();
    expect(sender.socket.resumeCount).toBe(2);
    expect(hub.size).toBe(1);
  });

  it('keeps timer-throttled clients alive on native pongs and expires only after 45 seconds of silence', () => {
    const origin = Date.now(); let now = origin;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const { hub, add } = memoryHub(); const { socket } = add('Background WebView');
      now = origin + 16_000; hub.sweep(now); expect(hub.size).toBe(1);
      now = origin + 40_000; socket.emit('pong');
      now = origin + 70_000; hub.sweep(now); expect(hub.size).toBe(1);
      now = origin + 85_001; hub.sweep(now); expect(hub.size).toBe(0);
    } finally { clock.mockRestore(); }
  });

  it('accepts and forwards Firefox SDP origin and compact WMS wildcard semantics', async () => {
    const firefoxSdp = sdp()
      .replace('o=- 1 1 IN IP4 127.0.0.1', 'o=mozilla...THIS_IS_SDPARTA-99.0 1 1 IN IP4 0.0.0.0')
      .replace('a=group:BUNDLE 0', 'a=group:BUNDLE 0\r\na=msid-semantic:WMS *');
    expect(validDataChannelSdp(firefoxSdp)).toBe(true);
    const { url } = await startServer();
    const a = await registered(url, 'Firefox');
    const b = await registered(url, 'Recipient');
    const message = { ...offer(b.id), sdp: firefoxSdp };
    a.client.send(message);
    expect(await b.client.wait('signal.offer')).toMatchObject({ from: a.id, sessionId: message.sessionId, sdp: firefoxSdp });
  });

  it('charges unsolicited pong control frames to the same bucket as JSON messages', async () => {
    const { url } = await startServer();
    const { client } = await registered(url, 'Pong flood');
    // Each burst is below the 80-token capacity; only a shared bucket rejects it.
    for (let index = 0; index < 60; index += 1) client.send({ version: 1, type: 'heartbeat' });
    for (let index = 0; index < 60; index += 1) await client.wait('heartbeat.ack');
    expect(client.socket.readyState).toBe(WebSocket.OPEN);
    for (let index = 0; index < 60; index += 1) client.socket.pong();
    expect((await client.closed).code).toBe(1008);
  });

  it('does not let a half-open rejected TCP upgrade hold shutdown until its three-second deadline', async () => {
    const { server, url } = await startServer();
    const address = new URL(url);
    const socket = createConnection({ host: '127.0.0.1', port: Number(address.port), allowHalfOpen: true });
    rawSockets.push(socket);
    socket.on('error', () => { /* Rejection can close either half of the raw connection. */ });
    await once(socket, 'connect');
    const response = new Promise<string>((resolve) => {
      let text = '';
      socket.on('data', (chunk: Buffer) => {
        text += chunk.toString();
        if (text.includes('\r\n\r\n')) resolve(text);
      });
    });
    socket.write([
      'GET /ws HTTP/1.1', `Host: 127.0.0.1:${address.port}`, 'Connection: Upgrade',
      'Upgrade: websocket', 'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', '', '',
    ].join('\r\n'));
    expect(await response).toMatch(/^HTTP\/1\.1 403 Forbidden/u);
    expect(socket.writableEnded).toBe(false);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const began = performance.now();
    try {
      await Promise.race([server.close(), new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Rejected upgrade retained server.close for 1500ms')), 1500);
      })]);
      expect(performance.now() - began).toBeLessThan(1500);
      expect(server.http.listening).toBe(false);
    } finally {
      clearTimeout(timer);
      socket.destroy();
    }
  });

  it('does not notify an owner of a pending request after synchronous joiner backpressure removes the device', () => {
    const { hub, add } = memoryHub();
    const owner = add('Owner');
    const joiner = add('Joiner');
    owner.socket.receive({ version: 1, type: 'pair.create' });
    const created = owner.socket.last('pair.created');
    const before = owner.socket.messages.length;
    joiner.socket.blocked = true;
    joiner.socket.receive({ version: 1, type: 'pair.join', code: created.code });
    expect(joiner.socket.closeCode).toBe(1013);
    expect(hub.size).toBe(1);
    const notifications = owner.socket.messages.slice(before);
    expect(notifications).toContainEqual({ version: 1, type: 'device.left', deviceId: joiner.device.id });
    expect(notifications.some((message) => message.type === 'pair.request' || message.type === 'pair.linked' || message.type === 'device.upsert')).toBe(false);
    const replacement = add('Replacement');
    replacement.socket.receive({ version: 1, type: 'pair.join', token: created.token });
    expect(replacement.socket.last('error').code).toBe('PAIR_UNAVAILABLE');
  });

  it.each(['owner', 'joiner'] as const)('does not emit ghost pairing notifications after backpressure on the %s linked frame', (blockedSide) => {
    const { hub, add } = memoryHub({ DISCOVERY_MODE: 'paired' });
    const owner = add('Owner');
    const joiner = add('Joiner');
    owner.socket.receive({ version: 1, type: 'pair.create' });
    joiner.socket.receive({ version: 1, type: 'pair.join', token: owner.socket.last('pair.created').token });
    const request = owner.socket.last('pair.request');
    const blocked = blockedSide === 'owner' ? owner : joiner;
    const survivor = blockedSide === 'owner' ? joiner : owner;
    const before = survivor.socket.messages.length;
    blocked.socket.blocked = true;
    owner.socket.receive({ version: 1, type: 'pair.respond', requestId: request.requestId, accept: true });
    expect(blocked.socket.closeCode).toBe(1013);
    expect(hub.size).toBe(1);
    const notifications = survivor.socket.messages.slice(before);
    const departed = notifications.findIndex((message) => message.type === 'device.left' && message.deviceId === blocked.device.id);
    // The joiner has not seen the owner if the first linked frame failed.
    if (blockedSide === 'owner') expect(departed).toBe(-1);
    else expect(departed).toBeGreaterThanOrEqual(0);
    expect(notifications.slice(departed + 1).some((message) => message.type === 'pair.linked' || message.type === 'device.upsert' || message.type === 'pair.request')).toBe(false);
    expect(notifications.some((message) => message.type === 'device.upsert')).toBe(false);
    survivor.socket.receive(offer(blocked.device.id));
    expect(survivor.socket.last('error').code).toBe('PEER_UNAVAILABLE');
  });

  it('does not publish a newly visible peer after synchronous backpressure removes that peer', () => {
    const { hub, add } = memoryHub();
    const hidden = add('Hidden');
    hidden.socket.receive({ version: 1, type: 'visibility.set', visibility: 'trusted' });
    const observer = add('Observer');
    expect(observer.socket.last('presence').devices).toEqual([]);
    const before = observer.socket.messages.length;
    hidden.socket.blocked = true;
    hidden.socket.receive({ version: 1, type: 'visibility.set', visibility: 'network' });
    expect(hidden.socket.closeCode).toBe(1013); expect(hub.size).toBe(1);
    expect(observer.socket.messages.slice(before).some((message) => message.type === 'device.upsert' || message.type === 'device.left')).toBe(false);
  });

  it('bounds large presence snapshots to 16KiB and paces remaining upserts by write acknowledgments', () => {
    const { hub, add } = memoryHub({ MAX_ROOM_SIZE: '128' });
    const devices = Array.from({ length: 80 }, (_, index) => add(`${index.toString().padStart(2, '0')}${'界'.repeat(46)}`, '界'.repeat(32)).device);
    const fullPresence = { version: 1, type: 'presence', devices };
    expect(Buffer.byteLength(JSON.stringify(fullPresence))).toBeGreaterThan(MAX_MESSAGE_BYTES);
    const newcomer = add('New arrival', 'Test OS', 'presence');
    const snapshot = newcomer.socket.last('presence');
    expect(snapshot.devices.length).toBeGreaterThan(0);
    expect(snapshot.devices.length).toBeLessThan(devices.length);
    expect(newcomer.socket.wireBytes.every((bytes) => bytes <= MAX_MESSAGE_BYTES)).toBe(true);
    expect(newcomer.socket.messages.filter((message) => message.type === 'device.upsert')).toHaveLength(0);
    expect(newcomer.socket.callbacks).toHaveLength(1);
    const visible = new Map<string, Device>(snapshot.devices.map((device) => [device.id, device]));
    const remaining = devices.length - snapshot.devices.length;
    for (let index = 0; index < remaining; index += 1) {
      newcomer.socket.acknowledge();
      const upserts = newcomer.socket.messages.filter((message) => message.type === 'device.upsert');
      expect(upserts).toHaveLength(index + 1);
      const upsert = newcomer.socket.last('device.upsert');
      visible.set(upsert.device.id, upsert.device);
      expect(newcomer.socket.callbacks).toHaveLength(1);
      expect(newcomer.socket.readyState).toBe(WebSocket.OPEN);
    }
    newcomer.socket.acknowledge();
    expect(newcomer.socket.callbacks).toHaveLength(0);
    expect(visible).toEqual(new Map(devices.map((device) => [device.id, { ...device, trusted: false }])));
    expect(newcomer.socket.wireBytes.every((bytes) => bytes <= MAX_MESSAGE_BYTES)).toBe(true);
    expect(newcomer.socket.closeCode).toBeUndefined();
    expect(hub.size).toBe(81);
  });
});
