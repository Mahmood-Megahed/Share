import { readPreference, savePreference } from './preferences';

export function sanitizeDeviceName(value: string): string {
  return value.normalize('NFC').replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\s+/gu, ' ').trim().slice(0, 48).trim();
}
export function readDeviceName(fallback: string): string {
  return sanitizeDeviceName(readPreference('name') ?? '') || fallback;
}
export function persistDeviceName(value: string): string | undefined {
  const name = sanitizeDeviceName(value);
  if (!name) return undefined;
  savePreference('name', name);
  return name;
}
