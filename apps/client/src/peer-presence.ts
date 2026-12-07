import type { Device } from '@lantern/client-sdk';

export class PeerPresence {
  private readonly devices = new Map<string, Device>();
  private readonly removals = new Map<string, ReturnType<typeof setTimeout>>();
  private localDeviceId: string | undefined;
  constructor(private readonly publish: (devices: readonly Device[]) => void, private readonly graceMs = 2500) {}
  update(devices: readonly Device[], localDeviceId = this.localDeviceId): void {
    this.localDeviceId = localDeviceId;
    if (localDeviceId) {
      clearTimeout(this.removals.get(localDeviceId)); this.removals.delete(localDeviceId); this.devices.delete(localDeviceId);
      devices = devices.filter((device) => device.id !== localDeviceId);
    }
    const live = new Set(devices.map((device) => device.id));
    for (const device of devices) {
      clearTimeout(this.removals.get(device.id)); this.removals.delete(device.id); this.devices.set(device.id, device);
    }
    for (const id of this.devices.keys()) if (!live.has(id) && !this.removals.has(id)) {
      this.removals.set(id, setTimeout(() => { this.removals.delete(id); this.devices.delete(id); this.publish([...this.devices.values()]); }, this.graceMs));
    }
    this.publish([...this.devices.values()]);
  }
  clear(): void {
    for (const timer of this.removals.values()) clearTimeout(timer);
    this.removals.clear(); this.devices.clear(); this.publish([]);
  }
}
