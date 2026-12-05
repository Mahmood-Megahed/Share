import { describe, expect, it } from 'vitest';
import { decodeControl, encodeControl, type ControlName, type ControlPayloads } from '../src/control.js';
const hash = 'a'.repeat(64);
const sink = { streamToDisk: true, commitReceipt: true, preserveDirectories: true, resume: false, durableCheckpoint: false };
const examples: ControlPayloads = {
  HELLO: { protocolVersion: 1, preferredChunkBytes: 65536, maxChunkPayloadBytes: 262144, maxFrameBytes: 262144, maxControlPayloadBytes: 16384, receiveWindowBytes: 1048576, sink, hash: 'sha256' },
  TRANSFER_MANIFEST: { page: 0, pageCount: 1, manifestHash: hash, entries: [{ kind: 'file', fileIndex: 0, path: 'مستند.txt', size: '0', mime: 'text/plain' }] },
  ACCEPT: { manifestHash: hash, chunkPayloadBytes: 16336, controlPayloadBytes: 16336, receiveWindowBytes: 1048576, sink },
  DECLINE: { reason: 'user' }, FILE_START: { attempt: 0, manifestHash: hash }, FILE_READY: { attempt: 0, receiveWindowBytes: 1048576 },
  FILE_END: { attempt: 0, size: '0', sha256: hash }, CHECKPOINT: { attempt: 0 }, FILE_VERIFIED_ACK: { attempt: 0, size: '0', sha256: hash },
  RETRY_FILE: { attempt: 0, nextAttempt: 1, reason: 'hash-mismatch' },
  TRANSFER_COMPLETE: { manifestHash: hash, fileCount: 1, totalBytes: '0' }, TRANSFER_COMPLETE_ACK: { manifestHash: hash, fileCount: 1, totalBytes: '0' },
  CANCEL: { reason: 'shutdown' }, CANCEL_ACK: { cleanup: 'complete' }, FAIL: { code: 'HASH_MISMATCH', message: 'Hash mismatch', recoverable: false },
  RESUME_QUERY: { manifestHash: hash }, RESUME_STATE: { manifestHash: hash, files: [{ fileIndex: 0, status: 'partial', offset: '0', size: '3', sha256: null }] }, FLOW_ACK: { attempt: 0, receiveWindowBytes: 1048576 },
};
const raw = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

describe('strict control payloads', () => {
  it('roundtrips all exact required payload shapes', () => {
    for (const name of Object.keys(examples) as ControlName[]) expect(decodeControl(name, encodeControl(name, examples[name]))).toEqual(examples[name]);
  });
  it('rejects missing and unexpected fields for every control type', () => {
    for (const name of Object.keys(examples) as ControlName[]) {
      expect(() => decodeControl(name, raw({ ...examples[name], extra: true }))).toThrow();
      for (const key of Object.keys(examples[name])) {
        const payload = { ...examples[name] } as Record<string, unknown>; delete payload[key];
        expect(() => decodeControl(name, raw(payload))).toThrow();
      }
    }
    expect(() => decodeControl('HELLO', raw({ ...examples.HELLO, sink: { ...sink, extra: true } }))).toThrow();
  });
  it('rejects malformed UTF-8, JSON, arrays and oversized payloads before decoding', () => {
    for (const value of [new Uint8Array([0xc0, 0xaf]), raw([]), raw(null), new TextEncoder().encode('{'), new Uint8Array(16385)]) expect(() => decodeControl('CANCEL', value)).toThrow();
    expect(() => encodeControl('CANCEL', examples.CANCEL, 5)).toThrow();
    expect(() => decodeControl('CANCEL', raw(examples.CANCEL), 5)).toThrow();
  });
  it('validates numbers, exact decimal strings, hash case, enums and retry increment', () => {
    for (const attempt of [-1, 0.5, 2 ** 32, Number.MAX_SAFE_INTEGER + 1]) expect(() => decodeControl('CHECKPOINT', raw({ attempt }))).toThrow();
    expect(decodeControl('CHECKPOINT', raw({ attempt: 0xffffffff })).attempt).toBe(0xffffffff);
    for (const size of ['01', '1\n', '-1', '1e3', '1.0', '1099511627777', 1]) expect(() => decodeControl('FILE_END', raw({ ...examples.FILE_END, size }))).toThrow();
    expect(() => decodeControl('FILE_END', raw({ ...examples.FILE_END, sha256: 'A'.repeat(64) }))).toThrow();
    expect(() => decodeControl('DECLINE', raw({ reason: 'other' }))).toThrow();
    expect(() => decodeControl('RETRY_FILE', raw({ ...examples.RETRY_FILE, nextAttempt: 2 }))).toThrow();
    expect(() => decodeControl('RETRY_FILE', raw({ ...examples.RETRY_FILE, attempt: 0xffffffff, nextAttempt: 0 }))).toThrow();
  });
  it('accepts legacy all-files consent and bounded unique original indices', () => {
    const legacy = decodeControl('ACCEPT', raw(examples.ACCEPT));
    expect(legacy.acceptedFileIndices).toBeUndefined();
    expect(decodeControl('ACCEPT', raw({ ...examples.ACCEPT, acceptedFileIndices: [0, 2] })).acceptedFileIndices).toEqual([0, 2]);
    for (const acceptedFileIndices of [[], [0, 0], [-1], [4096], [1.5], Array.from({ length: 4097 }, (_, index) => index)]) {
      expect(() => decodeControl('ACCEPT', raw({ ...examples.ACCEPT, acceptedFileIndices }))).toThrow();
    }
  });

  it('validates HELLO actual 16-KiB payload preferences and negotiation bounds', () => {
    expect(decodeControl('HELLO', raw({ ...examples.HELLO, maxChunkPayloadBytes: 16336, preferredChunkBytes: 16336, maxFrameBytes: 16384 }))).toMatchObject({ maxFrameBytes: 16384 });
    for (const patch of [{ protocolVersion: 2 }, { hash: 'sha512' }, { maxFrameBytes: 262145 }, { maxFrameBytes: 1071 }, { maxChunkPayloadBytes: 1023 }, { maxControlPayloadBytes: 16385 }, { receiveWindowBytes: 2097153 }]) expect(() => decodeControl('HELLO', raw({ ...examples.HELLO, ...patch }))).toThrow();
    expect(() => decodeControl('ACCEPT', raw({ ...examples.ACCEPT, chunkPayloadBytes: 262097 }))).toThrow();
  });
  it('bounds error messages by UTF-8 bytes and admits only stable error codes', () => {
    expect(() => decodeControl('FAIL', raw({ ...examples.FAIL, message: 'ع'.repeat(129) }))).toThrow();
    expect(decodeControl('FAIL', raw({ ...examples.FAIL, message: 'ع'.repeat(128) })).message.length).toBe(128);
    expect(() => decodeControl('FAIL', raw({ ...examples.FAIL, code: 'UNKNOWN' }))).toThrow();
    for (const code of ['CONNECTIVITY_FAILED', 'SIGNALING_UNAVAILABLE']) expect(decodeControl('FAIL', raw({ ...examples.FAIL, code })).code).toBe(code);
  });
  it('bounds pages and validates entry structure without requiring page-local file indices to start at zero', () => {
    expect(() => decodeControl('TRANSFER_MANIFEST', raw({ ...examples.TRANSFER_MANIFEST, page: 1 }))).toThrow();
    expect(() => decodeControl('TRANSFER_MANIFEST', raw({ ...examples.TRANSFER_MANIFEST, pageCount: 1025 }))).toThrow();
    expect(() => decodeControl('TRANSFER_MANIFEST', raw({ ...examples.TRANSFER_MANIFEST, pageCount: 2, entries: [] }))).toThrow();
    expect(() => decodeControl('TRANSFER_MANIFEST', raw({ ...examples.TRANSFER_MANIFEST, entries: [{ kind: 'directory', path: '../bad' }] }))).toThrow();
    expect(decodeControl('TRANSFER_MANIFEST', raw({ ...examples.TRANSFER_MANIFEST, page: 1, pageCount: 2, entries: [{ kind: 'file', fileIndex: 9, path: 'b', size: '3', mime: '' }] })).entries).toHaveLength(1);
  });
  it('requires resume status/hash/size consistency and unique indices', () => {
    const base = { fileIndex: 0, status: 'partial', offset: '0', size: '3', sha256: null };
    for (const patch of [{ offset: '4' }, { sha256: hash }, { status: 'committed' }, { status: 'committed', offset: '2', sha256: hash }]) expect(() => decodeControl('RESUME_STATE', raw({ manifestHash: hash, files: [{ ...base, ...patch }] }))).toThrow();
    expect(() => decodeControl('RESUME_STATE', raw({ manifestHash: hash, files: [base, base] }))).toThrow();
    expect(decodeControl('RESUME_STATE', raw({ manifestHash: hash, files: [{ ...base, status: 'committed', offset: '3', sha256: hash }] })).files).toHaveLength(1);
  });
});
