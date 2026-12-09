export { StallWatchdog } from './stall-watchdog.js';
export { guestReceiveWords } from './guest-receive.js';
export { looseBatchFolder } from './receive-layout.js';
import { safeRelativePath } from './safety.js';
export { safeRelativePath, safeHttpLink } from './safety.js';
import { z } from "zod";

export const PROTOCOL_VERSION = 1;
export const MAX_MESSAGE_BYTES = 16_384;
export const HEARTBEAT_INTERVAL_MS = 15_000;
export const PRESENCE_TIMEOUT_MS = 45_000;
export const PAIR_TTL_MS = 60_000;
export const PAIR_REQUEST_TTL_MS = 15_000;

function hasNoForbiddenControls(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (
      code <= 0x1f ||
      code === 0x7f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      return false;
    }
  }
  return true;
}

function deviceText(maxLength: number) {
  return z
    .string()
    .refine(hasNoForbiddenControls, "Control and bidi override/isolate characters are forbidden")
    .pipe(z.string().trim().min(1).max(maxLength));
}

const DeviceNameSchema = deviceText(48);
const UuidSchema = z.uuid();
const CodeSchema = z.string().length(4).regex(/^\d{4}$/u);
const TokenSchema = z.string().length(43).regex(/^[A-Za-z0-9_-]{43}$/u);
const TrustedTokensSchema = z.array(TokenSchema).max(32).refine((tokens) => new Set(tokens).size === tokens.length, "Trusted tokens must be unique");
const VisibilitySchema = z.enum(["network", "trusted"]);
const TimestampSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const PositiveIntegerSchema = z.number().int().positive();
const uint32 = z.number().int().min(0).max(0xfffffffe);
const relativePathSchema = z.string().min(1).max(4096).refine((value) => { try { return safeRelativePath(value) === value; } catch { return false; } }, 'Unsafe relative path');
const entrySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("directory"), path: relativePathSchema }),
  z.strictObject({ kind: z.literal("file"), fileIndex: uint32, path: relativePathSchema, size: z.string().max(13).regex(/^(0|[1-9][0-9]*)$/u), mime: z.string().max(127) }),
]);
const SdpSchema = z.string().min(1).max(12_000);
const DiscoveryKeySchema = z
  .string()
  .min(32)
  .max(128)
  .refine((value) => !/[^A-Za-z0-9_-]/u.test(value), "Use unpadded base64url characters");

export const DeviceProfileSchema = z.strictObject({
  name: DeviceNameSchema,
  type: z.enum(["desktop", "laptop", "phone", "tablet", "unknown"]),
  os: deviceText(32),
});

export const DeviceSchema = DeviceProfileSchema.extend({
  id: UuidSchema,
  trusted: z.boolean().optional(),
});

export const IceCandidateSchema = z.strictObject({
  candidate: z.string().min(1).max(1_024),
  sdpMid: z.string().max(32).nullable(),
  sdpMLineIndex: z.number().int().min(0).max(16).nullable(),
  usernameFragment: z.string().min(1).max(256).optional(),
});

const envelope = { version: z.literal(PROTOCOL_VERSION) };
const outboundSession = { to: UuidSchema, sessionId: UuidSchema };
const inboundSession = { from: UuidSchema, sessionId: UuidSchema };

export const ClientMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...envelope,
    type: z.literal("register"),
    deviceId: UuidSchema.optional(),
    device: DeviceProfileSchema,
    discoveryKey: DiscoveryKeySchema.optional(),
    visibility: VisibilitySchema.optional(),
    trustedTokens: TrustedTokensSchema.optional(),
  }),
  z.strictObject({ ...envelope, type: z.literal("trusted.set"), trustedTokens: TrustedTokensSchema }),
  z.strictObject({ ...envelope, type: z.literal("visibility.set"), visibility: VisibilitySchema }),
  z.strictObject({ ...envelope, type: z.literal("heartbeat") }),
  z.strictObject({ ...envelope, ...outboundSession, type: z.literal("relay.open") }),
  z.strictObject({ ...envelope, ...outboundSession, type: z.literal("lan-stream.create"), transferId: UuidSchema, entries: z.array(entrySchema).min(1).max(4096), manifestHash: z.string().length(64).regex(/^[0-9a-f]{64}$/u) }),
  z.strictObject({ ...envelope, ...outboundSession, type: z.literal("lan-stream.respond"), transferId: UuidSchema, accept: z.boolean(), receiverPush: z.boolean().optional(), acceptedFileIndices: z.array(uint32).min(1).max(4096).optional() }),
  z.strictObject({ ...envelope, ...outboundSession, type: z.literal("lan-stream.publish"), transferId: UuidSchema, fileIndex: uint32, sha256: z.string().regex(/^[0-9a-f]{64}$/u), sourceUrl: z.string().url().max(512) }),
  z.strictObject({ ...envelope, ...outboundSession, type: z.literal("lan-stream.received"), transferId: UuidSchema, fileIndex: uint32, sha256: z.string().regex(/^[0-9a-f]{64}$/u) }),
  z.strictObject({ ...envelope, ...outboundSession, type: z.literal("lan-stream.failed"), transferId: UuidSchema, fileIndex: uint32 }),
  z.strictObject({ ...envelope, ...outboundSession, type: z.literal("lan-stream.control"), transferId: UuidSchema, paused: z.boolean() }),
  z.strictObject({ ...envelope, type: z.literal("rename"), name: DeviceNameSchema }),
  z.strictObject({ ...envelope, type: z.literal("pair.create") }),
  z
    .strictObject({
      ...envelope,
      type: z.literal("pair.join"),
      code: CodeSchema.optional(),
      token: TokenSchema.optional(),
    })
    .refine(
      ({ code, token }) => (code !== undefined) !== (token !== undefined),
      "Provide exactly one pairing code or token",
    ),
  z.strictObject({
    ...envelope,
    type: z.literal("pair.respond"),
    requestId: UuidSchema,
    accept: z.boolean(),
  }),
  z.strictObject({ ...envelope, type: z.literal("pair.cancel") }),
  z.strictObject({
    ...envelope,
    type: z.literal("signal.offer"),
    ...outboundSession,
    sdp: SdpSchema,
  }),
  z.strictObject({
    ...envelope,
    type: z.literal("signal.answer"),
    ...outboundSession,
    sdp: SdpSchema,
  }),
  z.strictObject({
    ...envelope,
    type: z.literal("signal.ice"),
    ...outboundSession,
    candidate: IceCandidateSchema.nullable(),
  }),
  z.strictObject({
    ...envelope,
    type: z.literal("session.close"),
    ...outboundSession,
  }),
]);

export const ServerMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({ ...envelope, ...inboundSession, type: z.literal("lan-stream.failed"), transferId: UuidSchema, fileIndex: uint32 }),
  z.strictObject({ ...envelope, ...inboundSession, type: z.literal("lan-stream.control"), transferId: UuidSchema, paused: z.boolean() }),
  z.strictObject({ ...envelope, ...inboundSession, type: z.literal("lan-stream.offer"), transferId: UuidSchema, token: z.string().length(32).regex(/^[A-Za-z0-9_-]{32}$/u), urls: z.array(z.string().url()).min(1).max(16), entries: z.array(entrySchema).min(1).max(4096), manifestHash: z.string().length(64).regex(/^[0-9a-f]{64}$/u) }),
  z.strictObject({ ...envelope, ...inboundSession, type: z.literal("lan-stream.response"), transferId: UuidSchema, accept: z.boolean(), receiverPush: z.boolean().optional(), acceptedFileIndices: z.array(uint32).min(1).max(4096).optional() }),
  z.strictObject({ ...envelope, ...inboundSession, type: z.literal("lan-stream.complete"), transferId: UuidSchema, fileIndex: uint32, sha256: z.string().length(64).regex(/^[0-9a-f]{64}$/u), sourceUrl: z.string().url().max(512).optional() }),
  z.strictObject({ ...envelope, ...inboundSession, type: z.literal("lan-stream.received"), transferId: UuidSchema, fileIndex: uint32, sha256: z.string().regex(/^[0-9a-f]{64}$/u) }),
  z.strictObject({ ...envelope, ...inboundSession, type: z.literal("lan-stream.progress"), transferId: UuidSchema, fileIndex: uint32, bytes: z.string().regex(/^[0-9]{1,13}$/u) }),
  z.strictObject({ ...envelope, ...inboundSession, type: z.literal("relay.open") }),
  z.strictObject({ ...envelope, ...inboundSession, type: z.literal("relay.ready") }),
  z.strictObject({
    ...envelope,
    type: z.literal("welcome"),
    self: DeviceSchema,
    heartbeatIntervalMs: PositiveIntegerSchema,
    presenceTimeoutMs: PositiveIntegerSchema,
    lanRelay: z.boolean().optional(),
    lanStream: z.boolean().optional(),
    lanSpeedTestCredential: z.string().length(43).regex(/^[A-Za-z0-9_-]{43}$/u).optional(),
  }),
  z.strictObject({
    ...envelope,
    type: z.literal("presence"),
    devices: z.array(DeviceSchema).max(320),
  }),
  z.strictObject({
    ...envelope,
    type: z.literal("device.upsert"),
    device: DeviceSchema,
  }),
  z.strictObject({
    ...envelope,
    type: z.literal("device.left"),
    deviceId: UuidSchema,
  }),
  z.strictObject({
    ...envelope,
    type: z.literal("heartbeat.ack"),
    serverTime: TimestampSchema,
  }),
  z.strictObject({
    ...envelope,
    type: z.literal("pair.created"),
    code: CodeSchema,
    token: TokenSchema,
    expiresAt: TimestampSchema,
    qrPayload: z.string().min(1).max(2_048),
  }),
  z.strictObject({
    ...envelope,
    type: z.literal("pair.request"),
    requestId: UuidSchema,
    from: DeviceSchema,
    expiresAt: TimestampSchema,
  }),
  z.strictObject({
    ...envelope,
    type: z.literal("pair.pending"),
    requestId: UuidSchema,
    expiresAt: TimestampSchema,
  }),
  z.strictObject({
    ...envelope,
    type: z.literal("pair.linked"),
    peer: DeviceSchema,
    trustToken: TokenSchema.optional(),
  }),
  z.strictObject({ ...envelope, type: z.literal("pair.expired") }),
  z.strictObject({ ...envelope, type: z.literal("pair.cancelled") }),
  z.strictObject({
    ...envelope,
    type: z.literal("signal.offer"),
    ...inboundSession,
    sdp: SdpSchema,
  }),
  z.strictObject({
    ...envelope,
    type: z.literal("signal.answer"),
    ...inboundSession,
    sdp: SdpSchema,
  }),
  z.strictObject({
    ...envelope,
    type: z.literal("signal.ice"),
    ...inboundSession,
    candidate: IceCandidateSchema.nullable(),
  }),
  z.strictObject({
    ...envelope,
    type: z.literal("session.closed"),
    ...inboundSession,
  }),
  z.strictObject({
    ...envelope,
    type: z.literal("server.shutdown"),
    retryAfterMs: PositiveIntegerSchema,
  }),
  z.strictObject({
    ...envelope,
    type: z.literal("error"),
    code: z.enum([
      "INVALID_MESSAGE",
      "NOT_REGISTERED",
      "ALREADY_REGISTERED",
      "RATE_LIMITED",
      "PEER_UNAVAILABLE",
      "PAIR_UNAVAILABLE",
      "PAIR_CAPACITY",
      "PAIR_PENDING",
      "PAIR_REJECTED",
      "REQUEST_EXPIRED",
      "SESSION_UNAVAILABLE",
      "INVALID_SIGNAL",
      "CAPACITY",
      "SERVER_SHUTDOWN",
    ]),
    message: z.string().min(1).max(160),
    sessionId: UuidSchema.optional(),
  }),
]);

export type ClientMessage = z.infer<typeof ClientMessageSchema>;
export type ServerMessage = z.infer<typeof ServerMessageSchema>;
export type Device = z.infer<typeof DeviceSchema>;
export type DeviceProfile = z.infer<typeof DeviceProfileSchema>;
export type IceCandidate = z.infer<typeof IceCandidateSchema>;
