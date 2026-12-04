import { TransferError } from './errors.js';

export const HEADER_BYTES = 48;
export const MAX_FRAME_BYTES = 262144;
export const ZERO_TRANSFER_ID = '00000000-0000-0000-0000-000000000000';
export const SENTINEL_FILE_INDEX = 0xffffffff;
export const FrameType = { CHUNK: 1, HELLO: 0x10, TRANSFER_MANIFEST: 0x11, ACCEPT: 0x12, DECLINE: 0x13, FILE_START: 0x14, FILE_READY: 0x15, FILE_END: 0x16, CHECKPOINT: 0x17, FILE_VERIFIED_ACK: 0x18, RETRY_FILE: 0x19, TRANSFER_COMPLETE: 0x1a, TRANSFER_COMPLETE_ACK: 0x1b, CANCEL: 0x1c, CANCEL_ACK: 0x1d, FAIL: 0x1e, RESUME_QUERY: 0x1f, RESUME_STATE: 0x20, FLOW_ACK: 0x21 } as const;
export type FrameType = typeof FrameType[keyof typeof FrameType];
export interface Frame { type: FrameType; transferId: string; fileIndex: number; offset: bigint; sequence: number; payload: Uint8Array; }
const types = new Set<number>(Object.values(FrameType));
const fileTypes = new Set<number>([FrameType.CHUNK, FrameType.FILE_START, FrameType.FILE_READY, FrameType.FILE_END, FrameType.CHECKPOINT, FrameType.FILE_VERIFIED_ACK, FrameType.RETRY_FILE, FrameType.FLOW_ACK]);
const UINT64_MAX = (1n << 64n) - 1n;
function invalid(message: string): never { throw new TransferError('INVALID_FRAME', message); }
function uint32(value: number): boolean { return Number.isInteger(value) && value >= 0 && value <= 0xffffffff; }
function frameLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value < HEADER_BYTES) invalid('Invalid full-frame limit');
  return Math.min(value, MAX_FRAME_BYTES);
}
function validate(frame: Frame, maxBytes: number): void {
  if (!types.has(frame.type)) invalid('Unknown frame type');
  if (!(frame.payload instanceof Uint8Array)) invalid('Invalid frame payload');
  if (!uint32(frame.fileIndex) || !uint32(frame.sequence)) invalid('Invalid uint32 header field');
  if (typeof frame.offset !== 'bigint' || frame.offset < 0n || frame.offset > UINT64_MAX) invalid('Invalid uint64 offset');
  if (typeof frame.transferId !== 'string' || !/^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/.test(frame.transferId)) invalid('Invalid transfer UUID');
  const hello = frame.type === FrameType.HELLO;
  if ((frame.transferId.toLowerCase() === ZERO_TRANSFER_ID) !== hello) invalid('Invalid UUID scope');
  if (fileTypes.has(frame.type)) {
    if (frame.fileIndex === SENTINEL_FILE_INDEX) invalid('Expected file index');
  } else if (frame.type !== FrameType.FAIL && frame.fileIndex !== SENTINEL_FILE_INDEX) invalid('Expected transfer scope');
  if ((!fileTypes.has(frame.type) || frame.type === FrameType.RETRY_FILE) && frame.offset !== 0n) invalid('Unexpected offset');
  const length = frame.payload.byteLength;
  if (length + HEADER_BYTES > maxBytes) invalid('Frame exceeds full-frame limit');
  if (frame.type === FrameType.CHUNK) {
    if (length === 0 || frame.offset + BigInt(length) > UINT64_MAX) invalid('Invalid CHUNK extent');
  } else if (length > (hello ? 1024 : 16384)) invalid('Control payload exceeds limit');
  if (hello && length + HEADER_BYTES > 16384) invalid('HELLO exceeds initial limit');
}

export function encodeFrame(frame: Frame, maxFrameBytes: number = MAX_FRAME_BYTES): ArrayBuffer {
  const limit = frameLimit(maxFrameBytes);
  validate(frame, limit);
  const buffer = new ArrayBuffer(HEADER_BYTES + frame.payload.byteLength);
  const bytes = new Uint8Array(buffer); const view = new DataView(buffer);
  view.setUint32(0, 0x4c414e54); bytes[4] = 1; bytes[5] = frame.type;
  const uuid = frame.transferId.replaceAll('-', '');
  for (let i = 0; i < 16; i++) bytes[8 + i] = Number.parseInt(uuid.slice(i * 2, i * 2 + 2), 16);
  view.setUint32(24, frame.fileIndex); view.setBigUint64(28, frame.offset);
  view.setUint32(36, frame.sequence); view.setUint32(40, frame.payload.byteLength);
  bytes.set(frame.payload, HEADER_BYTES);
  return buffer;
}

export function decodeFrame(buffer: ArrayBuffer | Uint8Array, channel: 'control' | 'data', maxFrameBytes: number = MAX_FRAME_BYTES): Frame {
  const limit = frameLimit(maxFrameBytes);
  if (!(buffer instanceof ArrayBuffer) && !(buffer instanceof Uint8Array)) invalid('Expected binary frame');
  if (buffer.byteLength > limit || buffer.byteLength < HEADER_BYTES) invalid('Invalid raw frame length');
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0) !== 0x4c414e54) invalid('Invalid magic');
  if (bytes[4] !== 1) throw new TransferError('UNSUPPORTED_VERSION', 'Unsupported frame version');
  const type = bytes[5] as FrameType;
  if (!types.has(type)) invalid('Unknown frame type');
  if ((channel !== 'control' && channel !== 'data') || (type === FrameType.CHUNK ? channel !== 'data' : channel !== 'control')) invalid('Wrong channel for frame');
  if (view.getUint16(6) !== 0 || view.getUint32(44) !== 0) invalid('Unknown flags or reserved bits');
  if (view.getUint32(40) !== bytes.byteLength - HEADER_BYTES) invalid('Payload length mismatch');
  const uuid = Array.from(bytes.subarray(8, 24), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const transferId = `${uuid.slice(0, 8)}-${uuid.slice(8, 12)}-${uuid.slice(12, 16)}-${uuid.slice(16, 20)}-${uuid.slice(20)}`;
  const frame: Frame = { type, transferId, fileIndex: view.getUint32(24), offset: view.getBigUint64(28), sequence: view.getUint32(36), payload: bytes.subarray(HEADER_BYTES) };
  validate(frame, limit);
  return frame;
}
