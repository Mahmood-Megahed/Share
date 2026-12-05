# LanShare on Cloudflare Workers

This workspace serves the built React app and the version 1 signaling protocol from one HTTPS origin. It uses Workers Static Assets and one SQLite-backed Durable Object named `lantern-hub`, compatible with the Workers Free plan. No paid Workers plan or external database is required.

## Deploy from PowerShell

Install the repository dependencies with `npm ci` first. Then, from the repository root:

```powershell
npm run build
npm exec --workspace @lantern/worker -- wrangler login
npm run deploy --workspace @lantern/worker
```

Wrangler prints the deployed HTTPS address. Open that address for the web app; the existing web client connects to `wss://<deployed-host>/ws` automatically. Set the Android client's cloud server to that WebSocket URL, or supply it as `VITE_DEFAULT_CLOUD_WS_URL` when building Android. The generated pairing QR payload uses the owner's actual WebSocket endpoint. These commands publish only when you run the final deploy command; a Wrangler dry-run does not deploy.

The Worker name defaults to `lantern`. Change `name` in `wrangler.jsonc` if that name is already used in your Cloudflare account. Authenticate with an account on the Workers Free plan; the configuration requires no credit-card-backed paid resources. Keep the SQLite migration's `new_sqlite_classes` declaration; legacy `new_classes` migrations are incompatible with this Free-plan deployment.

## Local development and build checks

Run `npm run build` before starting local development so `apps/client/dist` exists. `npm run dev --workspace @lantern/worker` builds the shared protocol and starts Wrangler's local Worker with static assets and SQLite emulation. Open the URL Wrangler prints, using the same hostname for the web page and WebSocket endpoint.

Build-only verification from the repository root:

```powershell
npm run build
npm run typecheck --workspace @lantern/worker
npm exec --workspace @lantern/worker -- wrangler deploy --dry-run
```

The root workspace glob already includes this package. The existing root production build stays unchanged. The root workspace typecheck also includes the Worker.

## Routing and origins

Workers Static Assets serves `../client/dist` with SPA fallback. `run_worker_first` reserves `/ws`, `/healthz`, and `/readyz` for Worker handling, including browser navigation requests. Health endpoints support GET and HEAD and return `{"status":"ok","version":1}`; readiness reaches the Durable Object and initializes its SQLite state. `/ws` requires a GET WebSocket upgrade and an allowed Origin.

Without `ALLOWED_ORIGINS`, WebSockets allow only the request's own HTTP(S) origin, `http://localhost`, and `https://localhost`. The localhost origins support Capacitor Android. Missing, null, malformed, and wildcard origins are rejected. To host the client elsewhere, add an exact comma-separated allowlist under `vars` in `wrangler.jsonc`, for example:

```jsonc
"vars": {
  "ALLOWED_ORIGINS": "https://lanshare.example.com,https://localhost,http://localhost"
}
```

An explicit allowlist replaces the defaults, so include the deployed web origin and any required Capacitor origins. Do not put secrets or pairing tokens in this variable.

## Signaling and hibernation

The Worker imports the existing `@lantern/protocol` schemas and reuses the Node service's SDP/ICE validators. Registration, presence, renaming, network/trusted visibility, shared discovery keys, trusted token matching, consent pairing, heartbeats, session roles, and host-only signaling keep their existing message formats. No SDK protocol changes are required. File bytes still travel directly over WebRTC.

Network visibility groups normalized, SHA-256-hashed `CF-Connecting-IP` values. Raw addresses are not persisted, and forwarded headers are ignored. Everyone on Wi-Fi is the default; Trusted Devices Only removes network discovery while retaining reciprocal trusted links. Public-IP grouping is a discovery heuristic: carrier-grade NAT can group unrelated clients, and IPv6 clients or VPNs can have different egress addresses. Pairing and trusted visibility cover those cases; sharing an egress IP does not prove LAN membership.

Pairing codes have four cryptographically random digits, expire after 60 seconds, and are single-use. QR tokens contain 256 random bits. Owners must approve a pending request within 15 seconds. The service preserves message, connection, per-IP, room, trust-link, session, and pairing limits and token-bucket admission controls.

The object uses `acceptWebSocket` and the hibernation event handlers. Socket attachments keep small heartbeat/rate metadata; SQLite stores peer visibility, trust hashes, tickets, pending confirmations, session roles, and address rate limits. On wake, it reconstructs the shared state and reuses the attached sockets. Unchanged SQLite records are not rewritten for each heartbeat. Deadline alarms expire registrations, presence, pairing, and sessions without JavaScript timers that keep the object awake.

Hibernation removes idle object-duration charges; active messages, alarm events, CPU, storage, and requests still count toward Cloudflare Free-plan quotas. The shared mobile-safe heartbeat runs every 15 seconds with a 45-second presence lease. The Worker never advertises a LAN binary relay and continues to reject binary frames. Alarm delivery is best effort, so presence expiry can be delayed by platform scheduling. Hibernation also requires wake-up initialization; this deployment does not promise literally zero latency or unlimited free traffic.

Cloudflare references: [Static Assets routing](https://developers.cloudflare.com/workers/static-assets/routing/advanced/), [WebSocket hibernation](https://developers.cloudflare.com/durable-objects/best-practices/websockets/), and [Durable Object migrations](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/).
