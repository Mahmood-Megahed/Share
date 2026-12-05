import { z } from 'zod';
import { TransferError, TRANSFER_ERROR_CODES } from './errors.js';
import { normalizeRelativePath } from './manifest.js';
import type { SinkCapabilities } from './types.js';
export type { SinkCapabilities } from './types.js';

const utf8 = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const uint32 = z.number().int().min(0).max(0xffffffff);
const fileIndex = z.number().int().min(0).max(4095);
const sha = z.string().regex(/^[0-9a-f]{64}$/);
const scalar = z.string().refine((value) => !/[\uD800-\uDFFF]/u.test(value));
const decimal = (max: bigint) => z.string().max(max.toString().length).regex(/^(0|[1-9][0-9]*)$/).refine((value) => /^(0|[1-9][0-9]*)$/.test(value) && BigInt(value) <= max);
const size = decimal(1n << 40n);
const total = decimal(16n << 40n);
const windowBytes = z.number().int().min(65536).max(2097152);
const sinkSchema = z.strictObject({ streamToDisk: z.boolean(), commitReceipt: z.boolean(), preserveDirectories: z.boolean(), resume: z.boolean(), durableCheckpoint: z.boolean() }) satisfies z.ZodType<SinkCapabilities>;
const pathSchema = scalar.refine((path) => {
  try { return normalizeRelativePath(path) === path; } catch { return false; }
});
const entry = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('directory'), path: pathSchema }),
  z.strictObject({ kind: z.literal('file'), fileIndex, path: pathSchema, size, mime: z.string().max(127).regex(/^[\x20-\x7e]*$/) }),
]);
const manifestPage = z.strictObject({ page: z.number().int().min(0).max(1023), pageCount: z.number().int().min(1).max(1024), manifestHash: sha, entries: z.array(entry).max(4096) })
  .refine((page) => page.page < page.pageCount && (page.entries.length > 0 || (page.page === 0 && page.pageCount === 1)));
const fileEnd = z.strictObject({ attempt: uint32, size, sha256: sha });
const completion = z.strictObject({ manifestHash: sha, fileCount: z.number().int().min(0).max(4096), totalBytes: total });
const resumeFile = z.strictObject({ fileIndex, status: z.enum(['partial', 'committed']), offset: size, size, sha256: sha.nullable() })
  .refine((file) => /^(0|[1-9][0-9]*)$/.test(file.offset) && /^(0|[1-9][0-9]*)$/.test(file.size) && BigInt(file.offset) <= BigInt(file.size) && (file.status === 'partial' ? file.sha256 === null : file.sha256 !== null && file.offset === file.size));
const schemas = {
  HELLO: z.strictObject({ protocolVersion: z.literal(1), preferredChunkBytes: z.number().int().min(1024).max(262144), maxChunkPayloadBytes: z.number().int().min(1024).max(262144), maxFrameBytes: z.number().int().min(1072).max(262144), maxControlPayloadBytes: z.number().int().min(1).max(16384), receiveWindowBytes: windowBytes, sink: sinkSchema, hash: z.literal('sha256') }),
  TRANSFER_MANIFEST: manifestPage,
  ACCEPT: z.strictObject({ manifestHash: sha, chunkPayloadBytes: z.number().int().min(1024).max(262096), controlPayloadBytes: z.number().int().min(1).max(16384), receiveWindowBytes: windowBytes, sink: sinkSchema, acceptedFileIndices: z.array(fileIndex).min(1).max(4096).refine((indices) => new Set(indices).size === indices.length, 'Accepted file indices must be unique').optional() }).refine((value) => value.chunkPayloadBytes <= value.receiveWindowBytes),
  DECLINE: z.strictObject({ reason: z.enum(['user', 'timeout', 'unsupported', 'busy', 'invalid-manifest']) }),
  FILE_START: z.strictObject({ attempt: uint32, manifestHash: sha }),
  FILE_READY: z.strictObject({ attempt: uint32, receiveWindowBytes: windowBytes }),
  FILE_END: fileEnd,
  CHECKPOINT: z.strictObject({ attempt: uint32 }),
  FILE_VERIFIED_ACK: fileEnd,
  RETRY_FILE: z.strictObject({ attempt: uint32, nextAttempt: uint32, reason: z.literal('hash-mismatch') }).refine((value) => value.nextAttempt === value.attempt + 1),
  TRANSFER_COMPLETE: completion,
  TRANSFER_COMPLETE_ACK: completion,
  CANCEL: z.strictObject({ reason: z.enum(['user', 'timeout', 'shutdown']) }),
  CANCEL_ACK: z.strictObject({ cleanup: z.enum(['complete', 'pending']) }),
  FAIL: z.strictObject({ code: z.enum(TRANSFER_ERROR_CODES), message: scalar.refine((value) => utf8.encode(value).byteLength <= 256), recoverable: z.boolean() }),
  RESUME_QUERY: z.strictObject({ manifestHash: sha }),
  RESUME_STATE: z.strictObject({ manifestHash: sha, acceptedFileIndices: z.array(fileIndex).min(1).max(4096).refine((indices) => new Set(indices).size === indices.length, 'Accepted file indices must be unique').optional(), files: z.array(resumeFile).max(4096) }).refine((value) => new Set(value.files.map((file) => file.fileIndex)).size === value.files.length),
  FLOW_ACK: z.strictObject({ attempt: uint32, receiveWindowBytes: windowBytes }),
} as const;

export type ControlName = keyof typeof schemas;
export type ControlPayloads = { [K in ControlName]: z.infer<typeof schemas[K]> };
export type HelloPayload = ControlPayloads['HELLO'];

function invalid(message: string): never { throw new TransferError('INVALID_FRAME', message); }
function limit(name: ControlName, maxBytes: number): number {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) invalid('Invalid control payload budget');
  return Math.min(maxBytes, name === 'HELLO' ? 1024 : 16384);
}
function parse<K extends ControlName>(name: K, value: unknown): ControlPayloads[K] {
  if (!Object.hasOwn(schemas, name)) invalid('Unknown control message');
  const result = schemas[name].safeParse(value);
  if (!result.success) invalid('Invalid control payload schema');
  return result.data as ControlPayloads[K];
}

export function encodeControl<K extends ControlName>(name: K, payload: ControlPayloads[K], maxBytes: number = 16384): Uint8Array {
  const max = limit(name, maxBytes);
  const validated = parse(name, payload);
  const bytes = utf8.encode(JSON.stringify(validated));
  if (bytes.byteLength > max) invalid('Control payload exceeds budget');
  return bytes;
}

export function decodeControl<K extends ControlName>(name: K, payload: Uint8Array, maxBytes: number = 16384): ControlPayloads[K] {
  const max = limit(name, maxBytes);
  if (!(payload instanceof Uint8Array) || payload.byteLength === 0 || payload.byteLength > max) invalid('Control payload exceeds budget');
  let value: unknown;
  try { value = JSON.parse(decoder.decode(payload)) as unknown; } catch { invalid('Invalid UTF-8 JSON control payload'); }
  return parse(name, value);
}
