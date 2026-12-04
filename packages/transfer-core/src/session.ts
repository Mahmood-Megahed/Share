import { TransferEngine } from './engine.js';
import { LanPeerConnection } from './rtc.js';
import type { LanPeerOptions } from './rtc.js';
import type { TransferEngineOptions } from './types.js';

export interface TransferPeerOptions extends LanPeerOptions {
  engine?: Omit<TransferEngineOptions, 'transport' | 'peerIdentity'>;
}

/** Connects validated LAN WebRTC channels to the streaming transfer engine. */
export async function connectTransferPeer(options: TransferPeerOptions): Promise<{
  connection: LanPeerConnection;
  engine: TransferEngine;
  close(): Promise<void>;
}> {
  const connection = await LanPeerConnection.connect(options);
  try {
    const engine = new TransferEngine({ ...options.engine, transport: connection.transport, peerIdentity: options.peerId });
    return { connection, engine, close: () => engine.close() };
  } catch (error) {
    connection.close();
    throw error;
  }
}
