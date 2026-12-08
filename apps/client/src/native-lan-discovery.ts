import { registerPlugin } from '@capacitor/core';

export const nativeLanDiscovery = registerPlugin<{
  scan(options: { timeoutMs: number; excludeUrls: string[] }): Promise<{ urls: string[]; hubs?: { url: string; role: 'desktop' | 'android'; deviceId?: string }[] }>;
  cancel(): Promise<void>;
  checkConnection(options: { host: string }): Promise<{ health: boolean; portReady: boolean }>;
  probeHost(options: { host: string }): Promise<{ healthy: boolean }>;
}>('LanternDiscovery');
