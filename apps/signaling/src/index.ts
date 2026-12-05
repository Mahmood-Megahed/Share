import { networkInterfaces } from 'node:os';
import { loadConfig } from './config.js';
import { createSignalingServer } from './server.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const server = createSignalingServer(config);
  let exiting = false;
  const log = (level: 'info' | 'error', event: string, details: Record<string, unknown> = {}): void => {
    if (config.logLevel === 'silent' || config.logLevel === 'error' && level === 'info') return;
    const stream = level === 'error' ? process.stderr : process.stdout;
    stream.write(`${JSON.stringify({ time: new Date().toISOString(), level, event, ...details })}\n`);
  };
  const stop = (exitCode: number): void => {
    if (exiting) return;
    exiting = true;
    log('info', 'shutdown');
    void server.close().then(() => { process.exitCode = exitCode; }).catch(() => {
      log('error', 'shutdown_failed'); process.exitCode = 1;
    });
  };
  process.once('SIGINT', () => stop(0));
  process.once('SIGTERM', () => stop(0));
  server.http.on('error', (error: NodeJS.ErrnoException) => { log('error', 'listener_error', { code: error.code }); stop(1); });
  try {
    const address = await server.listen();
    log('info', 'listening', { host: address.host, port: address.port, discovery: config.discoveryMode });
    if (config.discoveryMode === 'lan') {
      process.stdout.write(`Local URL: http://localhost:${address.port}\n`);
      const lanAddresses = new Set(Object.values(networkInterfaces()).flatMap((entries) => entries ?? [])
        .filter((entry) => !entry.internal && entry.family === 'IPv4' && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(entry.address))
        .map((entry) => entry.address));
      for (const ip of lanAddresses) process.stdout.write(`LAN URL: http://${ip}:${address.port}\n`);
    }
  } catch (error) {
    await server.close();
    log('error', 'startup_failed', { message: error instanceof Error ? error.message : 'Unknown error' });
    process.exitCode = 1;
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`${JSON.stringify({ level: 'error', event: 'configuration_failed', message: error instanceof Error ? error.message : 'Unknown error' })}\n`);
  process.exitCode = 1;
});
