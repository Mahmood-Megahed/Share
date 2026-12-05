import type { ClientMessage, ServerMessage } from '@lantern/protocol';

export interface RelaySocket {
  readonly readyState: number;
  readonly bufferedAmount?: number;
  send(data: string | ArrayBuffer): void;
}
export interface RelayTransport {
  control: RelayChannel; data: RelayChannel;
  getMaxMessageSize(): number;
  close(): void;
}
const MAX_FRAME = 131_072;
const HEADER = 37;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export class RelayChannel extends EventTarget {
  readyState: 'connecting' | 'open' | 'closing' | 'closed' = 'connecting';
  bufferedAmountLowThreshold = 0;
  get bufferedAmount(): number { return this.socket.bufferedAmount ?? 0; }
  private listening = false;
  private scheduled = false;
  private pendingBytes = 0;
  private readonly pending: ArrayBuffer[] = [];
  constructor(private readonly socket: RelaySocket, private readonly sessionId: string, private readonly channel: number, private readonly closeTransport: () => void) { super(); }
  override addEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: AddEventListenerOptions | boolean): void {
    super.addEventListener(type, listener, options);
    if (type === 'message' && listener) { this.listening = true; this.flush(); }
  }
  receive(frame: ArrayBuffer): void {
    if (this.readyState !== 'open') return;
    if (this.pendingBytes + frame.byteLength > 4 * MAX_FRAME) { this.closeTransport(); return; }
    this.pending.push(frame); this.pendingBytes += frame.byteLength; this.flush();
  }
  private flush(): void {
    if (!this.listening || this.scheduled || this.pending.length === 0) return;
    this.scheduled = true;
    // ws may deliver ready and binary frames in the same turn, before the engine attaches.
    queueMicrotask(() => {
      this.scheduled = false;
      const frames = this.pending.splice(0); this.pendingBytes = 0;
      for (const frame of frames) {
        if (this.readyState === 'open') this.dispatchEvent(new MessageEvent('message', { data: frame }));
      }
    });
  }
  discardPending(): void { this.pending.length = 0; this.pendingBytes = 0; }
  send(data: ArrayBuffer): void {
    if (this.readyState !== 'open' || this.socket.readyState !== 1 || data.byteLength > MAX_FRAME) throw new Error('Local relay channel is closed or frame exceeds its bound');
    const frame = new Uint8Array(HEADER + data.byteLength);
    frame.set(encoder.encode(this.sessionId)); frame[36] = this.channel; frame.set(new Uint8Array(data), HEADER);
    this.socket.send(frame.buffer);
  }
  close(): void { this.closeTransport(); }
}

export function openRelay(socket: RelaySocket, peerId: string, sessionId: string, subscribe: (listener: (message: ServerMessage) => void) => () => void, subscribeBinary: (listener: (data: ArrayBuffer) => void) => () => void, send: (message: ClientMessage) => void, signal?: AbortSignal): Promise<RelayTransport> {
  return new Promise((resolve, reject) => {
    let ready = false, closed = false;
    const cleanups: Array<() => void> = [];
    const finish = (notify = true) => {
      if (closed) return;
      closed = true;
      for (const cleanup of cleanups.splice(0)) cleanup();
      for (const channel of [control, data]) { channel.readyState = 'closed'; channel.discardPending(); channel.dispatchEvent(new Event('close')); }
      if (notify) { try { send({ version: 1, type: 'session.close', to: peerId, sessionId }); } catch { /* Socket teardown already cleans the session. */ } }
      if (!ready) reject(new Error('Local TCP relay setup interrupted'));
    };
    const control = new RelayChannel(socket, sessionId, 0, finish);
    const data = new RelayChannel(socket, sessionId, 1, finish);
    const transport: RelayTransport = { control, data, getMaxMessageSize: () => MAX_FRAME, close: finish };
    cleanups.push(subscribe((message) => {
      if (!('sessionId' in message) || message.sessionId !== sessionId || !('from' in message) || message.from !== peerId) return;
      if (message.type === 'session.closed') finish(false);
      if (message.type === 'relay.ready' && !ready && !closed) {
        ready = true; clearTimeout(timer);
        control.readyState = data.readyState = 'open'; resolve(transport);
      }
    }));
    cleanups.push(subscribeBinary((frame) => {
      if (!ready || closed || frame.byteLength <= HEADER || frame.byteLength > HEADER + MAX_FRAME) return;
      const bytes = new Uint8Array(frame);
      if (decoder.decode(bytes.subarray(0, 36)) !== sessionId || (bytes[36] ?? 255) > 1) return;
      (bytes[36] === 0 ? control : data).receive(frame.slice(HEADER));
    }));
    const timer = setTimeout(finish, 10_000);
    const poll = setInterval(() => {
      if (socket.readyState !== 1) { finish(false); return; }
      for (const channel of [control, data]) if (channel.bufferedAmount <= channel.bufferedAmountLowThreshold) channel.dispatchEvent(new Event('bufferedamountlow'));
    }, 20);
    const abort = () => finish();
    cleanups.push(() => { clearTimeout(timer); clearInterval(poll); signal?.removeEventListener('abort', abort); });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) { finish(); return; }
    try { send({ version: 1, type: 'relay.open', to: peerId, sessionId }); } catch { finish(false); }
  });
}
