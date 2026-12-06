import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';

export interface SharedFileMetadata {
  uri: string;
  name: string;
  size?: string;
  mime: string;
}

export interface SharedFileBatch {
  id: string;
  files: SharedFileMetadata[];
  text?: string;
  error?: string;
}

export interface AndroidSharePlugin {
  getPendingSharedFiles(): Promise<{ batches: SharedFileBatch[] }>;
  acknowledgeSharedFileBatch(options: { id: string }): Promise<void>;
  addListener(eventName: 'shareReceived', listener: (batch: SharedFileBatch) => void): Promise<PluginListenerHandle>;
}

export interface AndroidNativeUiPlugin {
  copyText(options: { text: string }): Promise<void>;
  openLink(options: { url: string }): Promise<void>;
  getDeviceName?(): Promise<{ name: string }>;
  setBackHandlerEnabled(options: { enabled: boolean }): Promise<void>;
  haptic(options?: { kind: 'offer' | 'complete' | 'error' | 'tap' }): Promise<void>;
  addListener(eventName: 'backButton' | 'resume' | 'networkChanged', listener: () => void): Promise<PluginListenerHandle>;
}

export const LanternShare = registerPlugin<AndroidSharePlugin>('LanternShare');
export const LanternNativeUi = registerPlugin<AndroidNativeUiPlugin>('LanternNativeUi');

export interface AndroidDiscoveryPlugin {
  scan(options: { timeoutMs: number }): Promise<{ urls: string[] }>;
  cancel(): Promise<void>;
}
export const LanternDiscovery = registerPlugin<AndroidDiscoveryPlugin>('LanternDiscovery');
