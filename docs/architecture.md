# Lantern architecture blueprint

Status: Architecture blueprint, 2026-12-04. Covers the Phase 2 signaling contract and planned client and transfer components for Phases 3–5. See [the transfer protocol](transfer-protocol.md) for framing, streaming and commit semantics.

## 1. Scope and decisions

Lantern is an anonymous, consent-based LAN file and folder sharing platform. A small signaling service helps registered devices find each other or pair and exchanges connection metadata. Private manifests and file bytes travel only over a direct encrypted WebRTC DataChannel link between consenting clients. There is no upload service, file relay, manifest endpoint, cloud file store, STUN or TURN.

The future client uses React, TypeScript, Vite, Tailwind CSS and Framer Motion. Capacitor hosts that UI on Android; custom Kotlin plugins provide share intents, ContentResolver/SAF streaming, destination commit, notifications and lifecycle integration. Independent Android background operation requires native WebRTC ownership, not a promise that a foreground service keeps JavaScript alive. Phase 2 signaling uses Node.js, TypeScript and `ws`, with in-memory state in a single process.

Non-negotiable properties:

- Pair confirmation authorizes a peer relationship; receiver consent to each immutable manifest is separate. Selection does not auto-send.
- Signaling carries bounded device, pair, SDP and host ICE metadata only. No paths, filenames, sizes, hashes, manifests or bytes are added to signaling fields or endpoints.
- Memory is bounded independently of file size, including hashing, native bridge messages, DataChannel queues and sink writes. No chunk-array accumulation or whole-file Blob fallback.
- Sent, received, written, checkpointed, verified and committed are distinct states. Success requires the receiver's verified destination close/commit and FILE_VERIFIED_ACK.
- Reliability targets are engineered and measured on a declared support matrix, not universal guarantees across browsers, Android vendors, access points, providers or power loss. Browser background transfer is not guaranteed.

## 2. C4 system context

```mermaid
C4Context
    title Lantern — system context
    Person(sender, "Sender", "Chooses files/folders and recipient")
    Person(receiver, "Receiver", "Approves content and destination")
    System(lantern, "Lantern", "Discovery/pairing and direct encrypted LAN sharing")
    System_Ext(os, "Browser / Android OS and document providers", "Pickers, share sheet, URI grants, storage and lifecycle")
    System_Ext(network, "Local network / access point", "Routes or isolates peer traffic")
    Rel(sender, lantern, "Selects, sends, cancels")
    Rel(receiver, lantern, "Accepts, declines, saves")
    Rel(os, lantern, "Delivers ACTION_SEND / ACTION_SEND_MULTIPLE")
    Rel(lantern, os, "Requests scoped streams and destination commit")
    Rel(lantern, network, "Requires reachable direct peer path")
```

People, OS/providers, signaling operator and other LAN peers are separate trust principals. A device name is a self-asserted label, not identity proof. There are no authenticated user accounts or persistent server identities.

## 3. C4 containers and ownership

```mermaid
C4Container
    title Lantern — containers (client components planned)
    Person(user, "User", "Approves pairing and transfers")
    System_Boundary(lantern, "Lantern") {
        Container(ui, "Web client / Android WebView", "React + TypeScript + Vite + Tailwind + Framer Motion", "Selection, discovery, consent and foreground coordination")
        Container(worker, "Browser transfer worker", "Web Worker + incremental SHA-256", "Bounded framing/hash work; page lifecycle still applies")
        Container(native, "Android native runtime", "Capacitor custom Kotlin + foreground service", "URI streams, intents, storage; native WebRTC for background mode")
        Container(proxy, "TLS endpoint", "Reverse proxy / trusted local HTTPS", "HTTPS/WSS and explicit proxy/origin trust boundary")
        Container(signal, "Signaling service", "Node.js + TypeScript + ws; one process", "Presence, pairing and authorized SDP/host ICE relay only")
        ContainerDb(local, "Local client state", "IndexedDB / native private storage", "Preferences, local history and bounded checkpoints")
    }
    System_Ext(peer, "Other Lantern client", "Browser or Android")
    System_Ext(storage, "User-selected storage/provider", "File System Access, SAF or MediaStore")
    Rel(user, ui, "Chooses and approves")
    Rel(ui, proxy, "Device/pair/SDP/host ICE only", "HTTPS + WSS")
    Rel(proxy, signal, "Trusted private backend connection", "HTTP + WebSocket")
    Rel(ui, worker, "Bounded buffers", "Transferable ArrayBuffer")
    Rel(ui, native, "Opaque handles and bounded operations", "Capacitor bridge")
    Rel(ui, local, "Preferences/history/checkpoints")
    Rel(native, local, "Native job journal")
    Rel(ui, peer, "Foreground direct manifest/control/file data", "WebRTC DTLS/SCTP")
    Rel(native, peer, "Native-owned background mode when implemented", "WebRTC DTLS/SCTP")
    Rel(worker, storage, "Streams through supported sink adapter")
    Rel(native, storage, "ContentResolver / SAF / MediaStore")
```

Browser and Android are alternative client deployments. The worker is not an independent always-running server. A capability-gated download service worker is part of the browser client, never a signaling file endpoint. One job has one engine owner; do not run JS and native engines for the same stream.

| Boundary | Responsibility | Exclusion |
| --- | --- | --- |
| UI/state coordinator | Selection, consent, progress and history | Holding file bytes in React state |
| Engine | Framing, bounded flow control, hash, retry/resume | UI strings or raw arbitrary paths |
| Source/sink adapters | Bounded IO, capability checks, commit/abort | Treating a content URI as a filesystem path |
| Kotlin runtime | Intents, grants, native IO/service, future native transport | Claiming an FGS keeps JS callbacks alive |
| Signaling | Ephemeral registry, presence, pairing, authorized relay | Manifests, content, file relaying |

## 4. Required journeys

### 4.1 Standard send

1. Home opens directly to the live device radar. Restore client-local name, language, theme and bounded history, connect/register and show online devices with device-type icons, OS labels and status. Pairing controls are an optional discovery fallback, never a required preselection step.
2. Tap the prominent Send (إرسال) button to choose one file, multiple files or a folder. Desktop drag-and-drop enters the same path. Enumerate safely without flattening the folder tree; surface inaccessible entries before offering an incomplete selection.
3. Immediately after selection, open the target device modal/bottom sheet listing active devices. One tap on a target initiates the transfer request; do not insert a review page, second Send button or file picker. Establish the direct host-only encrypted link and negotiate capabilities as the request is prepared. An optional pairing action is available only if discovery needs recovery.
4. Send TRANSFER_MANIFEST privately on that direct link. The receiver immediately sees sender name/type, exact file/folder counts, a preview list and total size in bytes with a human-readable value, plus Accept (قبول) and Decline (رفض). Expire cleanly after 60 seconds. The Accept gesture obtains destination permission where required; a failed or overlong picker never silently accepts.
5. Only after ACCEPT, transfer each file through FILE_START → CHUNK → FILE_END(sha256) → FILE_VERIFIED_ACK, with FILE_READY and bounded flow control as specified in the protocol. Both clients show transferred/total bytes, completed and remaining percentages, smoothed MB/s, ETA, current relative filename and Cancel. Receiver serializes writes, hashes incrementally and closes/commits before ACK. Represent empty files/directories explicitly.
6. Exchange TRANSFER_COMPLETE and its ACK. Show verified per-file outcomes and local history. “100% bytes” while verifying/saving is not complete. Cancellation, interruption and direct-connectivity failures remain explicit; AP isolation never triggers an external file relay.

### 4.2 Android external ACTION_SEND / ACTION_SEND_MULTIPLE

1. In another app, choose one/multiple files and Share → Lantern. Both native intent filters, ACTION_SEND and ACTION_SEND_MULTIPLE, declare MIME `*/*` (`android:mimeType="*/*"`). Pure text is not silently converted to a file; explain unsupported input unless an explicit text feature is later approved.
2. Kotlin handles both cold start and warm onNewIntent: single EXTRA_STREAM for ACTION_SEND, bounded list for ACTION_SEND_MULTIPLE, reconciling ClipData without duplicate jobs. Validate action, scheme/provider access, counts and read grants. Names, size, MIME and all intent extras are untrusted. Do not fetch network URLs or read arbitrary app-private file:// paths.
3. Retain native URI handles/grants while valid; take persistable permission only when actually offered and allowed. Shared URIs need not be persistable or seekable. If staging is needed for deferred/repeatable access, stream to a quota-bounded private disk spool after user consent and space checks, never JS memory. Otherwise request reselection after grant expiry.
4. Open the target device modal/bottom sheet directly, with the shared files already queued. One tap on a target initiates the transfer request. Do not insert a pending review screen, another file picker, an extra Send button or any other intermediate screen; do not auto-send to the last peer. Native pending-intent IDs make Activity recreation/bridge retries idempotent; abandoned jobs release grants/resources.
5. Follow the same direct TRANSFER_MANIFEST → ACCEPT/DECLINE → stream/hash/commit ACK → completion exchange. External share selection never substitutes for receiver consent.
6. Background only according to actual capability. A JS connection can suspend; retain safe checkpoints and explain recovery. UI-independent mode requires Kotlin/native WebRTC to own transport, hashes, streams, journal and notification actions.

## 5. Sources, sinks, selection and bounded IO

These are contracts for future implementation, not new source files:

| Abstraction | Required contract |
| --- | --- |
| Source | Opaque handle; metadata/size or unknown; read(offset,maxBytes,abort) returning at most maxBytes; close; truthful seekable/reopenable identity and grant lifetime. Sequential providers expose a current-position read where needed. |
| SourceTree | Cancellable bounded asynchronous recursive metadata enumeration; safe relative paths, count/depth limits, no symlink following. |
| Sink | Prepare temporary entry; serialized write(offset,bytes); checkpoint/read-back if supported; verifyAndCommit(size,hash); abort/delete; truthful resume, atomic-publication and commit-receipt capabilities. |
| TransferJournal | Persist manifest and handle mapping, attempts, safe checkpoint and committed outcomes locally; no server file journal. |

Browser inputs support multiple files; directory support uses feature-detected showDirectoryPicker or webkitdirectory. Recursive drop prefers directory handles; legacy entries traversal must repeatedly drain readEntries until empty. Enumerate incrementally, cap metadata, detect traversal/collisions and preserve empty directories where exposed. Explain unsupported tree access instead of claiming a flat input preserves it. Read bounded File slices or stream chunks; only a bounded slice may become an ArrayBuffer.

Android uses ACTION_OPEN_DOCUMENT (multiple where supported) and ACTION_OPEN_DOCUMENT_TREE with recursive DocumentsContract/DocumentFile enumeration on an IO dispatcher. ContentResolver URIs stay opaque/native. Unknown length or unstable sources must become stable before v1: use consented sequential private-disk staging with quota checks or reject. InputStream.available() is not length. A cloud-backed provider may need internet even though Lantern does not relay file content through a cloud service.

Destination behavior:

- Android defaults to `Downloads/Lantern/` through a supported MediaStore.Downloads destination. For a standalone file colliding with existing content, reserve a safe unused name such as `file (1).ext`, then `file (2).ext`, without overwrite or a race-prone existence-check-only write. Directory transfers use a collision-free root and preserve relative names; request a SAF tree when MediaStore cannot represent the exact hierarchy.

- Browser File System Access requires actual capability, HTTPS and user-gesture permission checks. A completed write is not commit; await close and adapter commit outcome. No universal fsync/power-loss promise.
- Without a writable file API, an installable same-origin service-worker download-stream adapter is permitted only on proven browser/version combinations with an active controlled page, bounded streaming/backpressure, user-initiated download and an observable final save/commit receipt. A registered/installed worker proves neither streaming nor liveness nor disk completion. Download-manager completion is often unobservable; then strict receiving is unsupported.
- Such adapters cannot generally promise arbitrary folder trees, resume, rename or deletion. Never silently zip/flatten, equate Response EOF to a disk commit, or fall back to whole-file Blob at any size. Explain unsupported receiving and ask the user to use Android or a capable browser.
- MediaStore/Downloads supports collection-appropriate locations and pending-file publication; it is not a general user-granted tree filesystem. Arbitrary nested directories, empty directories and arbitrary collection/MIME combinations are not uniformly supported.
- Exact nested folder preservation requires a capable user-selected SAF tree with child create/write access. Android 11+ restricts roots, Downloads root and Android/data/obb. Provider seek, fsync, rename/delete and atomic commit vary. Use temporary entries/private staging and provider-confirmed close/copy/publication, disclose non-atomic visibility and never ACK failed commit.

Both sides hash incrementally using a vetted streaming JS/WASM SHA-256 worker implementation or native MessageDigest. subtle.digest requires complete input and is not the strategy for files. Prefix rehash/read-back also streams bounded buffers. Integrity hashes do not authenticate a malicious peer.

The Capacitor bridge passes opaque handles and bounded operations. If its supported transport requires base64, encode only a negotiated chunk, budget roughly 4/3 encoding plus strings/copies, allow at most two outstanding IO requests and await actual native write ACKs. Prefer native transport/IO for background mode so file bytes do not cross the UI bridge. No whole-file readFile APIs, byte-array Promise results for entire files, or unbounded event queues.

## 6. Network, discovery and identity

Pairing cannot bypass AP/client isolation, guest Wi-Fi restrictions, firewalls, VLAN routing or denied local-network permission. Custom DNS changes resolution, not subnet membership. A WebSocket sees registered devices only; it cannot discover unregistered peers by itself. By default, automatic discovery groups private subnet prefixes and clients with the same observed public IP. Public-IP grouping is only a discovery hint: shared NAT may include devices on unrelated networks, and distinct global IPv6 addresses may not group together. It is neither proof of Wi-Fi membership nor authorization. A trusted-only visibility toggle and remembered-peer tokens provide a narrower fallback; neither bypasses local reachability. Signaling addresses/SDP cannot prove peer LAN reachability.

Clients use iceServers:[]; no STUN/TURN and no relay-only transport policy. Validate host-only candidates structurally on **server and both clients**, including candidates embedded in SDP; reject srflx/prflx/relay metadata, injected lines and unsupported data/media formats. Phase 2 permits local-range host addresses and constrained .local mDNS names. Its local-address helper includes RFC1918 private IPv4, IPv6 ULA, link-local and loopback; loopback is useful only on the same host and link-local scope/reachability still requires actual runtime validation. Public/unspecified/multicast host literals are rejected; do not resolve mDNS on signaling. Do not weaken validation to fix a connectivity failure. Host-only metadata filtering does not attest physical locality.

Discovery follows the supplied Phase 2 source contract:

- By default, `DISCOVERY_MODE=lan` groups trusted observed private/local IPv4 by configurable /24 and IPv6 by configurable /64; IPv4-mapped addresses are normalized and families remain distinct. For nonlocal unicast addresses, clients sharing the same observed public IP join an exact-address discovery room. Behind a trusted proxy, use only the verified forwarded client address. Public-IP grouping can include unrelated devices behind shared NAT and does not prove LAN reachability.
- Optional per-connection `discoveryKey` selects an explicit opaque secret room instead of the automatic IP room. Schema accepts 32–128 base64url characters; clients must generate high entropy (at least 128 bits), use WSS and never log/echo secrets. The server derives a SHA-256 room identifier. This is a presence invitation, not a tunnel or account credential.
- Each connection defaults to `visibility=network`. The optional `visibility=trusted` setting restricts visibility to mutually remembered peers; this is a privacy filter, not a reachability guarantee. `DISCOVERY_MODE=paired` is an explicit operator choice that disables automatic IP rooms; pairing and explicit secret rooms remain available. Persist names and trust tokens on clients. Approved pairing gives both devices a fresh remembered-peer token; the server stores only token hashes in memory and creates fresh anonymous UUIDs after reconnect. Rename updates that same live record; duplicate register fails.
- Client heartbeat every **1,000 ms**; server sweeps every **100 ms** and expires registered presence after **1,800 ms** without a valid heartbeat. Roughly two-second removal is best effort when network/event-loop scheduling permits; background browser throttling may remove a still-open client. Only valid heartbeats refresh application presence. Unregistered sockets have a five-second registration deadline.
- Supplement with one outstanding WebSocket ping around every second; a still-unanswered ping at the next ping check causes eviction. Pong does not refresh application heartbeat time. Disconnect/error/expiry use idempotent cleanup and scoped device.left publication.

Device descriptors contain no IP/path/selection data. An initial presence message replaces the client's visible map; it is a **bounded initial subset**, not necessarily the entire discovery room. Remaining devices arrive as sequential send-callback-paced device.upsert deltas, with live visibility/identity rechecked. The client merges upserts and applies left deltas. This avoids assuming a large room fits in one 16 KiB message.

## 7. Authoritative Phase 2 signaling interface

### 7.1 Transport and exact inventory

The source of truth is [packages/protocol/src/index.ts](../packages/protocol/src/index.ts); server behavior is in [apps/signaling/src](../apps/signaling/src). This document records that supplied contract, not a second schema. WebSocket **/ws** accepts version **1** JSON envelopes with top-level `version`, `type` and message fields, for example `{"version":1,"type":"rename","name":"Desk"}`. No payload wrapper. Strict schemas reject unknown fields.

GET/HEAD **/healthz** and **/readyz** return bounded status/version JSON (HEAD has no body). Both return 503 during shutdown in the supplied implementation. They do not enumerate devices or accept content. The service has no manifest/file endpoint.

DeviceProfile is `{name,type,os}` with type `desktop | laptop | phone | tablet | unknown`. Device is `{id,name,type,os}` where id is a UUID. `self`, `peer`, and pair.request.from are Device objects; signal/session.from is a UUID. Timestamps expiresAt/serverTime are nonnegative safe-integer Unix epoch milliseconds.

| Direction | Type | Exact additional fields |
| --- | --- | --- |
| Client → server | register | `{device:DeviceProfile,discoveryKey?:string,visibility?:"network"|"trusted",trustedTokens?:string[]}` |
| Client → server | trusted.set | `{trustedTokens:string[]}` |
| Client → server | visibility.set | `{visibility:"network"|"trusted"}` |
| Client → server | heartbeat | None |
| Client → server | rename | `{name}` |
| Client → server | pair.create | None |
| Client → server | pair.join | Exactly one of `{code}` or `{token}` |
| Client → server | pair.respond | `{requestId,accept}` |
| Client → server | pair.cancel | None; cancel caller's outstanding pair state |
| Client → server | signal.offer, signal.answer | `{to,sessionId,sdp}` |
| Client → server | signal.ice | `{to,sessionId,candidate:{candidate,sdpMid:string|null,sdpMLineIndex:number|null,usernameFragment?:string}|null}` |
| Client → server | session.close | `{to,sessionId}` |
| Server → client | welcome | `{self,heartbeatIntervalMs,presenceTimeoutMs}` |
| Server → client | presence | `{devices}`; replacing initial subset, then incremental upserts |
| Server → client | device.upsert | `{device}` |
| Server → client | device.left | `{deviceId}` |
| Server → client | heartbeat.ack | `{serverTime}` |
| Server → client | pair.created | `{code,token,expiresAt,qrPayload}` |
| Server → client | pair.request | `{requestId,from,expiresAt}` |
| Server → client | pair.pending | `{requestId,expiresAt}` |
| Server → client | pair.linked | `{peer,trustToken?}` |
| Server → client | pair.expired, pair.cancelled | None |
| Server → client | signal.offer, signal.answer, signal.ice | Same validated relay fields, replacing to with server-derived from |
| Server → client | session.closed | `{from,sessionId}` |
| Server → client | server.shutdown | `{retryAfterMs}` |
| Server → client | error | `{code,message}`; message max 160 JS string units |

**There is no disconnect JSON message** in the final schema; disconnect with the WebSocket close handshake. A client must not send an invented `disconnect` type. Server error codes are INVALID_MESSAGE, NOT_REGISTERED, ALREADY_REGISTERED, RATE_LIMITED, PEER_UNAVAILABLE, PAIR_UNAVAILABLE, PAIR_CAPACITY, PAIR_PENDING, PAIR_REJECTED, REQUEST_EXPIRED, SESSION_UNAVAILABLE, INVALID_SIGNAL, CAPACITY and SERVER_SHUTDOWN. These signaling errors are separate from future direct-transfer FAIL codes.

### 7.2 Pairing and authorized negotiation

Pair tickets have a **60-second** lifetime. Code is exactly four cryptorandom ASCII digits with leading zeros retained and active collision checks. Token is **256 random bits**, encoded as **43 unpadded base64url characters**. A valid join starts a separate owner-confirmation deadline of **15 seconds or remaining ticket lifetime, whichever is shorter**. Owner must respond before this deadline; neither code nor QR auto-authorizes a peer. Codes/tokens are single-use and discarded on response (including refusal), cancellation, expiry or relevant disconnect.

QR text is exactly the URL-encoded structure `lantern://pair?server=<PUBLIC_WS_URL>&token=<token>`, generated with URL query encoding. Production PUBLIC_WS_URL is wss://.../ws; localhost development may use ws://. **Phase 4 client renders the actual QR image**; Phase 2 returns qrPayload text only. Future scanning validates endpoint scheme/path/trust policy, displays the intended endpoint and never auto-fetches arbitrary URLs. A QR is a capability secret, not an identity certificate.

```mermaid
sequenceDiagram
    participant O as Owner
    participant S as Signaling
    participant J as Joiner
    O->>S: pair.create
    S-->>O: pair.created (ticket 60 s, code, token, QR text)
    J->>S: pair.join (code OR token)
    S-->>J: pair.pending (approval deadline <=15 s)
    S-->>O: pair.request
    O->>S: pair.respond (requestId, accept)
    S-->>O: pair.linked if accepted
    S-->>J: pair.linked if accepted
    Note over O,J: Manifest consent is separate and direct, 60 s
```

Join budget is **five attempts/minute/trusted source IP**, shared across code/token attempts and successes/failures. Pair creation has an independent **three/minute/IP** budget and replaces the caller's outstanding ticket. At most one pending approval involves a participant. Missing/expired/consumed well-formed credentials use generic PAIR_UNAVAILABLE without exposing a ticket owner. Malformed envelopes use INVALID_MESSAGE; an already pending valid request can report PAIR_PENDING and explicit refusal PAIR_REJECTED. Four digits remain low entropy: owner approval and rate/admission bounds mitigate enumeration but do not defeat distributed denial of service.

Relay requires live registered peers in a common enabled discovery room or a mutually confirmed pair. Bind sessionId UUID to both participants and initiator; require an offer before answer/ICE, only the invited peer may answer once, and reject third-party/stale sessions. One negotiation per peer pair; configured per-device session/link bounds apply. Clients bound early-ICE queues and resolve glare deterministically (e.g. lower UUID initiates); no server file or unbounded candidate mailbox.

Negotiation state expires after **90 seconds of signaling inactivity**, sending session.closed to both peers. This closes only the **server's signaling-session record**. Neither that notice, a presence expiry nor server restart should terminate an already established P2P transfer. Re-negotiation/ICE restart later requires a new authorized signaling session and current identity/eligibility checks. Explicit session.close also concerns relay negotiation; use the direct CANCEL protocol for a transfer.

### 7.3 Bounds, trust, deployment and shutdown

State is in-memory, one process. Restart loses devices, rooms, pairs and negotiation/rate state. Multiple replicas do not share presence; horizontal scaling requires a later explicit design. Source defaults below are recorded, not load-test claims.

| Resource | Supplied Phase 2 contract / bound |
| --- | --- |
| WebSocket messages | **16 KiB UTF-8 total**, text JSON only; transport maxPayload and every outgoing send enforce it; permessage-deflate disabled |
| Device metadata | Name trimmed length 1–48, os trimmed length 1–32 JS UTF-16 units; reject controls/bidi overrides/isolates, preserve legitimate RTL letters |
| SDP/candidates | SDP <=12,000 string units, <=128 lines and <=1,024 units/line, still subject to whole-envelope UTF-8 cap; candidate <=1,024, mid <=32, m-line index 0–16, optional ufrag 1–256 |
| Admission | Default 1,000 global / 32 sockets per trusted source IP; 30 upgrades/minute/IP; HTTP health traffic separately bounded |
| Messages/pairs | 80 messages/second/socket; independent 5 joins and 3 creates/minute/IP; only valid heartbeat renews presence |
| Session/link state | Default 8 negotiations and 16 confirmed links/device, 512 active tickets, 90-second negotiation idle TTL |
| Discovery | Room default 128 (configurable max 256); schema presence array max320 is an upper shape bound, not a guarantee all entries fit one message |
| Presence delivery | Encoded-byte-sized initial presence subset then sequential callback-paced device.upsert; every send <=16 KiB and current visibility rechecked |
| Outbound queues | Default 65,536 bytes buffered/socket; reject/evict slow consumer instead of enqueueing indefinitely |
| Cleanup | TTL-bounded rate entries, bounded registries, five-second registration deadline, heartbeat and pair/session sweeps; no persistent upload storage |

Strictly validate schema, registration order, UUID, lengths/ranges, UTF-8, exact per-type fields and whole-frame bytes before dispatch. Parse SDP and candidates structurally, permit DTLS data-channel-only descriptions, reject forbidden candidate types/lines, validate on clients before setRemoteDescription/addIceCandidate too. Do not log SDP, candidates, secrets, codes or user content. No logs imply authenticated identity.

Terminate trusted TLS at a reverse proxy and bind backend privately. Configure exact trusted proxy CIDRs: only a trusted immediate socket permits use of bounded X-Forwarded-For (max 1,024 characters, max eight hops); traverse from the trusted side to the first untrusted source. The supplied server uses X-Forwarded-For, not arbitrary Forwarded headers. Never trust a client-controlled source header or group all remote clients as proxy loopback.

Enforce exact Origin allowlist at upgrade, including explicitly configured Capacitor origins; missing Origin is denied unless deliberately enabled for a native client policy. Native clients can forge Origin; it is not authentication. Production requires WSS public endpoint and HTTPS allowed origins. Same-network visibility is enabled by default through private-prefix and same-observed-public-IP rooms; operators may explicitly select paired-only mode and users may restrict visibility to remembered peers. Public-IP grouping remains only a discovery hint and does not prove LAN locality.

Shutdown stops admission, marks both health/readiness as stopping/503, sends server.shutdown with retryAfterMs, closes sockets and clears timers/state, with a three-second forced-close deadline in the supplied server. Existing direct transfers should continue if their runtime/network still permits. Slow-consumer, invalid input, stale state and overload outcomes are bounded; do not expose stack traces or private existence details.

## 8. Security, privacy and secure contexts

Real deployment needs trusted **HTTPS and WSS**, including LAN hosting. HTTP at an arbitrary private IP is not the localhost secure-context exception. Writable file APIs, service workers and camera QR capability require appropriate secure context and permissions. WebRTC encryption does not secure application delivery. Plan valid certificates/local trust installation or a trusted endpoint; do not instruct users to ignore TLS errors. Capacitor's local app origin/configuration needs explicit capability validation.

DTLS encrypts the direct transport, but anonymous SDP trusts signaling to bind the intended fingerprint. TLS protects transit, not a malicious signaling operator or delivered client. Pair-owner confirmation, clear peer labels and receiver consent are the baseline. No persistent authentication, verified identity or server-independent authenticated E2E claim without an audited fingerprint/SAS mechanism. Another LAN client can reuse a display name.

Validate safe relative paths, byte/count bounds, MIME hints and destination capability; render names as text, never HTML. Do not auto-open/execute receipts or overwrite silently. Neither a pairing secret nor a discovery room proves physical locality. Keep checkpoints/grants/temporary files scoped, quota-bounded and subject to cleanup.

## 9. Android lifecycle, locks and Phase 5 release validation

Start the user-visible service from a lawful user action and promptly provide an ongoing notification with cancel action. Native service/job state is authoritative for native jobs. Activity recreation, process death and force-stop differ: FGS cannot prevent all kills, reboot, policy stop, network loss or grant revocation.

An FGS, partial wake lock or Wi-Fi lock **does not keep WebView JS, a JS worker or JS WebRTC callbacks executing**. Until native WebRTC plus native hashes/IO/journal are implemented and tested, Android background operation is best effort. Native mode owns the entire transfer with bounded UI progress subscriptions. A mid-file JS/native handoff requires a checkpoint/reconnect design, not two competing owners.

Acquire a timeout-scoped partial wake lock only when needed during active native work; use justified supported Wi-Fi lock mode only where beneficial, with required permissions. Release on completion/failure/cancel/timeout/destruction and renew deliberately. Locks do not bypass Doze/network rules or guarantee the radio path. Browser screen wake lock is optional foreground UX, not a background guarantee.

| Platform / policy | Phase 5 must validate against current official rules |
| --- | --- |
| Android 13 / API 33 | POST_NOTIFICATIONS runtime UX. FGS still supplies a notification when the grant is denied; drawer visibility changes, not a blanket ban on starting FGS. Provide in-app cancellation. Request granular media access only for a real use case; SAF/share grants avoid blanket storage access. |
| Android 14 / target34+ | Correct manifest FGS type, base FOREGROUND_SERVICE and type-specific permission/prerequisites before start; evaluate connectedDevice for genuine peer-device transfer versus dataSync for actual operations. Do not request unrelated Bluetooth/Wi-Fi permissions to evade rules. Validate background-start limits and user-initiated transfer alternatives. |
| Android 15 / target35+ | Background dataSync FGS is generally limited to six hours per 24 hours across that app's dataSync services; user foreground interaction can reset budget. Handle Service.onTimeout, checkpoint/stop within allowed grace and report interruption. Validate BOOT_COMPLETED restrictions; no promised auto-restart or type-switch workaround. |
| Play / target SDK | Recheck current target-SDK deadlines, FGS type declarations/justification/demo requirements in Play Console, cancellation/notification UX, data-safety and storage policies. No claim here that a type/submission is approved. |
| Device matrix | Test Android 13/14/15+ OS and target combinations, OEM battery behavior, Doze, screen lock, service stop, denied/revoked grants, network changes and later local-network permission changes. |

Use INTERNET, user-scoped URI grants and only purpose-justified additional permissions. No default MANAGE_EXTERNAL_STORAGE. Camera/nearby/network permissions are separate contextual prompts when the chosen implementation actually requires them.

## 10. UX, RTL/i18n, theme and history

Use an i18n layer for all UI/error strings, locale-aware sizes/dates/plurals, RTL layout with logical CSS, correct focus order and mirrored directional affordances. Isolate mixed-direction names/codes; do not reverse path separators or protocol bytes. Preserve Arabic/other legitimate scripts while preventing invisible-control spoofing.

Persist system/light/dark theme locally, maintain accessible contrast/keyboard/screen-reader behavior and reduced-motion settings for Framer Motion. Motion never gates state transitions. Distinguish discovery unavailable, pending consent, sending, saving, verifying, retry and partial failure. A presence loss alone is not a transfer failure.

On Android, optional haptics acknowledge selection and terminal outcomes while respecting system haptic settings. The Back button unwinds the target sheet, overlays and navigation in order, preserving queued selection when appropriate. Back navigation does not implicitly cancel a native-owned active transfer; keep explicit Cancel available and confirm any action that would abandon active work.

Client-local history is bounded (initial target 100 records / 30 days), clearable and stores direction, peer display label, counts, times and honest committed/failed/cancelled status. Filenames require an explicit local privacy choice; never store contents, pair tokens/codes or discovery keys in history. Open/save actions recheck handles/permission.

## 11. Phase map, folder structure and exit gates

The Phase 2 paths below locate signaling sources and shared schemas. All Phase 3–5 paths are planned.

```text
Lantern/
  docs/
    architecture.md                 Phase 1 deliverable
    transfer-protocol.md            Phase 1 deliverable
  apps/
    signaling/src/                  Phase 2 supplied sources
      {server,hub,config,network,ice,rate-limit,index}.ts
    web/                            Phase 4 planned React/Vite UI
      src/{discovery,selection,transfer,storage,i18n,history}/
      public/                       Capability-gated client service worker
    android/                        Phase 5 planned Capacitor/custom Kotlin
      app/.../{share,storage,transfer,service}/
  packages/
    protocol/src/index.ts           Phase 2 authoritative signaling JSON schemas
    transfer-core/src/              Phase 3 framing, engine, hash, adapters
  tests/                            Added by owning implementation phases
```

| Phase | Deliverable | Exit gate, to be demonstrated |
| --- | --- | --- |
| 1 | Exactly these two architecture/protocol docs | Required flows, C4 boundaries, actual signaling contract, bounded direct frames/storage/commit, limitations and handoff are coherent; no app/engine/config/source authored. |
| 2 — immediate signaling | Single-process /ws, /healthz, /readyz and shared schemas | Owner demonstrates registration/rename, discovery/secret-room isolation and bounded snapshots/upserts, timed heartbeat expiry, disconnect cleanup, pair expiry/single use/15-second owner consent/rate limits, candidate/SDP rejection, relay authorization, proxy/origin trust, 16 KiB and queue bounds, shutdown. Characterize scheduled two-second removal separately from fake-clock tests. No engine or manifest/content endpoint. |
| 3 — engine | Transfer framing, workers, incremental hash and adapters | Binary vectors/parser fuzzing, adaptive within-file chunk growth/reduction with a 1 KiB nonfinal floor and unchanged offset/sequence/hash state, actual SCTP minus-header limits including below-64-KiB Firefox compatibility, flat memory on large files/slow disks, consent, disk-full/cancel/retry/resume/checkpoints and commit-before-ACK fault injection. |
| 4 — web | Standard send/receive and QR rendering | Real browser sink/commit matrix, recursive pick/drop, consent/failure UX, HTTPS, accessibility/RTL/i18n/theme/history, suspended-tab behavior and honest unsupported receive paths; no browser background promise. |
| 5 — Android | Share sheet, native storage/service and native-owned background transport | Cold/warm single/multiple share, SAF/MediaStore, bounded bridge, lock/notification cleanup, expired grants/interruption/resume, actual native WebRTC with WebView suspended, Android 13/14/15+ and current Play/target-SDK validation. |

Phase 2 implements signaling before the transfer engine, web client and Android integration in Phases 3–5.

## 12. Official references and revalidation

Platform guidance was consulted on 2026-12-04; recheck at Phase 5. References support constraints, not claims that Lantern already passes them.

- C4 diagrams: https://c4model.com/diagrams
- WebRTC / SCTP: https://www.w3.org/TR/webrtc/ and https://www.rfc-editor.org/rfc/rfc8841.html
- Browser File System Access/context/gesture/close: https://developer.chrome.com/docs/capabilities/web-apis/file-system-access
- Service-worker lifetime: https://www.w3.org/TR/service-workers/
- Android SAF/grants/restrictions: https://developer.android.com/training/data-storage/shared/documents-files
- Android MediaStore: https://developer.android.com/training/data-storage/shared/media
- Android receiving shared content: https://developer.android.com/training/sharing/receive
- Android foreground-service types: https://developer.android.com/develop/background-work/services/fgs/service-types
- Android timeouts: https://developer.android.com/develop/background-work/services/fgs/timeout
- Android notification permission: https://developer.android.com/develop/ui/views/notifications/notification-permission
- Play FGS requirements: https://support.google.com/googleplay/android-developer/answer/13392821
