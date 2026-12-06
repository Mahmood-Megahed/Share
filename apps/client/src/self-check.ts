export interface SelfCheckInput {
  health?: boolean;
  lanIpv4?: string[];
  portReady?: boolean;
  downloadsWritable?: boolean;
  freeBytes?: string;
}
export const selfCheckLabels = {
  health: 'Server /healthz / صحة الخادم',
  lanIpv4: 'Active LAN IPv4 / عنوان الشبكة المحلية',
  port: 'TCP 8787 / المنفذ 8787',
  downloads: 'Downloads writable / إمكانية الكتابة في التنزيلات',
  space: 'Available free space / مساحة التخزين المتاحة',
} as const;
export type SelfCheckKey = keyof typeof selfCheckLabels;
export interface SelfCheckReport { version: '1.8.0'; checks: Array<{ key: SelfCheckKey; status: 'pass' | 'warn'; detail: string }>; }
export function privateIpv4(value: string): boolean {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(value)) return false;
  const [a, b] = value.split('.').map(Number);
  return value.split('.').every((part) => Number(part) <= 255) && (a === 10 || a === 192 && b === 168 || a === 172 && b !== undefined && b >= 16 && b <= 31);
}
export function sanitizeSelfCheck(input: SelfCheckInput): SelfCheckReport {
  const ips = Array.isArray(input.lanIpv4) ? [...new Set(input.lanIpv4.filter((ip) => typeof ip === 'string' && privateIpv4(ip)))].slice(0, 16) : [];
  const free = typeof input.freeBytes === 'string' && /^\d{1,30}$/u.test(input.freeBytes) ? BigInt(input.freeBytes) : undefined;
  return { version: '1.8.0', checks: [
    { key: 'health', status: input.health === true ? 'pass' : 'warn', detail: input.health === true ? 'Responding' : 'Unavailable or not checked' },
    { key: 'lanIpv4', status: ips.length ? 'pass' : 'warn', detail: ips.join(', ') || 'No active LAN IPv4' },
    { key: 'port', status: input.portReady === true ? 'pass' : 'warn', detail: input.portReady === true ? '8787 ready' : '8787 unavailable or not checked' },
    { key: 'downloads', status: input.downloadsWritable === true ? 'pass' : 'warn', detail: input.downloadsWritable === true ? 'Downloads writable' : 'Downloads unavailable or not checked' },
    { key: 'space', status: free !== undefined && free >= 50n * 1024n * 1024n ? 'pass' : 'warn', detail: free === undefined ? 'Unknown' : `${free} bytes available` },
  ] };
}
export function selfCheckPayload(report: SelfCheckReport): string {
  // Rebuild every field: callers cannot smuggle paths through an extra property or detail.
  const check = (key: SelfCheckKey) => report.checks.find((item) => item.key === key);
  const space = /^(\d{1,30}) bytes available$/u.exec(check('space')?.detail ?? '');
  return JSON.stringify(sanitizeSelfCheck({
    health: check('health')?.status === 'pass', portReady: check('port')?.status === 'pass',
    lanIpv4: (check('lanIpv4')?.detail ?? '').split(', '), downloadsWritable: check('downloads')?.status === 'pass',
    ...(space?.[1] ? { freeBytes: space[1] } : {}),
  }), null, 2);
}
