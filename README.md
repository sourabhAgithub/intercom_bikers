# BikeCom – bike intercom for rider ⇄ pillion and groups (website / PWA)

Two phones, two Bluetooth headsets, one web page. Voice goes **directly between the phones** with WebRTC.
It's free, needs no accounts or build step, and the code is plain HTML/JS.

## How it works

| | Online code | Offline (no internet) |
|---|---|---|
| Pairing | Rider gets a 6-character code, a **Send on WhatsApp** button and a QR; pillion types the code, taps the WhatsApp link, or scans the QR (camera app or BikeCom) | **Code first:** same 6-character code / WhatsApp link as online while the rider still has some signal. **No signal:** "Pair by offline QR": rider's QR goes to the pillion (it's a link, so the phone camera app opens BikeCom) and the pillion's QR comes back; or **Send code / Paste code** (Quick Share, AirDrop) |
| Needs internet? | Only to pair (via the free `ntfy.sh` relay) | Only for the code; the QR swap needs none |
| Voice route | Phone ⇄ phone (local Wi-Fi if on the hotspot, otherwise over the internet) | Phone ⇄ phone over the hotspot Wi-Fi |
| Drop recovery | Automatic re-pair through the relay. The call screen keeps a **rejoin code & QR** | "Re-pair with QR" button |
| Page reloaded | Rejoins the **same call by itself** (same code) | Asks "Re-pair with QR" (a reload ends the hotspot link) |
| Before pairing | Nothing | A checklist screen walks both people through it: rider turns on the hotspot, pillion joins it (keeps Wi-Fi when told "no internet", turns off Wi-Fi Assist / Adaptive Wi-Fi). "Don't show this again" skips it next time |

The home screen has a **"Which option should I pick?"** box explaining each option in a line or two.
Every connecting screen shows **numbered steps** (what to do now on this phone and on the other one), and a
**"still stuck?"** tip appears if nothing happens for a while.

**Rejoin after a reload:** the call in progress is saved on the phone (`bikecom-active`). If the page reloads or
the browser drops it, BikeCom rejoins the same call by itself (within 10 minutes; up to 12 h it asks first).
Group members keep the same id, so they don't show up twice.

**Login or Guest:** the first visit shows a Welcome screen: **Continue with Google**, **Log in / Create account** (email + password, via
Firebase Authentication's free Spark plan, project `bikecom-e9c61`, REST API, no SDK) or **Continue as guest**.
The 👤 button at the top (home screen) opens the account screen: pick a **profile picture** (16 original cartoon
motorbike helmets drawn in `js/avatars.js`, in different colours and with accessories: flames, lightning, number,
checkered, cat ears, horns, mohawk, wings, spikes, dirt-bike peak + goggles, action cam, stars), change your name, log out.
The picture shows on that button and next to your name in group calls; for accounts it's saved in Firebase
(`photoUrl` = `bikecom-avatar:<id>`), so it follows you to other phones. Someone opening a
shared WhatsApp link goes straight to Join, no login needed. Google sign-in uses Google's sign-in script
(loaded only on the Welcome screen) and `googleClientId` in `js/config.js`; the site's address must be in that
client's *Authorised JavaScript origins* (Google Cloud → APIs & Services → Credentials). To switch login off: `accountsOn: false` in `js/config.js`.

**Group call (online only):** under *Online code*, pick **Group call**.
- One rider taps **Host a team call**. The call screen shows the 6-letter team code, an **invite QR** and a
  **Send invite on WhatsApp** button (plus SMS, Quick Share…).
- Others tap **Join a team call** and **scan the invite QR** (or type the code), or just scan the QR with the
  phone's camera / tap the shared link: BikeCom opens with the code filled in, one tap to join.
- Each phone links directly to every other phone (a mesh), so it works best with up to ~6 people. There's no
  real host under the hood: the call keeps going if the host leaves. Members who drop out reconnect
  automatically; anyone gone for 45 s is removed from the list.
- Phones find each other through the free ntfy.sh relay, which has a daily message limit per internet
  connection. If it's reached, the call screen says so: switch to mobile data, or use Offline QR.

**Noise filter (voice gate):** each phone sends sound only while its rider is talking, and silence otherwise,
so wind and engine noise don't play in everyone's ear. Tap *Noise filter* on the call screen to cycle
**Normal** (default) → **Strong** (for loud wind; may clip soft speech) → **Off**. The dot next to it shows
*Speaking* / *Quiet*.
It also stops **echo** between a rider and pillion sitting close together: it learns how loud its own wearer
sounds (a headset mic hears its wearer far louder than the person behind), and while the other phone is
talking it needs a clearly louder voice to open, so the partner's voice leaking into your mic isn't sent back
to them. If you still hear your own voice coming back (common when testing without helmets, or on phone
speakers), switch both phones to **Strong**. It runs on the audio thread (`js/voicegate-worklet.js`), so it keeps working with the screen locked.

**Offline codes are short:** only the few connection fields a hotspot call needs are sent (~130–180 characters
instead of ~1000), so the QR is about 3× coarser and scans quickly. See `js/compact.js`. Old long codes are still accepted.

**Shared music list (like a Spotify Jam, with songs on the phones):** on the call screen, anyone taps
**Add songs** and picks songs stored on their phone (MP3, M4A, WAV…). Everyone sees one list, top to bottom:
recently played (dimmed) → **now playing** (highlighted) → up next; new songs go to the end. Song files never
leave their phone: when a song's turn comes, its owner's phone plays it and streams it to everyone (96 kbps
stereo), then the next song's owner takes over. Works for rider ⇄ pillion and team calls, online or offline.
- **⏮ Previous · ⏸ Pause / ▶ Resume · ⏭ Next** work for everyone, from any phone. Nothing switches on its
  own: music changes only when someone presses a button, and people talk over it at the shared
  *Music volume for everyone* (keep it low). Anyone can remove an upcoming song (×).
- **🔈 Mute on my phone** silences the music on that phone only (also on the phone the song plays from);
  **Pause** is for everyone. Also in Ride mode.
- **In sync on every phone:** everyone hears the music about 0.4 s after the song's phone starts it. That
  phone delays its own speaker by the same amount, and each receiving phone holds the music for the rest
  (0.4 s minus its own network delay, re-measured every few seconds). Chrome/Android uses the browser's
  built-in setting; Safari/iPhone adds the delay in the app. Tested: phones within ~10 ms of each other.
  Tune with `musicSyncMs` in `js/config.js` (raise it if a slow network still lags behind).
- **Tap any song** in the list (played or upcoming) to play it now; the rest keep their places.
- **Rider colors:** each rider has their own color (a colored initial in the members list, a color strip
  and colored "Added by" on their songs), the same on every phone. In team calls each rider takes a color
  nobody else is using; rider ⇄ pillion use fixed colors.
- **Host decides who controls the music:** in a team call the host sees **♫ on / ♫ off** next to each rider.
  Riders switched off can still add songs, but their ⏮ ⏯ ⏭, song taps and Bluetooth buttons are ignored
  (enforced by the phone keeping the list, not just hidden). If the host leaves, everyone can control again.
  In rider ⇄ pillion calls the rider is the host and both can control.
- **Hands-free (Bluetooth buttons):** headset buttons, a Bluetooth handlebar music remote, and the lock
  screen control the music for everyone: play/pause, next, previous. Any rider's remote works, not just the
  phone whose song is playing: during a call every phone loops a tiny silent sound so the phone keeps treating
  BikeCom as its music app. Remotes that pair as a keyboard (media keys) work too. Tap **Test Bluetooth
  button** in the music panel and press your remote to check it before riding. Buy a remote with music
  buttons (play/next/previous); camera-shutter remotes only send volume keys, which browsers can't use.
  Ride mode also has big ⏮ ⏯ ⏭ buttons.
- One phone keeps the master copy of the list (the member with the smallest id); if it leaves, the next takes
  over. Songs added by someone who leaves the call are dropped, since their phone has the files.
- Limits: only files on the phones (browsers can't capture Spotify/YouTube Music); over Bluetooth headsets the
  music sounds like call quality, because Bluetooth switches to its call mode while the mic is in use.

**Wi-Fi ⇄ mobile data (connection relay):** if a call shows *Signal lost* or keeps reconnecting when a
phone is on Wi-Fi, the networks are blocking a direct phone-to-phone link (home router + carrier address
sharing). A relay (TURN) server fixes it and is only used when needed. Get a free one (e.g. metered.ca → TURN
→ copy the credentials link) and either paste it on the home screen under **Connection relay** (per phone,
tap *Test* then *Save*) or set `turn` in `js/config.js` for everyone. Add `?relay` to the address to force the
relay and check it works (the call screen then says *Internet (relay server)*). Without a relay, the app warns
after ~25 s that the phones can't reach each other directly.

**Recommended ride setup:** rider turns on their **hotspot**, pillion connects to it, then pair (either method).
The call screen should say **"Local Wi-Fi"**. With that route the call survives dead zones, because it
never uses mobile signal. "Internet (direct)" means it will drop where there's no coverage.

## Screen-off behaviour (browser limits)

- **Android Chrome:** usually keeps talking with the screen locked. Some battery savers (Xiaomi, Samsung…) can kill it.
- **iPhone Safari:** locking the screen mutes the mic. So the app keeps the screen **awake** (Wake Lock)
  and offers **Ride mode**, a dark night-road picture (`img/ride-bg.svg`) that costs little battery on OLED phones.
- If the page gets paused anyway, it checks the link when it comes back and reconnects.

For true screen-off on iPhone, this same code can later be wrapped as an app with Capacitor.

## Floating window (Picture-in-Picture)

Tap **Float** on the call screen (or in Ride mode) to keep a small live card on screen while you use
another app, e.g. Maps. The card shows the link state (Connected / Reconnecting / Signal lost), the route
(Local Wi-Fi / Internet / Relay), who is talking and whether your mic is muted, the team count in group
calls, and the shared song with ▶/⏸. The floating window's buttons control the music as usual
(play/pause, next, previous) and, where the browser offers them, **mute mic** and **hang up**.
Where the browser allows it, the card floats by itself when you leave the page (newer Chrome). Coming back
to BikeCom closes it and re-checks the link. The Float button only appears on browsers that can float a
video.

How it works: the card is drawn on a canvas twice a second, turned into a silent video, and that video is
floated (`js/float.js`). It never touches the call or music audio.

Platform limits:
- **Android Chrome:** works well; the mic usually keeps working while floating.
- **iPhone:** the card can float, but iOS mutes the mic when you leave the page, so your voice likely
  stops while floating. A native wrapper (Capacitor) is the real fix; **Ride mode** stays the reliable option.
- A fully custom floating window (Document Picture-in-Picture) is desktop Chrome only, so it isn't used.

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
- `js/turn.js`: connection relay (TURN) setting, loading and test
- `js/musicqueue.js`: shared music queue (sync between phones, hand-over between song owners)
- `js/music.js`: plays this phone's songs and streams them to the call
- `js/musicsync.js`: plays music from other phones in sync, per-phone mute
- `js/voicegate.js`, `js/voicegate-worklet.js`: noise filter (sends sound only while you speak)
- `js/float.js`: floating window (status card as a silent Picture-in-Picture video)
- `img/ride-bg.svg`: Ride mode background
- `js/qr.js`, `js/pack.js`: QR draw/scan and compression of the connection details
- `js/compact.js`: short offline codes (keeps only what a hotspot call needs)
- `js/avatars.js`: profile pictures (original SVG helmets, no image files)
- `js/auth.js`: accounts (Firebase email/password over REST) and Guest; switch: `accountsOn`
- `js/config.js`: relay URL, STUN/TURN servers, timeouts, accounts switch, rejoin timing
- `sw.js`: offline cache (bump `VERSION` after editing files)
- `vendor/`: `qrcode-generator` and `jsQR` (MIT)

## Known limits

- Over the internet **without** the hotspot, some mobile carriers block direct phone-to-phone links.
  If that happens, use the hotspot, or add a TURN server in `js/config.js`.
- An offline (no signal) pairing can't use a 6-character code: with no server, the code itself has to carry
  the connection details (~130 characters), so it's a QR or a shared link instead.
- Anyone who knows the 6-letter room code could join while the rider is waiting. Pair, then go.
- Connection details (including IP addresses) pass through the public ntfy.sh relay during online pairing.
  Set `ntfyBase` to a self-hosted ntfy server if that matters to you.
