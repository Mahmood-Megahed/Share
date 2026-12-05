import { TransferEngine } from './engine.js';
import { LanPeerConnection } from './rtc.js';
import type { LanPeerOptions } from './rtc.js';
import type { TransferEngineOptions, TransferTransport } from './types.js';

export interface TransferPeerOptions extends LanPeerOptions {
  engine?: Omit<TransferEngineOptions, 'transport' | 'peerIdentity'>;
}

/** Connects validated LAN WebRTC channels to the streaming transfer engine. */
export async function connectTransferPeer(options: TransferPeerOptions): Promise<{
  connection: { transport: TransferTransport; close(): void };
  engine: TransferEngine;
  close(): Promise<void>;
}> {
  let connection: { transport: TransferTransport; close(): void };
  const relay = options.signaling.lanRelayAvailable === true && options.signaling.openRelay;
  try {
    connection = await LanPeerConnection.connect({ ...options, timeoutMs: relay ? Math.min(options.timeoutMs ?? 6000, 6000) : options.timeoutMs ?? 30_000 });
  } catch (error) {
    if (!relay || options.signal?.aborted) throw error;
    const sessionId = options.sessionId ?? options.offer?.sessionId;
    if (!sessionId) throw error;
    const transport = await relay.call(options.signaling, options.peerId, sessionId, options.signal);
    connection = { transport, close: () => transport.close() };
  }
  try {
    const engine = new TransferEngine({ ...options.engine, transport: connection.transport, peerIdentity: options.peerId });
    return { connection, engine, close: () => engine.close() };
  } catch (error) {
    connection.close();
    throw error;
  }
}
