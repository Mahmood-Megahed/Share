import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { clientAddress, discoveryRoom, isLocalAddress, matchesCidr, normalizeAddress } from '../src/network.js';

const config = (env: NodeJS.ProcessEnv = {}) => loadConfig({ NODE_ENV: 'test', PORT: '0', ...env });
const request = (remoteAddress: string, headers: IncomingHttpHeaders = {}): IncomingMessage =>
  ({ socket: { remoteAddress }, headers }) as unknown as IncomingMessage;

describe('network identity and trusted proxy chains', () => {
  it.each([
    ['::ffff:192.168.1.20', '192.168.1.20'],
    ['fe80::1%eth0', 'fe80::1'],
    ['2001:0db8:0:0:0:0:0:1', '2001:db8::1'],
  ])('normalizes %s to %s', (input, expected) => {
    expect(normalizeAddress(input)).toBe(expected);
  });

  it.each([
    ['192.168.1.127', '192.168.1.0/25', true],
    ['192.168.1.128', '192.168.1.0/25', false],
    ['::ffff:192.168.1.20', '192.168.1.0/24', true],
    ['fd00:1::abcd', 'fd00:1::/64', true],
    ['fd00:2::1', 'fd00:1::/64', false],
    ['127.0.0.1', '::1/128', false],
  ] as const)('matches %s against %s: %s', (address, cidr, expected) => {
    expect(matchesCidr(address, cidr)).toBe(expected);
  });

  it('ignores forwarded, X-Real-IP and Forwarded values unless the transport address is trusted', () => {
    const headers = { 'x-forwarded-for': '192.168.1.20', 'x-real-ip': '10.0.0.1', forwarded: 'for=10.0.0.2' };
    expect(clientAddress(request('8.8.8.8', headers), config())).toBe('8.8.8.8');
    expect(clientAddress(request('8.8.8.8', headers), config({ TRUSTED_PROXIES: '10.0.0.0/8' }))).toBe('8.8.8.8');
    expect(clientAddress(request('8.8.8.8', { 'x-forwarded-for': 'malformed' }), config())).toBe('8.8.8.8');
  });

  it('walks trusted hops right-to-left and stops at the first untrusted hop', () => {
    const trusted = config({ TRUSTED_PROXIES: '10.0.0.0/8,127.0.0.1/32' });
    expect(clientAddress(request('127.0.0.1', { 'x-forwarded-for': '192.168.1.20, 10.1.2.3' }), trusted)).toBe('192.168.1.20');
    expect(clientAddress(request('127.0.0.1', { 'x-forwarded-for': '192.168.1.20, 8.8.8.8, 10.1.2.3' }), trusted)).toBe('8.8.8.8');
    expect(clientAddress(request('::ffff:127.0.0.1', { 'x-forwarded-for': '::ffff:192.168.1.20' }), trusted)).toBe('192.168.1.20');
  });

  it('supports trusted IPv6 proxy chains', () => {
    const trusted = config({ TRUSTED_PROXIES: 'fd00:1::/64,::1/128' });
    expect(clientAddress(request('::1', { 'x-forwarded-for': 'fd00:2::1, fd00:1::20' }), trusted)).toBe('fd00:2::1');
  });

  it.each([
    {},
    { 'x-forwarded-for': '' },
    { 'x-forwarded-for': ['192.168.1.20', '10.0.0.1'] },
    { 'x-forwarded-for': 'invalid' },
    { 'x-forwarded-for': '192.168.1.20,' },
    { 'x-forwarded-for': 'x'.repeat(1025) },
    { 'x-forwarded-for': Array.from({ length: 9 }, () => '10.0.0.1').join(',') },
  ] satisfies IncomingHttpHeaders[])('rejects missing, malformed, duplicate or unbounded forwarding headers: %j', (headers) => {
    expect(() => clientAddress(request('127.0.0.1', headers), config({ TRUSTED_PROXIES: '127.0.0.1/32' }))).toThrow();
  });

  it('accepts the bounded eight-hop chain', () => {
    const hops = ['192.168.1.20', ...Array.from({ length: 7 }, () => '10.0.0.1')];
    expect(clientAddress(request('10.0.0.2', { 'x-forwarded-for': hops.join(',') }), config({ TRUSTED_PROXIES: '10.0.0.0/8' }))).toBe('192.168.1.20');
  });
});

describe('discovery address isolation', () => {
  it.each(['10.0.0.1', '172.16.0.1', '192.168.1.1', '127.0.0.1', '169.254.1.1', '::1', 'fd00::1', 'fe80::1'])('recognizes local address %s', (address) => {
    expect(isLocalAddress(address)).toBe(true);
  });

  it.each(['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '0.0.0.0', '::', '224.0.0.1', 'invalid'])('recognizes public/nonlocal address %s as not local', (address) => {
    expect(isLocalAddress(address)).toBe(false);
  });

  it('groups an observed public address only with that exact address', () => {
    expect(discoveryRoom('8.8.8.8', undefined, config())).toBe('public:8.8.8.8');
    expect(discoveryRoom('8.8.8.9', undefined, config())).toBe('public:8.8.8.9');
    expect(discoveryRoom('2606:4700:4700::1111', undefined, config())).toBe('public:2606:4700:4700::1111');
    expect(discoveryRoom('0.0.0.0', undefined, config())).toBeUndefined();
    expect(discoveryRoom('224.0.0.1', undefined, config())).toBeUndefined();
  });

  it('places loopback and RFC1918 clients in the shared LAN discovery room', () => {
    const lan = config({ DISCOVERY_MODE: 'lan' });
    for (const address of ['127.0.0.1', '::1', '192.168.10.4', '10.20.30.40']) {
      expect(discoveryRoom(address, undefined, lan)).toBe('lan:local');
    }
  });

  it('shares RFC1918 IPv4 discovery while keeping local IPv6 scoped by prefix', () => {
    const defaults = config();
    expect(discoveryRoom('192.168.1.20', undefined, defaults)).toBe('lan:local');
    expect(discoveryRoom('192.168.2.20', undefined, defaults)).toBe('lan:local');
    expect(discoveryRoom('::ffff:192.168.1.20', undefined, defaults)).toBe('lan:local');
    expect(discoveryRoom('192.168.1.127', undefined, config({ DISCOVERY_IPV4_PREFIX: '25' }))).toBe('lan:local');
    expect(discoveryRoom('192.168.1.128', undefined, config({ DISCOVERY_IPV4_PREFIX: '25' }))).toBe('lan:local');
    expect(discoveryRoom('fd00:1::1', undefined, defaults)).toBe(discoveryRoom('fd00:1::2', undefined, defaults));
    expect(discoveryRoom('fd00:2::1', undefined, defaults)).not.toBe(discoveryRoom('fd00:1::1', undefined, defaults));
  });

  it('disables default rooms in paired mode while allowing explicit matching discovery keys', () => {
    const paired = config({ DISCOVERY_MODE: 'paired' });
    expect(discoveryRoom('192.168.1.20', undefined, paired)).toBeUndefined();
    const key = 'a'.repeat(32);
    const room = discoveryRoom('192.168.1.20', key, paired);
    expect(room).toMatch(/^key:[a-f0-9]{64}$/u);
    expect(room).not.toContain(key);
    expect(discoveryRoom('8.8.8.8', key, paired)).toBe(room);
    expect(discoveryRoom('192.168.1.20', 'b'.repeat(32), paired)).not.toBe(room);
  });
});
