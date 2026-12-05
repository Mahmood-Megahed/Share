# LanShare — direct LAN sharing

LanShare is a staged implementation of a web and Capacitor Android file-sharing platform. **This delivery implements Phase 1 (architecture and binary transfer specification) and Phase 2 (signaling server and shared signaling schemas).** It does not yet transfer files, render a client UI, generate a QR image, or build an Android APK. Those belong to Phases 3–5; their contracts and acceptance gates are specified rather than represented by empty application stubs.

## Documents

- [Architecture, user flows, platform constraints and phase gates](docs/architecture.md)
- [Binary transfer protocol, hashing, backpressure and commit semantics](docs/transfer-protocol.md)
- [Implemented signaling API and connection lifecycle](docs/signaling-api.md)
- [Production operations and later web/Android build procedure](docs/operations.md)

## Run locally

Requires Node.js 24.x and npm 11+. From the repository root in Git Bash, macOS or Linux:

```bash
npm ci --ignore-scripts
cp .env.example .env
npm run check
npm run dev
```

`npm run dev` builds the shared schemas, then watches the signaling server on `127.0.0.1:8787`. `GET /healthz` and `GET /readyz` return `{"status":"ok","version":1}`. The WebSocket endpoint is `ws://localhost:8787/ws`. Browser WebSockets must carry an origin listed in `ALLOWED_ORIGINS`; defaults include the future Vite client origin and Capacitor's HTTPS localhost origin. There is no client development server in this phase.

```bash
curl --fail http://127.0.0.1:8787/healthz
npm run build
npm start
```

To accept real LAN connections in development, edit `.env` to set `HOST=0.0.0.0`, use the machine's reachable address in `PUBLIC_WS_URL`, allow the exact client origins, and allow TCP 8787 through the host firewall for your private LAN only. On multiple devices, browser disk APIs require a trusted HTTPS secure context; an HTTP LAN address is not a production web-client deployment.

## What is implemented

- In-memory discovery rooms, incremental presence, editable names, one-second application heartbeats, and 100 ms expiry sweeps with a 1.8-second presence lease. The two-second disappearance goal assumes working event-loop scheduling and network delivery. Suspended browser pages will appear offline.
- Private-address subnet discovery (IPv4 /24 and IPv6 /64 by default), explicit high-entropy discovery-key rooms, and pairing-only public deployments. Public source IPs never create automatic discovery rooms.
- Cryptographically random, collision-checked four-digit single-use pairing codes and 256-bit QR token payloads. Tickets expire in 60 seconds; the code owner must approve a joining device within 15 seconds. No persistent trust is implied.
- Authorized data-channel SDP and host-ICE forwarding with session roles and limits. There is no STUN/TURN configuration, relay, file-upload endpoint, transfer-manifest message, or binary WebSocket forwarding. The RTC adapter also validates host-only embedded and trickled ICE candidates.
- Strict versioned Zod schemas, UTF-8 validation, 16 KiB inbound and outbound message caps, bounded and paced discovery snapshots, origin checks, explicitly trusted proxy chains, rate limits, connection and room caps, disabled WebSocket compression, bounded outbound buffering, and graceful shutdown.
- Unit and real-WebSocket integration tests, strict TypeScript compilation, ESLint, a lockfile, a non-root multi-stage Dockerfile, Compose deployment and an Nginx TLS example.

The server is an anonymous signaling service. Names, device types and OS strings are self-reported. A pairing approval links two connection identities, not two cryptographically verified people. Transfer permission is a separate consent callback on the direct control channel. Endpoint security and TLS termination are part of the trust boundary.

## Commands

| Command | Purpose |
| --- | --- |
| `npm run build` | Compile protocol, client SDK, transfer core, then signaling |
| `npm run typecheck` | `tsc --noEmit` across source and tests in each workspace; build shared dependency first on a clean checkout |
| `npm run lint` | ESLint with zero warnings allowed |
| `npm test` | Run all automated tests |
| `npm run check` | Production build, strict checks, lint, all tests |
| `npm run test:watch` | Interactive test runner |
| `npm run dev` | Signaling watch mode with optional root `.env` |
| `npm start` | Run compiled signaling code |

## Layout

```text
apps/signaling/          Implemented Node.js + TypeScript + ws service
  src/config.ts         Validated environment and safe production defaults
  src/network.ts        Trusted client IP resolution and private subnet rooms
  src/rate-limit.ts     Bounded per-source token buckets
  src/ice.ts            Local host-candidate and data-only SDP validation
  src/hub.ts            Presence, consent pairing and negotiation lifecycle
  src/server.ts         HTTP/WebSocket admission and graceful lifecycle
  src/index.ts          Process entry point and safe structured logs
  test/                 Real socket integration and unit tests
packages/protocol/      Shared strict schemas and direction-specific types
deploy/                 Compose and TLS reverse-proxy examples
docs/                   Architecture, transfer specification and operations
```

`apps/client` now implements the Phase 4A React web client with bilingual RTL/LTR UI, live discovery, consent and direct streaming transfers. See [client setup and LAN testing](apps/client/README.md) for HTTPS development commands. Native Android remains a later phase.

## Network guarantees and limits

File bytes must travel directly between devices over encrypted WebRTC data channels through the transfer engine. Pairing fixes discovery failures; it cannot bypass router AP/client isolation or a firewall. A WebSocket server can discover only clients connected to it, not arbitrary phones or laptops on Wi-Fi. A changed DNS resolver does not change network membership. The server cannot prove that two remote clients actually share a LAN; client candidate validation and clear connection-failure UI are mandatory.

This implementation is deliberately single-process. All clients that need to discover or pair must use the same instance. Multiple replicas require a designed shared presence/pair/session layer; adding a load balancer or sticky connections alone does not make replicas share state. After a restart, clients re-register and re-pair. Existing direct transfers must not depend on ongoing signaling availability.

## Phase 3 streaming API

`@lantern/client-sdk` provides `SignalingClient` with same-network discovery by default, bounded trusted-peer tokens, four-digit pairing, and exponential reconnect backoff. Pass the client as `signaling` to `connectTransferPeer` from `@lantern/transfer-core`; supply the authorized peer/session ID and initiator role (or received offer for the answerer). The returned `engine` owns the direct transfer, and `close()` releases its channels and peer connection.

Node callers use `enumerateNodeSources` and `NodeDestination` from `@lantern/transfer-core/node`. Browser callers use `enumerateBrowserFiles`, `BlobSource`, and `BrowserWritableDestination` from `@lantern/transfer-core/browser`. Set `engine.destination` and `engine.onIncoming` in the connection options before accepting a transfer. Browser destination hooks must stream to disk, delete failed temporary output, and confirm publication with a commit receipt; an ordinary download stream without those guarantees is unsupported.

```ts
const tree = await enumerateNodeSources(selectedPaths);
try {
  const result = await peer.engine.sendTree(tree, { signal: abortController.signal });
  // result.receipts contains only files verified and committed by the receiver.
} finally {
  await peer.close();
}
```

Subscribe to `engine.subscribe` for `progress` events on either endpoint, or supply `engine.onProgress`. Snapshots include `bytesTransferred`, `totalBytes` (both bigint), `completedPercent`, `remainingPercent`, `speedBytesPerSec`, `etaSeconds` (null while unavailable), and `currentFileName`. Completion is emitted after the commit and peer-confirmation barriers. Convert bigint fields explicitly when serializing to JSON; keep file paths local to the direct transfer.

Automatic SHA-256 mismatch retries and cleanup operate within the current session. **Cross-process/crash-restart persistent resume is an explicit Phase 3 non-goal.** Existing optional journal interfaces and Node checkpoint primitives are extension points, not a shipped persistent transfer journal. Browser streams restart a failed file from offset zero. Automated RTC tests use simulated peer/channel implementations; real browser-pair, LAN reachability, suspension, and device compatibility validation remain separate runtime gates.
