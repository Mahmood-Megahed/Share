import { TransferEngine } from './engine.js';
import { LanPeerConnection } from './rtc.js';
import type { LanPeerOptions } from './rtc.js';
import type { TransferEngineOptions, TransferTransport } from './types.js';

export interface TransferPeerOptions extends LanPeerOptions {
  engine?: Omit<TransferEngineOptions, 'transport' | 'peerIdentity'>;
  preferLocalTcp?: boolean;
  onTransportError?: (reason: string) => void;
}

/** Connects LAN channels to the streaming transfer engine, with a local-only TCP fallback. */
export async function connectTransferPeer(options: TransferPeerOptions): Promise<{
  connection: { transport: TransferTransport; close(): void };
  engine: TransferEngine;
  transportKind: 'p2p' | 'lan-tcp';
  close(): Promise<void>;
}> {
  let connection: { transport: TransferTransport; close(): void };
  let transportKind: 'p2p' | 'lan-tcp' = 'p2p';
  const relay = options.signaling.lanRelayAvailable === true && options.signaling.openRelay;
  const openLocalTcp = async () => {
    const sessionId = options.sessionId ?? options.offer?.sessionId;
    if (!relay || !sessionId) throw new Error('Local TCP transport is unavailable');
    const transport = await relay.call(options.signaling, options.peerId, sessionId, options.signal);
    transportKind = 'lan-tcp';
    return { transport, close: () => transport.close() };
  };
  if (relay && options.preferLocalTcp) {
    connection = await openLocalTcp();
  } else {
    try {
      connection = await LanPeerConnection.connect({ ...options, timeoutMs: relay ? Math.min(options.timeoutMs ?? 4000, 4000) : options.timeoutMs ?? 30_000 });
    } catch (error) {
      // Diagnostics must not prevent an otherwise healthy local TCP fallback.
      try { options.onTransportError?.(sanitizeTransportError(error)); } catch { /* Best-effort diagnostic callback. */ }
      if (!relay || options.signal?.aborted) throw error;
      connection = await openLocalTcp();
    }
  }
  try {
    const engine = new TransferEngine({ ...options.engine, transport: connection.transport, peerIdentity: options.peerId });
    return { connection, engine, transportKind, close: () => engine.close() };
  } catch (error) {
    connection.close();
    throw error;
  }
}

export function sanitizeTransportError(error: unknown): string {
  const messages: string[] = [];
  let current = error;
  for (let depth = 0; depth < 3 && current instanceof Error; depth++) {
    messages.push(current.message);
    current = current.cause;
  }
  return (messages.join(': ') || 'Unknown transport error')
    .replace(/(?:wss?|https?):\/\/\S+/giu, '[endpoint]')
    .replace(/\b(?:token|authorization|password|secret)\s*[:=]\s*[^\s,;]+/giu, '[redacted]')
    .replace(/\b[A-Za-z0-9_+/-]{32,}={0,2}\b/gu, '[redacted]')
    .replace(/[\r\n\0]/gu, ' ')
    .slice(0, 500);
}
