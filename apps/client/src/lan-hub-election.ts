export interface LanHubCandidate {
  url: string;
  role: 'desktop' | 'android';
  deviceId?: string;
}

export function electLanHub(candidates: readonly LanHubCandidate[], currentHub: LanHubCandidate | undefined, transferActive: boolean): LanHubCandidate | undefined {
  if (transferActive && currentHub) return currentHub;
  return [...candidates].sort((left, right) => {
    if (left.role !== right.role) return left.role === 'desktop' ? -1 : 1;
    if (left.role === 'android' && right.role === 'android') {
      const leftId = left.deviceId ?? left.url;
      const rightId = right.deviceId ?? right.url;
      return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
    }
    return left.url.localeCompare(right.url);
  })[0];
}
