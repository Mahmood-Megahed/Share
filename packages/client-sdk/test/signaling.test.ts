import { describe, expect, it } from 'vitest';
import { BrowserTrustedPeerStore, MemoryTrustedPeerStore, validateEndpoint } from '../src/signaling.js';

describe('client signaling utilities', () => {
  it('accepts secure WebSocket endpoints and localhost development endpoints only', () => {
    expect(validateEndpoint('wss://signal.example/ws')).toBe('wss://signal.example/ws');
    expect(validateEndpoint('ws://localhost:8787/ws')).toBe('ws://localhost:8787/ws');
    for (const endpoint of ['ws://signal.example/ws', 'https://signal.example/ws', 'wss://signal.example/other', 'wss://user@signal.example/ws', 'wss://signal.example/ws?x=1']) {
      expect(() => validateEndpoint(endpoint)).toThrow();
    }
  });

  it('permits insecure WebSockets only for loopback and RFC1918 IPv4 endpoints', () => {
    for (const host of ['localhost', '127.0.0.1', '[::1]', '10.0.0.8', '172.16.4.2', '172.31.255.254', '192.168.1.9']) {
      expect(validateEndpoint(`ws://${host}:8787/ws`)).toContain(`ws://${host}:8787/ws`);
    }
    for (const endpoint of ['ws://signal.example/ws', 'ws://8.8.8.8/ws', 'ws://172.32.0.1/ws', 'ws://192.169.1.1/ws', 'ws://10.999.0.1/ws']) {
      expect(() => validateEndpoint(endpoint)).toThrow();
    }
    expect(validateEndpoint('wss://signal.example/ws')).toBe('wss://signal.example/ws');
  });

  it('keeps in-memory trust tokens scoped to the exact signaling endpoint', async () => {
    const store = new MemoryTrustedPeerStore();
    const token = 'a'.repeat(43);
    await store.save('wss://one.example/ws', [token]);
    expect(await store.load('wss://one.example/ws')).toEqual([token]);
    expect(await store.load('wss://two.example/ws')).toEqual([]);
  });

  it('validates and scopes browser storage by endpoint', async () => {
    const entries = new Map<string, string>();
    const storage: Storage = {
      get length() { return entries.size; },
      clear: () => entries.clear(),
      getItem: (key) => entries.get(key) ?? null,
      key: (index) => [...entries.keys()][index] ?? null,
      removeItem: (key) => { entries.delete(key); },
      setItem: (key, value) => { entries.set(key, value); },
    };
    const store = new BrowserTrustedPeerStore(storage);
    const token = 'b'.repeat(43);
    await store.save('wss://signal.example/ws', [token]);
    expect(await store.load('wss://signal.example/ws')).toEqual([token]);
    expect(await store.load('wss://other.example/ws')).toEqual([]);
    entries.set('lantern.trusted.wss://bad.example/ws', '["invalid"]');
    await expect(store.load('wss://bad.example/ws')).rejects.toThrow();
  });
});
