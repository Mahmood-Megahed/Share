import { describe, expect, it } from 'vitest';
import { electLanHub, type LanHubCandidate } from '../src/lan-hub-election';

const android = (deviceId: string): LanHubCandidate => ({ url: `ws://192.168.1.${deviceId.endsWith('1') ? '21' : '22'}:8787/ws`, role: 'android', deviceId });
const desktop: LanHubCandidate = { url: 'ws://192.168.1.10:8787/ws', role: 'desktop' };

describe('LAN hub election', () => {
  it('prefers a desktop hub over Android hubs', () => {
    expect(electLanHub([android('b'), desktop, android('a')], undefined, false)).toEqual(desktop);
  });

  it('selects the Android hub with the lowest device ID', () => {
    expect(electLanHub([android('b'), android('a')], undefined, false)).toEqual(android('a'));
  });

  it('promotes this device when no hub is found', () => {
    expect(electLanHub([], undefined, false)).toBeUndefined();
  });

  it('fails over from a lost desktop to an Android hub while idle', () => {
    expect(electLanHub([android('a')], desktop, false)).toEqual(android('a'));
  });

  it('keeps the current hub during an active transfer', () => {
    expect(electLanHub([desktop], android('a'), true)).toEqual(android('a'));
  });
});

it('uses a single-language label for every hub status in both dictionaries', async () => {
  const { words } = await import('../src/preferences');
  const keys = ['lanHubDesktop', 'lanHubThisDevice', 'lanHubNearbyAndroid'] as const;
  for (const key of keys) {
    expect(words.en[key]).toMatch(/^[A-Za-z :]+$/u);
    expect(words.ar[key]).toMatch(/[\u0600-\u06ff]/u);
    expect(words.en[key]).not.toContain('/');
    expect(words.ar[key]).not.toContain('/');
  }
});
