# Operations and release procedure

## 1. Delivered scope and verification

Phases 1–2 are delivered: architecture, direct-transfer protocol specification, shared signaling schemas, signaling runtime and automated tests. Phases 3–5 (file engine, React UI and Capacitor/Kotlin app) are not implemented. No file-transfer throughput, multi-gigabyte memory profile, browser storage compatibility, Android background reliability or APK signing has been tested in this phase. Those remain release gates in the architecture.

Verified locally with Node.js 24.22.3 and npm 11.19.1: dependency installation, production TypeScript builds, source/test strict checks, ESLint and automated unit/real-WebSocket integration tests. The production dependency audit reported no known vulnerabilities at verification time. Dependency advisories change; repeat the audit in CI. Docker is not installed in this environment, so the Docker image, Compose launch and Nginx configuration have not been executed here.

## 2. Local development and quality gate

Run from the repository root using Node.js 24.x and npm 11+:

```bash
npm ci --ignore-scripts
cp .env.example .env
npm run check
npm run dev
```

In another terminal:

```bash
curl --fail http://127.0.0.1:8787/readyz
```

Expected HTTP 200: `{"status":"ok","version":1}`. `npm run dev` builds shared protocol output then watches signaling sources; schema edits require rerunning the protocol build. For the compiled process use `npm run build` then `npm start`. Both package start/dev scripts read the optional root `.env`.

The lockfile pins the dependency graph. TypeScript 6.0.3 is deliberately used because the pinned TypeScript ESLint release supports TypeScript below 6.1; installing the newest compiler independently would break the supported tooling range. Update dependencies as a tested set. Lifecycle install scripts are not needed for the tested platform packages; `npm ci --ignore-scripts` limits install-time execution.

For private-LAN testing, explicitly set `HOST=0.0.0.0` and `PUBLIC_WS_URL=ws://<reachable-private-IP>:8787/ws`, allow the real client origin and open TCP 8787 only on the private interface/firewall profile. The angle-bracket IP denotes the operator's actual address, not a DNS discovery service. Never expose development settings unchanged to the internet. File System Access requires a trusted secure context; HTTP on a non-loopback LAN address is insufficient for the later browser receiver.

## 3. Production signaling behind TLS

Use one process/replica. All clients that should discover/pair must reach it. State is ephemeral; replicas do not share rooms, tickets or sessions. `SIGTERM` initiates a bounded drain; the supervisor must allow at least eight seconds before SIGKILL. Direct established file transfers in later phases must continue independently of this service.

### Node deployment

On a private backend host, install dependencies/build from the lockfile and run the compiled process under the deployment supervisor:

```bash
npm ci --ignore-scripts
npm run check
NODE_ENV=production HOST=127.0.0.1 PORT=8787 PUBLIC_WS_URL=wss://signal.example.com/ws ALLOWED_ORIGINS=https://app.example.com,https://localhost DISCOVERY_MODE=lan TRUSTED_PROXIES=127.0.0.1/32,::1/128 node --enable-source-maps apps/signaling/dist/index.js
```

`signal.example.com` and `app.example.com` are deployment examples: replace them with the real certificate-bearing signaling and client origins. The direct Node entry point above intentionally does not load a development `.env`. `https://localhost` is the expected Capacitor origin and should remain only if the Android app uses it.

Use [deploy/nginx.conf](../deploy/nginx.conf) in Nginx's HTTP context, replace the example domain and certificate paths, provision the TLS certificate through your normal certificate workflow, then validate and reload:

```bash
nginx -t
nginx -s reload
curl --fail https://signal.example.com/readyz
```

The proxy overwrites `X-Forwarded-For` with the actual remote address. Its private backend address must fall within `TRUSTED_PROXIES`. If the immediate peer is untrusted the application ignores forwarding headers; if trusted it requires a bounded valid forwarded chain. Never trust `0.0.0.0/0`, `::/0`, an entire shared network or headers from arbitrary clients. Keep the backend listener inaccessible to external callers.

Public production startup requires WSS and exact HTTPS origins. Automatic discovery remains enabled by default: private addresses use configured subnet prefixes and identical verified public source IPs share a discovery room. Behind trusted proxies, verify the configured proxy CIDRs and forwarded-address chain. Public-IP grouping may include unrelated devices behind shared NAT and does not prove that peers are on the same Wi-Fi or can establish a direct link. Users can restrict visibility to remembered peers; operators may select `DISCOVERY_MODE=paired` to disable automatic IP rooms while retaining secret-key rooms and approved/remembered pairing.

### Container deployment

The Dockerfile runs the same quality gate in a build stage, prunes development dependencies and runs as the built-in unprivileged `node` user. The Compose example drops capabilities, uses a read-only filesystem, caps CPU/memory/PIDs and publishes only a host-loopback port. A host-side TLS reverse proxy terminates WSS.

```bash
docker build --pull -t lantern-signaling:0.1.0 .
export PUBLIC_WS_URL=wss://signal.example.com/ws
export ALLOWED_ORIGINS=https://app.example.com,https://localhost
```

Determine the **exact source address Nginx uses as seen by the container** before enabling proxy trust. On conventional rootful Docker bridge networking this is usually that network's gateway; Docker Desktop/rootless/network modes may differ. Inspect rather than trust all private ranges. Supply that single address as `/32` for IPv4 or `/128` for IPv6:

```bash
export TRUSTED_PROXIES=172.18.0.1/32
docker compose -p lantern -f deploy/compose.yaml up --build -d
docker network inspect lantern_default
docker compose -p lantern -f deploy/compose.yaml ps
docker compose -p lantern -f deploy/compose.yaml logs --tail=50 signaling
curl --fail http://127.0.0.1:8787/readyz
```

The displayed `172.18.0.1/32` is an example and must match the inspected deployment; correct `TRUSTED_PROXIES` and recreate the service if necessary. Health checks do not exercise WebSocket proxy trust, so also verify registration, separate device identity and pairing through the public WSS endpoint. Pin the verified Node base-image digest in your release environment; `node:24-alpine` follows the maintained Node 24 image tag.

## 4. Configuration reference

| Variable | Default / meaning |
| --- | --- |
| `NODE_ENV` | `development`; `production` enforces WSS and HTTPS origins |
| `HOST`, `PORT` | `127.0.0.1`, `8787`; port 0 is supported for tests |
| `PUBLIC_WS_URL` | `ws://localhost:8787/ws`; absolute advertised endpoint for QR payloads |
| `ALLOWED_ORIGINS` | Exact comma-separated HTTP(S) origins; no wildcard, path, trailing slash or `null` |
| `ALLOW_MISSING_ORIGIN` | `false`; opt in only for native clients that actually omit Origin |
| `TRUSTED_PROXIES` | Empty; comma-separated exact proxy CIDRs |
| `DISCOVERY_MODE` | `lan` in every environment; set `paired` to disable automatic private-prefix/public-address rooms |
| `DISCOVERY_IPV4_PREFIX` | `24`, accepted range 8–32; actual LAN/VLAN may need another value |
| `DISCOVERY_IPV6_PREFIX` | `64`, accepted range 48–128 |
| `MAX_CONNECTIONS` | `1000`, maximum 10000 |
| `MAX_CONNECTIONS_PER_IP` | `32`, maximum 1000; shared public NAT may need deliberate adjustment |
| `MAX_ROOM_SIZE` | `128`, maximum 256 |
| `MAX_LINKS_PER_DEVICE` | `16`, maximum 64 |
| `MAX_SESSIONS_PER_DEVICE` | `8`, maximum 32 |
| `MAX_PENDING_PAIRS` | `512`, maximum 2000 |
| `MAX_OUTBOUND_BYTES` | `65536`, range 16384–1048576 |
| `LOG_LEVEL` | `info`, `error` or `silent` |

Source and bounds are authoritative in `apps/signaling/src/config.ts`. Process logs include lifecycle events only, never names, pairing secrets, SDP, ICE, file metadata or content. Readiness is a process check; it does not prove peer reachability, permission grants or working receiver storage.

## 5. Production web deployment after Phases 3–4

There is no `apps/client` source or Vite output yet, so these are the agreed release steps for the later implementation, not executable claims for this delivery. Phase 4 must supply workspace build scripts and a validated `VITE_SIGNALING_URL` configuration.

1. Build the implemented client with `VITE_SIGNALING_URL=wss://signal.example.com/ws npm run build -w @lantern/client` after that workspace exists. Build-time client variables are public; never place secrets in them.
2. Serve `apps/client/dist/` as static files from `https://app.example.com` with SPA navigation fallback. Cache hashed assets immutably; revalidate HTML and the service worker. No upload/download endpoint belongs on the signaling host.
3. Configure a restrictive CSP permitting only the app's assets, required workers and the intended WSS endpoint; avoid a policy that breaks blob/worker/WASM hashing if the selected audited implementation needs them. Grant local-network permissions according to actual browser support.
4. Add the exact client origin to signaling `ALLOWED_ORIGINS`. Validate WebSocket upgrade, discovery, pairing and both exact send flows. Render QR locally from the URI; never use an external QR service.
5. Run the Phase 3/4 matrix: Chromium/Firefox/Safari capabilities, secure-context picker user activation, disk full/denied permission, folders, source changes, backpressure, cancellation, digest mismatch, reconnection and multi-gigabyte bounded memory. A browser lacking an observable disk commit cannot claim strict verified receiving merely because its download stream ended.

## 6. Android build and signing after Phase 5

**No Android project, Gradle wrapper, Capacitor configuration or APK exists in this delivery.** The following exact command sequence is the release recipe to apply once Phase 5 creates the specified client workspace and native project. Versions of Capacitor, Android Gradle Plugin, Kotlin, JDK, compile/target SDK and Build Tools must be pinned and validated together during that phase; this document does not invent tested versions.

With the implemented workspace and required Android SDK/JDK installed:

```bash
npm ci --ignore-scripts
npm run check
npm run build -w @lantern/client
npm exec -w @lantern/client -- cap sync android
cd apps/client/android
./gradlew --no-daemon lintRelease testReleaseUnitTest assembleRelease
```

In Git Bash use `./gradlew`; in a Windows command prompt use `gradlew.bat`. The expected unsigned input is `apps/client/android/app/build/outputs/apk/release/app-release-unsigned.apk` when no Gradle release signingConfig is installed. If Gradle already signed the artifact through a secure signingConfig, verify that artifact instead of signing it again. Never commit keystores or passwords.

Create the long-lived signing key once outside the repository; `keytool` prompts for passwords. Back it up securely and use your release-secret system for unattended builds:

```bash
keytool -genkeypair -v -keystore /secure/lantern-release.jks -alias lantern -keyalg RSA -keysize 4096 -validity 10000
```

From the repository root, put the **pinned installed** Android Build Tools directory on PATH (it must contain `zipalign` and `apksigner`), then align, sign and verify. `apksigner` prompts for the key password; do not put it in shell history:

```bash
zipalign -P 16 -f -v 4 apps/client/android/app/build/outputs/apk/release/app-release-unsigned.apk /secure/lantern-aligned.apk
apksigner sign --ks /secure/lantern-release.jks --ks-key-alias lantern --out /secure/lantern-release.apk /secure/lantern-aligned.apk
apksigner verify --verbose --print-certs /secure/lantern-release.apk
adb install -r /secure/lantern-release.apk
```

`/secure` denotes an operator-created private directory outside the repository. The 16 KiB alignment option requires compatible current Build Tools; native `.so` libraries must themselves satisfy platform page-size requirements. Inspect the actual build variants/output paths instead of silently signing a debug or stale APK.

Before Android release, verify cold/warm `ACTION_SEND` and `ACTION_SEND_MULTIPLE` with `*/*`, ClipData and transient grants, direct-to-target routing with one target tap, SAF folders, duplicate naming, native read/write/hash bounds, cancel/retry cleanup, screen-off/native-owned transfers, foreground-service restrictions/timeouts, notification actions and required permissions on the declared Android 13/14/15+ matrix. A foreground service plus locks alone cannot guarantee an executing WebView engine.

## 7. Operational failure handling

- Two-second disappearance is a best-effort presence objective; browsers suspended by the OS legitimately expire. Future native background mode must own native heartbeats and the direct transfer.
- Pairing codes solve missing discovery only. AP isolation, firewall or denied local-network permission still blocks a direct route; explain the remedy and do not relay file bytes externally.
- A schema/origin/proxy rejection is not repaired by disabling validation. Fix the actual origin, endpoint, forwarding chain or compatible data-channel SDP.
- On overload, slow-consumer eviction or process restart, clients reconnect with jitter, register afresh and re-pair when necessary. Do not reuse old connection/session IDs or silently retry a file without the transfer engine's checkpoint/consent rules.
- SIGTERM closes signaling only. Later direct engines must retain their own transfer state and never equate signaling `device.left` or `session.closed` with file failure.
