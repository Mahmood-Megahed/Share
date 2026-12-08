import { Capacitor } from '@capacitor/core';
import type { PluginListenerHandle } from '@capacitor/core';
import type { ProgressSnapshot } from '@lantern/transfer-core';
import { LanternTransferService, type AndroidTransferServicePlugin } from './android-plugins';

export class AndroidTransferServiceAdapter {
  private listener: PluginListenerHandle | undefined;
  private cancelTransfer: (() => void) | undefined;
  private active = false;
  private lifecycle = Promise.resolve();

  constructor(private readonly plugin: AndroidTransferServicePlugin = LanternTransferService) {}

  private serialize(operation: () => Promise<void>): Promise<void> {
    const next = this.lifecycle.then(operation);
    this.lifecycle = next.catch(() => undefined);
    return next;
  }

  start(onCancel: () => void): Promise<void> {
    return this.serialize(async () => {
      if (this.active) { this.cancelTransfer = onCancel; return; }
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
    });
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

  complete(fileCount: number, name: string): Promise<void> {
    return this.serialize(async () => {
      try { if (this.active) await this.plugin.complete({ fileCount, name }); }
      finally { await this.clearListener(); }
    });
  }
  stop(): Promise<void> {
    return this.serialize(async () => {
      const active = this.active;
      try { await this.clearListener(); }
      finally { if (active) await this.plugin.stop(); }
    });
  }
  private async clearListener(): Promise<void> {
    const listener = this.listener;
    this.listener = undefined; this.cancelTransfer = undefined; this.active = false;
    await listener?.remove();
  }
}

export function createTransferService(platform: string = Capacitor.getPlatform(), plugin?: AndroidTransferServicePlugin): AndroidTransferServiceAdapter | undefined {
  return Capacitor.isNativePlatform() && platform === 'android'
    ? new AndroidTransferServiceAdapter(plugin)
    : undefined;
}
