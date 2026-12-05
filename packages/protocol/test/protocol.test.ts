import { describe, expect, it } from "vitest";
import {
  ClientMessageSchema,
  DeviceProfileSchema,
  DeviceSchema,
  HEARTBEAT_INTERVAL_MS,
  IceCandidateSchema,
  MAX_MESSAGE_BYTES,
  PAIR_REQUEST_TTL_MS,
  PAIR_TTL_MS,
  PRESENCE_TIMEOUT_MS,
  PROTOCOL_VERSION,
  ServerMessageSchema,
} from "../src/index.js";
import type {
  ClientMessage,
  Device,
  DeviceProfile,
  IceCandidate,
  ServerMessage,
} from "../src/index.js";

const peerId = "11111111-1111-4111-8111-111111111111";
const sessionId = "22222222-2222-4222-8222-222222222222";
const requestId = "33333333-3333-4333-8333-333333333333";
const token = "aB0_-".repeat(8) + "aB0";
const profile = { name: "Studio desktop", type: "desktop", os: "Windows 11" } satisfies DeviceProfile;
const device = { id: peerId, ...profile } satisfies Device;
const candidate = {
  candidate: "candidate:1 1 UDP 2122260223 192.168.1.10 5000 typ host",
  sdpMid: "0",
  sdpMLineIndex: 0,
  usernameFragment: "abcd",
} satisfies IceCandidate;
const outboundSession = { to: peerId, sessionId };
const inboundSession = { from: peerId, sessionId };

const clientMessages = [
  { version: 1, type: "register", device: profile },
  { version: 1, type: "register", device: profile, discoveryKey: "aB0_-".repeat(8) },
  { version: 1, type: "register", device: profile, trustedTokens: [token], visibility: "trusted" },
  { version: 1, type: "trusted.set", trustedTokens: [token] },
  { version: 1, type: "visibility.set", visibility: "network" },
  { version: 1, type: "heartbeat" },
  { version: 1, type: "rename", name: "Kitchen tablet" },
  { version: 1, type: "pair.create" },
  { version: 1, type: "pair.join", code: "0042" },
  { version: 1, type: "pair.join", token },
  { version: 1, type: "pair.respond", requestId, accept: true },
  { version: 1, type: "pair.respond", requestId, accept: false },
  { version: 1, type: "pair.cancel" },
  { version: 1, type: "signal.offer", ...outboundSession, sdp: "v=0\r\n" },
  { version: 1, type: "signal.answer", ...outboundSession, sdp: "v=0\r\n" },
  { version: 1, type: "signal.ice", ...outboundSession, candidate },
  { version: 1, type: "signal.ice", ...outboundSession, candidate: null },
  { version: 1, type: "session.close", ...outboundSession },
] satisfies ClientMessage[];

const serverMessages = [
  { version: 1, type: "welcome", self: device, heartbeatIntervalMs: 1_000, presenceTimeoutMs: 1_800 },
  { version: 1, type: "presence", devices: [device] },
  { version: 1, type: "device.upsert", device },
  { version: 1, type: "device.left", deviceId: peerId },
  { version: 1, type: "heartbeat.ack", serverTime: 0 },
  { version: 1, type: "pair.created", code: "0042", token, expiresAt: 60_000, qrPayload: "lantern:pair" },
  { version: 1, type: "pair.request", requestId, from: device, expiresAt: 15_000 },
  { version: 1, type: "pair.pending", requestId, expiresAt: 15_000 },
  { version: 1, type: "pair.linked", peer: device, trustToken: token },
  { version: 1, type: "pair.expired" },
  { version: 1, type: "pair.cancelled" },
  { version: 1, type: "signal.offer", ...inboundSession, sdp: "v=0\r\n" },
  { version: 1, type: "signal.answer", ...inboundSession, sdp: "v=0\r\n" },
  { version: 1, type: "signal.ice", ...inboundSession, candidate },
  { version: 1, type: "signal.ice", ...inboundSession, candidate: null },
  { version: 1, type: "session.closed", ...inboundSession },
  { version: 1, type: "server.shutdown", retryAfterMs: 1_000 },
  { version: 1, type: "error", code: "INVALID_MESSAGE", message: "Invalid message" },
] satisfies ServerMessage[];

const envelopeCases = [
  ...clientMessages.map((message) => ({ direction: "client", schema: ClientMessageSchema, message })),
  ...serverMessages.map((message) => ({ direction: "server", schema: ServerMessageSchema, message })),
];

describe("protocol envelopes", () => {
  it("exports the agreed version, size limit, and timing constants", () => {
    expect({
      PROTOCOL_VERSION, MAX_MESSAGE_BYTES, HEARTBEAT_INTERVAL_MS,
      PRESENCE_TIMEOUT_MS, PAIR_TTL_MS, PAIR_REQUEST_TTL_MS,
    }).toEqual({
      PROTOCOL_VERSION: 1, MAX_MESSAGE_BYTES: 16_384, HEARTBEAT_INTERVAL_MS: 15_000,
      PRESENCE_TIMEOUT_MS: 45_000, PAIR_TTL_MS: 60_000, PAIR_REQUEST_TTL_MS: 15_000,
    });
  });

  it.each(envelopeCases)("validates the $direction $message.type envelope", ({ schema, message }) => {
    expect(schema.parse(message)).toEqual(message);
  });

  it.each(envelopeCases)("rejects unknown fields in $direction $message.type", ({ schema, message }) => {
    expect(schema.safeParse({ ...message, unexpected: true }).success).toBe(false);
    expect(schema.safeParse({ ...message, manifest: [] }).success).toBe(false);
  });

  it.each(envelopeCases)("requires version 1 in $direction $message.type", ({ schema, message }) => {
    const withoutVersion: Record<string, unknown> = { ...message };
    delete withoutVersion["version"];
    expect(schema.safeParse(withoutVersion).success).toBe(false);
    for (const version of [0, 2, "1", null]) {
      expect(schema.safeParse({ ...message, version }).success).toBe(false);
    }
  });

  it.each([null, [], {}, "heartbeat", 1, { version: 1 }])("rejects malformed envelopes: %j", (message) => {
    expect(ClientMessageSchema.safeParse(message).success).toBe(false);
    expect(ServerMessageSchema.safeParse(message).success).toBe(false);
  });

  it.each(["disconnect", "transfer.manifest", "file.chunk", "unknown"])("rejects unsupported type %s", (type) => {
    expect(ClientMessageSchema.safeParse({ version: 1, type }).success).toBe(false);
    expect(ServerMessageSchema.safeParse({ version: 1, type }).success).toBe(false);
  });
});

describe("devices and registration", () => {
  it("trims names and operating systems while preserving Unicode text", () => {
    expect(DeviceSchema.parse({ ...device, name: "  مكتب المنزل  ", os: "  Linux  " })).toEqual({
      ...device, name: "مكتب المنزل", os: "Linux",
    });
    expect(ClientMessageSchema.parse({ version: 1, type: "rename", name: "  Tablet  " })).toEqual({
      version: 1, type: "rename", name: "Tablet",
    });
  });

  it.each(["desktop", "laptop", "phone", "tablet", "unknown"])("accepts device type %s", (type) => {
    expect(DeviceProfileSchema.safeParse({ ...profile, type }).success).toBe(true);
  });

  it("requires UUIDs and strict device/profile fields", () => {
    expect(DeviceSchema.safeParse(profile).success).toBe(false);
    expect(DeviceSchema.safeParse({ ...device, id: "not-a-uuid" }).success).toBe(false);
    expect(DeviceSchema.safeParse({ ...device, extra: true }).success).toBe(false);
    expect(DeviceProfileSchema.safeParse(device).success).toBe(false);
    expect(DeviceProfileSchema.safeParse({ ...profile, type: "watch" }).success).toBe(false);
    expect(ClientMessageSchema.safeParse({ version: 1, type: "register", device }).success).toBe(false);
    expect(ServerMessageSchema.safeParse({ version: 1, type: "device.upsert", device: { ...device, extra: true } }).success).toBe(false);
    expect(ServerMessageSchema.safeParse({ version: 1, type: "presence", devices: [profile] }).success).toBe(false);
  });

  it.each(["name", "os"] as const)("enforces the trimmed %s bounds", (field) => {
    const max = field === "name" ? 48 : 32;
    for (const value of ["", "   ", "x".repeat(max + 1), null, 42]) {
      expect(DeviceProfileSchema.safeParse({ ...profile, [field]: value }).success).toBe(false);
    }
    for (const value of ["x", "x".repeat(max), `  ${"x".repeat(max)}  `]) {
      expect(DeviceProfileSchema.safeParse({ ...profile, [field]: value }).success).toBe(true);
    }
    if (field === "name") {
      expect(ClientMessageSchema.safeParse({ version: 1, type: "rename", name: "x".repeat(49) }).success).toBe(false);
    }
  });

  const forbiddenControls = [
    ...Array.from({ length: 32 }, (_, code) => code),
    0x7f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
  ];
  it.each(forbiddenControls)("rejects forbidden control code %i before trimming", (code) => {
    const control = String.fromCodePoint(code);
    for (const value of [`${control}Device`, `De${control}vice`, `Device${control}`]) {
      expect(DeviceProfileSchema.safeParse({ ...profile, name: value }).success).toBe(false);
      expect(DeviceProfileSchema.safeParse({ ...profile, os: value }).success).toBe(false);
      expect(ClientMessageSchema.safeParse({ version: 1, type: "rename", name: value }).success).toBe(false);
    }
  });

  it.each([32, 128])("accepts a %i-character base64url discovery key", (length) => {
    expect(ClientMessageSchema.safeParse({ version: 1, type: "register", device: profile, discoveryKey: "A_-0".repeat(length / 4) }).success).toBe(true);
  });

  it.each(["1234", "a".repeat(31), "a".repeat(129), `${"a".repeat(32)}=`, `${"a".repeat(32)}+`, `${"a".repeat(32)}/`, `${"a".repeat(32)}\n`, ` ${"a".repeat(32)}`, null])("rejects an invalid discovery key: %j", (discoveryKey) => {
    expect(ClientMessageSchema.safeParse({ version: 1, type: "register", device: profile, discoveryKey }).success).toBe(false);
  });
});

describe("trusted visibility contract", () => {
  it("bounds, deduplicates, and validates remembered trust tokens", () => {
    expect(ClientMessageSchema.safeParse({ version: 1, type: "trusted.set", trustedTokens: Array(32).fill(token) }).success).toBe(false);
    expect(ClientMessageSchema.safeParse({ version: 1, type: "trusted.set", trustedTokens: Array(33).fill(token) }).success).toBe(false);
    expect(ClientMessageSchema.safeParse({ version: 1, type: "register", device: profile, visibility: "secret" }).success).toBe(false);
    expect(ClientMessageSchema.safeParse({ version: 1, type: "register", device: profile, trustedTokens: ["bad"] }).success).toBe(false);
    expect(ServerMessageSchema.safeParse({ version: 1, type: "pair.linked", peer: device, trustToken: "bad" }).success).toBe(false);
  });
});

describe("pairing credentials", () => {
  it.each([{ code: "0000" }, { code: "9999" }, { token }])("accepts exactly one valid credential: %j", (credential) => {
    expect(ClientMessageSchema.safeParse({ version: 1, type: "pair.join", ...credential }).success).toBe(true);
  });

  it.each([
    {}, { code: "1234", token }, { code: "123" }, { code: "12345" },
    { code: "12a4" }, { code: 1234 }, { code: "1234\n" }, { code: " 1234" },
    { token: "a".repeat(42) }, { token: "a".repeat(44) }, { token: `${"a".repeat(42)}=` },
    { token: `${"a".repeat(42)}+` }, { token: `${"a".repeat(42)}/` }, { token: `${token}\n` },
    { code: null }, { token: null }, { code: "1234", password: "secret" },
  ])("rejects missing, mixed, or invalid pairing credentials: %j", (credential) => {
    expect(ClientMessageSchema.safeParse({ version: 1, type: "pair.join", ...credential }).success).toBe(false);
  });

  it("requires UUID request IDs and boolean pair responses", () => {
    for (const invalid of [{ requestId: "bad", accept: true }, { requestId, accept: "true" }, { requestId }]) {
      expect(ClientMessageSchema.safeParse({ version: 1, type: "pair.respond", ...invalid }).success).toBe(false);
    }
  });
});

describe("signaling and ICE", () => {
  it.each(["signal.offer", "signal.answer"])("enforces SDP bounds and UUIDs for %s", (type) => {
    for (const [schema, addressing] of [
      [ClientMessageSchema, outboundSession], [ServerMessageSchema, inboundSession],
    ] as const) {
      for (const sdp of ["x", "x".repeat(12_000)]) {
        expect(schema.safeParse({ version: 1, type, ...addressing, sdp }).success).toBe(true);
      }
      for (const sdp of ["", "x".repeat(12_001), null]) {
        expect(schema.safeParse({ version: 1, type, ...addressing, sdp }).success).toBe(false);
      }
      expect(schema.safeParse({ version: 1, type, ...addressing, sessionId: "bad", sdp: "v=0" }).success).toBe(false);
    }
    expect(ClientMessageSchema.safeParse({ version: 1, type, ...outboundSession, to: "bad", sdp: "v=0" }).success).toBe(false);
    expect(ServerMessageSchema.safeParse({ version: 1, type, ...inboundSession, from: "bad", sdp: "v=0" }).success).toBe(false);
    expect(ClientMessageSchema.safeParse({ version: 1, type, ...inboundSession, sdp: "v=0" }).success).toBe(false);
    expect(ServerMessageSchema.safeParse({ version: 1, type, ...outboundSession, sdp: "v=0" }).success).toBe(false);
  });

  it("supports nullable ICE routing fields and optional username fragments", () => {
    expect(IceCandidateSchema.parse({ candidate: "x", sdpMid: null, sdpMLineIndex: null })).toEqual({
      candidate: "x", sdpMid: null, sdpMLineIndex: null,
    });
    expect(IceCandidateSchema.safeParse({ candidate: "x".repeat(1_024), sdpMid: "m".repeat(32), sdpMLineIndex: 16, usernameFragment: "u".repeat(256) }).success).toBe(true);
    expect(IceCandidateSchema.safeParse({ candidate: "x", sdpMid: "", sdpMLineIndex: 0, usernameFragment: "u" }).success).toBe(true);
  });

  it.each([
    { candidate: "" }, { candidate: "x".repeat(1_025) }, { candidate: null },
    { sdpMid: "m".repeat(33) }, { sdpMid: undefined }, { sdpMid: 0 },
    { sdpMLineIndex: -1 }, { sdpMLineIndex: 17 }, { sdpMLineIndex: 0.5 },
    { sdpMLineIndex: undefined }, { sdpMLineIndex: "0" },
    { usernameFragment: "" }, { usernameFragment: "u".repeat(257) },
    { usernameFragment: null }, { extra: true },
  ])("rejects malformed or oversized ICE candidates: %j", (invalid) => {
    const value = { ...candidate, ...invalid };
    expect(IceCandidateSchema.safeParse(value).success).toBe(false);
    expect(ClientMessageSchema.safeParse({ version: 1, type: "signal.ice", ...outboundSession, candidate: value }).success).toBe(false);
    expect(ServerMessageSchema.safeParse({ version: 1, type: "signal.ice", ...inboundSession, candidate: value }).success).toBe(false);
  });

  it("requires the candidate key and leaves host-only candidate inspection to the server", () => {
    expect(ClientMessageSchema.safeParse({ version: 1, type: "signal.ice", ...outboundSession }).success).toBe(false);
    expect(ServerMessageSchema.safeParse({ version: 1, type: "signal.ice", ...inboundSession }).success).toBe(false);
    expect(IceCandidateSchema.safeParse({ ...candidate, candidate: "candidate:2 1 UDP 1 203.0.113.1 5000 typ srflx" }).success).toBe(true);
  });

  it("requires correctly directed UUID session-close envelopes", () => {
    expect(ClientMessageSchema.safeParse({ version: 1, type: "session.close", ...inboundSession }).success).toBe(false);
    expect(ServerMessageSchema.safeParse({ version: 1, type: "session.closed", ...outboundSession }).success).toBe(false);
    expect(ClientMessageSchema.safeParse({ version: 1, type: "session.close", ...outboundSession, sessionId: "bad" }).success).toBe(false);
    expect(ServerMessageSchema.safeParse({ version: 1, type: "session.closed", ...inboundSession, from: "bad" }).success).toBe(false);
  });
});

describe("server payload bounds", () => {
  it("permits empty presence and caps presence at 320 devices", () => {
    for (const count of [0, 320]) {
      expect(ServerMessageSchema.safeParse({ version: 1, type: "presence", devices: Array.from({ length: count }, () => device) }).success).toBe(true);
    }
    expect(ServerMessageSchema.safeParse({ version: 1, type: "presence", devices: Array.from({ length: 321 }, () => device) }).success).toBe(false);
  });

  it.each([-1, 0, 1.5, Number.POSITIVE_INFINITY, Number.NaN, Number.MAX_SAFE_INTEGER + 1])("rejects invalid positive integer timing %s", (value) => {
    for (const field of ["heartbeatIntervalMs", "presenceTimeoutMs"]) {
      expect(ServerMessageSchema.safeParse({ version: 1, type: "welcome", self: device, heartbeatIntervalMs: 1, presenceTimeoutMs: 1, [field]: value }).success).toBe(false);
    }
    expect(ServerMessageSchema.safeParse({ version: 1, type: "server.shutdown", retryAfterMs: value }).success).toBe(false);
  });

  it.each([
    { type: "heartbeat.ack", field: "serverTime", payload: {} },
    { type: "pair.created", field: "expiresAt", payload: { code: "1234", token, qrPayload: "lantern:pair" } },
    { type: "pair.request", field: "expiresAt", payload: { requestId, from: device } },
    { type: "pair.pending", field: "expiresAt", payload: { requestId } },
  ])("requires safe nonnegative integer timestamps in $type", ({ type, field, payload }) => {
    for (const value of [0, Number.MAX_SAFE_INTEGER]) {
      expect(ServerMessageSchema.safeParse({ version: 1, type, ...payload, [field]: value }).success).toBe(true);
    }
    for (const value of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, Number.POSITIVE_INFINITY, Number.NaN, "0"]) {
      expect(ServerMessageSchema.safeParse({ version: 1, type, ...payload, [field]: value }).success).toBe(false);
    }
  });

  it("bounds QR payloads and validates generated pairing credentials", () => {
    const created = { version: 1, type: "pair.created", code: "1234", token, expiresAt: 0, qrPayload: "x" };
    expect(ServerMessageSchema.safeParse({ ...created, qrPayload: "x".repeat(2_048) }).success).toBe(true);
    for (const invalid of [{ qrPayload: "" }, { qrPayload: "x".repeat(2_049) }, { code: "123" }, { token: "short" }]) {
      expect(ServerMessageSchema.safeParse({ ...created, ...invalid }).success).toBe(false);
    }
  });

  it.each([
    "INVALID_MESSAGE", "NOT_REGISTERED", "ALREADY_REGISTERED", "RATE_LIMITED",
    "PEER_UNAVAILABLE", "PAIR_UNAVAILABLE", "PAIR_CAPACITY", "PAIR_PENDING",
    "PAIR_REJECTED", "REQUEST_EXPIRED", "SESSION_UNAVAILABLE", "INVALID_SIGNAL",
    "CAPACITY", "SERVER_SHUTDOWN",
  ])("accepts the declared error code %s", (code) => {
    expect(ServerMessageSchema.safeParse({ version: 1, type: "error", code, message: "x" }).success).toBe(true);
  });

  it("rejects unknown error codes and bounds error text", () => {
    const error = { version: 1, type: "error", code: "INVALID_MESSAGE", message: "x" };
    expect(ServerMessageSchema.safeParse({ ...error, message: "x".repeat(160) }).success).toBe(true);
    for (const invalid of [{ code: "UNKNOWN_ERROR" }, { message: "" }, { message: "x".repeat(161) }]) {
      expect(ServerMessageSchema.safeParse({ ...error, ...invalid }).success).toBe(false);
    }
  });
});
