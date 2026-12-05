import { loadConfig } from '../../signaling/src/config.js';
import { createSignalingServer } from '../../signaling/src/server.js';
export async function startDesktopServer(options: { port?: number; disableMdns?: boolean; downloadsDirectory?: () => string } = {}) {
  const port = options.port ?? 8787;
  const config = loadConfig({ NODE_ENV: 'production', HOST: '0.0.0.0', PORT: String(port), PUBLIC_WS_URL: `ws://127.0.0.1:${port}/ws`, DISCOVERY_MODE: 'lan', ALLOWED_ORIGINS: `http://127.0.0.1:${port},http://localhost:${port},http://localhost,https://localhost`, DISABLE_MDNS: options.disableMdns ? 'true' : 'false' });
  const server = createSignalingServer(config, options);
  try { await server.listen(); return server; }
  catch (error) { await server.close(); throw error; }
}
