import { isIPv4 } from 'node:net';
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';

export function rankedLanIpv4(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces()): string[] {
  return [...new Set(Object.entries(interfaces).flatMap(([name, entries]) => {
    if (/wsl|hyper-v|vethernet|virtualbox|vmware|docker|tailscale|vpn|wireguard|zerotier|loopback|tunnel|tap[- ]|tun[0-9]/iu.test(name)) return [];
    return (entries ?? []).filter((entry) => entry.family === 'IPv4' && !entry.internal && isIPv4(entry.address) && /^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/u.test(entry.address)).map((entry) => ({ address: entry.address, score: (/wi-fi|wifi|wlan|ethernet|^en[0-9]|^eth/iu.test(name) ? 100 : 0) + (entry.address.startsWith('192.168.') ? 30 : entry.address.startsWith('10.') ? 20 : 10) }));
  }).sort((a, b) => b.score - a.score || a.address.localeCompare(b.address)).map((entry) => entry.address))];
}
