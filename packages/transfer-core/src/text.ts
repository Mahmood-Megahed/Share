import { createSourceTree, type SourceTree } from './source-tree.js';
import { sha256Hex } from './hash.js';
import type { Manifest, WritableDestination } from './types.js';

export const MAX_TEXT_BYTES = 64 * 1024;
export const TEXT_DROP_MIME = 'application/vnd.lanshare.text+plain';
const path = 'text.txt';

export function isTextManifest(manifest: Manifest): boolean {
  const entry = manifest.entries[0];
  return manifest.entries.length === 1 && entry?.kind === 'file' && entry.path === path &&
    entry.mime === TEXT_DROP_MIME && manifest.totalBytes > 0n && manifest.totalBytes <= BigInt(MAX_TEXT_BYTES);
}

export function createTextTree(text: string): SourceTree {
  const bytes = new TextEncoder().encode(text);
  if (!text.trim() || bytes.byteLength > MAX_TEXT_BYTES) throw new RangeError('Text must contain 1–65536 UTF-8 bytes');
  return createSourceTree([{ kind: 'file', path, mime: TEXT_DROP_MIME, source: {
    id: path, size: BigInt(bytes.byteLength),
    async read(offset, length, signal) { signal?.throwIfAborted(); return bytes.slice(Number(offset), Number(offset) + length); },
    async close() { bytes.fill(0); },
  } }]);
}

/** A bounded, session-only destination; the engine still verifies the full payload hash. */
export class TextDestination implements WritableDestination {
  readonly capabilities = Object.freeze({ streamToDisk: false, commitReceipt: true, preserveDirectories: false, resume: false, durableCheckpoint: false });
  text: string | undefined;
  async createDirectory(): Promise<void> { throw new Error('Text drops cannot contain directories'); }
  readonly openFile: WritableDestination['openFile'] = async (entry, context, signal) => {
    signal?.throwIfAborted();
    const size = Number(entry.size);
    if (entry.mime !== TEXT_DROP_MIME || entry.path !== path || size < 1 || size > MAX_TEXT_BYTES || context.startOffset !== 0n || context.resume) throw new Error('Invalid text drop');
    const bytes = new Uint8Array(size);
    let written = 0;
    let closed = false;
    return {
      id: `text:${context.transferId}`,
      async write(offset, chunk, writeSignal) {
        writeSignal?.throwIfAborted();
        if (closed || offset !== BigInt(written) || written + chunk.byteLength > size) throw new Error('Invalid text chunk');
        bytes.set(chunk, written); written += chunk.byteLength;
      },
      commit: async (expected, commitSignal) => {
        commitSignal?.throwIfAborted();
        if (closed || written !== size || expected.size !== BigInt(size) || sha256Hex(bytes) !== expected.sha256) throw new Error('Invalid text receipt');
        this.text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        bytes.fill(0); closed = true;
        return { path: entry.path, ...expected };
      },
      async abort() { closed = true; bytes.fill(0); },
    };
  };
}
