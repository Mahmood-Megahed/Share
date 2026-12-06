import { registerPlugin } from '@capacitor/core';

export const nativeLanDiscovery = registerPlugin<{
  scan(options: { timeoutMs: number; excludeUrls: string[] }): Promise<{ urls: string[] }>;
  cancel(): Promise<void>;
  probeHost(options: { host: string }): Promise<{ healthy: boolean }>;
}>('LanternDiscovery');
