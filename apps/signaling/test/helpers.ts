import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { WebSocket, type ClientOptions } from 'ws';
import { afterEach, expect } from 'vitest';
import { ServerMessageSchema, type ClientMessage, type ServerMessage } from '@lantern/protocol';
import { loadConfig } from '../src/config.js';
import { createSignalingServer } from '../src/server.js';

export const ORIGIN = 'http://localhost:5173';
export const KEY = 'a'.repeat(32);
export const OTHER_KEY = 'b'.repeat(32);
export type SignalingServer = ReturnType<typeof createSignalingServer>;
type MessageOf<T extends ServerMessage['type']> = Extract<ServerMessage, { type: T }>;
type Waiter = { poll: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };
const servers: SignalingServer[] = [];
const clients: TestClient[] = [];
const sockets = new Set<WebSocket>();

export class TestClient {
  readonly messages: ServerMessage[] = [];
  readonly failures: Error[] = [];
  readonly closed: Promise<{ code: number; reason: string }>;
  private readonly consumed = new Set<number>();
  private readonly waiters = new Set<Waiter>();
  private heartbeat: ReturnType<typeof setInterval> | undefined;

  constructor(readonly socket: WebSocket) {
    sockets.add(socket);
    clients.push(this);
    this.closed = new Promise((resolve) => socket.once('close', (code, reason) => {
      this.stopHeartbeat();
      resolve({ code, reason: reason.toString() });
    }));
    socket.on('error', () => { /* Expected transport failures are asserted through close/upgrade. */ });
    socket.on('message', (data, binary) => {
      try {
        if (binary) throw new Error('Server sent an unexpected binary message');
        const json: unknown = JSON.parse(data.toString());
        this.messages.push(ServerMessageSchema.parse(json));
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        this.failures.push(failure);
        for (const waiter of this.waiters) waiter.reject(failure);
      }
      for (const waiter of [...this.waiters]) waiter.poll();
    });
  }

  send(message: ClientMessage): void { this.socket.send(JSON.stringify(message)); }

  wait<T extends ServerMessage['type']>(type: T, predicate: (message: MessageOf<T>) => boolean = () => true): Promise<MessageOf<T>> {
    return new Promise((resolve, reject) => {
      const finish = (error?: Error, message?: MessageOf<T>): void => {
        clearTimeout(waiter.timer);
        this.waiters.delete(waiter);
        if (error !== undefined) reject(error);
        else if (message !== undefined) resolve(message);
      };
      const waiter: Waiter = {
        reject: (error) => finish(error),
        timer: setTimeout(() => finish(new Error(`Timed out waiting for ${type}; received ${this.messages.map((message) => message.type).join(', ')}`)), 1500),
        poll: () => {
          const failure = this.failures[0];
          if (failure !== undefined) { finish(failure); return; }
          const index = this.messages.findIndex((message, index) => !this.consumed.has(index) && message.type === type && predicate(message as MessageOf<T>));
          if (index !== -1) {
            this.consumed.add(index);
            finish(undefined, this.messages[index] as MessageOf<T>);
          }
        },
      };
      this.waiters.add(waiter);
      waiter.poll();
    });
  }

  async register(name: string, discoveryKey?: string): Promise<string> {
    this.send({ version: 1, type: 'register', device: { name, type: 'laptop', os: 'Test OS' }, ...(discoveryKey === undefined ? {} : { discoveryKey }) });
    const welcome = await this.wait('welcome');
    expect(welcome.self.name).toBe(name);
    expect(welcome.heartbeatIntervalMs).toBe(15000);
    expect(welcome.presenceTimeoutMs).toBe(45000);
    this.heartbeat = setInterval(() => {
      if (this.socket.readyState === WebSocket.OPEN) this.send({ version: 1, type: 'heartbeat' });
    }, 1000);
    return welcome.self.id;
  }

  stopHeartbeat(): void {
    if (this.heartbeat !== undefined) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
  }

  async barrier(): Promise<void> {
    // Remove previously received acknowledgments; wait() retains all other queued messages.
    this.messages.forEach((message, index) => { if (message.type === 'heartbeat.ack') this.consumed.add(index); });
    this.send({ version: 1, type: 'heartbeat' });
    await this.wait('heartbeat.ack');
  }

  dispose(): void {
    this.stopHeartbeat();
    for (const waiter of this.waiters) clearTimeout(waiter.timer);
    this.waiters.clear();
  }
}

export async function startServer(env: NodeJS.ProcessEnv = {}): Promise<{ server: SignalingServer; url: string }> {
  const server = createSignalingServer(loadConfig({ NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', ALLOWED_ORIGINS: ORIGIN, LOG_LEVEL: 'silent', ...env }));
  servers.push(server);
  const { url } = await server.listen();
  return { server, url };
}

export async function connect(url: string, options: ClientOptions = {}, includeOrigin = true): Promise<TestClient> {
  const socket = new WebSocket(url, { ...(includeOrigin ? { origin: ORIGIN } : {}), ...options });
  const client = new TestClient(socket);
  await once(socket, 'open');
  return client;
}

export async function registered(url: string, name: string, discoveryKey?: string): Promise<{ client: TestClient; id: string }> {
  const client = await connect(url);
  const id = await client.register(name, discoveryKey);
  return { client, id };
}

export function rejectedUpgrade(url: string, options: ClientOptions = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, options);
    sockets.add(socket);
    const timer = setTimeout(() => { socket.terminate(); reject(new Error('Upgrade did not settle')); }, 1500);
    socket.on('error', () => { /* Rejected upgrade is asserted using its HTTP status. */ });
    socket.once('open', () => { clearTimeout(timer); socket.close(); reject(new Error('Unexpected accepted upgrade')); });
    socket.once('unexpected-response', (_request, response) => {
      clearTimeout(timer);
      response.resume();
      socket.terminate();
      resolve(response.statusCode ?? 0);
    });
  });
}

export async function expectError(client: TestClient, code: MessageOf<'error'>['code']): Promise<void> {
  expect(await client.wait('error')).toMatchObject({ version: 1, type: 'error', code });
}

export function sdp(setup: 'actpass' | 'active' = 'actpass'): string {
  const fingerprint = Array.from({ length: 32 }, (_, index) => index.toString(16).padStart(2, '0').toUpperCase()).join(':');
  return [
    'v=0', 'o=- 1 1 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0',
    'a=mid:0', 'a=ice-ufrag:abcd', `a=ice-pwd:${'p'.repeat(22)}`,
    `a=fingerprint:sha-256 ${fingerprint}`, `a=setup:${setup}`, 'a=sctp-port:5000', 'a=max-message-size:262144', '',
  ].join('\r\n');
}

export const candidate = (address = '192.168.1.20', kind = 'host'): string =>
  `candidate:1 1 udp 2122260223 ${address} 50000 typ ${kind}`;

export function offer(to: string, sessionId: string = randomUUID()): Extract<ClientMessage, { type: 'signal.offer' }> {
  return { version: 1, type: 'signal.offer', to, sessionId, sdp: sdp() };
}

afterEach(async () => {
  for (const client of clients) client.dispose();
  await Promise.all([...sockets].map(async (socket) => {
    if (socket.readyState === WebSocket.CLOSED) return;
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    socket.terminate();
    await closed;
  }));
  await Promise.all(servers.map((server) => server.close()));
  const failures = clients.flatMap((client) => client.failures);
  clients.length = 0; servers.length = 0; sockets.clear();
  expect(failures, 'Every server message must match ServerMessageSchema').toEqual([]);
});
