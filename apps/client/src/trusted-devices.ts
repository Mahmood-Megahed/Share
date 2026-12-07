import type { Device } from '@lantern/client-sdk';
import type { ConnectionMode, ConnectionRoute } from './server-url';
import { readPreference, savePreference } from './preferences';

export interface TrustedDevice { deviceId: string; name: string; type: Device['type']; os: string; }
const deviceIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
export function readTrustedDevices(): TrustedDevice[] {
  try {
    const value: unknown = JSON.parse(readPreference('trustedDevices') ?? '[]');
    return Array.isArray(value) ? value.filter((item): item is TrustedDevice => item && typeof item.deviceId === 'string' && deviceIdPattern.test(item.deviceId) && typeof item.name === 'string' && typeof item.os === 'string' && ['desktop', 'laptop', 'phone', 'tablet', 'unknown'].includes(item.type)).slice(0, 100) : [];
  } catch { return []; }
}
export function saveTrustedDevices(devices: readonly TrustedDevice[]): void { savePreference('trustedDevices', JSON.stringify(devices)); }
export function shouldAutoAcceptTrusted(enabled: boolean | undefined, deviceId: string, devices: readonly TrustedDevice[], mode: ConnectionMode | undefined, route: ConnectionRoute | null | undefined, totalBytes = 0n, sizeLimit = readPreference('autoAcceptSizeLimit')): boolean {
  const maximum = sizeLimit === '100' ? 100_000_000n : sizeLimit === '500' ? 500_000_000n : undefined;
  return (maximum === undefined || totalBytes <= maximum) && enabled === true && mode !== 'cloud' && route === 'lan' && deviceIdPattern.test(deviceId) && devices.some((device) => device.deviceId === deviceId);
}
