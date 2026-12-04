import { describe, expect, it } from 'vitest';
import { createSha256, sha256Hex } from '../src/hash.js';

const utf8 = (s: string) => new TextEncoder().encode(s);
describe('streaming SHA-256', () => {
  it('matches published empty and abc vectors', () => {
    expect(sha256Hex(new Uint8Array())).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex(utf8('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
  it('hashes a million streamed bytes without retaining buffers', () => {
    const hash = createSha256(); const block = new Uint8Array(1000).fill(97);
    for (let i = 0; i < 1000; i++) hash.update(block);
    block.fill(0);
    expect(hash.digestHex()).toBe('cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0');
    expect(() => hash.update(utf8('a'))).toThrow();
    expect(() => hash.digestHex()).toThrow(); hash.destroy();
  });
  it('destroys state idempotently and prevents reuse', () => {
    const hash = createSha256(); hash.update(utf8('a')); hash.destroy(); hash.destroy();
    expect(() => hash.update(utf8('bc'))).toThrow(); expect(() => hash.digestHex()).toThrow();
  });
});
