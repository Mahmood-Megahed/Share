import type { DuplicatePolicy, ReceiveOrganization } from '../../signaling/src/disk-storage.js';
import { connect } from 'node:net';
import { rankedLanIpv4 } from '../../signaling/src/lan-addresses.js';
import type { DesktopDiagnostics } from '../../client/src/desktop-bridge.js';
import { loadConfig } from '../../signaling/src/config.js';
import { createSignalingServer } from '../../signaling/src/server.js';
export const FIREWALL_FIX_COMMAND = 'netsh advfirewall firewall add rule name="LanShare TCP 8787 (Private)" dir=in action=allow protocol=TCP localport=8787 profile=private remoteip=LocalSubnet enable=yes';
async function reachable(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    let result = false;
    socket.setTimeout(1500, () => socket.destroy());
    socket.once('connect', () => { result = true; socket.destroy(); });
    socket.once('error', () => socket.destroy());
    socket.once('close', () => resolve(result));
  });
}
export async function getDesktopDiagnostics(addresses = rankedLanIpv4(), port = 8787): Promise<DesktopDiagnostics> {
  return { version: '1.8.3', port, remoteReachability: 'not-tested', addresses: await Promise.all(addresses.map(async (address) => ({ address, url: `http://${address}:${port}`, reachable: await reachable(address, port) }))) };
}
export async function startWithRecovery<T>(start: () => Promise<T>, recover: (port: number) => Promise<'retry' | 'exit'>, log: (value: Record<string, unknown>) => void = (value) => { process.stderr.write(`${JSON.stringify(value)}\n`); }, port = 8787): Promise<T | undefined> {
  for (;;) {
    try { return await start(); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'UNKNOWN';
      log({ event: 'desktop_startup_failed', level: 'error', code, port, host: '0.0.0.0', platform: process.platform, message: error instanceof Error ? error.message : String(error) });
      if (code !== 'EADDRINUSE') throw error;
      if (await recover(port) !== 'retry') return undefined;
    }
  }
}
export async function startDesktopServer(options: { port?: number; disableMdns?: boolean; downloadsDirectory?: () => string; duplicatePolicy?: () => DuplicatePolicy; receiveOrganization?: () => ReceiveOrganization; groupLooseFiles?: () => boolean; startupSweepDelayMs?: number; bytesPerSecond?: () => number } = {}) {
  const port = options.port ?? 8787;
  if (port && await reachable('127.0.0.1', port)) {
    const error: NodeJS.ErrnoException = new Error(`Port ${port} is already occupied`); error.code = 'EADDRINUSE'; throw error;
  }
  const config = loadConfig({ NODE_ENV: 'production', HOST: '0.0.0.0', PORT: String(port), PUBLIC_WS_URL: `ws://127.0.0.1:${port}/ws`, DISCOVERY_MODE: 'lan', ALLOWED_ORIGINS: `http://127.0.0.1:${port},http://localhost:${port},http://localhost,https://localhost`, DISABLE_MDNS: options.disableMdns ? 'true' : 'false' });
  const server = createSignalingServer(config, { ...options, startupSweepDelayMs: options.startupSweepDelayMs ?? 5000, healthVersion: '1.8.3' });
  try { await server.listen(); return server; }
  catch (error) { await server.close(); throw error; }
}
