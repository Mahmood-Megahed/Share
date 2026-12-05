import { isLocalAddress } from './network.js';

const mdns = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){1,4}local\.?$/i;
const decimal = /^\d+$/;

export function validHostCandidate(candidate: string): boolean {
  if (candidate.length > 1024 || /[\r\n\0]/.test(candidate)) return false;
  const parts = candidate.trim().split(/ +/);
  const [foundation, component, transport, priority, address, port, typ, kind] = parts;
  if (foundation === undefined || !/^candidate:[a-zA-Z0-9+/]{1,32}$/.test(foundation)) return false;
  if (component !== '1' || !['udp', 'tcp'].includes(transport?.toLowerCase() ?? '')) return false;
  if (priority === undefined || !decimal.test(priority) || Number(priority) > 4294967295) return false;
  if (address === undefined || !(isLocalAddress(address) || address.length <= 253 && mdns.test(address))) return false;
  if (port === undefined || !decimal.test(port) || Number(port) < 1 || Number(port) > 65535) return false;
  if (typ !== 'typ' || kind !== 'host' || (parts.length - 8) % 2 !== 0) return false;
  const seen = new Set<string>();
  for (let index = 8; index < parts.length; index += 2) {
    const key = parts[index];
    const value = parts[index + 1];
    if (key === undefined || value === undefined || seen.has(key)) return false;
    seen.add(key);
    if (key === 'tcptype') { if (!['active', 'passive', 'so'].includes(value)) return false; }
    else if (['generation', 'network-id', 'network-cost'].includes(key)) {
      if (!/^\d{1,10}$/.test(value)) return false;
    } else if (key === 'ufrag') { if (!/^[a-zA-Z0-9+/]{4,256}$/.test(value)) return false; }
    else return false;
  }
  return transport?.toLowerCase() !== 'tcp' || seen.has('tcptype');
}

const allowedAttributes = [
  /^a=group:BUNDLE [a-zA-Z0-9_-]{1,32}$/,
  /^a=extmap-allow-mixed$/,
  /^a=msid-semantic: ?WMS(?: \*)? ?$/,
  /^a=ice-options:trickle(?: renomination)?$/,
  /^a=ice-ufrag:[a-zA-Z0-9+/]{4,256}$/,
  /^a=ice-pwd:[a-zA-Z0-9+/]{22,256}$/,
  /^a=fingerprint:sha-256 (?:[a-fA-F0-9]{2}:){31}[a-fA-F0-9]{2}$/,
  /^a=setup:(?:actpass|active|passive)$/,
  /^a=mid:[a-zA-Z0-9_-]{1,32}$/,
  /^a=sctp-port:\d{1,5}$/,
  /^a=max-message-size:\d{1,10}$/,
  /^a=end-of-candidates$/,
  /^a=sendrecv$/,
];

export function validDataChannelSdp(sdp: string): boolean {
  if (sdp.length > 12000 || sdp.includes('\0')) return false;
  const lines = sdp.replace(/\r\n/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (lines.length > 128 || lines[0] !== 'v=0') return false;
  let mediaCount = 0;
  let fingerprintCount = 0;
  let ufragCount = 0;
  let pwdCount = 0;
  let setupCount = 0;
  for (const line of lines) {
    if (line.length > 1024 || line.length === 0) return false;
    if (line.startsWith('m=')) {
      if (!/^m=application \d{1,5} UDP\/DTLS\/SCTP webrtc-datachannel$/.test(line)) return false;
      mediaCount += 1;
    } else if (line.startsWith('a=candidate:')) {
      if (!validHostCandidate(line.slice(2))) return false;
    } else if (line.startsWith('c=')) {
      const match = /^c=IN IP[46] (.+)$/.exec(line);
      const address = match?.[1];
      if (address === undefined || !['0.0.0.0', '::'].includes(address) && !isLocalAddress(address)) return false;
    } else if (line.startsWith('o=')) {
      if (!/^o=[a-zA-Z0-9_.-]{1,128} \d{1,24} \d{1,24} IN IP[46] [a-fA-F0-9:.]{2,45}$/.test(line)) return false;
    } else if (!['v=0', 's=-', 't=0 0'].includes(line) && !/^b=(?:AS|TIAS):\d{1,10}$/.test(line)) {
      if (!allowedAttributes.some((pattern) => pattern.test(line))) return false;
    }
    if (line.startsWith('a=fingerprint:')) fingerprintCount += 1;
    if (line.startsWith('a=ice-ufrag:')) ufragCount += 1;
    if (line.startsWith('a=ice-pwd:')) pwdCount += 1;
    if (line.startsWith('a=setup:')) setupCount += 1;
  }
  return mediaCount === 1 && fingerprintCount === 1 && ufragCount === 1 && pwdCount === 1 && setupCount === 1;
}
