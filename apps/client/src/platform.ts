import { Capacitor } from '@capacitor/core';
import { ReceiverStorage } from './storage';
import { AndroidStorageAdapter } from './android-storage';
import type { AndroidStoragePlugin } from './android-plugins';

export type PlatformKind = 'web' | 'android';

export function currentPlatform(): PlatformKind {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android' ? 'android' : 'web';
}

export function createStorageAdapter(platform: PlatformKind = currentPlatform(), plugin?: AndroidStoragePlugin): ReceiverStorage | AndroidStorageAdapter {
  return platform === 'android' ? new AndroidStorageAdapter(plugin) : new ReceiverStorage();
}
