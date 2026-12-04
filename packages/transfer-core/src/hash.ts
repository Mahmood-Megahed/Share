import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

export function createSha256(): { update(data: Uint8Array): void; digestHex(): string; destroy(): void } {
  const hash = sha256.create();
  return {
    update(data) { hash.update(data); },
    digestHex() { try { return bytesToHex(hash.digest()); } finally { hash.destroy(); } },
    destroy() { hash.destroy(); },
  };
}

export function sha256Hex(data: Uint8Array): string {
  const hash = createSha256();
  try { hash.update(data); return hash.digestHex(); } finally { hash.destroy(); }
}
