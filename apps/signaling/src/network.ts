import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import ipaddr from 'ipaddr.js';
import type { Config } from './config.js';

export function normalizeAddress(value: string): string {
  return ipaddr.process(value.split('%')[0] ?? value).toString();
}

export function matchesCidr(address: string, cidr: string): boolean {
  const parsed = ipaddr.process(address);
  const [network, prefix] = ipaddr.parseCIDR(cidr);
  if (parsed.kind() !== network.kind()) return false;
  const a = parsed.toByteArray();
  const b = network.toByteArray();
  for (let bit = 0; bit < prefix; bit += 1) {
    const index = Math.floor(bit / 8);
    const mask = 1 << (7 - (bit % 8));
    if (((a[index] ?? 0) & mask) !== ((b[index] ?? 0) & mask)) return false;
  }
  return true;
}

export function clientAddress(request: IncomingMessage, config: Config): string {
  const remote = normalizeAddress(request.socket.remoteAddress ?? '127.0.0.1');
  const trusted = (value: string): boolean => config.trustedProxies.some((cidr) => matchesCidr(value, cidr));
  if (!trusted(remote)) return remote;
  const forwarded = request.headers['x-forwarded-for'];
  if (typeof forwarded !== 'string' || forwarded.length > 1024) {
    throw new Error('A trusted proxy must supply a bounded X-Forwarded-For header');
  }
  const hops = forwarded.split(',').map((value) => normalizeAddress(value.trim()));
  if (hops.length > 8) throw new Error('Too many proxy hops');
  let current = remote;
  for (let index = hops.length - 1; index >= 0 && trusted(current); index -= 1) {
    const hop = hops[index];
    if (hop !== undefined) current = hop;
  }
  return current;
}

export function isLocalAddress(address: string): boolean {
  if (!ipaddr.isValid(address)) return false;
  const range = ipaddr.process(address).range();
  return ['private', 'uniqueLocal', 'linkLocal', 'loopback'].includes(range);
}

export function discoveryRoom(address: string, discoveryKey: string | undefined, config: Config): string | undefined {
  if (discoveryKey !== undefined) return `key:${createHash('sha256').update(discoveryKey).digest('hex')}`;
  if (config.discoveryMode === 'paired') return undefined;
  const parsed = ipaddr.process(address);
  const octets = parsed.kind() === 'ipv4' ? parsed.toByteArray() : [];
  const privateIpv4 = octets.length === 4 && (
    octets[0] === 10 ||
    octets[0] === 192 && octets[1] === 168 ||
    octets[0] === 172 && octets[1] !== undefined && octets[1] >= 16 && octets[1] <= 31
  );
  if (parsed.range() === 'loopback' || privateIpv4) return 'lan:local';
  if (!isLocalAddress(address)) return parsed.range() === 'unicast' ? `public:${parsed.toString()}` : undefined;
  const prefix = parsed.kind() === 'ipv4' ? config.ipv4Prefix : config.ipv6Prefix;
  const bytes = parsed.toByteArray().map((byte, index) => {
    const remaining = prefix - index * 8;
    return remaining >= 8 ? byte : remaining <= 0 ? 0 : byte & (0xff << (8 - remaining));
  });
  return `${parsed.kind()}:${bytes.join('.')}/${prefix}`;
}
