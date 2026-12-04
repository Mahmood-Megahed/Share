# Lantern direct transfer protocol v1

Status: Protocol v1 blueprint, 2026-12-04. See [architecture.md](architecture.md) for user flows and platform constraints. MUST, MUST NOT, SHOULD and MAY define implementation requirements. The authoritative signaling schema is [packages/protocol/src/index.ts](../packages/protocol/src/index.ts).

## 1. Scope, security and invariants

Use a direct WebRTC DTLS/SCTP connection after eligible discovery or owner-approved pairing. The WebSocket `/ws` service relays bounded device/pair/SDP/host ICE metadata only. No file, name/path manifest, size, content hash, thumbnail or file payload goes through signaling or a server upload/download endpoint. A service-worker download stream, if supported, is a same-origin client sink, not a file relay server. Signaling uses version:1/type envelopes and WebSocket close for disconnect. Pair tickets last 60 seconds, owner approval lasts at most 15 seconds, and direct TRANSFER_MANIFEST consent lasts 60 seconds. QR text includes the encoded endpoint and 43-character token; Phase 4 renders it. Production paired discovery still permits explicit discoveryKey secret rooms. A 90-second idle signaling session.closed notice MUST NOT stop an established direct transfer.

Both endpoints MUST configure no STUN/TURN (`iceServers: []`) and validate every embedded and trickled candidate as allowed host-only metadata before applying it. Server filtering is additional defense, not a substitute. File payloads remain on the direct WebRTC connection with no relay fallback; public-IP grouping is discovery only and does not imply reachable LAN peers or bypass AP isolation. Host-only ICE and source-prefix grouping cannot prove physical Wi-Fi membership or direct reachability. Application delivery and signaling require trusted HTTPS/WSS; encrypted WebRTC does not make an HTTP LAN application secure.

Protocol invariants:

1. Only an immutable, receiver-accepted manifest authorizes writes; pair acceptance is a separate event. Send TRANSFER_MANIFEST only after a direct encrypted channel is established and capabilities agree.
2. One active outgoing transfer per peer connection in v1, with one file active at a time. Bidirectional simultaneous transfers are deferred; reject BUSY rather than allocate another unbounded pipeline.
3. Every CHUNK has a validated transfer UUID, file index, byte offset, sequence and length. Receiver writes are serialized and bounded.
4. Memory is O(configured queues + one chunk + bounded metadata), never O(file size). No accumulating arrays of chunks, whole-file `arrayBuffer()`, `subtle.digest(wholeFile)`, whole-file Blob, or unbounded bridge messages.
5. A write completion is not a durable checkpoint or file commit. A successful file requires receiver verification and destination close/commit, followed by FILE_VERIFIED_ACK.
6. Browser/JS background liveness is best effort. Android foreground service and locks do not guarantee JS/WebView execution. True UI-independent operation requires a native-owned WebRTC/IO/hash worker, still subject to OS/provider/network interruption.
7. SHA-256 protects integrity of the byte stream, not authenticity against a malicious peer or signaling operator. Do not claim account authentication.

## 2. Connection and channels

The authorized signaling session uses a fresh UUID `sessionId`. The offer initiator creates two in-band negotiated DataChannels before creating its SDP offer:

| Label | Configuration | Purpose |
| --- | --- | --- |
| `lantern.control.v1` | protocol `lantern-v1`, ordered=true, reliable; no maxRetransmits or maxPacketLifeTime | Capabilities, manifest pages, consent, ready/checkpoint/commit ACK, cancellation and failures |
| `lantern.data.v1` | protocol `lantern-v1`, ordered=true, reliable; no partial reliability | CHUNK frames only |

The answerer validates labels, protocol and reliability, rejects unexpected/duplicate channels, and assigns `binaryType = arraybuffer`. Each DataChannel message is exactly one binary frame; do not concatenate frames, split a frame across messages or accept text messages. Control payloads are bounded UTF-8 JSON inside a binary frame, not raw unframed text. A Blob unexpectedly supplied by a browser may be converted only for that one already-size-bounded frame.

Wait for both channels to be open, a connected DTLS/ICE transport, and a usable SCTP size limit. Exchange HELLO on control before any TRANSFER_MANIFEST. A HELLO deadline is 10 seconds after both channels open. Unsupported version/channel configuration fails closed. One direction is selected as the transfer initiator; simultaneous offers use the architecture's deterministic glare policy.

**Cross-channel ordering is not guaranteed.** FILE_START requires FILE_READY before data is sent. FILE_END may arrive before previously sent CHUNK messages: receiver waits for the declared contiguous length and serialized writes to finish before verification. A file's next attempt or next FILE_START waits for the prior attempt's terminal ACK and quiesced data pipeline. Do not assume a control message flushes another channel.

## 3. Fixed binary frame header

Header length is exactly **48 bytes**. All multi-byte integers are **unsigned big-endian (network byte order)**. Byte ranges below are inclusive; payload starts at byte 48. UUID is the 16 raw bytes in RFC 9562 textual order, not a language-specific GUID mixed-endian layout.

| Byte offset | Width | Field | V1 meaning / validation |
| --- | --- | --- | --- |
| 0–3 | 4 | magic | ASCII `LANT`, bytes `4c 41 4e 54` |
| 4 | 1 | version | `0x01` only |
| 5 | 1 | type | One of the codes in the next table |
| 6–7 | 2 | flags | `0x0000` in v1; any unknown bit fails |
| 8–23 | 16 | transfer UUID | Nonzero random UUID for transfers; all-zero only for HELLO |
| 24–27 | 4 | file index | Zero-based immutable manifest file index, or `0xffffffff` for transfer-scoped control |
| 28–35 | 8 | offset | Absolute file byte offset where specified; zero otherwise |
| 36–39 | 4 | sequence | Per-direction control sequence or per-file-attempt CHUNK sequence |
| 40–43 | 4 | payload length | Exact number of bytes after the header |
| 44–47 | 4 | reserved | `0x00000000` only |

Type assignments and header scope:

| Hex | Name | Channel | File-index / offset semantics |
| --- | --- | --- | --- |
| 01 | CHUNK | data | Current file / first payload byte's offset |
| 10 | HELLO | control | Sentinel / 0; zero transfer UUID |
| 11 | TRANSFER_MANIFEST | control | Sentinel / 0; each payload identifies page number/count |
| 12 | ACCEPT | control | Sentinel / 0 |
| 13 | DECLINE | control | Sentinel / 0 |
| 14 | FILE_START | control | File / agreed start offset |
| 15 | FILE_READY | control | File / agreed start offset |
| 16 | FILE_END | control | File / full declared size |
| 17 | CHECKPOINT | control | File / acknowledged durable contiguous offset |
| 18 | FILE_VERIFIED_ACK | control | File / committed full size |
| 19 | RETRY_FILE | control | File / 0; receiver has disposed of the failed temporary object |
| 1a | TRANSFER_COMPLETE | control | Sentinel / 0 |
| 1b | TRANSFER_COMPLETE_ACK | control | Sentinel / 0 |
| 1c | CANCEL | control | Sentinel / 0; cancels the whole active transfer |
| 1d | CANCEL_ACK | control | Sentinel / 0 |
| 1e | FAIL | control | File or sentinel / 0 |
| 1f | RESUME_QUERY | control | Sentinel / 0; accepted only on a newly authorized direct connection |
| 20 | RESUME_STATE | control | Sentinel / 0 |
| 21 | FLOW_ACK | control | File / highest contiguous written offset, not a durable checkpoint |

Control sequence starts at zero on each new control channel, independently in each direction, and increments for every control frame including HELLO. It does not reset between files or transfer attempts. CHUNK sequence starts at zero for each file attempt (including a new resume attempt) and increments for each CHUNK. Neither sequence wraps: close/re-negotiate before exhaustion. V1 caps file size at **1 TiB (2^40 bytes)** and requires every nonfinal CHUNK to contain at least 1 KiB, bounding a full file to at most 2^30 chunks and avoiding uint32 sequence exhaustion; only the final CHUNK may be smaller. A transport unable to support this floor is unsupported.

Parse order MUST be: bound raw message length → require at least 48 bytes → magic/version/type/channel → flags/reserved → payloadLength equals messageLength−48 → size caps → UUID/scope/state → numeric offset/index/sequence → bounded payload schema. Do not allocate from an untrusted declared length or dispatch a file writer first. Reject truncation, trailing bytes, bad UTF-8, malformed JSON, nested/unexpected fields, unsafe numbers, forbidden state transitions and values not matching the manifest. Use BigInt / native uint64 for arithmetic and bounds checks; reject overflow before addition. Do not coerce uint64 to a lossy JS Number. JSON byte counts use canonical decimal strings, no signs, leading zeroes except `0`, decimals, exponents or whitespace.

A CHUNK contains raw file bytes, no JSON/base64. Require `0 < payloadLength <= negotiatedPayload`, exact expected offset and sequence, valid current file, and `offset + payloadLength <= declaredSize`. Negotiated P is a maximum, not an exact chunk length: actual payloadLength may vary from 1 through P. Nonfinal chunks MUST be at least 1 KiB to retain the uint32 sequence budget; their normal preferred minimum is min(64 KiB, P), with compatibility or window-limited chunks allowed below that preference but never below 1 KiB. Only the final chunk may be 1–1,023 bytes. Adaptation never changes expected byte-offset, sequence or hash semantics. Zero-length files have no CHUNK. Gaps, duplicates, unexpected retransmissions, overlapping writes and data on an unready file are protocol failures; WebRTC already supplies reliable ordered delivery.

A minimal header vector for a one-byte CHUNK of file 0, offset 0, sequence 0, transfer `00112233-4455-4677-8899-aabbccddeeff` is:

```text
4c414e54 01 01 0000 00112233445546778899aabbccddeeff
00000000 0000000000000000 00000000 00000001 00000000
```

Concatenate the hex without whitespace to obtain 48 header bytes; append the single payload byte. This is a parser vector, not permission to use one-byte chunks in a negotiated transfer.

## 4. Capability and frame-size negotiation

HELLO JSON payload schema (all keys required; reject unknown keys in v1):

```json
{
  "protocolVersion": 1,
  "preferredChunkBytes": 65536,
  "maxChunkPayloadBytes": 262144,
  "maxFrameBytes": 262144,
  "maxControlPayloadBytes": 16384,
  "receiveWindowBytes": 1048576,
  "sink": {
    "streamToDisk": true,
    "commitReceipt": true,
    "preserveDirectories": true,
    "resume": false,
    "durableCheckpoint": false
  },
  "hash": "sha256"
}
```

The sample is illustrative: every capability comes from the actual selected runtime/adapter, not browser-name guessing. HELLO's sink claims describe available capability; destination selection at ACCEPT may reduce it. A send-only client reports false sink flags and can still send to a compliant receiver. HELLO has a 1 KiB payload limit and uses the actual full-frame limit, bounded to 256 KiB; when SCTP maxMessageSize is unavailable, use a safe 64 KiB full-frame fallback. Start actual chunks at min(64 KiB, negotiated payload) and adapt from there. If the usable full-frame cap is below 48+1,024 bytes, fail UNSUPPORTED_TRANSPORT.

Each endpoint advertises preferredChunkBytes as its initial 64 KiB preference and maxChunkPayloadBytes as its maximum supported payload preference (64, 128 or 256 KiB; at most 256 KiB). The negotiated P is a ceiling derived from the supported maxima, not the initial preference; actual chunks start at min(64 KiB, P) and adapt within P. A payload preference is not an SCTP message-size promise. After both HELLOs and SCTP are available:

```text
H = 48
M = min(local full-frame policy cap, peer maxFrameBytes,
        actual SCTP maxMessageSize, tested interoperability full-frame cap)
P = min(local maxChunkPayloadBytes, peer maxChunkPayloadBytes, 256 KiB, M - H, negotiated receive window)
C = min(local control policy cap, peer maxControlPayloadBytes, 16 KiB, M - H)
```

M applies to **the entire frame**, not just its payload; no send may exceed it. Local policy limits full frames to at most 256 KiB total, including the 48-byte header, even if SCTP advertises more. Normalize an API's documented unlimited sentinel to the local finite cap; when maxMessageSize is unavailable, use a 64 KiB full-frame fallback and never probe with oversized messages. A runtime send TypeError/OperationError is an explicit failure or renegotiation before a new file attempt, not permission to loop and buffer.

If SCTP permits 65,536-byte messages, the maximum payload is 65,488 bytes after subtracting the header. For Firefox or another tested interoperability path requiring a 16 KiB full frame, payload is at most **16,336 bytes**, even though the normal negotiated preference starts at 64 KiB. These smaller-than-64-KiB actual chunks are required for compatibility, not a protocol violation. Do not send 64/256-KiB frames merely because an application preference says so. Record the real browser-pair cap in the Phase 3/4 compatibility matrix; do not claim a fixed Firefox limit for every release. P must be at least 1,024 bytes.

ACCEPT records the exact P ceiling in chunkPayloadBytes, C in controlPayloadBytes and the receive window after negotiation. Pages and error strings must fit C. If one required metadata item cannot fit a legal control frame, reject it with a bounded error. The P ceiling stays fixed for an attempt, but actual CHUNK sizes adapt during the same file without renegotiation. A new connection/attempt may negotiate a different ceiling; changing actual size never resets sequence, offset or incremental hash state.

## 5. Manifest, metadata privacy and consent

Sender first enumerates a stable, bounded metadata snapshot locally, but transmits it only on the connected direct control channel. No pre-send manifest is published in discovery, pairing, SDP, ICE, history telemetry or server logs. Metadata is not file content and is still private. Do not pre-read entire files just to prepare a manifest hash.

TRANSFER_MANIFEST is paged. Each page payload is `{page,pageCount,manifestHash,entries}`, with zero-based page/count integers, the same 64-character lowercase SHA-256 manifest hash on every page, and a nonempty entries array (except one empty page for an empty selection, which must then be declined). Pages arrive in order exactly once. Aggregate limits: 1 MiB canonical metadata, 4,096 entries, depth 32, path ≤1,024 UTF-8 bytes, component ≤255 UTF-8 bytes, MIME ≤127 ASCII bytes, at most 1 TiB per file and 16 TiB declared transfer total. At most 1,024 manifest pages, each within C. All limits apply before allocating entries or creating any destination object. Bounded metadata arrays are allowed; arrays of file chunks are not.

Entry schemas:

```json
{"kind":"directory","path":"Photos"}
{"kind":"file","fileIndex":0,"path":"Photos/image.jpg","size":"91234","mime":"image/jpeg"}
```

File indices are contiguous from zero over file entries only. Parent directories are explicit, precede children, and include empty directories. Manifest order uses deterministic UTF-8 path-byte lexicographic ordering with a parent before descendants; assign file indices from that order. MIME is a display hint, not trusted validation or an instruction to execute/open. V1 does not transfer symlinks, permissions, device files, ownership or executable metadata.

Canonical manifest hashing avoids unspecified object serialization: UTF-8 encode each entry as a compact JSON array followed by LF. Directory array is `["directory",path]`; file array is `["file",fileIndex,path,size,mime]`. Strings use JSON escaping for quote/backslash/control characters, otherwise literal UTF-8 (no optional slash/non-ASCII escapes); paths must already be NFC-normalized. Hash the concatenation of those line bytes incrementally in manifest order. Pagination is not part of the hash. Both sides recompute and compare before any acceptance. Enforce total canonical bytes and page count independently.

Require Unicode scalar strings (no unpaired surrogates). Reject absolute paths, drive/UNC prefixes, empty/dot/dot-dot components, NUL/control/bidi override characters, backslashes, embedded separator tricks and platform-reserved names. Reject destination-specific hazards such as Windows alternate-data-stream colons and trailing-dot/space aliases. Preserve legitimate RTL letters and display each filename with bidirectional isolation. Check normalized duplicates, file/directory collisions and the destination's case/normalization/reserved-name rules; never percent-decode a validated path into a different one. Do not silently overwrite or use unsanitized display names as filesystem paths. A sink may create a new uniquely named transfer root to avoid existing content; if exact relative structure cannot be preserved, decline rather than flatten.

Sources with unknown size, expired grants, changing identity or no stable readable representation are resolved before TRANSFER_MANIFEST with a bounded-on-disk, consented staging pass or rejected. Source `mtime` is only a hint; retain a provider/file identity when possible and abort SOURCE_CHANGED on observed inconsistency. The transmitted stream's SHA-256 is authoritative for the bytes actually read.

After all pages validate, sender starts a **60-second consent deadline**; receiver starts its corresponding timer on receipt of the complete valid manifest. Metadata assembly itself has a bounded 30-second deadline so a partial manifest cannot occupy resources forever. Receiver displays peer, paths/count/size, destination and capability limitations. No file handle is created for content writes and no source CHUNK is sent before ACCEPT. Destination picker prompts may precede ACCEPT; if they outlast the deadline, decline/expire and require a fresh offer.

ACCEPT payload is `{manifestHash,chunkPayloadBytes,controlPayloadBytes,receiveWindowBytes,sink:{streamToDisk,commitReceipt,preserveDirectories,resume,durableCheckpoint}}`. Values must be consistent with HELLO and the actual selected destination; required booleans cannot be faked. V1 accepts the entire manifest, not a hidden subset. DECLINE payload is `{reason}` where reason is `user | timeout | unsupported | busy | invalid-manifest`. A pending offer expiring does not leave an accepted destination or later transmit automatically.

## 6. Happy path and state machine

```mermaid
sequenceDiagram
    participant S as Sender source/engine
    participant R as Receiver engine
    participant D as Destination sink
    Note over S,R: Direct encrypted channels open; HELLO agrees capabilities
    S->>R: TRANSFER_MANIFEST pages (private direct metadata)
    R-->>S: ACCEPT or DECLINE (within 60 s)
    loop Each accepted file
        S->>R: FILE_START (attempt, manifest identity)
        R->>D: Prepare temporary file / reopen safe checkpoint
        R-->>S: FILE_READY (offset, receiveWindowBytes)
        loop Bounded credit + SCTP backpressure
            S->>R: CHUNK (offset, sequence, bytes)
            R->>D: Serialized write + incremental hash
            R-->>S: FLOW_ACK (writtenOffset, fresh credit)
            opt Adapter supports recoverable durable checkpoint
                R->>D: Flush/checkpoint + persist journal
                R-->>S: CHECKPOINT (durable offset)
            end
        end
        S->>R: FILE_END (size, SHA-256 of full file)
        R->>D: Drain writes, verify hash, close, commit/publish
        D-->>R: Successful destination commit receipt
        R-->>S: FILE_VERIFIED_ACK (size, SHA-256, attempt)
    end
    S->>R: TRANSFER_COMPLETE (manifestHash, counts)
    R-->>S: TRANSFER_COMPLETE_ACK (committed summary)
```

Transfer states: `connected → awaiting-manifest → awaiting-consent → accepted → transferring → completing → complete`. Alternatives are `declined`, `cancelled`, `interrupted` (potentially resumable), `partial-failure` and `failed`. File states: `pending → preparing → ready → streaming → draining → verifying → committing → committed`. `retrying` starts a fresh attempt at zero; `interrupted` can reopen a validated checkpoint. No timer or UI progress shortcut can transition directly from streaming to committed.

Control payloads not defined elsewhere:

| Message | Required payload | Semantics |
| --- | --- | --- |
| FILE_START | `{attempt,manifestHash}` | attempt is 0 initially, then increases for each new attempt/reconnect; header offset is 0 or an agreed resume offset |
| FILE_READY | `{attempt,receiveWindowBytes}` | Confirms prepared writable sink and exact starting offset; sender resets CHUNK sequence to 0 |
| FILE_END | `{attempt,size,sha256}` | Full size decimal string, hash 64 lowercase hex; header offset equals size |
| FLOW_ACK | `{attempt,receiveWindowBytes}` | Header offset is written contiguous offset; window is a fixed negotiated outstanding-byte limit, not an additive grant |
| CHECKPOINT | `{attempt}` | Header offset is durable recoverable offset after sink + journal checkpoint; never implies complete-file success |
| FILE_VERIFIED_ACK | `{attempt,size,sha256}` | Header offset=size; exact FILE_END identity; receiver has verified and committed |
| RETRY_FILE | `{attempt,nextAttempt,reason}` | reason=`hash-mismatch`; prior temp removed, both offsets reset to 0; nextAttempt=attempt+1 |
| TRANSFER_COMPLETE | `{manifestHash,fileCount,totalBytes}` | Sender requests final outcome after every file FILE_VERIFIED_ACK; totalBytes is decimal string |
| TRANSFER_COMPLETE_ACK | `{manifestHash,fileCount,totalBytes}` | Receiver confirms every expected file and directory completed; values match request/manifest |
| CANCEL | `{reason}` | reason=`user | timeout | shutdown`; whole-transfer request |
| CANCEL_ACK | `{cleanup}` | cleanup=`complete | pending`; pending cleanup is visible locally and never success |
| FAIL | `{code,message,recoverable}` | Bounded message ≤256 UTF-8 bytes, stable code, boolean; never content/stack/secrets |

All listed keys are required; no unspecified extension keys in v1. Header fields duplicate no payload byte counts except FILE_END/FILE_VERIFIED_ACK where equality is validated. `attempt` and nextAttempt are bounded nonnegative uint32 values, never wrap. FAIL's recoverable flag is advisory: the receiving engine verifies it has actual resume capability.

FILE_START carries no content and cannot mutate manifest paths/lengths. Empty files follow FILE_START/FILE_READY/FILE_END with SHA-256 of the empty byte sequence; commit before ACK still applies. Directories are prepared after acceptance, and all requested directory creations must succeed before TRANSFER_COMPLETE_ACK. A directory-only manifest uses the completion exchange with no file loop.

Sender calls source close on completion/error. Receiver's final path is not auto-opened, indexed as successful by Lantern, or offered as a successful share until commit. Intermediate temporary files may be visible on providers without atomic publication; disclose this and keep them marked pending. A storage provider's successful close/commit is the guarantee available to Lantern, not universal power-loss-proof physical durability.

## 7. Bounded pipeline, flow control and serialized writes

Initial caps per transfer are: one file, one sequential hash state per side, two source-read/bridge operations at most, receiver byte window W=1 MiB (negotiable 64 KiB–2 MiB but at least P), and at most W plus one frame of queued receive memory. Add fixed metadata limits and known encoding/copy overhead when stating a measured memory budget. No native callback/Promise/event list can bypass these caps.

### 7.1 Sender

Adapt before each source read. Start the actual target at min(64 KiB, P). Grow through 64/128/256 KiB preferences, capped by P, only after sustained successful drain (initial policy: eight consecutive sends draining below L with advancing receiver FLOW_ACK and no credit stall). Reduce toward the next lower target immediately on sustained queue growth, slow drain or receiver-window pressure, down to a 16 KiB target when P permits. The congestion target floor is min(16 KiB, P); an interop/window-limited read may be smaller, but every nonfinal CHUNK remains at least 1 KiB. Compute actual bytes as the minimum of that target, P, remaining file bytes, available receiver credit and legal SCTP/full-frame budget after the 48-byte header. If current credit/buffer space cannot fit a 1 KiB nonfinal chunk, wait rather than emitting tiny chunks. A final tail may be smaller. Adaptation occurs before reading, never grows queues, and does not reset sequence, absolute offsets or incremental SHA-256 state.

- Keep at most two chunk-sized source buffers ready. Transfer ownership to a worker where supported; do not clone into application state. Hash each source byte exactly once in stream order for a full attempt. For resumed files rehash the prefix from the source in bounded buffers before continuing, unless a vetted serialized hash-state strategy is explicitly supported.
- Set data-channel low watermark **L=256 KiB** and high watermark **H=1 MiB**. Before reading/enqueuing the next frame, require `bufferedAmount + frameBytes <= H` and `nextEndOffset - peerWrittenOffset <= W`. Pause source reads and bridge requests when either fails. There is no “read ahead while waiting for the network.”
- Set `bufferedAmountLowThreshold=L`; when blocked, install a single low-watermark listener, recheck current state to avoid a lost event, and also listen for channel close/error, abort and a finite deadline. FLOW_ACK advances peerWrittenOffset monotonically for this attempt only and wakes the credit waiter. A write ACK is not reusable credit for another file.
- On a transient send queue capacity error, stop producing immediately and use the same bounded drain/deadline path. Invalid size/configuration errors fail the attempt; never spin or append to a retry array.
- Bound control channel queued bytes separately (32 KiB high / 8 KiB low); control payloads fit C. Coalesce progress/FLOW_ACK notifications, retain only the latest unsent monotone value, and reserve cancellation/failure handling. If control cannot drain before deadline, interrupt and clean up instead of growing a queue.

### 7.2 Receiver

Maintain distinct `acceptedOffset` (validated queued bytes), `writtenOffset` (serialized sink write finished) and `durableOffset` (recoverable sink+journal checkpoint). Invariant: `0 <= durableOffset <= writtenOffset <= acceptedOffset <= size`. Validate each CHUNK against acceptedOffset/nextSequence before copying or queuing. If incoming bytes would exceed W relative to writtenOffset or the queue cap, fail FLOW_CONTROL; do not trust an uncooperative sender.

Use exactly one serialized asynchronous writer per current file; there is never concurrent `sink.write` on the same handle. The onmessage handler validates, adds one bounded frame to the queue and returns. The writer awaits the actual write, updates incremental hash in identical byte order, releases the buffer, advances writtenOffset and emits/coalesces FLOW_ACK. Promise chaining alone is not a bound: track queued bytes and operation count explicitly.

Emit FLOW_ACK at least every 256 KiB written or 250 ms while progress occurs, and when a window drains, subject to control queue caps. This frees credit for slow storage even when no durable checkpoint is supported. Never label FLOW_ACK as persisted or use it as a process-restart resume offset.

FILE_END is a barrier request, not proof all CHUNKs are already delivered. Validate its declared size/hash/attempt, await exactly that many contiguous accepted bytes, drain the writer, verify then commit. Any extra CHUNK, missing bytes past deadline, short write, duplicate end, or malformed barrier fails; do not resolve early because the sender's bufferedAmount is zero.

### 7.3 Bridge and cleanup discipline

Native source/sink IO uses bounded maxBytes. JSON/base64 bridges account for expansion and extra string copies and await each bounded write acknowledgment; do not call a whole-file Capacitor filesystem API. Native-owned background WebRTC sends directly to native sinks/hashes with UI progress events only. JS and native cannot both consume the same transfer stream.

Every terminal path removes low-watermark/abort/close listeners, cancels timers and queued reads, stops production, quiesces the writer, disposes hash states, closes handles, deletes or explicitly retains allowed temporary files, releases URI references and wake/Wi-Fi locks, and clears bounded queues. Cleanup is idempotent. Late callbacks carry a generation/attempt guard and cannot write to a reopened file. Do not remove a temporary file while an old writer can still append to it.

## 8. Hashing, commit, mismatch and retries

Sender computes incremental SHA-256 over the entire file as bytes are streamed. Receiver independently computes SHA-256 over successfully serialized bytes. Use a vetted incremental JS/WASM worker implementation or native MessageDigest; Web Crypto subtle.digest on an entire file is forbidden. A provider requiring final read-back is checked via a second bounded streaming pass. Hash memory does not grow with size.

At FILE_END receiver requires exact written size and hash equality, then:

1. Drain all queued writes and reject write/short-write/disk-full errors.
2. Complete required read-back verification if the adapter requires it.
3. Flush/sync where actually supported, close the stream/descriptor, and perform destination commit/publication (rename, MediaStore pending release or provider-supported finalization). Await every operation. SAF/native/stream adapters must state what “commit” can actually guarantee.
4. Persist the committed file outcome in the bounded local journal if that sink supports restart reconciliation. If this step fails, report interruption/commit uncertainty and reconcile rather than fabricating an ACK.
5. Emit FILE_VERIFIED_ACK with exact file identity, attempt, full size and hash; only then may sender mark that file successful.

On a SHA-256 mismatch, stop/quiesce the attempt, close and **delete its temporary/unpublished file**, clear any durable checkpoint/hash state and request RETRY_FILE from offset zero. Permit **at most two automatic hash-mismatch retries per file** (three full transmissions: attempts 0, 1 and 2 if there were no separate resume attempts). Keep a separate mismatch-retry counter so reconnect attempts cannot reset that budget. Reopen/revalidate the source, hash again and create a fresh destination temporary object. Both sides gate the new FILE_START/FILE_READY before new CHUNKs.

If deletion fails or the sink cannot remove the bad temporary object, fail CLEANUP_FAILED visibly; do not silently leave corrupt output and claim retry/success. If the source cannot be reread, fail SOURCE_UNAVAILABLE. After two mismatch retries, fail HASH_MISMATCH and leave no bad completed file. Retrying a file does not retransmit previously committed files unless a user starts a new transfer.

A commit failure has different semantics from a hash mismatch: final data might already be visible. Inspect adapter/journal state, report COMMIT_UNCERTAIN where appropriate, and never overwrite/delete a previously committed user file blindly. V1 chooses new conflict-free transfer roots and avoids overwriting existing files.

## 9. Checkpoints, interruption and resume

CHECKPOINT is stronger than FLOW_ACK but weaker than FILE_VERIFIED_ACK. Only advertise durableCheckpoint when the adapter can recover a contiguous prefix after the process restart scenario it claims to support. A native regular-file sink may flush/force the relevant descriptor and atomically record offset/identity; browser FileSystemWritableFileStream and some SAF providers may expose no such recoverable intermediate durability. Report false and resume from zero if needed. “Write Promise resolved” is not evidence of a durable prefix.

Checkpoint policy, when supported: after at least 1 MiB of new written bytes or two seconds of active progress, serialize sink flush/checkpoint and then persist a journal record, then send CHECKPOINT. Do not hold one new frame per elapsed timer; coalesce checkpoint requests. Persist the complete bounded canonical manifest and destination-handle mapping once per transfer, then record transfer UUID, manifest hash, file index, attempt, temporary-object identity, known size, durableOffset, mismatch-retry budget and committed outcomes. Without the retained manifest and valid destination mapping, reject resume and request a new offer; a manifest hash alone is insufficient to authorize restored paths or writes. Persisted hash state is optional and must be vetted/versioned; default to rehashing prefixes on resume. Never serialize partial hash state as an unauthenticated success checksum.

The journal offset may never exceed actually recoverable bytes. After a crash, extra uncheckpointed bytes are truncated/discarded to the last validated durableOffset. If truncation, seek, permission or trustworthy recovery is unavailable, delete that incomplete temp and restart that file at zero. Browser origin-private staging alone is not proof that final user-selected disk commit occurred; do not acknowledge a file merely because a staging copy exists.

A lost channel, ICE failure, tab suspension, Activity/process death, network switch, service timeout or grant loss moves the active file to interrupted/failed, never complete. A 30-second active no-progress deadline bounds blocked IO/channel waits (configurable for a declared slow-provider profile). Preparation defaults to 30 seconds and verification/commit to 120 seconds; after timeout, cancel/quiesce carefully and preserve only validated checkpoints. A background-suspended browser may not run any timer on time; deadlines are best-effort execution policies, not OS guarantees.

Resume procedure:

1. Stop old production and settle/abort the old writer. Reconnect via authorized discovery/pairing as necessary and establish new validated direct channels/HELLO. A signaling reconnect gets a new device UUID and does not authenticate the old anonymous peer.
2. With renewed receiver consent, sender sends RESUME_QUERY payload `{manifestHash}` using the original transfer UUID. It is a lookup hint, not a bearer authorization token. Receiver must match local journal and destination permission; for a changed peer identity display a new prompt. No manifest is sent to signaling.
3. Receiver returns RESUME_STATE payload `{manifestHash,files}` with bounded records `{fileIndex,status,offset,size,sha256}`, where status is `partial | committed`, decimal offsets/sizes are explicit, partial sha256 is null and committed sha256 is the full lowercase hash. The bounded file list must fit C; if it does not, this v1 resume exchange is unsupported and request a fresh transfer rather than an oversized response. No raw path/URI goes in this response.
4. Receiver restats/verifies temp identity and extent, truncates to durableOffset, and rehashes that prefix in bounded buffers. Sender reopens its stable source and rehashes the same prefix before producing new data. If a source is nonseekable, a bounded sequential prefix reread is allowed only when actually reproducible; otherwise restart from zero or fail. Rehashing can take time and must remain cancellable.
5. FILE_START/FILE_READY agree the absolute resume offset and new attempt number. The resume offset need not align to a newly negotiated payload ceiling or adaptive chunk size; CHUNK sequence restarts at zero and offsets advance from that exact byte. Hash state represents the entire prefix plus suffix. Final FILE_END always states full-file size/hash.
6. Committed records are acknowledged/reconciled using their exact manifest identity and stored commit receipt, and where needed bounded destination revalidation. Never trust the sender's UI or a lost ACK as evidence a destination committed. If identity cannot be established, report COMMIT_UNCERTAIN and require a new user action.

Resume attempts have an independent bounded policy (initial default two automatic reconnect attempts, then manual retry). Hash-mismatch retry count persists across them. Temporary journal records expire after 24 hours or an explicit cancel; initial journal count cap is 32 transfers with a configured disk quota and free-space floor. Expiry cleanup must be safe and visible if grants no longer permit deletion. Committed history is separate from resumable temporary state. No peer may discover retained transfers by enumerating UUIDs without user consent.

## 10. Cancellation, failures and partial results

CANCEL can occur during consent, IO, checkpoint, verification or commit. Stop new reads/sends immediately, abort waiters, and tell the peer when control is usable. Receiver quiesces the writer, closes handles and deletes uncommitted temporary entries before CANCEL_ACK cleanup=complete. If cleanup cannot finish (revoked permission/provider offline), cleanup=pending and a local cleanup record remains. Already committed files are retained and reported as a partial outcome; cancellation does not silently delete completed user content. A commit racing cancellation is reconciled explicitly. Once committed, a file cannot be relabeled uncommitted just to simplify state.

If the channel is gone, record local cancellation and cleanup without waiting for a peer acknowledgment. A missing CANCEL_ACK is not success; neither is a missing TRANSFER_COMPLETE_ACK. After all per-file FILE_VERIFIED_ACK messages but lost final ACK, show “files saved; final peer confirmation pending” until reconciliation. TRANSFER_COMPLETE and its ACK may be repeated only in a retained terminal reconciliation state with identical manifest/counts; never re-create or rewrite files.

Stable failure codes and required behavior:

| Code | Required behavior |
| --- | --- |
| UNSUPPORTED_VERSION / UNSUPPORTED_TRANSPORT / UNSUPPORTED_SINK | Explain capability/context limit; no silent whole-file Blob, zip or relay fallback |
| INVALID_FRAME / INVALID_MANIFEST / UNEXPECTED_STATE / FLOW_CONTROL | Stop unsafe transfer, bounded FAIL if possible, close affected channels and release queues |
| DECLINED / OFFER_TIMEOUT / BUSY | No file bytes sent and no accepted destination content written |
| SOURCE_UNAVAILABLE / SOURCE_CHANGED | Stop reading; ask for reselection or a new stable source; no fake EOF |
| PERMISSION_EXPIRED | Stop ContentResolver operations, preserve only valid checkpoint, ask for renewed selection/grant; do not loop on SecurityException |
| DISK_FULL / WRITE_FAILED / PROVIDER_UNAVAILABLE | Stop production, fail active file, close/quiesce and clean up/retain safe checkpoint under policy; communicate exact partial outcome |
| HASH_MISMATCH | Delete bad temp, maximum two automatic retries; fail after budget |
| COMMIT_FAILED / COMMIT_UNCERTAIN / CLEANUP_FAILED | Never FILE_VERIFIED_ACK; reconcile visibility/receipt before destructive action; make leftovers visible to user |
| LINK_INTERRUPTED / IO_TIMEOUT / SERVICE_TIMEOUT | No universal background guarantee; retain safe checkpoint only, retry within bounded policy |
| CANCELLED | Idempotent local/remote cancellation and resource cleanup, preserve committed files |

FAIL ends the active transfer except the explicit hash-mismatch RETRY_FILE exchange and a user-authorized resume. No silent per-file skip in v1. If file N fails after earlier files committed, summarize those committed files and the failed/pending remainder; do not emit TRANSFER_COMPLETE_ACK for the full manifest. Localized UI messages map from stable codes; avoid reflecting arbitrary remote messages as trusted HTML.

## 11. Sink-specific commit and capability contract

| Sink | Correct success boundary | Resume / tree / limitations |
| --- | --- | --- |
| Browser File System Access | Full hash verified, writable stream close resolves and final destination commit is confirmed by adapter; optional bounded read-back | User activation and HTTPS required; support feature-detected. No general intermediate fsync or universal power-loss durability. Directory handles only where supported and granted. |
| Browser service-worker download stream | Only if tested streaming download path provides an observable destination completion/commit receipt after verification; not merely stream EOF/Response close | Requires installed/active same-origin SW, controlled live page, supported transferable-stream or equivalent bounded backpressure path, user gesture and tested browser behavior. SW can be stopped; download managers may not expose disk completion/deletion. Without receipt strict receiving is unsupported. Arbitrary folders and resume not assumed. |
| Android MediaStore | Verified bounded writes, successful descriptor close and publish of pending owned entry; all required adapter finalization succeeds | Collection/RELATIVE_PATH constraints apply; not a generic arbitrary nested tree/empty-directory API. Never publish a mismatched pending entry. |
| Android SAF | Verified bytes, close and provider-supported commit/final rename/copy receipt; exact provider semantics disclosed | Tree child-create/write required for folders; seek, fsync, rename, atomicity, deletion and persisted grants vary. Expired grants stop safely. Exact tree transfer requires capable SAF tree, not assumed MediaStore support. |
| Android private staging | Useful for bounded-on-disk stable sources and checkpointed temp data; not final external-destination success by itself | Extra disk quota/free space needed; final copy/publication must stream, verify and commit before FILE_VERIFIED_ACK. |

If the browser lacks a valid streaming disk sink, explain that receiving is unsupported and ask the user to use Android or a capable browser. A service-worker download adapter may be available only on a validated subset; registering one is not a compatibility solution in itself. A final-only whole-file Blob fallback is prohibited at every size.

## 12. Required validation before implementation claims

These are future gates, not tests run in Phase 1:

- Golden binary vectors cover every type, byte offset, endianness, UUID order, boundary uint32/uint64, empty files and 48-byte minimum. Parser fuzzing covers truncation, inconsistent length, flag/reserved violations, unknown type, malformed JSON, unsafe numbers and illegal state/channel transitions.
- Capability matrix tests actual SCTP maxMessageSize minus 48, negotiated maximum preferences up to 256 KiB, 64 KiB-or-lower start (64 KiB full-frame fallback when SCTP is unavailable), sustained-drain growth, reduction to a 16 KiB congestion target, window-limited tails and the 1 KiB nonfinal floor. Cover the 65,536-byte full-frame edge, Firefox/other smaller-message paths, credit/watermark limits, uninterrupted offset/sequence/hash state and the 1-TiB sequence budget. One message always equals one frame and never exceeds min(SCTP maxMessageSize, 256 KiB) when the limit is known.
- Browser/Android and browser-pair integration tests validate host-only candidate/SDP filtering, mDNS failures, HTTPS, no STUN/TURN, unreachable/AP-isolated networks and no signaling manifest/content leakage. Phase 2 can test relay/privacy independently of this future engine.
- Large files well above available RAM demonstrate a flat configured memory envelope on slow network, slow disk, JS/native bridge pressure and stalled peer. Instrument queue bytes, outstanding operations, source buffers, SCTP bufferedAmount and native allocations; do not infer boundedness from chunk API names.
- Fault injection at every write/flush/hash/close/publish/journal/ACK boundary proves no early success, correct disk-full handling, exact duplicate rejection, two-mismatch-retry cap, lost final ACK reconciliation, cleanup on cancellation and honest COMMIT_UNCERTAIN results.
- Checkpoint restart tests interrupt before/after sink flush and journal persistence, truncate extra suffixes, rehash prefixes, revoke ContentResolver grants, change sources, remove storage and restart with a new anonymous device identity. Unsupported adapters must restart at zero or decline, never invent durability.
- Standard send and Android ACTION_SEND/ACTION_SEND_MULTIPLE cold/warm journeys converge on identical direct consent/verification rules. Recursive folder selection/drop, empty directories and platform naming collisions are tested without flattening.
- Android Phase 5 validates native WebRTC with WebView suspended, service/notification lifecycle, wake/Wi-Fi lock release, current Android 13/14/15+ permissions/target constraints, six-hour dataSync budget where applicable, and current Play requirements. Browser suspension is tested and documented as interruption risk.

Official grounding: WebRTC data channels and SCTP behavior are specified at https://www.w3.org/TR/webrtc/ and https://www.rfc-editor.org/rfc/rfc8841.html ; browser close/commit and secure-context requirements at https://developer.chrome.com/docs/capabilities/web-apis/file-system-access ; Android provider/permission/lifecycle references are linked in [architecture.md](architecture.md#12-official-references-and-revalidation). Real-device results and chosen dependency versions belong to later implementation evidence, not this blueprint.
