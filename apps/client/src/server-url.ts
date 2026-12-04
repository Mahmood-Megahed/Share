import { validateEndpoint } from '@lantern/client-sdk';
import { Capacitor } from '@capacitor/core';
import { readPreference, savePreference } from './preferences';

export type ClientPlatform = 'web' | 'android';

export function defaultServerUrl(platform: ClientPlatform = Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android' ? 'android' : 'web'): string {
  const configured = import.meta.env['VITE_SIGNALING_URL'] as string | undefined;
  if (configured) return validateServerUrl(configured);
  if (platform === 'android') return 'wss://localhost/ws';
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return validateEndpoint(`${scheme}//${location.host}/ws`);
}

export function validateServerUrl(value: string): string {
  const endpoint = value.trim();
  if (!endpoint || endpoint.length > 2048) throw new TypeError('Enter a valid signaling server URL');
  return validateEndpoint(endpoint);
}

export function readServerUrl(platform?: ClientPlatform): string {
  const stored = readPreference('serverUrl');
  if (stored) {
    try { return validateServerUrl(stored); } catch { /* Ignore an invalid saved endpoint and use the platform default. */ }
  }
  return defaultServerUrl(platform);
}

export function saveServerUrl(value: string): string {
  const endpoint = validateServerUrl(value);
  savePreference('serverUrl', endpoint);
  return endpoint;
}
