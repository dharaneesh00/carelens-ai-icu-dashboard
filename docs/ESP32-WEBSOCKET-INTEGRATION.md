# ESP32 WebSocket client handoff

This is a firmware integration handoff for the hardware developer. It does not change the frozen AI models, their thresholds, or the existing V7 packet layout. It must be checked against the exact ESP-IDF and `esp_websocket_client` versions used by the board before merging.

## Connection identity and URL

Use the permanent chip identity for `deviceId`, formatted as lowercase letters, digits, and hyphens, 6–40 characters. A readable stable form is `esp32-` plus the 12 hexadecimal digits of the chip MAC without separators. Never generate a new ID on reconnect.

Cloud:

```text
wss://carelens-ai-1d9u.onrender.com/device?deviceId=esp32-a1b2c3d4e5f6
```

Local:

```text
wss://carelens.hospital.lan:8443/device?deviceId=esp32-a1b2c3d4e5f6
```

Use a router DHCP reservation and local DNS name for the server, rather than embedding a changing workstation IP. Public Render traffic must use `wss://` on port 443. For local use, plain `ws://` is only suitable for non-sensitive bench testing; configure trusted local TLS and certificate verification for protected networks.

## Reconnect and keepalive

ESP-IDF's WebSocket client can reconnect after transport errors. Enable auto-reconnect, and also enable reconnect after a clean close because deployments close sockets with status `1012`. Keep exactly one client task/socket per camera. Reset the retry counter on a successful connection. Use exponential retry delays with jitter, starting near 1 second and capping near 30 seconds. Preserve the same `deviceId` throughout.

The ESP32 WebSocket client and server must answer WebSocket ping control frames with pong control frames. This keeps the transport healthy, but it does not prove the AI pipeline is ready. The server sends heartbeat pings every 10 seconds and drops a connection that stops answering.

ESP-IDF configuration outline (field availability can vary by component version):

```c
esp_websocket_client_config_t config = {
    .uri = device_url,
    .disable_auto_reconnect = false,
    .enable_close_reconnect = true,
    .reconnect_timeout_ms = 1000,
    .ping_interval_sec = 10,
    .crt_bundle_attach = esp_crt_bundle_attach,
    .headers = authorization_headers, // NULL until the server token is provisioned
};
```

For exponential delay, update the retry timeout from the disconnect/error event handler (for example, 1, 2, 4, 8, 16, then 30 seconds), reset on `WEBSOCKET_EVENT_CONNECTED`, and add jitter in the application retry manager if the installed component only supports fixed retry delays. Never skip certificate verification to make a WSS connection work.

## Authentication rollout

The service currently accepts connections without device authentication for compatibility with the already-programmed boards. That mode is not suitable for sensitive data. After a shared secret has been provisioned securely on every device, configure the exact same value as `DEVICE_AUTH_TOKEN` on the server and set `REQUIRE_DEVICE_AUTH=true`.

ESP-IDF's handshake header string should include:

```text
Authorization: Bearer <provisioned-secret>\r\n
```

Keep the secret in protected firmware configuration or secure device storage. Do not send it in the query string, source control, screenshots, or chat. Enabling server authentication before provisioning the device header will reject the camera's handshake with HTTP 401.

## Commands and readiness

All commands are WebSocket text messages, not binary packets:

| Server sends | Firmware action |
|---|---|
| `R` | Begin monitoring and transmit the existing preview/prediction stream according to the frozen firmware behavior. |
| `S` | Stop monitoring according to the frozen firmware behavior. |
| `P` | Check that the device and inference pipeline are ready. |

After `P`, reply within 5 seconds with `READY` or `PONG` if ready, `NOT_READY` if not ready, or one JSON text message such as `{"type":"ready","ready":true}`. A WebSocket control pong is only a network heartbeat and is not a readiness reply.

## Data packets

Each existing binary packet remains the current provisional `ICUP` framing documented in the project README: magic, JPEG length, optional JPEG, FNV-1a of the JPEG bytes, JSON length, UTF-8 prediction JSON. Send JPEG preview packets independently from prediction-only packets (zero JPEG length). Preserve the board's V7 byte order and checksum coverage exactly. The repository does not include the V7 reference, so hardware must compare this parser against the actual V7 firmware or a captured V7 packet before integration is declared complete.

Supported JSON includes `frame_id`, `inference_id`, `prediction_age_ms`, `face`, nullable `pain`, nullable `person_moving`, `pain_score`, `left_eye`, `right_eye`, `eyes`, `mask`, `camera_fps`, `inference_fps`, and `latency`. Use a new `inference_id` for each new model result. Preview frame IDs and inference IDs are separate; retransmitting the same inference ID must not create another prediction record.

## Board acceptance checklist

1. Three boards on one Wi-Fi network connect using three distinct permanent IDs and appear as three different camera cards.
2. Pulling and restoring Wi-Fi reconnects each board without pressing Connect and without making duplicate camera entries.
3. A Render service restart reconnects boards after close code `1012`.
4. `R`, `S`, and `P` arrive as text messages. `P` receives one readiness reply; not-ready and timeout are visible.
5. A configured server token is accepted only when the matching Authorization header is sent; a wrong or missing token is rejected.
6. WSS succeeds with certificate verification enabled.
7. Ten devices stream concurrently, preview packets stay independent from prediction-only packets, and the server's load test passes.
8. Compare packet bytes and checksum against V7 before enabling any use beyond research testing.
