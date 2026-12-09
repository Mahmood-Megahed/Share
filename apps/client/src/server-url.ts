import { validateEndpoint } from '@lantern/client-sdk';
import { Capacitor } from '@capacitor/core';
import { readPreference, savePreference } from './preferences';

export type ClientPlatform = 'web' | 'android';
export type ConnectionMode = 'auto' | 'lan' | 'cloud';
export type ConnectionRoute = 'lan' | 'cloud';
export function nativeAndroid(): boolean { return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android'; }
export function readConnectionMode(): ConnectionMode {
  const value = readPreference('connectionMode');
  return value === 'auto' || value === 'cloud' ? value : 'lan';
}
export function validateServerUrl(value: string): string {
  const endpoint = value.trim();
  if (!endpoint || endpoint.length > 2048) throw new TypeError('Enter a valid signaling server URL');
  return validateEndpoint(endpoint);
}
export function connectionRoute(endpoint: string): ConnectionRoute {
  const parsed = new URL(endpoint).hostname;
  const host = parsed === '[::ffff:7f00:1]' ? '127.0.0.1' : parsed.replace(/^\[|\]$/gu, '');
  return host === 'localhost' || host === '::1' || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|169\.254\.)/u.test(host) || host.endsWith('.local') ? 'lan' : 'cloud';
}
export function cloudServerUrl(): string {
  const configured = import.meta.env['VITE_DEFAULT_CLOUD_WS_URL'] as string | undefined;
  const legacy = import.meta.env['VITE_SIGNALING_URL'] as string | undefined;
  for (const value of [configured, legacy]) {
    try { if (value) { const endpoint = validateServerUrl(value); if (endpoint.startsWith('wss://') && connectionRoute(endpoint) === 'cloud') return endpoint; } } catch { /* Ignore invalid optional build defaults. */ }
  }
  if (!nativeAndroid() && location.protocol === 'https:') return validateServerUrl(`wss://${location.host}/ws`);
  return '';
}
export function defaultServerUrl(platform: ClientPlatform = nativeAndroid() ? 'android' : 'web'): string {
  if (platform === 'android') return cloudServerUrl();
  const legacy = import.meta.env['VITE_SIGNALING_URL'] as string | undefined;
  if (legacy) { try { return validateServerUrl(legacy); } catch { /* Use same-origin hosting. */ } }
  return validateServerUrl(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws`);
}
export function readServerOverride(): string {
  const stored = readPreference('serverUrl');
  try { return stored ? validateServerUrl(stored) : ''; } catch { return ''; }
}
export function readServerUrl(platform?: ClientPlatform): string { return readServerOverride() || defaultServerUrl(platform); }
export function saveServerUrl(value: string): string {
  const endpoint = value.trim() ? validateServerUrl(value) : '';
  savePreference('serverUrl', endpoint);
  return endpoint;
}
