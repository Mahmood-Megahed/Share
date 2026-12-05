import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const production: NodeJS.ProcessEnv = {
  NODE_ENV: 'production', PUBLIC_WS_URL: 'wss://signal.example/ws', ALLOWED_ORIGINS: 'https://app.example',
};

describe('configuration', () => {
  it('loads isolated test defaults and accepts an ephemeral port', () => {
    const config = loadConfig({ NODE_ENV: 'test', PORT: '0' });
    expect(config.nodeEnv).toBe('test');
    expect(config.host).toBe('0.0.0.0');
    expect(config.port).toBe(0);
    expect(config.allowedOrigins.has('http://localhost:5173')).toBe(true);
    expect(config.allowMissingOrigin).toBe(false);
    expect(config.trustedProxies).toEqual([]);
    expect(config.discoveryMode).toBe('lan');
  });

  it('trims and deduplicates origin lists and accepts explicit proxy CIDRs', () => {
    const config = loadConfig({
      ALLOWED_ORIGINS: ' http://localhost:5173,https://app.example,http://localhost:5173, ',
      TRUSTED_PROXIES: '127.0.0.1/32, ::1/128', ALLOW_MISSING_ORIGIN: 'true',
    });
    expect([...config.allowedOrigins]).toEqual(['http://localhost:5173', 'https://app.example']);
    expect(config.trustedProxies).toEqual(['127.0.0.1/32', '::1/128']);
    expect(config.allowMissingOrigin).toBe(true);
  });

  it('requires secure production WebSocket and HTTPS origins and defaults production discovery to lan', () => {
    const config = loadConfig(production);
    expect(config.publicWsUrl).toBe('wss://signal.example/ws');
    expect(config.discoveryMode).toBe('lan');
    expect(config.allowMissingOrigin).toBe(false);
    expect(() => loadConfig({ ...production, PUBLIC_WS_URL: 'ws://signal.example/ws' })).toThrow(/require WSS/u);
    expect(() => loadConfig({ ...production, ALLOWED_ORIGINS: 'http://app.example' })).toThrow(/HTTPS origins/u);
    expect(loadConfig({ NODE_ENV: 'production' }).publicWsUrl).toBe('ws://localhost:8787/ws');
  });

  it('honors explicitly configured production LAN discovery and missing-Origin policy', () => {
    const config = loadConfig({ ...production, DISCOVERY_MODE: 'lan', ALLOW_MISSING_ORIGIN: 'true' });
    expect(config.discoveryMode).toBe('lan');
    expect(config.allowMissingOrigin).toBe(true);
  });

  it.each([
    'https://signal.example/ws', 'ws://signal.example/', 'wss://signal.example/ws?token=x',
    'wss://signal.example/ws#fragment', 'wss://user:password@signal.example/ws',
    'wss://signal.example/ws/', 'invalid',
  ])('rejects an invalid public signaling URL %s', (PUBLIC_WS_URL) => {
    expect(() => loadConfig({ PUBLIC_WS_URL })).toThrow();
  });

  it.each(['', ' , ', '*', 'https://*.example', 'https://app.example/', 'https://app.example/path', 'https://app.example?q=x', 'file:///tmp', 'https://user:pass@app.example'])('rejects nonexact/non-HTTP origins %s', (ALLOWED_ORIGINS) => {
    expect(() => loadConfig({ ALLOWED_ORIGINS })).toThrow();
  });

  it.each([
    { PORT: '-1' }, { PORT: '65536' }, { PORT: '1.5' }, { PORT: 'invalid' },
    { MAX_CONNECTIONS: '0' }, { MAX_CONNECTIONS_PER_IP: '1001' }, { MAX_ROOM_SIZE: '1' },
    { MAX_LINKS_PER_DEVICE: '65' }, { MAX_SESSIONS_PER_DEVICE: '0' }, { MAX_PENDING_PAIRS: '2001' },
    { MAX_OUTBOUND_BYTES: '16383' }, { DISCOVERY_IPV4_PREFIX: '7' }, { DISCOVERY_IPV6_PREFIX: '129' },
    { ALLOW_MISSING_ORIGIN: 'yes' }, { TRUSTED_PROXIES: 'not-a-cidr' },
    { DISCOVERY_MODE: 'public' }, { NODE_ENV: 'staging' },
  ])('rejects invalid or out-of-bounds settings %j', (env) => {
    expect(() => loadConfig(env)).toThrow();
  });
});
