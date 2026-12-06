import { Capacitor } from '@capacitor/core';
import type { PluginListenerHandle } from '@capacitor/core';
import type { ProgressSnapshot } from '@lantern/transfer-core';
import { LanternTransferService, type AndroidTransferServicePlugin } from './android-plugins';

export class AndroidTransferServiceAdapter {
  private listener: PluginListenerHandle | undefined;
  private cancelTransfer: (() => void) | undefined;
  private active = false;

  constructor(private readonly plugin: AndroidTransferServicePlugin = LanternTransferService) {}

  async start(onCancel: () => void): Promise<void> {
    if (this.active) return;
    void this.plugin.requestNotificationPermission().catch(() => undefined);
    this.cancelTransfer = onCancel;
    this.listener = await this.plugin.addListener('cancel', () => this.cancelTransfer?.());
    try {
      await this.plugin.start();
      this.active = true;
    } catch (error) {
      await this.listener.remove();
      this.listener = undefined;
      this.cancelTransfer = undefined;
      throw error;
    }
  }

  async progress(snapshot: ProgressSnapshot): Promise<void> {
    if (!this.active) return;
    await this.plugin.progress({
      transferred: snapshot.bytesTransferred.toString(),
      total: snapshot.totalBytes.toString(),
      speedBytesPerSec: snapshot.speedBytesPerSec,
      ...(snapshot.currentFileName ? { name: snapshot.currentFileName } : {}),
    });
  }

  async complete(fileCount: number, name: string): Promise<void> {
    if (this.active) await this.plugin.complete({ fileCount, name });
    if (this.listener) await this.listener.remove();
    this.listener = undefined; this.cancelTransfer = undefined; this.active = false;
  }
  async stop(): Promise<void> {
    if (this.listener) await this.listener.remove();
    this.listener = undefined;
    this.cancelTransfer = undefined;
    if (!this.active) return;
    this.active = false;
    await this.plugin.stop();
  }
}

export function createTransferService(platform: string = Capacitor.getPlatform(), plugin?: AndroidTransferServicePlugin): AndroidTransferServiceAdapter | undefined {
  return Capacitor.isNativePlatform() && platform === 'android'
    ? new AndroidTransferServiceAdapter(plugin)
    : undefined;
}
