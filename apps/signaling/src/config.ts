import { z } from 'zod';
import ipaddr from 'ipaddr.js';

const integer = (fallback: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(fallback);

const EnvironmentSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('0.0.0.0'),
  DISABLE_MDNS: z.enum(['true', 'false']).default('false'),
  PORT: integer(8787, 0, 65535),
  PUBLIC_WS_URL: z.string().url().default('ws://localhost:8787/ws'),
  ALLOWED_ORIGINS: z.string().default('http://localhost:5173,http://127.0.0.1:5173,https://localhost,http://localhost'),
  TRUSTED_PROXIES: z.string().default(''),
  ALLOW_MISSING_ORIGIN: z.enum(['true', 'false']).default('false'),
  DISCOVERY_MODE: z.enum(['lan', 'paired']).default('lan'),
  DISCOVERY_IPV4_PREFIX: integer(24, 8, 32),
  DISCOVERY_IPV6_PREFIX: integer(64, 48, 128),
  MAX_CONNECTIONS: integer(1000, 1, 10000),
  MAX_CONNECTIONS_PER_IP: integer(32, 1, 1000),
  MAX_ROOM_SIZE: integer(128, 2, 256),
  MAX_LINKS_PER_DEVICE: integer(16, 1, 64),
  MAX_SESSIONS_PER_DEVICE: integer(8, 1, 32),
  MAX_PENDING_PAIRS: integer(512, 1, 2000),
  MAX_OUTBOUND_BYTES: integer(65536, 16384, 1048576),
  LOG_LEVEL: z.enum(['info', 'error', 'silent']).default('info'),
});

export interface Config {
  nodeEnv: 'development' | 'test' | 'production';
  disableMdns: boolean;
  host: string;
  port: number;
  publicWsUrl: string;
  allowedOrigins: ReadonlySet<string>;
  trustedProxies: readonly string[];
  allowMissingOrigin: boolean;
  discoveryMode: 'lan' | 'paired';
  ipv4Prefix: number;
  ipv6Prefix: number;
  maxConnections: number;
  maxConnectionsPerIp: number;
  maxRoomSize: number;
  maxLinksPerDevice: number;
  maxSessionsPerDevice: number;
  maxPendingPairs: number;
  maxOutboundBytes: number;
  logLevel: 'info' | 'error' | 'silent';
}

const list = (value: string): string[] => value.split(',').map((entry) => entry.trim()).filter(Boolean);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvironmentSchema.parse(env);
  const endpoint = new URL(parsed.PUBLIC_WS_URL);
  if (!['ws:', 'wss:'].includes(endpoint.protocol) || endpoint.pathname !== '/ws' || endpoint.search || endpoint.hash || endpoint.username || endpoint.password) {
    throw new Error('PUBLIC_WS_URL must be a ws(s) URL ending in /ws without credentials, query or fragment');
  }
  const allowedOrigins = new Set(list(parsed.ALLOWED_ORIGINS));
  if (allowedOrigins.size === 0) throw new Error('ALLOWED_ORIGINS must not be empty');
  for (const origin of allowedOrigins) {
    const url = new URL(origin);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin || origin.includes('*')) {
      throw new Error('ALLOWED_ORIGINS must contain exact HTTP(S) origins without paths or wildcards');
    }
  }
  const trustedProxies = list(parsed.TRUSTED_PROXIES);
  for (const cidr of trustedProxies) ipaddr.parseCIDR(cidr);
  if (parsed.NODE_ENV === 'production') {
    const local = (url: URL): boolean => url.hostname === 'localhost' || ipaddr.isValid(url.hostname) && ['private', 'loopback', 'linkLocal'].includes(ipaddr.parse(url.hostname).range());
    if (endpoint.protocol !== 'wss:' && !local(endpoint)) throw new Error('Production public endpoints require WSS');
    if ([...allowedOrigins].some((origin) => !origin.startsWith('https://') && !local(new URL(origin)))) {
      throw new Error('Production requires HTTPS origins');
    }
  }
  return {
    nodeEnv: parsed.NODE_ENV, host: parsed.HOST, port: parsed.PORT, disableMdns: parsed.DISABLE_MDNS === 'true',
    publicWsUrl: endpoint.toString(), allowedOrigins, trustedProxies,
    allowMissingOrigin: parsed.ALLOW_MISSING_ORIGIN === 'true',
    discoveryMode: parsed.DISCOVERY_MODE, ipv4Prefix: parsed.DISCOVERY_IPV4_PREFIX,
    ipv6Prefix: parsed.DISCOVERY_IPV6_PREFIX, maxConnections: parsed.MAX_CONNECTIONS,
    maxConnectionsPerIp: parsed.MAX_CONNECTIONS_PER_IP, maxRoomSize: parsed.MAX_ROOM_SIZE,
    maxLinksPerDevice: parsed.MAX_LINKS_PER_DEVICE, maxSessionsPerDevice: parsed.MAX_SESSIONS_PER_DEVICE,
    maxPendingPairs: parsed.MAX_PENDING_PAIRS, maxOutboundBytes: parsed.MAX_OUTBOUND_BYTES,
    logLevel: parsed.LOG_LEVEL,
  };
}
