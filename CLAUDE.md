# BikeCom – project notes for Claude

Rider ⇄ pillion voice intercom as a **static website / PWA**. Two phones, each with its own Bluetooth
headset, talk over **WebRTC audio** directly phone-to-phone. Plain HTML/CSS/ES-module JS:
no framework, no build step, no npm dependencies at runtime. See README.md for user-facing docs.

## Design decisions (already settled with the user, don't re-open without reason)
- **Website first, not native app.** Free, cross-platform, quick. A Capacitor wrapper is the planned
  later step if iPhone screen-off support is needed.
- **Hotspot-first routing.** Rider turns on hotspot, pillion joins it. Audio then uses local "host"
  ICE candidates and keeps working with no mobile signal. Internet is only needed for *pairing*.
- **Two pairing modes:**
  - *Online code*: 6-char room code, also shown as a QR / link (`#room=CODE` opens the pillion's join screen); offer/answer swapped through the public **ntfy.sh** relay
    (`?cache=no`, SSE subscribe). Voice never goes through it.
  - *Offline (no internet)*: a hotspot setup checklist screen first (skippable, localStorage
    `bikecom-offline-setup`), then **code first**: the same 6-char code / WhatsApp link as online (`hostOnline`
    with `qrFallback`), falling back to the QR swap when the relay can't be reached, or via the
    "No signal? Pair by offline QR" buttons. QR swap: rider shows offer QR (a link `#o=<code>`, so the camera
    app opens BikeCom) → pillion scans, shows answer QR (raw code) → rider scans. Plus a copy/paste text
    fallback (also used for desktop testing). A 6-char code can't work with zero internet (user knows).
- **WhatsApp sharing** via `https://wa.me/?text=` on the rider code screen, call screen, group invite.
- **Rejoin after reload**: `saveActive()` stores the call in localStorage `bikecom-active` (heartbeat every 30 s),
  `endCall` clears it. On load: online/group within `resumeAutoMs` → rejoin by itself (`resumeCall`), older →
  "Rejoin" screen; offline → "Re-pair with QR". Group members reuse their id (`GroupCall` `id` option).
- **Step guidance**: `setSteps(key, n)` fills `[data-steps]` on the current screen from `STEPS`;
  `stuckHint(text, ms)` shows a `[data-stuck]` callout if nothing happens (cleared by `show()`).
- **Login on** (`CONFIG.accountsOn = true`): `js/auth.js` (Firebase Auth REST, email/password + Guest,
  user in localStorage `bikecom-user`), welcome/account screens. Firebase project `bikecom-e9c61`, Spark (free)
  plan only, no Analytics. Links (`#room`, `#group`, `#o`) skip the welcome screen. A deleted account → welcome.
  **Google sign-in**: Google Identity Services button (script loaded on the welcome screen only) → ID token →
  Firebase `accounts:signInWithIdp`. `googleClientId` in config; authorised origins: the live site + localhost:8080.
  (Two "Web client (auto created…)" exist in Google Cloud; ours is the `…-7hgb…` one.)
- **Profile pictures**: `js/avatars.js`, **helmets only** (user's choice): colours + accessories. Old ids from the
  first set map to a helmet via `OLD`/`avatarId()`. Original SVGs only; no copyrighted characters such as Naruto, user asked,
  declined). Picked on the account screen; stored in the user record and Firebase `photoUrl` `bikecom-avatar:<id>`;
  sent in group `g-hello`/`g-here` as `avatar` (validated against the list before drawing).
- **Non-trickle ICE**: wait for gathering (timeout) then send one blob. Blob = `pack()` = deflate-raw
  + base64url, prefixed `Z` (or `J` uncompressed). Offline offer ≈ 1,000 chars → fits one QR.
- **Screen-off limits**: Android Chrome usually keeps running when locked; iOS Safari mutes the mic.
  So we use the Screen Wake Lock API + a black "Ride mode" overlay, and re-check the link on
  `visibilitychange`.
- **Reconnect**: online mode → pillion sends `join` / rider sends `hello` via relay, rider always builds
  a fresh RTCPeerConnection per `join` (new `session` id). Offline mode → "Re-pair with QR" button.
- **Floating window (PiP)**: `js/float.js` draws a status card on a canvas (2 fps), `captureStream` →
  hidden muted `<video id="float-video">` (1px off-screen, *not* `display:none`, or Safari won't float it) →
  `requestPictureInPicture()` / iOS `webkitSetPresentationMode`. Buttons via Media Session in
  `updateMediaSession()`: the existing music actions plus `togglemicrophone`, `hangup`,
  `enterpictureinpicture` (auto-float), all in try/catch; `setMicrophoneActive()` follows `S.muted`.
  The loop runs only while floating; closing the float or returning to the page stops it and runs
  `checkHealth()`. Float buttons (`[data-float]`) appear only if `FloatCard.supported`.
  No Document PiP (desktop Chrome only).
- No TURN server by default (cost). Mobile carrier NAT may block internet-direct links; the hotspot
  route avoids this. TURN can be added in `js/config.js`.

## Files
- `index.html`, `css/style.css`: all screens are `<section id="screen-*">` toggled by `show()`
- `js/app.js`: state object `S`, pairing flows, reconnect (`recover`, `checkHealth`), wake lock, ride mode
- `js/rtc.js`: `VoiceLink` (offer/answer, Opus preference, SDP trimming, `pathInfo()` route detection), `getMic`
- `js/signal-online.js`: `OnlineSignal` over ntfy.sh, room codes
- `js/qr.js`: draw (qrcode-generator) and scan (BarcodeDetector, falling back to jsQR)
- `js/pack.js`: compress/encode the connection details
- `js/float.js`: `FloatCard`, the Picture-in-Picture status card (data from `floatInfo()` in app.js)
- `js/auth.js`: Firebase Auth over REST (email/password, Google, Guest)
- `js/avatars.js`: profile picture SVGs
- `js/config.js`: relay URL, STUN/TURN, timeouts, `accountsOn`, `firebaseApiKey`, rejoin timing
- `sw.js`: offline cache, network-first with 3 s timeout. **Bump `VERSION` on every change.**
  Don't list `index.html` in the cache: the host redirects it to `/`, so cache `./` instead.
- `vendor/`: qrcode-generator (ES module) and jsQR (global script), both MIT

## Testing
- Local: `python3 -m http.server 8080` (also in `.claude/launch.json` as "bikecom").
- `?fake=1` uses a beeping test tone instead of the mic, and exposes the state as `window.bikecom`
  (and the float card as `window.bikecomFloat`).
- Two tabs with `?fake=1` + online pairing: verified connect, audio bytes flowing, auto-reconnect
  after killing the pillion's link, and the hang-up notice.
- Offline QR between two desktop tabs does NOT connect in fake mode: without mic permission Chrome
  hides host IPs as mDNS `.local` names. Real phones grant the mic, so they should expose real IPs.
  **Still to verify on real phones.**
- Phones need HTTPS for the mic: use the deployed site, or `cloudflared tunnel --url http://localhost:8080`.

## Deployment
- GitHub repo, auto-deployed by **Cloudflare Workers (static assets)** on push to `main`.
- After changing files: bump `sw.js` VERSION, commit, push. Phones pick it up on next online open.

## Open items
- Real-phone tests: floating window on Android/iPhone (auto-float, mic while floating, mute/hang-up buttons),
  hotspot + online pairing, offline QR, Bluetooth headset routing, screen lock on
  Android/iOS, wind noise.
- Possible next steps: TURN fallback, a voice level meter, Capacitor wrapper for iOS background audio.
