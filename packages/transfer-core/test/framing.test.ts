import { describe, expect, it } from 'vitest';
import { decodeFrame, encodeFrame, FrameType, HEADER_BYTES, MAX_FRAME_BYTES, SENTINEL_FILE_INDEX, ZERO_TRANSFER_ID, type Frame } from '../src/framing.js';
import { TransferError, asTransferError, throwIfAborted } from '../src/errors.js';

const id = '00112233-4455-4677-8899-aabbccddeeff';
const chunk = (patch: Partial<Frame> = {}): Frame => ({ type: FrameType.CHUNK, transferId: id, fileIndex: 0, offset: 0n, sequence: 0, payload: new Uint8Array([0xab]), ...patch });
const hex = (value: ArrayBuffer) => Buffer.from(value).toString('hex');

describe('binary framing', () => {
  it('matches the literal network-order vector', () => {
    const encoded = encodeFrame(chunk());
    expect(hex(encoded)).toBe('4c414e540101000000112233445546778899aabbccddeeff000000000000000000000000000000000000000100000000ab');
    expect(decodeFrame(encoded, 'data')).toEqual(chunk());
  });
  it('supports subarray inputs and lossless uint64/uint32 boundaries', () => {
    const value = chunk({ offset: (1n << 64n) - 2n, sequence: 0xffffffff, fileIndex: 0xfffffffe });
    const bytes = new Uint8Array(encodeFrame(value));
    const padded = new Uint8Array(bytes.length + 7); padded.set(bytes, 3);
    expect(decodeFrame(padded.subarray(3, 3 + bytes.length), 'data')).toEqual(value);
  });
  it('caps the entire frame and subtracts its header', () => {
    expect(HEADER_BYTES).toBe(48); expect(MAX_FRAME_BYTES).toBe(262144);
    expect(encodeFrame(chunk({ payload: new Uint8Array(262096) })).byteLength).toBe(262144);
    expect(() => encodeFrame(chunk({ payload: new Uint8Array(262097) }))).toThrow(TransferError);
    expect(() => encodeFrame(chunk(), 48)).toThrow(TransferError);
    expect(() => decodeFrame(encodeFrame(chunk()), 'data', 48)).toThrow(TransferError);
    expect(() => decodeFrame(encodeFrame(chunk()), 'control')).toThrow(TransferError);
  });
  it.each([0, 4, 5, 6, 7, 40, 43, 44, 47])('rejects malformed header byte %i', (index) => {
    const bytes = new Uint8Array(encodeFrame(chunk())); bytes[index] = 0xff;
    expect(() => decodeFrame(bytes, 'data')).toThrow(TransferError);
  });
  it('rejects truncated, trailing, empty chunk and oversized raw messages', () => {
    const bytes = new Uint8Array(encodeFrame(chunk()));
    for (const bad of [bytes.subarray(0, 47), bytes.subarray(0, 48), new Uint8Array([...bytes, 0]), new Uint8Array(262145)]) {
      expect(() => decodeFrame(bad, 'data')).toThrow(TransferError);
    }
    expect(() => encodeFrame(chunk({ payload: new Uint8Array() }))).toThrow(TransferError);
  });
  it('enforces UUID, scope, offset overflow, and integer boundaries', () => {
    for (const patch of [{ transferId: ZERO_TRANSFER_ID }, { transferId: `${id}\n` }, { transferId: 'bad' }, { fileIndex: SENTINEL_FILE_INDEX }, { fileIndex: -1 }, { fileIndex: 1.5 }, { sequence: 2 ** 32 }, { offset: -1n }, { offset: 1n << 64n }, { offset: (1n << 64n) - 1n }]) {
      expect(() => encodeFrame(chunk(patch))).toThrow(TransferError);
    }
    const hello = chunk({ type: FrameType.HELLO, transferId: ZERO_TRANSFER_ID, fileIndex: SENTINEL_FILE_INDEX });
    expect(decodeFrame(encodeFrame(hello), 'control')).toEqual(hello);
    for (const patch of [{ transferId: id }, { offset: 1n }, { fileIndex: 0 }, { payload: new Uint8Array(1025) }]) {
      expect(() => encodeFrame({ ...hello, ...patch })).toThrow(TransferError);
    }
  });
  it('roundtrips every control type with its required scope', () => {
    const fileTypes: number[] = [0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x21];
    for (const type of Object.values(FrameType)) {
      if (type === FrameType.CHUNK || type === FrameType.HELLO) continue;
      const value = chunk({ type, fileIndex: fileTypes.includes(type) ? 0 : SENTINEL_FILE_INDEX });
      expect(decodeFrame(encodeFrame(value), 'control')).toEqual(value);
      expect(() => decodeFrame(encodeFrame(value), 'data')).toThrow(TransferError);
      if (type === FrameType.FAIL) continue;
      expect(() => encodeFrame({ ...value, fileIndex: fileTypes.includes(type) ? SENTINEL_FILE_INDEX : 0 })).toThrow(TransferError);
    }
    expect(() => encodeFrame(chunk({ type: FrameType.RETRY_FILE, offset: 1n }))).toThrow(TransferError);
    expect(() => encodeFrame(chunk({ type: FrameType.FAIL, offset: 1n }))).toThrow(TransferError);
  });
});

describe('transfer errors', () => {
  it('preserves stable errors and wraps causes', () => {
    const cause = new Error('failure');
    const error = new TransferError('WRITE_FAILED', 'Write failed', { cause, recoverable: true });
    expect(error.code).toBe('WRITE_FAILED'); expect(error.cause).toBe(cause); expect(error.recoverable).toBe(true);
    expect(asTransferError(error)).toBe(error);
    expect(asTransferError(cause, 'SOURCE_UNAVAILABLE')).toMatchObject({ code: 'SOURCE_UNAVAILABLE', cause, recoverable: false });
    expect(asTransferError('failure').code).toBe('UNEXPECTED_STATE');
  });
  it('reports aborted signals as cancellation even with arbitrary reasons', () => {
    throwIfAborted(); const controller = new AbortController(); throwIfAborted(controller.signal);
    controller.abort('stop'); expect(() => throwIfAborted(controller.signal)).toThrowError(expect.objectContaining({ code: 'CANCELLED' }));
  });
});
