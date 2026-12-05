# LanShare web client — Phase 4A

React + TypeScript + Vite + Tailwind CSS + Framer Motion. The client uses the Phase 3 SignalingClient, connectTransferPeer, bounded BlobSource enumeration, and BrowserWritableDestination directly. QR pairing, trusted-device management and persistent transfer-history UI are reserved for Phase 4B.

## Start on one computer, connect from two devices

Use Node 24 and npm 11. Install and build once from the workspace root:

```sh
npm install
npm run build
```

For local desktop development, use two terminals:

```sh
# Terminal 1: signaling stays on loopback; Vite proxies /ws.
npm run dev

# Terminal 2: http://localhost:5173
npm run dev:client
```

For Wi-Fi testing, replace 192.168.1.20 below with the development computer’s LAN IPv4 address. In Git Bash / macOS / Linux, run:

```sh
# Terminal 1: exact browser origins, no wildcard
ALLOWED_ORIGINS=https://192.168.1.20:5173,https://localhost:5173 npm run dev

# Terminal 2: HTTPS Vite server, bound to 0.0.0.0:5173
LANTERN_HTTPS=true npm run dev:lan
```

PowerShell equivalents:

```powershell
# Terminal 1
$env:ALLOWED_ORIGINS='https://192.168.1.20:5173,https://localhost:5173'; npm run dev

# Terminal 2
$env:LANTERN_HTTPS='true'; npm run dev:lan
```

Open https://192.168.1.20:5173 on both devices on the same Wi-Fi. Trust the generated development certificate on both devices. Some mobile browsers require a locally trusted certificate installed in the device trust store; clicking through a certificate warning may not enable all secure-context APIs or service workers. If needed, use a locally trusted TLS reverse proxy in front of Vite instead. Allow inbound TCP 5173 through the development computer’s firewall. Do not expose this development proxy to the public internet: its loopback signaling connection intentionally places connected development clients in one discovery room. Signaling itself need not listen on the LAN.

Choose files or a folder, select the other device, accept and choose a destination there. Check both progress views and the SHA-256 completion badge. Test multiple files, nested and empty directories via desktop drop, decline, expiry, cancellation and a disconnected peer. A direct WebRTC failure times out after 25 seconds and explains firewall/AP-isolation causes. Use a Wi-Fi network without client isolation. Keep both pages foregrounded; mobile background execution is Phase 5 work.

HTTP localhost is a secure context. Plain HTTP LAN IPs are not: the client presents a clear HTTPS warning rather than failing silently. The core’s incremental SHA-256 implementation does not depend on crypto.subtle, but browser WebRTC/storage capabilities still require a secure context. VITE_SIGNALING_URL can explicitly override the default same-origin /ws endpoint; the SDK permits ws only for localhost, loopback addresses, and RFC1918 private IPv4 addresses (10/8, 172.16/12, and 192.168/16); public hosts require wss.

## Storage and privacy

Outgoing reads are bounded slices; selection does not read file contents. Browser manifests allow at most 4,096 entries, including parent directories, and validate paths before transfer. Desktop drag and drop traverses directory-reader batches and includes empty folders. The directory input preserves nested file paths; browsers may omit empty directories with that picker.

Accept invokes showDirectoryPicker synchronously from the button gesture when available. Received files stream into a transfer-specific child directory, so existing destination files are not overwritten. The Phase 3 adapter verifies streaming SHA-256 and destination close before issuing a receipt. Cancellation deletes only owned, incomplete output; already committed files may remain.

Without a directory picker, OPFS receives verified data on disk automatically. After completion, **Download verified ZIP** exports the directory hierarchy through a same-origin service worker as a backpressured ZIP64 stream, including empty directories. No whole-file buffers, arrays of chunks or whole-file Blob construction are used. The checkmark means verified storage commit, not confirmation that the operating system finished a subsequent browser download. Browser storage is temporary; export before leaving. A successful export removes its owned staging directory; interrupted exports retain it while the page remains available for retry. If OPFS, service workers, quota or secure context are unavailable, receipt is declined with a visible explanation.

The UI displays only the current session. There is no transfer-history screen or automatic crash-resume claim. Device names, language and explicit theme preference use localStorage with a safe private-browsing fallback. System theme changes are followed until a manual theme is chosen. Signaling carries presence and SDP/ICE only; manifests and bytes stay on encrypted direct data channels.

## Android Phase 5A

The Capacitor wrapper uses `apps/client/android` with app ID `com.lantern.app`. Build and sync the web assets, then build the debug APK with:

```sh
npm run android:sync -w @lantern/client
npm run android:build -w @lantern/client
```

On the Android app, open **Settings & privacy → Signaling server URL** and enter a reachable trusted endpoint such as `wss://lanshare.example/ws`. The packaged Android default is `wss://localhost/ws`; it must be changed to the signaling host reachable from the phone unless the build sets `VITE_SIGNALING_URL`. For a LAN-hosted server, enter `ws://<PC-LAN-IP>:8787/ws`; RFC1918 private IPv4 addresses work without certificates. Android uses an HTTP localhost WebView origin and permits cleartext traffic in the manifest and base network security config because Android domain rules cannot match IP ranges. The SDK restricts insecure signaling to localhost, loopback addresses, and RFC1918 private IPv4 addresses; public hosts still require WSS. WebRTC file bytes remain DTLS-encrypted over LAN host-only DataChannels. The Android network security config trusts system roots and explicitly user-installed roots.

The native document picker streams selected files and SAF folder entries in bounded chunks. On Android 10+ received files remain pending in `Downloads/LanShare` until native SHA-256 and size verification succeeds; older Android uses app-scoped Downloads storage. The foreground service notification provides progress and cancellation while the JavaScript WebRTC engine is active. A foreground service and wake/Wi-Fi locks cannot keep WebView JavaScript or WebRTC callbacks running after Android suspends the WebView, so background/screen-off transfer continuity remains best-effort until transport ownership moves native-side.

The signaling server must allow the Capacitor WebView origin `http://localhost` in `ALLOWED_ORIGINS` (included alongside `https://localhost` in the supplied development default). Production deployments still require WSS and an exact HTTPS origin allowlist; a configurable server URL is not an authentication mechanism.

## Checks

```sh
npm run check
```

Root build includes the client; strict no-emit TypeScript, zero-warning ESLint and the root Vitest suite include the client. Smoke tests cover render, RTL/LTR switching, Send → immediate target sheet → single-tap send, permission details and bounded folder source enumeration. Real two-device radio, router, browser permissions and mobile suspension behavior still require physical-device testing.
