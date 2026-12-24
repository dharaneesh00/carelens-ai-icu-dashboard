# CareLens AI ICU Research Workspace

JavaScript and Node.js dashboard for separate ESP32-S3-CAM modules. No simulated frames or predictions are generated.

## Start

Install Node.js 18 or newer. In this folder run

    npm install
    npm start

Open http://127.0.0.1:8080 . Choose Create account for the first local account, then sign in on subsequent visits. Passwords must contain at least 10 characters. Accounts are stored locally in .data using salted scrypt hashes. The prototype permits local registration and shares the workspace across accounts. It has no production access control.

## Connect cameras

1. Open Camera modules. Camera 1, Camera 2 and Camera 3 are shown as individual cards and quick tabs. Use Add camera to create additional assignments.
2. No dashboard fields are needed. ESP32 modules connect automatically over Wi-Fi using their unique device IDs.
3. Connect each module, then select it in ICU monitor and press Start.
4. Stop, reconnect and check readiness independently for each module. The notification center records connection events, invalid packets, stale predictions, missing faces, eye closure, pain flags and displaced or absent masks.
5. Select a module in Prediction logs to review timestamped outputs and export CSV.

The camera preview stays empty until a valid hardware packet arrives. Predictions are cleared on disconnect and stop. Stale predictions are marked after three seconds. Logs and camera assignments are held in memory until the server stops. Account records persist locally.

## V7 integration limitation

The V7 firmware and testing dashboard were not supplied. protocol.js implements a provisional packet format, which must be checked against the actual V7 reference before hardware use. Its layout is ASCII ICUP, little-endian uint32 JPEG length, JPEG bytes (zero bytes for prediction-only packets), little-endian uint32 FNV-1a checksum of the JPEG bytes (including the empty byte sequence), little-endian uint32 JSON length, and UTF-8 JSON.

Expected JSON keys are frame_id, inference_id, prediction_age_ms, face, pain_score, pain, left_eye, right_eye, eyes, mask, person_moving (or motion_detected), camera_fps, inference_fps and latency. `pain` and `person_moving` may be null when unavailable. Combined `eyes` may be OPEN, CLOSED, MIXED or UNKNOWN; individual eyes may be OPEN, CLOSED or UNKNOWN. Scores are assumed to be 0–1 and latency milliseconds. Each new inference should have a new inference_id; repeat that ID with preview frames until the next inference. The server updates each JPEG frame but logs and evaluates alerts only once for each non-empty inference_id. A packet with JPEG length zero carries a prediction without changing the preview. prediction_age_ms is milliseconds since the inference was produced; the server uses it when determining prediction age. Verify field names, units, framing and checksum coverage with the hardware developer. Commands R, S and P are sent over WebSocket. P response decoding remains unimplemented until the reference is available. Connected means the WebSocket opened, and does not confirm device readiness. No firmware, models or thresholds are modified.

## Verification and safety

Run npm test for checksum and packet parsing tests. This is a local research prototype, not a clinically validated medical monitoring device. Model scores do not establish clinical certainty. Do not use it for patient care or store identifiable patient data in this prototype. Production use requires appropriate authentication, authorization, security, audit retention and clinical validation.

Design inspiration came from Awwwards, CSS Design Awards and Dribbble. The hospital illustration is original.

## Camera assignments and sound

Only connected modules appear in the ICU monitor. Camera modules contains the three offline setup slots and an Add camera control. Use Edit assignment with a non-identifying bed or study ID to keep different patients' camera streams separate.

Use Sound on in the header to enable browser audio. Open eyes, closed eyes, non-PROPER mask states and other active research warnings trigger audible cues. An open eye is a common normal state and may cause repeated beeps with this requested rule. The browser requires a click to enable sound. These cues are for research review only and are unsuitable for clinical alarms.

Sign-in and registration are also available at /login and /signup.

The three-second startup animation uses the teal shield, black medical cross and camera lens artwork from the supplied Presentation1 deck. On a plain white screen, the shield arrives first, the cross joins it and the lens moves to the foreground. The three marks settle into one centered logo before the sign-in page appears.

## Wi-Fi camera transport

Camera modules connect automatically over Wi-Fi. Put the dashboard computer and ESP32 modules on the same local network. Configure the Wi-Fi network credentials and dashboard WebSocket endpoint in each ESP32 firmware setup. Each module must identify itself with a unique chip ID in the deviceId query parameter. The dashboard assigns each arriving ID its own camera stream and remembers that mapping while the server runs. The endpoint is shown under Camera modules.

The ESP32 firmware must join Wi-Fi, connect to ws://<dashboard-host>:8080/device?deviceId=<unique-chip-id>, and send the existing ICUP packets as WebSocket binary messages. R, S and P arrive as WebSocket text messages. V7 packet compatibility remains unverified because the firmware protocol reference was not supplied. No USB port or credentials are entered in the dashboard. The firmware must be configured with network credentials and endpoint in advance.

The endpoint uses unencrypted WebSocket on the local network. Use a trusted isolated research network. This prototype has no device authentication. Do not send patient data over an untrusted network.


## Audible notifications

The dashboard uses the browser Web Audio API to play a repeating alert for person_moving=true (or motion_detected=true) and mask=DISPLACED or ABSENT. Click Alarm muted to enable it. Click Alarm on to silence it. It stops when the active camera condition clears. Browser audio must be enabled by a user click.

## Email sign-in and password recovery

Accounts use an email address and password. Sign-up also asks for a name. Forgot password emails a six-digit OTP that expires after five minutes. A code is limited to five attempts and recovery requests have a one-minute cooldown.

To send recovery emails through Gmail, configure Gmail SMTP using a Google App Password for a Gmail account with 2-Step Verification. Set these environment variables on the trusted computer running Node, then start the app:

    export GMAIL_USER='your-gmail-address@gmail.com'
    export GMAIL_APP_PASSWORD='your-16-character-app-password'
    npm start

The app password is a Gmail SMTP credential, separate from the user's account password. Do not put it into browser fields, source control, or the project ZIP. If these variables are missing, OTP email delivery is unavailable and the interface reports the setup requirement.

## Vercel account storage

Vercel's deployed function filesystem is read-only and temporary. For deployed signup, login sessions and recovery codes, connect a writable Upstash Redis store through the Vercel Marketplace and add its REST URL and write token as project environment variables named `KV_REST_API_URL` and `KV_REST_API_TOKEN` (the `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` names are also accepted). Redeploy after adding them. Without these variables, deployed account requests return a setup message instead of trying to create `/var/task/.data`. Local development without Vercel continues to use `.data/users.json`.

## Render deployment

The included `render.yaml` creates one Node web service for the dashboard and WebSocket endpoint. Render provides the service port through `PORT`; the Node server reads it automatically. Add `KV_REST_API_URL` and `KV_REST_API_TOKEN` from an Upstash Redis database when Render prompts for the environment values. Without persistent Redis credentials, signup and login deliberately report a storage setup error instead of writing to an ephemeral deployment filesystem.

The Blueprint uses Render's free plan to avoid starting a paid service without a budget approval. Free services can spin down when idle, so this plan is for a demo and is not suitable for continuous camera monitoring. A continuously available service requires choosing a paid plan in Render.
