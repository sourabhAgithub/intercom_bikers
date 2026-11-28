# BikeCom – rider ⇄ pillion intercom (website / PWA)

Two phones, two Bluetooth headsets, one web page. Voice goes **directly between the phones** with WebRTC.
It's free, needs no accounts or build step, and the code is plain HTML/JS.

## How it works

| | Online code | Offline QR |
|---|---|---|
| Pairing | Rider gets a 6-letter code, pillion types it | Rider shows a QR, pillion scans and shows one back, rider scans |
| Needs internet? | Only to pair (via the free `ntfy.sh` relay) | Never |
| Voice route | Phone ⇄ phone (local Wi-Fi if on the hotspot, otherwise over the internet) | Phone ⇄ phone over the hotspot Wi-Fi |
| Drop recovery | Automatic re-pair through the relay | "Re-pair with QR" button |

**Recommended ride setup:** rider turns on their **hotspot**, pillion connects to it, then pair (either method).
The call screen should say **"Local Wi-Fi"**. With that route the call survives dead zones, because it
never uses mobile signal. "Internet (direct)" means it will drop where there's no coverage.

## Screen-off behaviour (browser limits)

- **Android Chrome:** usually keeps talking with the screen locked. Some battery savers (Xiaomi, Samsung…) can kill it.
- **iPhone Safari:** locking the screen mutes the mic. So the app keeps the screen **awake** (Wake Lock)
  and offers **Ride mode**, a black screen that costs little battery on OLED phones.
- If the page gets paused anyway, it checks the link when it comes back and reconnects.

For true screen-off on iPhone, this same code can later be wrapped as an app with Capacitor.

## Run it locally (desktop testing)

```bash
python3 -m http.server 8080
```

Open two tabs at `http://localhost:8080/?fake=1`. `?fake=1` sends a beeping tone instead of the microphone.

## Put it on your phones (needs HTTPS)

Phones only allow the microphone on **https** pages. Free options:
- **GitHub Pages:** push this folder to a repo and enable Pages, giving `https://<you>.github.io/<repo>/`.
- **Netlify Drop:** drag the folder onto app.netlify.com/drop.

Open the URL once on each phone **while online**, then use "Add to Home Screen". After that it opens with no internet.

## Files

- `index.html`, `css/style.css`: the UI
- `js/app.js`: screens, pairing flows, reconnect, wake lock, ride mode
- `js/rtc.js`: WebRTC voice link (non-trickle ICE, Opus, route detection)
- `js/signal-online.js`: online pairing over ntfy.sh
- `js/qr.js`, `js/pack.js`: QR draw/scan and compression of the connection details
- `js/config.js`: relay URL, STUN/TURN servers, timeouts
- `sw.js`: offline cache (bump `VERSION` after editing files)
- `vendor/`: `qrcode-generator` and `jsQR` (MIT)

## Known limits

- Over the internet **without** the hotspot, some mobile carriers block direct phone-to-phone links.
  If that happens, use the hotspot, or add a TURN server in `js/config.js`.
- Anyone who knows the 6-letter room code could join while the rider is waiting. Pair, then go.
- Connection details (including IP addresses) pass through the public ntfy.sh relay during online pairing.
  Set `ntfyBase` to a self-hosted ntfy server if that matters to you.
