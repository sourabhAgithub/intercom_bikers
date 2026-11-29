# BikeCom – bike intercom for rider ⇄ pillion and groups (website / PWA)

Two phones, two Bluetooth headsets, one web page. Voice goes **directly between the phones** with WebRTC.
It's free, needs no accounts or build step, and the code is plain HTML/JS.

## How it works

| | Online code | Offline QR |
|---|---|---|
| Pairing | Rider gets a 6-letter code, pillion types it | Rider's code goes to the pillion and the pillion's code comes back, either by **Send code / Paste code** (Quick Share, AirDrop) or by scanning the QR |
| Needs internet? | Only to pair (via the free `ntfy.sh` relay) | Never |
| Voice route | Phone ⇄ phone (local Wi-Fi if on the hotspot, otherwise over the internet) | Phone ⇄ phone over the hotspot Wi-Fi |
| Drop recovery | Automatic re-pair through the relay | "Re-pair with QR" button |

**Group call (online only):** under *Online code*, pick **Group call**. Everyone enters the same 6-letter
**team code** (tap *New code* to make one, or keep a fixed code for your riding group) and taps **Connect to team**.
There's no host: whoever connects first waits, and the rest join in. The code is remembered. Each phone links directly to every other phone (a mesh), so
it works best with up to ~6 people. Members who drop out reconnect automatically, and anyone gone for 45 s is
removed from the list. Opening `…/#group=CODE` pre-fills the code.

**Noise filter (voice gate):** each phone sends sound only while its rider is talking, and silence otherwise,
so wind and engine noise don't play in everyone's ear. Tap *Noise filter* on the call screen to cycle
**Normal** (default) → **Strong** (for loud wind; may clip soft speech) → **Off**. The dot next to it shows
*Speaking* / *Quiet*. It runs on the audio thread (`js/voicegate-worklet.js`), so it keeps working with the screen locked.

**Offline codes are short:** only the few connection fields a hotspot call needs are sent (~130–180 characters
instead of ~1000), so the QR is about 3× coarser and scans quickly. See `js/compact.js`. Old long codes are still accepted.

**Recommended ride setup:** rider turns on their **hotspot**, pillion connects to it, then pair (either method).
The call screen should say **"Local Wi-Fi"**. With that route the call survives dead zones, because it
never uses mobile signal. "Internet (direct)" means it will drop where there's no coverage.

## Screen-off behaviour (browser limits)

- **Android Chrome:** usually keeps talking with the screen locked. Some battery savers (Xiaomi, Samsung…) can kill it.
- **iPhone Safari:** locking the screen mutes the mic. So the app keeps the screen **awake** (Wake Lock)
  and offers **Ride mode**, a dark night-road picture (`img/ride-bg.svg`) that costs little battery on OLED phones.
- If the page gets paused anyway, it checks the link when it comes back and reconnects.

For true screen-off on iPhone, this same code can later be wrapped as an app with Capacitor.

## Run it locally (desktop testing)

```bash
python3 -m http.server 8080
```

Open two tabs at `http://localhost:8080/?fake=1`. `?fake=1` sends a beeping tone over steady hiss instead of the microphone (the hiss lets you see the noise filter work).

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
- `js/group.js`: group call (mesh of voice links, roster, auto-reconnect)
- `js/voicegate.js`, `js/voicegate-worklet.js`: noise filter (sends sound only while you speak)
- `img/ride-bg.svg`: Ride mode background
- `js/qr.js`, `js/pack.js`: QR draw/scan and compression of the connection details
- `js/compact.js`: short offline codes (keeps only what a hotspot call needs)
- `js/config.js`: relay URL, STUN/TURN servers, timeouts
- `sw.js`: offline cache (bump `VERSION` after editing files)
- `vendor/`: `qrcode-generator` and `jsQR` (MIT)

## Known limits

- Over the internet **without** the hotspot, some mobile carriers block direct phone-to-phone links.
  If that happens, use the hotspot, or add a TURN server in `js/config.js`.
- Anyone who knows the 6-letter room code could join while the rider is waiting. Pair, then go.
- Connection details (including IP addresses) pass through the public ntfy.sh relay during online pairing.
  Set `ntfyBase` to a self-hosted ntfy server if that matters to you.
