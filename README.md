# CareLens AI · ESP32 WebSocket integration

CareLens AI is a research dashboard. Face detection and all classifiers continue to run on the ESP32-S3-CAM. The Node.js server only receives JPEG frames and model outputs, routes commands, and displays data. This is not a clinically validated medical device.

## Local network setup

Install Node.js 20 or newer and dependencies once, then run `npm start`. The server listens on all network interfaces at port 8080 by default. Open `http://<server-host>:8080/login` from a workstation on the same LAN. Local accounts and the device registry are stored under `.data`; set `CARELENS_DATA_DIR` to a durable, writable directory if the project folder is not durable. Local mode does not require internet access, including when `NODE_ENV=production`.

For a stable device address, give the server computer a DHCP reservation and a local DNS name in the router (for example `carelens.hospital.lan`). Set `DEVICE_WS_HOST=carelens.hospital.lan:8080` so the dashboard displays that address. ESP32s should use the DNS name, not a changing DHCP address. The service does not create router DNS or an mDNS record itself.

For encrypted local traffic, provide a trusted certificate and matching key, and expose the HTTPS port on the LAN:

```sh
PORT=8443
DEVICE_WS_HOST=carelens.hospital.lan:8443
TLS_CERT_FILE=/path/to/carelens.crt
TLS_KEY_FILE=/path/to/carelens.key
DEVICE_AUTH_TOKEN=<shared-device-secret>
npm start
```

Use a certificate whose trust chain is installed on the ESP32. Self-signed or untrusted certificates are not suitable for secure use. The local endpoint becomes `wss://carelens.hospital.lan:8443/device`.

## Render cloud deployment

The dashboard and WebSocket endpoint run in the same Render Node service. Render terminates TLS externally; the ESP32 endpoint is `wss://<render-host>/device?deviceId=<unique-id>` on port 443. Keep the existing Upstash `KV_REST_API_URL` and read-write `KV_REST_API_TOKEN` environment variables for durable accounts and camera registry. Cloud startup now fails when this persistent store is missing, instead of appearing healthy while login and device persistence fail. Render Free can spin down after idle time, restart, and lose local filesystem writes; it is for evaluation, not continuous monitoring. Check `/healthz` for server state, storage mode, active sockets, auth state, and configured stale timeout.

## Camera registration and assignments

Each module connects directly to `/device` using its permanent unique device ID. The ID is normalized to lowercase letters, digits, and hyphens and must be 6–40 characters after normalization. A new ID gets an available camera slot; a returning ID reuses its saved camera, name, bed assignment, and account owner. Registry updates persist to Upstash when configured, or to `.data/device-registry.json` locally. Streams and predictions remain in memory and are cleared when the server restarts.

The dashboard has no Connect requirement. Powering on a registered ESP32 and opening its WebSocket makes it appear online. The monitor still requires staff to press Start to send `R`. Staff can stop individual cameras, use Check P, edit camera name/bed, switch cameras, or open the selected preview full screen.

The server recognizes a returning device, but it cannot make a disconnected ESP32 reconnect on its own. Firmware must reconnect with exponential backoff, preserve the same device ID, and avoid opening several sockets at once. Server heartbeat pings run every 10 seconds; a peer that does not pong is terminated and marked offline. On service shutdown, the server sends WebSocket close code `1012` (service restart) so clients can reconnect. Set the device client to reconnect after clean closes as well as transport failures.

## Endpoints and access

| Purpose | Endpoint |
|---|---|
| Device WebSocket | `wss://<host>/device?deviceId=<unique-id>` in cloud; `ws://<local-host>:8080/device?deviceId=<unique-id>` on a plain local LAN |
| Dashboard state | `GET /api/state` (signed-in session required; returns only cameras owned by that account) |
| Camera JPEG | `GET /api/frame?id=<camera-id>&after=<frame-sequence>` (signed-in owner required) |
| Start/stop/readiness | `POST /api/control` with `{ "id": "<camera-id>", "command": "R|S|P" }` (signed-in owner required) |
| Assignment | `POST /api/assign` with `{ "id": "<camera-id>", "name": "Camera 1", "bed": "ICU-Bed-01" }` |

Browser camera and account APIs require a signed-in account. The first account that opens the workspace claims unowned initial camera slots; later accounts cannot view or control those assigned cameras. Accounts are not hospital identity management and do not provide clinical-grade roles or audit controls.

For device authentication, set `DEVICE_AUTH_TOKEN` to a strong shared secret on the server. Each ESP32 must send `Authorization: Bearer <shared-device-secret>` during its WebSocket handshake. The server compares it in constant time. Set `REQUIRE_DEVICE_AUTH=true` to fail closed if the token is missing. With the variable unset, connections are accepted by device ID only and are not authenticated. The existing firmware must support this header before enabling the setting; this server change does not update firmware. Never put credentials in the URL. The current deployment remains in compatibility mode until the hardware is provisioned with the same token.

Render encrypts public traffic with WSS. Plain local `ws://` traffic is not encrypted. Use the TLS setup above and enable the shared device token before sending sensitive data. The currently deployed ESP32 firmware was not changed, so the secure-header mode is not active until the device and server are provisioned together.

## Device packet format

Each WebSocket binary message contains one complete packet. Multiple packets can arrive together or split across transport frames; the parser handles both. The existing `ICUP` layout is preserved:

| Offset | Field |
|---|---|
| 0–3 | ASCII `ICUP` |
| 4–7 | JPEG byte count, unsigned 32-bit little-endian |
| 8… | JPEG bytes; zero bytes for prediction-only packets |
| after JPEG | FNV-1a checksum of JPEG bytes, unsigned 32-bit little-endian (offset 8 when JPEG length is zero) |
| next 4 bytes | JSON byte count, unsigned 32-bit little-endian |
| next | UTF-8 JSON object |

FNV-1a uses offset basis `2166136261` and multiplier `16777619`, modulo 32 bits. The checksum covers only JPEG bytes. Empty-JPEG prediction packets use the FNV-1a empty value `2166136261`. JPEG packets update the preview independently; empty-JPEG packets update predictions without changing the preview. JSON size is limited to 65,536 bytes and JPEG size to 4,000,000 bytes.

Supported JSON fields: `frame_id`, `inference_id`, `prediction_age_ms`, `face`, `pain`, `pain_score`, `left_eye`, `right_eye`, `eyes`, `mask`, `person_moving` (or legacy `motion_detected`), `camera_fps`, `inference_fps`, and `latency`. `pain` and `person_moving` can be `null`; `pain_score` is 0–1 or null; `eyes` is `OPEN`, `CLOSED`, `MIXED`, or `UNKNOWN`; individual eyes are `OPEN`, `CLOSED`, or `UNKNOWN`; mask is `PROPER`, `DISPLACED`, `ABSENT`, or `UNKNOWN`. Send a new `inference_id` only when a new inference is available. Repeated IDs do not create duplicate prediction history entries or repeat condition transitions.

`PREDICTION_STALE_MS` controls stale status and defaults to `10000` (10 seconds). A camera is marked stale only while connected and monitoring. Camera FPS is preview throughput; inference FPS is reported by the ESP32 and is displayed independently.

## Commands and readiness

The server sends `R`, `S`, and `P` as WebSocket **text frames**, unchanged from the command letters:

* `R` — start monitoring and accept/display prediction updates.
* `S` — stop monitoring and clear the current prediction.
* `P` — request a readiness response; the server marks readiness as checking.

For readiness handling, after `P` the ESP32 should answer `READY` or `PONG` when ready, `NOT_READY` when not ready, or JSON `{ "type": "ready", "ready": true }` / `{ "type": "ready", "ready": false }`. The server allows 5 seconds for the response, invalidates overlapping readiness timers, and shows readiness separately from the WebSocket being connected. The firmware must implement the application response for the dashboard to confirm readiness; a WebSocket control-frame pong only proves transport liveness. This does not alter the binary packet layout.

## Verification

`npm test` checks the existing FNV and parser cases. `npm run loadtest` starts an isolated local server and verifies ten simultaneous WebSocket devices, JPEG preview frames, prediction-only packets, R command delivery, readiness responses, stable-ID reconnect without duplicates, and bed assignment persistence across restart. The configured default capacity is ten simultaneous devices (`MAX_DEVICE_CONNECTIONS`); excess new devices receive HTTP 503 and can retry. It uses temporary test data and deletes it after the run.

## Hardware and clinical boundary

The repository does not contain the V7 firmware/testing dashboard reference, so packet-layout compatibility with that exact reference remains unverified. The present parser is therefore provisional; do not claim V7 compatibility until the hardware developer supplies the reference and packet captures. Do not alter the deployed models or classification thresholds through this software. Device reconnect, readiness replies, auth headers, and certificate verification require coordinated firmware configuration; see [`docs/ESP32-WEBSOCKET-INTEGRATION.md`](docs/ESP32-WEBSOCKET-INTEGRATION.md). This prototype lacks hospital identity management, production audit controls, formal safety validation, and clinical validation. Do not use it for patient care or transmit identifiable patient information until those items are addressed.

## External references

- [Espressif ESP WebSocket Client](https://docs.espressif.com/projects/esp-protocols/esp_websocket_client/docs/latest/index.html) — reconnect behavior, clean-close reconnect, handshake headers, ping settings, and TLS certificate verification.
- [Render WebSockets](https://render.com/docs/websocket) — WebSocket support, TLS/WSS, keepalive, and client retry expectations.
- [Render Free service limits](https://render.com/docs/free) — free-service spin-down and ephemeral filesystem behavior.
