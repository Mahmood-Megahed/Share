# Signaling API v1

The executable contract is `packages/protocol/src/index.ts`. All messages are strict JSON objects with `version: 1` and a `type` discriminator. Unknown properties are rejected, including inside nested objects. Maximum encoded message size in either direction is **16,384 UTF-8 bytes**; individual SDP values are additionally limited to 12,000 characters. No binary WebSocket frame, file manifest, file body, arbitrary room ID, caller-supplied sender ID, or generic forwarding message is accepted.

## Connection and discovery

Connect to `/ws` with an exact allowed HTTP(S) Origin. Browser origins are enforced before upgrade. A native non-browser client may omit Origin only when the operator explicitly enables `ALLOW_MISSING_ORIGIN=true`; this does not authenticate that client. No cookies or account session are used. `Origin` is a browser cross-origin defense, not proof of identity.

Register within five seconds:

```json
{"version":1,"type":"register","device":{"name":"Studio laptop","type":"laptop","os":"Windows"}}
```

Optional `discoveryKey` is a shared high-entropy base64url string of 32–128 characters. Generate a random key, distribute it through a trusted channel, and keep it out of logs and URLs. Its SHA-256 digest becomes an in-memory room key and overrides automatic discovery mode; a secret room does not prove physical LAN membership. Registration may also set `visibility` to `network` (default) or `trusted`, and submit up to 32 remembered-peer trust tokens. Matching trust tokens restore a bilateral peer link on future connections; the server stores hashes only in memory. The UI can switch visibility with `visibility.set` and replace remembered tokens with `trusted.set`. Trust tokens authorize signaling discovery, not file receipt or authenticated identity.

`device.type` is `desktop | laptop | phone | tablet | unknown`. Names are trimmed 1–48 characters; OS names 1–32. Control characters and bidi override/isolate characters are rejected; ordinary Arabic is supported. The server assigns a fresh UUID per connection; clients persist the friendly name locally, never assume an old connection ID remains valid. A second register on the same connection returns `ALREADY_REGISTERED`.

Server sequence:

1. `welcome { self, heartbeatIntervalMs: 1000, presenceTimeoutMs: 1800 }`. `self` and all device records contain `{ id, name, type, os }`.
2. `presence { devices }`: replace the client's discovery map with this bounded initial snapshot.
3. Optional paced `device.upsert { device }` messages supply additional initial devices if the snapshot would exceed the byte limit. Subsequent arrivals/name edits also use this event. Upsert by ID and render server-provided text as plain text.
4. `device.left { deviceId }`: remove that connection ID. This reports signaling presence; it does not command an existing direct transfer to stop.

Send `{"version":1,"type":"heartbeat"}` every 1,000 ms. Reply: `heartbeat.ack { serverTime }`, an epoch-millisecond integer. Application heartbeats alone renew presence. Protocol ping/pong checks transport liveness additionally; pong does not renew a suspended application's presence. The 100 ms sweeper expires registrations after a 1,800 ms lease, or unregistered sockets after five seconds. These are best-effort scheduling targets, not hard real-time guarantees.

Rename with `rename { name }`; the sender and visible peers receive `device.upsert`. Automatic private-address rooms use configured subnet prefixes. In public deployments, devices with the same verified observed public IP also share an automatic discovery room; shared NAT is a discovery hint only and can include unrelated networks. Behind a trusted proxy, use the verified forwarded client address. `DISCOVERY_MODE=lan` is the default in every environment; `paired` explicitly disables automatic IP rooms, while explicit discovery keys and approved/remembered peers remain available. `visibility=trusted` restricts a connection to remembered peers.

## Pairing

Create a ticket with `pair.create {}`. Reply:

```json
{"version":1,"type":"pair.created","code":"0427","token":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","expiresAt":1796400060000,"qrPayload":"lantern://pair?server=wss%3A%2F%2Fsignal.example.com%2Fws&token=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}
```

The example credentials are illustrative. Actual codes are cryptographically random and collision-checked; tokens are 32 random bytes encoded as 43 base64url characters. The server returns a **QR payload URI**, not a QR image; Phase 4 must render and scan that URI. The client must validate the scanned URI scheme/host and approved server URL before connecting. Do not log or send the URI to an external QR generator.

Tickets expire in 60 seconds. A replacement ticket cancels the owner's previous ticket or pending pairing. The other device sends exactly one credential:

```json
{"version":1,"type":"pair.join","code":"0427"}
```

Or `pair.join { token }` with no `code`. The owner receives `pair.request { requestId, from: Device, expiresAt }`; the joiner receives `pair.pending { requestId, expiresAt }`. No peer is exposed to the joiner yet. The owner confirms with `pair.respond { requestId, accept: true | false }` within **15 seconds**, capped by the ticket expiry. Only the owner may respond.

Approval consumes the single-use pairing ticket and sends `pair.linked { peer: Device, trustToken }` and `device.upsert` to both. Each trustToken is a separate random 256-bit remembered-peer credential; keep it private and persist it locally if future auto-discovery is desired. Decline consumes the ticket, sends `PAIR_REJECTED` to the joiner and `pair.cancelled` to the owner. `pair.cancel {}` cancels the caller's created ticket or pending joining attempt; affected connected peers receive `pair.cancelled`. Expiration sends `pair.expired` to affected peers. Pairing does not authorize receiving files; a later direct-channel manifest must still trigger the separate transfer permission dialog. A signaling disconnect clears the live bilateral link, which can be restored on later connections when both devices submit their matching remembered-peer tokens.

Four-digit codes are low entropy. The service limits joins per source IP to a token-bucket capacity of 5 per 60 seconds and ticket creation to 3 per 60 seconds; buckets persist across reconnects. Owner confirmation is mandatory for both code and QR pairing. The server is anonymous: a distributed attacker is not prevented by per-IP controls alone, and a device name is self-reported.

## WebRTC negotiation

Peers may exchange signaling only when they share an automatic/secret discovery room or have an active mutually remembered-peer link from an approved pairing. A trust token restores only this discovery/signaling link; every transfer still requires a new direct connection and manifest consent. Every `to`, `from`, `requestId` and `sessionId` is a UUID. Server events replace client `to` with the authoritative connection ID in `from`.

| Client message | Server event at recipient |
| --- | --- |
| `signal.offer { to, sessionId, sdp }` | `signal.offer { from, sessionId, sdp }` |
| `signal.answer { to, sessionId, sdp }` | `signal.answer { from, sessionId, sdp }` |
| `signal.ice { to, sessionId, candidate }` | `signal.ice { from, sessionId, candidate }` |
| `session.close { to, sessionId }` | `session.closed { from, sessionId }` |

A fresh offer creates one negotiation for that peer pair. The initiator cannot answer; only the invited peer can answer once. ICE requires an existing negotiation and correct participants. The caller cannot overwrite a live negotiation or reuse another pair's session ID. Close the signaling session after the direct connection is stable. Simultaneous offers are rejected with `SESSION_UNAVAILABLE`; the later client implements bounded randomized retry/perfect-negotiation arbitration using connection IDs.

`candidate` is either `null` (end of local candidates) or:

```json
{"candidate":"candidate:1 1 udp 2122260223 192.168.1.25 54321 typ host generation 0","sdpMid":"0","sdpMLineIndex":0}
```

An optional `usernameFragment` is accepted. Candidate strings are bounded and require `typ host`, component 1, UDP/TCP, a local/private/loopback address or mDNS `.local` hostname, valid port and recognized extensions. TCP requires `tcptype`. Public, server-reflexive, peer-reflexive and relay candidates are rejected. Data SDP requires one modern `UDP/DTLS/SCTP webrtc-datachannel` media section, SHA-256 DTLS fingerprint, ICE credentials and a DTLS setup role; unrelated media and unknown SDP attributes are rejected. This deliberately narrow allowlist requires browser-matrix testing in Phase 3, particularly for future browser SDP extensions. `candidate: null` never authorizes a new session.

The later clients must use `iceServers: []`, strip/reject non-host candidates themselves, validate selected candidates through WebRTC stats where available, and never configure TURN. Signaling validation does not prove LAN adjacency or ensure that browser mDNS resolution will work. Failure must surface a useful local-connectivity error, including AP isolation guidance.

Negotiations idle for 90 seconds expire and both peers receive `session.closed`. This event closes only the **signaling negotiation**; it must not terminate a healthy established direct transfer. A reconnect creates a new connection ID and needs fresh discovery/pairing and a new negotiation ID.

## Limits, errors and shutdown

Defaults: 1,000 connections, 32 per source IP, 128 devices per subnet/secret room, 16 paired links per device, 8 concurrent negotiations per device, 512 live pairing tickets, and 64 KiB outbound buffering per peer. All state is bounded by these configurable limits. A full room rejects registration with `CAPACITY`; register using a separate shared discovery key or retry after a peer leaves.

Connection admission uses a 30-per-minute source-IP token bucket. Each connection has a message bucket of 80 per second shared with protocol ping frames. Health requests have a 120-per-minute socket-source bucket. Rate buckets have fixed key caps and expire after inactivity; they are not a substitute for upstream DDoS controls. The origin allowlist does not protect against a non-browser caller forging Origin.

Failures use `error { code, message }`, with a bounded human-readable English diagnostic. Clients localize by `code`, never parse the diagnostic. Codes: `INVALID_MESSAGE`, `NOT_REGISTERED`, `ALREADY_REGISTERED`, `RATE_LIMITED`, `PEER_UNAVAILABLE`, `PAIR_UNAVAILABLE`, `PAIR_CAPACITY`, `PAIR_PENDING`, `PAIR_REJECTED`, `REQUEST_EXPIRED`, `SESSION_UNAVAILABLE`, `INVALID_SIGNAL`, `CAPACITY`, `SERVER_SHUTDOWN`.

Binary frames close with 1003; oversized frames with 1009; repeated schema violations or rate abuse with 1008; slow consumers with 1013. Malformed UTF-8 is rejected by the WebSocket layer. Removal immediately cleans presence and authorization state; an uncooperative close handshake is terminated after 500 ms.

On SIGINT/SIGTERM the service stops admission, sends `server.shutdown { retryAfterMs: 1000 }`, closes connections with 1012, and drains with a three-second hard deadline. Clients should reconnect with capped jittered backoff, re-register and rebuild presence. The service logs process lifecycle events, not device names, secrets, SDP or ICE. No persistence or cross-instance state sharing is provided.
