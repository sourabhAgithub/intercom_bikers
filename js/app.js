// BikeCom: screens, pairing flows, reconnect logic, wake lock and ride mode.
import { CONFIG } from './config.js';
import { getMic, VoiceLink } from './rtc.js';
import { OnlineSignal, newRoomCode, normaliseCode } from './signal-online.js';
import { drawQr, scanQr } from './qr.js';
import { pack, unpack } from './pack.js';
import { GroupCall, RIDER_COLORS } from './group.js';
import { compactSdp, expandSdp, isCompact } from './compact.js';
import { VoiceGate, GATE_MODES, GATE_LABEL } from './voicegate.js';
import { MusicQueue } from './musicqueue.js';
import { prepareRelay, hasRelay, relaySetting, saveRelaySetting, testRelay } from './turn.js';
import { MusicSink } from './musicsync.js';
import { FloatCard } from './float.js';
import { accountsEnabled, googleEnabled, currentUser, continueAsGuest, signIn, signUp, signInWithGoogle, signOut, resetPassword, saveProfile, refreshAccount } from './auth.js';
import { AVATARS, avatarSvg, isAvatar, avatarId } from './avatars.js';

const $ = (sel) => document.querySelector(sel);
const params = new URLSearchParams(location.search);
const FAKE_MIC = params.has('fake'); // ?fake=1 → test tone instead of microphone

const S = {
  role: null,        // 'rider' | 'pillion' | 'member' (group)
  mode: null,        // 'online' | 'offline' | 'group'
  group: null,       // GroupCall (group mode only)
  raw: null,         // our microphone, untouched
  stream: null,      // what we send: the mic after the noise gate (or the raw mic if unsupported)
  gate: null,        // VoiceGate
  gateMode: 'normal',
  speaking: null,    // true/false from the gate, null when the filter is off
  remoteSpeaking: false, // the other phone(s) are talking (from the gate)
  route: null,       // 'local' | 'internet' | 'relay' (rider ⇄ pillion, once connected)
  queue: null,       // MusicQueue: the shared music queue for this call
  relayError: null,  // group: the relay refused a message (e.g. daily limit), shown on the call screen
  failCount: 0,      // rider ⇄ pillion: link attempts that failed since the last success
  btTest: null,      // "Test Bluetooth button" running (timer id)
  btSeen: null,      // buttons received during that test
  inviteClosed: false, // group: invite box folded away after the first rider joined
  link: null,        // VoiceLink
  signal: null,      // OnlineSignal (online mode only)
  session: null,     // id of the current offer/answer round (online mode)
  muted: false,
  wake: null,
  wantWake: false,
  everConnected: false,
  lastRecoverAt: 0,
  disconnectedAt: 0,
  qrHandler: null,   // what to do with a scanned / pasted code
  scanner: null,
  joinRetry: 0,
  active: null,      // the call saved for rejoining after a reload (see saveActive)
  setupSeen: false,  // offline hotspot checklist already shown in this pairing
};

/* ---------------- screens & status ---------------- */

let current = 'home';
function show(name) {
  document.querySelectorAll('.screen').forEach((el) => { el.hidden = el.id !== `screen-${name}`; });
  current = name;
  stuckHint(null);
  $('#user-btn').hidden = name !== 'home' || !currentUser() || !CONFIG.accountsOn;
}

/* ---------------- step-by-step guidance ---------------- */

// [title, what to do]: the "now" step shows its detail; earlier ones are ticked off.
const STEPS = {
  riderCode: [
    ['Give the pillion this code', 'Read it out, tap "Send on WhatsApp", or let them scan the QR below.'],
    ['Pillion opens BikeCom', 'On their phone: I\'m the Pillion → type the code → Join (a WhatsApp link fills it in for them).'],
    ['Wait here', 'Both phones connect by themselves in a few seconds. Keep this screen open.'],
  ],
  pillionCode: [
    ['Get the rider\'s code', 'The rider taps "I\'m the Rider" and gets a 6-character code (or sends you a WhatsApp link).'],
    ['Type it and tap Join', 'Or tap "Scan the rider\'s QR" and point your camera at the rider\'s screen.'],
    ['Wait here', 'It connects by itself in a few seconds. Keep this screen open.'],
  ],
  riderQr: [
    ['Pillion scans your QR', 'On their phone: I\'m the Pillion → Scan. Or send the code with Quick Share / AirDrop.'],
    ['Scan the pillion\'s QR', 'Tap "Scan pillion\'s code" and point your camera at the QR on their phone.'],
    ['Wait a few seconds', 'The phones connect over your hotspot. No internet is used.'],
  ],
  pillionQr: [
    ['Scan the rider\'s QR', 'Tap "Scan rider\'s code" and point your camera at the rider\'s screen.'],
    ['Show your QR to the rider', 'Hold your phone up so the rider can scan it (screen brightness up helps).'],
    ['Wait a few seconds', 'The phones connect over the rider\'s hotspot. No internet is used.'],
  ],
  teamJoin: [
    ['Get the team code', 'The host taps "Host a team call" and shows a QR or sends a WhatsApp link.'],
    ['Scan it, or type the code', 'Then type your name so the others know who you are.'],
    ['Tap "Join team call"', 'You will hear everyone who is connected.'],
  ],
};
function setSteps(key, now) {
  const ol = document.querySelector(`#screen-${current} [data-steps]`);
  if (!ol) return;
  ol.replaceChildren(...(STEPS[key] || []).map(([title, text], i) => {
    const li = document.createElement('li');
    li.className = i < now ? 'done' : i === now ? 'now' : '';
    const b = document.createElement('b'); b.textContent = title;
    const span = document.createElement('span'); span.textContent = text;
    li.append(b, span);
    return li;
  }));
}

// "Still stuck?" advice, shown on the current screen if nothing has happened after a while.
let stuckTimer = 0;
function stuckHint(text, afterMs = 25000) {
  clearTimeout(stuckTimer);
  document.querySelectorAll('[data-stuck]').forEach((el) => { el.hidden = true; });
  if (!text) return;
  const el = document.querySelector(`#screen-${current} [data-stuck]`);
  if (!el) return;
  stuckTimer = setTimeout(() => { el.textContent = text; el.hidden = false; }, afterMs);
}

/* ---------------- rejoin after a reload ---------------- */

// The call this phone is in, saved so a reload (or the browser killing the page) can rejoin it.
// { kind: 'pair' | 'group', mode: 'online' | 'offline', role, code, host, id, at }
const ACTIVE_KEY = 'bikecom-active';
function saveActive(rec) {
  S.active = { ...rec, at: Date.now() };
  try { localStorage.setItem(ACTIVE_KEY, JSON.stringify(S.active)); } catch { /* storage blocked */ }
}
function clearActive() {
  S.active = null;
  try { localStorage.removeItem(ACTIVE_KEY); } catch { /* storage blocked */ }
}
function loadActive() {
  try { return JSON.parse(localStorage.getItem(ACTIVE_KEY)) || null; } catch { return null; }
}
// Keep the timestamp fresh while in the call, so "how long ago" is measured from the last moment we were in it.
setInterval(() => { if (S.active) saveActive(S.active); }, 30000);

function describeActive(rec) {
  if (rec.kind === 'group') return `Team call · code ${rec.code}`;
  const who = rec.role === 'rider' ? 'Rider' : 'Pillion';
  return rec.mode === 'online' ? `${who} ⇄ ${rec.role === 'rider' ? 'Pillion' : 'Rider'} · code ${rec.code}` : `${who} · offline (QR) call`;
}

async function resumeCall(rec) {
  if (rec.kind === 'group') {
    try { localStorage.setItem('bikecom-team', rec.code); } catch { /* storage blocked */ }
    return startGroup(rec.code, { host: rec.host, id: rec.id });
  }
  if (rec.mode === 'online') {
    if (rec.role === 'rider') return hostOnline(rec.code);
    showJoinOnline(rec.code);
    return joinOnline();
  }
  // Offline: the old link died with the page, and with no relay the phones can only find each other by QR again.
  S.setupSeen = true;
  return rec.role === 'rider' ? hostQr() : joinQr();
}

function showResume(rec) {
  show('resume');
  $('#resume-what').textContent = describeActive(rec);
  const mins = Math.max(1, Math.round((Date.now() - rec.at) / 60000));
  $('#resume-when').textContent = rec.mode === 'offline' && rec.kind !== 'group'
    ? `${mins} min ago. Offline calls need a quick QR swap to reconnect.`
    : `${mins < 60 ? mins + ' min' : Math.round(mins / 60) + ' h'} ago`;
  $('#btn-resume').innerHTML = rec.mode === 'offline' && rec.kind !== 'group'
    ? 'Re-pair with QR<small>same steps as before, the hotspot setup is skipped</small>'
    : 'Rejoin this call<small>the other phone reconnects by itself</small>';
  $('#btn-resume').onclick = guard(() => resumeCall(rec));
}

/* ---------------- sharing ---------------- */

function shareWhatsApp(text) {
  window.open('https://wa.me/?text=' + encodeURIComponent(text), '_blank', 'noopener');
}
function setStatus(text) {
  const el = document.querySelector(`#screen-${current} [data-status]`);
  if (el) el.textContent = text || '';
}
function fail(err) {
  console.error(err);
  const msg = err?.name === 'NotAllowedError'
    ? 'Permission was denied. Allow microphone (and camera for QR) in your browser settings.'
    : err?.message || String(err);
  if (current === 'call') showCallMsg(msg); else setStatus('⚠️ ' + msg);
}
const guard = (fn) => (...args) => Promise.resolve().then(() => fn(...args)).catch(fail);

/* ---------------- network pill & mode hint ---------------- */

function updateNet() {
  const pill = $('#net');
  pill.textContent = navigator.onLine ? 'online' : 'offline';
  pill.className = 'pill ' + (navigator.onLine ? 'on' : 'off');
}
function selectedMode() { return document.querySelector('input[name=mode]:checked').value; }
function selectedKind() { return selectedMode() === 'online' ? document.querySelector('input[name=kind]:checked').value : 'pair'; }
function updateModeHint() {
  const online = selectedMode() === 'online';
  const group = selectedKind() === 'group';
  $('#kind-field').hidden = !online; // group calls need the relay, so they're online only
  $('#pair-actions').hidden = group;
  $('#group-actions').hidden = !group;
  $('#mode-hint').textContent = !online
    ? "No internet needed. The pillion's phone joins the rider's hotspot first; the next screen shows how."
    : group
      ? `Everyone needs internet. Each phone talks directly to every other phone, so it works best with up to ${CONFIG.groupSoftMax} people.`
      : 'Both phones need internet to pair. After that, voice goes straight between the phones.';
}
window.addEventListener('online', updateNet);
window.addEventListener('offline', updateNet);
document.querySelectorAll('input[name=mode], input[name=kind]').forEach((r) => r.addEventListener('change', updateModeHint));

/* ---------------- mic, audio, wake lock ---------------- */

async function ensureMic() {
  if (!window.isSecureContext) throw new Error('Open this page over https (or localhost). Browsers block the mic on plain http.');
  if (!S.stream) {
    S.raw = await getMic({ fake: FAKE_MIC });
    S.gate = await VoiceGate.create(S.raw, S.gateMode).catch((e) => { console.warn('Noise filter unavailable', e); return null; });
    S.gate?.addEventListener('speaking', (e) => { S.speaking = e.detail; renderGate(); renderGroup(); });
    S.gate?.addEventListener('remote', (e) => { S.remoteSpeaking = !!e.detail; }); // for the floating card
    S.stream = S.gate?.stream || S.raw;
    renderGate();
  }
  setMuted(S.muted);
  startMediaButtons(); // keep headset / Bluetooth remote buttons working during the call
  if (FLOAT) floatCard.prepare(); // silent status video, ready to float
}

/* ---------------- noise filter (voice gate) ---------------- */

function renderGate() {
  document.querySelectorAll('[data-gate]').forEach((b) => { b.textContent = 'Noise filter: ' + GATE_LABEL[S.gateMode]; });
  let text = 'Sending all sound';
  let cls = 'vu';
  if (S.stream && !S.gate) text = 'Noise filter not supported in this browser';
  else if (S.muted) { text = 'Muted'; cls = 'vu muted'; }
  else if (S.gateMode !== 'off') {
    text = S.speaking ? 'Speaking' : 'Quiet · others hear silence';
    if (S.speaking) cls = 'vu on';
  }
  document.querySelectorAll('[data-vu]').forEach((el) => { el.textContent = text; el.className = cls; });
}
function cycleGate() {
  S.gateMode = GATE_MODES[(GATE_MODES.indexOf(S.gateMode) + 1) % GATE_MODES.length];
  try { localStorage.setItem('bikecom-gate', S.gateMode); } catch { /* storage blocked */ }
  S.gate?.setMode(S.gateMode);
  if (S.gateMode === 'off') S.speaking = null;
  renderGate();
  renderGroup();
}

const remoteAudio = $('#remote-audio');
function playRemote(track) {
  remoteAudio.srcObject = new MediaStream([track]);
  S.gate?.addRemote(track); // lets the noise filter avoid sending the partner's voice back
  remoteAudio.play().then(() => { $('#btn-unblock').hidden = true; })
    .catch(() => { $('#btn-unblock').hidden = false; });
}

function setWakeHint(text) {
  document.querySelectorAll('[data-wake-hint]').forEach((el) => { el.textContent = text; });
}
async function requestWake() {
  S.wantWake = true;
  if (!('wakeLock' in navigator)) {
    setWakeHint("This browser can't keep the screen awake. Set your screen timeout to the maximum, or the call may stop when the screen locks.");
    return;
  }
  if (S.wake || document.visibilityState !== 'visible') return;
  try {
    S.wake = await navigator.wakeLock.request('screen');
    S.wake.addEventListener('release', () => { S.wake = null; });
    setWakeHint('The screen stays on during the call. Use Ride mode to dim it and save battery.');
  } catch (e) {
    setWakeHint('Could not keep the screen awake (' + e.message + '). Turn off battery saver or raise your screen timeout.');
  }
}
function releaseWake() {
  S.wantWake = false;
  S.wake?.release().catch(() => {});
  S.wake = null;
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (floatCard?.floating) floatCard.close(); // back in the app: no need for the floating window
  if (S.wantWake) requestWake();   // wake lock is dropped whenever the page is hidden
  S.gate?.resume();                // audio processing may have been suspended
  checkHealth();                   // the page may have been paused: re-check the link
});

/* ---------------- the voice link ---------------- */

function newLink(offline) {
  S.link?.close();
  const link = new VoiceLink(S.stream, { offline });
  if (!S.queue) newPairQueue();
  link.setMusicTrack(S.queue.playingHere ? S.queue.player.track : null);
  link.addEventListener('data', (e) => {
    if (S.link !== link) return;
    if (e.detail?.t === 'bye') return endCall(S.role === 'rider' ? 'The pillion hung up.' : 'The rider hung up.');
    S.queue?.onMessage(otherRole(), e.detail);
  });
  link.addEventListener('dataopen', () => { if (S.link === link) S.queue?.membersChanged(); });
  link.addEventListener('track', (e) => {
    if (S.link !== link) return;
    if (e.detail.kind === 'music') playMusicIn(e.detail.track, e.detail.receiver);
    else playRemote(e.detail.track);
  });
  link.addEventListener('state', (e) => { if (S.link === link) onLinkState(e.detail); });
  S.link = link;
  return link;
}

function onLinkState(state) {
  if (state === 'connected') {
    S.everConnected = true;
    S.disconnectedAt = 0;
    S.failCount = 0;
    S.scanner?.stop();
    show('call');
    renderCallInvite();
    hideCallMsg();
    $('#btn-repair').hidden = true;
    renderCall('Connected', 'ok');
    updatePath();
  } else if (state === 'connecting' || state === 'new') {
    if (current === 'call') renderCall('Connecting…', 'warn');
    else setStatus('Connecting…');
  } else if (state === 'disconnected') {
    S.disconnectedAt = Date.now();
    renderCall('Signal lost, reconnecting…', 'warn');
  } else if (state === 'failed') {
    renderCall('Link dropped', 'bad');
    recover();
    S.failCount++;
    if (S.mode === 'online' && !hasRelay() && S.failCount >= 2) {
      if (current === 'call') showCallMsg(NO_DIRECT_PATH); else setStatus('⚠️ ' + NO_DIRECT_PATH);
    }
  }
}

const NOT_CONNECTING = 'Found each other but not connecting yet? Wait a little longer. If it stays like this, '
  + "put both phones on mobile data, or put the pillion on the rider's hotspot and use offline QR.";

const NO_DIRECT_PATH = "These phones can't reach each other directly on their current networks (common when one is "
  + 'on home Wi-Fi and the other on mobile data). Fix: put both on mobile data, or set up a Connection relay '
  + "on the home screen. Rider ⇄ pillion can also use the rider's hotspot with Offline QR.";

// Load the relay (TURN) before an online call; a broken setting just means "direct links only".
async function readyRelay() {
  const err = await prepareRelay();
  if (err) setStatus('⚠️ ' + err);
}

function renderCall(text, level) {
  $('#call-state').textContent = text;
  $('#call-dot').className = 'dot ' + level;
  renderRide(text, level);
}
function renderRide(text, level) {
  $('#ride-dot').className = 'dot ' + level;
  $('#ride-text').textContent = text;
}
function showCallMsg(text) { const el = $('#call-msg'); el.textContent = text; el.hidden = false; }
function hideCallMsg() { $('#call-msg').hidden = true; }

const ROUTE_LABEL = {
  local: 'Local Wi-Fi · keeps working with no internet',
  internet: 'Internet (direct) · needs signal on both phones',
  relay: 'Internet (relay server)',
};
async function updatePath() {
  if (!S.link || S.link.state !== 'connected') return;
  const info = await S.link.pathInfo().catch(() => null);
  if (!info) return;
  S.route = info.route;
  const text = ROUTE_LABEL[info.route] + (info.rttMs != null ? ` · ${info.rttMs} ms` : '');
  $('#call-path').textContent = text;
}

/* ---------------- reconnect logic ---------------- */

// Called when the link fails or has been "disconnected" for a while.
function recover() {
  if (!S.link || S.link.state === 'connected') return;
  const now = Date.now();
  if (now - S.lastRecoverAt < 4000) return; // don't spam
  S.lastRecoverAt = now;

  if (S.mode === 'online' && S.signal?.connected) {
    // Ask for a fresh offer/answer round through the relay.
    renderCall('Reconnecting via internet…', 'warn');
    hideCallMsg();
    $('#btn-repair').hidden = false; // fallback still offered
    const msg = S.role === 'pillion' ? { type: 'join' } : { type: 'hello' };
    S.signal.send(msg).catch(() => {});
  } else if (S.mode === 'online') {
    renderCall('Link dropped, no internet', 'bad');
    showCallMsg("No internet, so the phones can't reconnect automatically. It will retry when signal returns. To talk without internet, put the pillion on the rider's hotspot and re-pair with QR.");
    $('#btn-repair').hidden = false;
  } else {
    renderCall('Link dropped', 'bad');
    showCallMsg('The direct Wi-Fi link was lost. Check the pillion is still on the rider\'s hotspot, then re-pair with QR.');
    $('#btn-repair').hidden = false;
  }
}

// Runs every few seconds and when the page becomes visible again.
function checkHealth() {
  // Some blocked networks never report "failed"; they just stay "connecting". Warn after 25 s.
  if (S.link && S.mode === 'online' && !hasRelay() && S.link.state !== 'connected'
      && S.link.createdAt && Date.now() - S.link.createdAt > 25000 && !S.link.warned) {
    S.link.warned = true;
    if (current === 'call') showCallMsg(NO_DIRECT_PATH); else setStatus('⚠️ ' + NO_DIRECT_PATH);
  }
  if (!S.link || !S.everConnected) return;
  const st = S.link.state;
  if (st === 'failed' || st === 'closed') recover();
  else if (st === 'disconnected' && Date.now() - S.disconnectedAt > CONFIG.reconnectAfterMs) recover();
}
setInterval(() => { checkHealth(); updatePath(); syncPairMusic(); if (S.group) renderGroup(); }, 2500);

/* ---------------- ONLINE pairing ---------------- */

async function startOnlineSignal(code, onMessage) {
  S.signal?.close();
  S.signal = new OnlineSignal(code);
  S.signal.addEventListener('message', (e) => guard(onMessage)(e.detail));
  setStatus('Connecting to relay…');
  await S.signal.open();
}

// Rider: show a 6-character code (plus WhatsApp link and QR). Reusing `code` after a reload lets the
// pillion's phone find us again on the same code. With qrFallback (Offline mode), no internet means
// we go straight to the QR swap instead.
async function hostOnline(code = newRoomCode(), { qrFallback = false } = {}) {
  if (qrFallback && !navigator.onLine) return hostQr('No internet on this phone, so pair by QR instead.');
  S.role = 'rider'; S.mode = 'online';
  await ensureMic();
  requestWake();
  $('#room-code').textContent = code;
  drawQr($('#room-qr'), roomLink(code));
  $('#btn-host-qr').classList.remove('primary');
  show('host-online');
  setSteps('riderCode', 0);
  saveActive({ kind: 'pair', mode: 'online', role: 'rider', code });
  await readyRelay();
  try {
    await startOnlineSignal(code, onRiderMessage);
  } catch (e) {
    if (qrFallback && current === 'host-online') return hostQr("Couldn't reach the internet, so pair by QR instead.");
    $('#btn-host-qr').classList.add('primary');
    throw new Error("Can't reach the internet to share the code. Check mobile data, or tap \u201cNo signal? Pair by offline QR\u201d below.");
  }
  setStatus('Waiting for pillion…');
  stuckHint('Still waiting? Check the pillion typed exactly this code and both phones have internet. '
    + 'If the pillion is on your hotspot with no signal, tap "No signal? Pair by offline QR" below.', 40000);
  await S.signal.send({ type: 'hello' });
}

// Link / QR for the pillion: opens BikeCom on "Join the rider" with the code filled in.
const roomLink = (code) => `${location.origin}${location.pathname}#room=${code}`;
function codeFromRoomLink(text) {
  const m = String(text).match(/[#&?]room=([A-Za-z0-9]{6})/) || String(text).trim().match(/^([A-Za-z0-9]{6})$/);
  return m ? normaliseCode(m[1]) : null;
}
const roomText = (code) => `Join my BikeCom intercom. Tap the link, or open BikeCom → I'm the Pillion → enter code ${code}`;
function shareRoomWhatsApp(code) { shareWhatsApp(`${roomText(code)}\n${roomLink(code)}`); }
async function shareRoom() {
  const code = $('#room-code').textContent;
  const url = roomLink(code);
  const text = `Join me on BikeCom. Code: ${code}`;
  if (navigator.share) {
    try { await navigator.share({ title: 'BikeCom', text, url }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  await navigator.clipboard?.writeText(`${text}\n${url}`);
  setStatus('Link copied. Send it to the pillion.');
}
function showJoinOnline(code) {
  show('join-online');
  setStatus('');
  if (code) $('#join-code').value = normaliseCode(code);
  $('#btn-join-qr').classList.remove('primary');
  highlightPillionJoin();
}
// Code first: "Join" is the main button once a full code is there; until then, so is "Scan".
function highlightPillionJoin() {
  const ready = normaliseCode($('#join-code').value).length === 6;
  $('#btn-join-go').classList.toggle('primary', ready);
  $('#btn-join-scan').classList.toggle('primary', !ready);
  if (current === 'join-online' && !S.signal) setSteps('pillionCode', ready ? 1 : 0);
}
async function scanRoom() {
  stopScan();
  $('#join-scan-box').hidden = false;
  setStatus("Point the camera at the rider's QR…");
  S.scanner = scanQr($('#join-scan-video'));
  let text;
  try { text = await S.scanner.promise; } catch (e) {
    $('#join-scan-box').hidden = true;
    if (e.message === 'cancelled') return;
    throw e;
  } finally { S.scanner = null; }
  $('#join-scan-box').hidden = true;
  // The rider may be showing an offline QR (no signal): switch to the offline swap with it.
  if (offerFromText(text)) return joinQr(offerFromText(text));
  const code = codeFromRoomLink(text);
  if (!code) return setStatus("That QR isn't a BikeCom rider code.");
  $('#join-code').value = code;
  highlightPillionJoin();
  await joinOnline();
}

async function onRiderMessage(m) {
  if (m.type === 'join') {
    // A pillion joined (or rejoined after a drop): start a fresh link.
    const session = crypto.randomUUID().slice(0, 8);
    S.session = session;
    const link = newLink(false);
    if (current !== 'call') { setStatus('Pillion found, connecting…'); setSteps('riderCode', 2); stuckHint(NOT_CONNECTING, 20000); }
    const sdp = await link.createOffer();
    if (S.session !== session) return; // a newer join arrived meanwhile
    await S.signal.send({ type: 'offer', session, sdp: await pack({ sdp }) });
  } else if (m.type === 'answer' && m.session === S.session && S.link) {
    const { sdp } = await unpack(m.sdp);
    await S.link.acceptAnswer(sdp);
  } else if (m.type === 'bye') {
    endCall('The pillion hung up.');
  }
}

async function joinOnline() {
  const code = normaliseCode($('#join-code').value);
  if (code.length !== 6) return setStatus(code ? 'The code has 6 letters/numbers.' : "Scan the rider's QR, or type their 6-letter code.");
  stopScan();
  S.role = 'pillion'; S.mode = 'online';
  await ensureMic();
  requestWake();
  setSteps('pillionCode', 2);
  saveActive({ kind: 'pair', mode: 'online', role: 'pillion', code });
  await readyRelay();
  try {
    await startOnlineSignal(code, onPillionMessage);
  } catch (e) {
    S.signal?.close(); S.signal = null;
    setSteps('pillionCode', 1);
    $('#btn-join-qr').classList.add('primary');
    throw new Error("Can't reach the internet to use the code. Check mobile data, or join the rider's hotspot and tap \u201cNo signal? Pair by offline QR\u201d below.");
  }
  setStatus('Looking for the rider…');
  stuckHint('Still looking? Check the rider\'s screen shows this same code and both phones have internet. '
    + 'No signal? Join the rider\'s hotspot and tap "No signal? Pair by offline QR".', 30000);
  await S.signal.send({ type: 'join' });
  // Keep knocking until the rider answers, backing off 5 s → 60 s to spare the relay's daily quota.
  // (The rider also says hello when it starts, which makes us knock straight away.)
  clearTimeout(S.joinRetry);
  let gap = 5000;
  const knock = () => {
    if (!S.signal || S.everConnected) return;
    if (!S.session) S.signal.send({ type: 'join' }).catch((e) => { if (current === 'join-online') setStatus('⚠️ ' + e.message); }); // no offer yet
    gap = Math.min(60000, gap * 1.5);
    S.joinRetry = setTimeout(knock, gap);
  };
  S.joinRetry = setTimeout(knock, gap);
}

async function onPillionMessage(m) {
  if (m.type === 'hello') {
    await S.signal.send({ type: 'join' });
  } else if (m.type === 'offer') {
    const { sdp } = await unpack(m.sdp);
    const reuse = S.link && m.session === S.session;
    S.session = m.session;
    const link = reuse ? S.link : newLink(false);
    if (current !== 'call') { setStatus('Rider found, connecting…'); stuckHint(NOT_CONNECTING, 20000); }
    const answer = await link.acceptOffer(sdp);
    if (S.session !== m.session) return;
    await S.signal.send({ type: 'answer', session: m.session, sdp: await pack({ sdp: answer }) });
  } else if (m.type === 'bye') {
    endCall('The rider hung up.');
  }
}

/* ---------------- GROUP call (online) ---------------- */

// The name box on the visible screen (home when hosting, the join screen when joining).
function groupName() {
  const el = document.querySelector(`#screen-${current} [data-name]`) || $('#group-name');
  const name = el.value.trim().slice(0, 20);
  document.querySelectorAll('[data-name]').forEach((o) => { o.value = name; });
  try { localStorage.setItem('bikecom-name', name); } catch { /* storage blocked: fine */ }
  return name;
}

const inviteLink = (code) => `${location.origin}${location.pathname}#group=${code}`;

async function startGroup(code, { host = false, id = null } = {}) {
  const name = groupName();
  try { localStorage.setItem('bikecom-team', code); } catch { /* storage blocked */ }
  S.role = 'member'; S.mode = 'group';
  S.relayError = null;
  await ensureMic();
  requestWake();
  S.relayWarning = await prepareRelay();
  $('#group-code').textContent = code;
  drawQr($('#invite-qr'), inviteLink(code));
  $('#invite').open = true;
  S.inviteClosed = false;
  $('#roster').innerHTML = '';
  $('#group-msg').hidden = true;
  show('group');
  setStatus('Connecting to relay…');
  S.group?.leave();
  const group = new GroupCall(code, S.stream, name, { host, id, avatar: currentUser()?.avatar || null });
  S.group = group;
  saveActive({ kind: 'group', mode: 'online', role: 'member', code, host, id: group.id });
  group.addEventListener('change', () => { if (S.group === group) renderGroup(); });
  group.addEventListener('track', (e) => { if (e.detail.kind === 'voice') S.gate?.addRemote(e.detail.track); });
  newQueue(group.id, name || 'Rider ' + group.id.slice(0, 3).toUpperCase(), {
    members: () => group.memberIds(),
    hostId: () => group.hostId(),
    reachable: () => group.reachableIds(),
    send: (id, msg) => group.sendTo(id, msg),
    setMusicTrack: (track) => group.setMusicTrack(track),
  });
  group.addEventListener('data', (e) => S.queue?.onMessage(e.detail.from, e.detail.msg));
  group.addEventListener('members', () => S.queue?.membersChanged());
  group.addEventListener('blocked', () => { $('#btn-g-unblock').hidden = false; });
  group.addEventListener('relayerror', (e) => { if (S.group === group) { S.relayError = e.detail; renderGroup(); } });
  await group.start();
  renderGroup();
}

// Host: make a new code and open the call; the call screen shows the code, invite QR and share button.
// (Under the hood everyone is equal, so the call keeps going even if the host leaves.)
const hostTeam = () => startGroup(newRoomCode(), { host: true });

// Join: scan the host's invite QR, or type the code.
function showTeamJoin(code) {
  show('team-join');
  setStatus('');
  if (code) $('#team-code').value = normaliseCode(code);
  else try { $('#team-code').value = normaliseCode(localStorage.getItem('bikecom-team')); } catch { /* storage blocked */ }
  highlightJoin();
  setSteps('teamJoin', code ? 1 : 0);
}
// Highlight "Join" once a full code is there; otherwise "Scan" is the main action.
function highlightJoin() {
  const ready = normaliseCode($('#team-code').value).length === 6;
  $('#btn-team-go').classList.toggle('primary', ready);
  $('#btn-team-scan').classList.toggle('primary', !ready);
}

async function joinTeam() {
  const code = normaliseCode($('#team-code').value);
  if (code.length !== 6) {
    $('#team-code').focus();
    return setStatus(code ? 'The team code has 6 letters/numbers.' : 'Scan the invite QR, or type the 6-letter code from the host.');
  }
  stopScan();
  await startGroup(code);
}

// Accepts an invite link ("…#group=ABC123") or a bare code.
function codeFromInvite(text) {
  const m = String(text).match(/[#&?]group=([A-Za-z0-9]{6})/) || String(text).trim().match(/^([A-Za-z0-9]{6})$/);
  return m ? normaliseCode(m[1]) : null;
}

async function scanInvite() {
  stopScan();
  $('#team-scan-box').hidden = false;
  setStatus("Point the camera at the host's invite QR…");
  S.scanner = scanQr($('#team-scan-video'));
  let text;
  try { text = await S.scanner.promise; } catch (e) {
    $('#team-scan-box').hidden = true;
    if (e.message === 'cancelled') return;
    throw e;
  } finally { S.scanner = null; }
  $('#team-scan-box').hidden = true;
  const code = codeFromInvite(text);
  if (!code) return setStatus("That QR isn't a BikeCom team invite.");
  $('#team-code').value = code;
  await joinTeam();
}

function shareInviteWhatsApp() {
  const code = $('#group-code').textContent;
  shareWhatsApp(`Join my BikeCom team call. Tap the link, or open BikeCom → Group call → Join a team call → code ${code}\n${inviteLink(code)}`);
}
async function shareInvite() {
  const code = $('#group-code').textContent;
  const url = inviteLink(code);
  const text = `Join my BikeCom team call. Code: ${code}`;
  if (navigator.share) {
    try { await navigator.share({ title: 'BikeCom team call', text, url }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  await navigator.clipboard?.writeText(`${text}\n${url}`);
  setStatus('Invite link copied. Paste it to your riders.');
}

const STATE_LABEL = {
  connected: 'Connected', connecting: 'Connecting…', new: 'Connecting…',
  disconnected: 'Signal lost, reconnecting…', failed: 'Reconnecting…', closed: 'Reconnecting…',
};
function renderGroup() {
  const g = S.group;
  if (!g) return;
  const people = g.roster();
  const total = people.length;
  const ok = g.connectedCount;

  const ul = $('#roster');
  ul.replaceChildren();
  const q = S.queue;
  const dj = q?.state.now?.owner;
  const addRow = ({ id, name, state, level, host, toggle, avatar }) => {
    const li = document.createElement('li');
    li.style.setProperty('--who', colorFor(id));
    const av = document.createElement('span'); av.className = 'avatar';
    if (isAvatar(avatar)) { av.classList.add('pic'); av.innerHTML = avatarSvg(avatar); } // fixed list only
    else av.textContent = (name || '?').trim().charAt(0).toUpperCase();
    const dot = document.createElement('span'); dot.className = 'dot ' + level;
    av.append(dot);
    const who = document.createElement('span'); who.className = 'who'; who.textContent = name;
    if (host) { const b = document.createElement('small'); b.className = 'badge'; b.textContent = 'Host'; who.append(' ', b); }
    const st = document.createElement('span'); st.className = 'st'; st.textContent = state;
    li.append(av, who, st);
    if (toggle) li.append(toggle);
    ul.append(li);
  };
  const me = S.muted ? 'Mic muted' : S.speaking ? 'Speaking' : S.speaking === false ? 'Quiet' : 'Mic on';
  addRow({ id: g.id, name: (g.name || 'You') + ' (you)', state: me + (g.id === dj ? ' · ♫' : ''), level: S.muted ? 'bad' : 'ok', host: g.host, avatar: g.avatar });
  for (const p of people) {
    // The host gets a ♫ on/off button per rider: may they use the music controls?
    let toggle = null;
    if (q?.isHost && !p.host) {
      const allowed = q.canControl(p.id);
      toggle = document.createElement('button');
      toggle.className = 'perm' + (allowed ? ' on' : '');
      toggle.textContent = allowed ? '♫ on' : '♫ off';
      toggle.title = allowed ? 'Can control the music. Tap to turn off.' : "Can't control the music. Tap to allow.";
      toggle.onclick = () => q.setBlocked(p.id, allowed);
    }
    addRow({ id: p.id, name: p.name, state: (STATE_LABEL[p.state] || p.state) + (p.id === dj ? ' · ♫' : ''),
      level: p.state === 'connected' ? 'ok' : 'warn', host: p.host, toggle, avatar: p.avatar });
  }
  renderMusic();

  let text, level;
  if (!total) { text = 'Waiting for others to join…'; level = 'warn'; }
  else { text = `${ok} of ${total} connected`; level = ok === total ? 'ok' : ok ? 'warn' : 'bad'; }
  if (current === 'group') setStatus(total ? text : 'Share the code. Waiting for others to join…');
  renderRide('Group · ' + text, level);

  // Fold the invite away once someone has joined (riders can open it again to invite more).
  if (ok > 0 && !S.inviteClosed) { $('#invite').open = false; S.inviteClosed = true; }

  const msg = $('#group-msg');
  const blocked = people.some((p) => p.state === 'failed' || p.stuck) && !hasRelay();
  if (S.relayError) {
    msg.textContent = '⚠️ ' + S.relayError.message;
    msg.hidden = false;
  } else if (blocked) {
    msg.textContent = '⚠️ ' + NO_DIRECT_PATH.replace('These phones', 'Some phones');
    msg.hidden = false;
  } else if (S.relayWarning) {
    msg.textContent = '⚠️ ' + S.relayWarning;
    msg.hidden = false;
  } else if (total + 1 > CONFIG.groupSoftMax) {
    msg.textContent = `${total + 1} people in the group. Each phone sends its voice to everyone, so with this many the sound may break up on weak mobile data.`;
    msg.hidden = false;
  } else if (!navigator.onLine) {
    msg.textContent = 'No internet. Members who drop out will reconnect when signal returns.';
    msg.hidden = false;
  } else {
    msg.hidden = true;
  }
}

/* ---------------- shared music queue ---------------- */
// Like a Spotify Jam with songs on the phones: everyone can add songs from their own phone; the
// queue plays in order, and each song streams from its owner's phone (see musicqueue.js).

const musicAudio = $('#music-audio');
const musicSink = new MusicSink(musicAudio); // rider ⇄ pillion: in sync, mutable on this phone (musicsync.js)
function playMusicIn(track, receiver) {
  musicSink.muted = !!S.queue?.localMuted;
  musicSink.attach(track, receiver).catch(() => { $('#btn-unblock').hidden = false; });
  syncPairMusic();
}
async function syncPairMusic() {
  if (!S.link || S.link.state !== 'connected' || S.mode === 'group') return;
  const info = await S.link.pathInfo().catch(() => null);
  await musicSink.sync(info?.rttMs ?? 0);
}

// Mute the music on this phone only (Pause is for everyone).
function setMusicMuted(muted) {
  S.queue?.setLocalMuted(muted);
  musicSink.setMuted(muted);
  S.group?.setMusicMuted(muted);
  renderMusic();
}

const otherRole = () => (S.role === 'rider' ? 'pillion' : 'rider');

// Each rider's color, the same on every phone. Rider ⇄ pillion: fixed. Team call: each member keeps
// a color nobody else in the call uses and announces it (group.js).
const FIXED_COLORS = { rider: RIDER_COLORS[0], pillion: RIDER_COLORS[1] };
function colorFor(id) {
  if (FIXED_COLORS[id]) return FIXED_COLORS[id];
  return S.group?.colorOf(id) || 'var(--muted)';
}

function newQueue(myId, myName, transport) {
  S.queue?.close();
  const q = new MusicQueue(myId, myName, transport);
  q.addEventListener('change', () => { if (S.queue === q) { renderMusic(); renderGroup(); } });
  q.addEventListener('blocked', () => { $('#btn-unblock').hidden = false; $('#btn-g-unblock').hidden = false; });
  S.queue = q;
  renderMusic();
  return q;
}

function newPairQueue() {
  return newQueue(S.role, S.role === 'rider' ? 'Rider' : 'Pillion', {
    members: () => (S.link ? [otherRole()] : []),
    hostId: () => 'rider', // rider ⇄ pillion: the rider is the host
    reachable: () => (S.link?.dataOpen ? [otherRole()] : []),
    send: (id, msg) => S.link?.sendData(msg),
    setMusicTrack: (track) => S.link?.setMusicTrack(track),
  });
}

const all = (sel, fn) => document.querySelectorAll(sel).forEach(fn);

function renderMusic() {
  const q = S.queue;
  const st = q?.state;
  const now = st?.now;
  const next = st?.queue || [];
  const played = st?.history || []; // already played (dimmed); tap one to hear it again
  const byText = (e) => (e.owner === q.me ? 'Added by you' : 'Added by ' + e.by);
  const allowed = !q || q.canControl();

  let sub = 'Add songs from your phone. Everyone can add to the list.';
  if (now) sub = (now.owner === q.me ? 'Playing from your phone' : byText(now)) + (st.paused ? ' · paused for everyone' : '');
  all('[data-music]', (el) => el.classList.toggle('on', !!now && !st.paused));
  all('[data-music-title]', (el) => { el.textContent = now ? now.title : 'Music'; });
  all('[data-music-sub]', (el) => { el.textContent = sub; });
  all('[data-music-now]', (el) => { el.hidden = !now; });
  all('[data-music-toggle]', (el) => {
    const short = el.classList.contains('play');
    el.textContent = st?.paused ? (short ? '▶' : '▶ Resume') : (short ? '⏸' : '⏸ Pause');
    el.setAttribute('aria-label', st?.paused ? 'Resume music for everyone' : 'Pause music for everyone');
  });
  all('[data-music-prev]', (el) => { el.disabled = !allowed || !st?.history.length; });
  all('[data-music-next]', (el) => { el.disabled = !allowed || !now; });
  all('[data-music-toggle]', (el) => { el.disabled = !allowed || (!now && !st?.history.length); });
  all('[data-music-vol]', (el) => { el.disabled = !allowed; });
  all('[data-music-locked]', (el) => { el.hidden = allowed; });
  const muted = !!q?.localMuted;
  all('[data-music-mute]', (el) => {
    el.hidden = !now;
    el.classList.toggle('muted', muted);
    el.textContent = el.classList.contains('round') ? (muted ? '🔇' : '🔈') : (muted ? '🔇 Unmute on my phone' : '🔈 Mute on my phone');
    el.setAttribute('aria-label', muted ? 'Unmute music on this phone' : 'Mute music on this phone only');
  });

  // One list, top to bottom: played (dimmed) → now playing → up next (new songs go last).
  // Each song shows its rider's color; tap a song to play it (if the host allows you to).
  const row = (e, cls, mark, removable) => {
    const li = document.createElement('li');
    li.className = cls + (allowed && cls !== 'now' ? ' tappable' : '');
    li.style.setProperty('--who', colorFor(e.owner));
    if (allowed && cls !== 'now') { li.dataset.jump = e.id; li.title = 'Play this song now'; }
    const n = document.createElement('span'); n.className = 'n'; n.textContent = mark;
    const t = document.createElement('span'); t.className = 't';
    const b = document.createElement('b'); b.textContent = e.title;
    const by = document.createElement('small'); by.textContent = byText(e);
    t.append(b, by);
    li.append(n, t);
    if (removable && allowed) {
      const x = document.createElement('button'); x.textContent = '×'; x.dataset.remove = e.id;
      x.setAttribute('aria-label', 'Remove ' + e.title);
      li.append(x);
    }
    return li;
  };
  const items = q ? [
    ...played.map((e) => row(e, 'played', '✓', false)),
    ...(now ? [row(now, 'now', '♫', false)] : []),
    ...next.map((e, i) => row(e, 'next', String(i + 1), true)),
  ] : [];
  all('[data-music-queue]', (ol, i) => {
    ol.replaceChildren(...(i ? items.map((li) => li.cloneNode(true)) : items));
    // Keep the playing song in view when it changes (the played list can get long).
    if (now && ol.dataset.nowId !== now.id) {
      ol.dataset.nowId = now.id;
      const cur = ol.querySelector('li.now');
      if (cur) ol.scrollTop = Math.max(0, cur.offsetTop - ol.offsetTop - 60);
    }
  });
  all('[data-music-settings]', (el) => { el.hidden = !now && !next.length; });
  all('[data-music-vol]', (el) => { if (st && document.activeElement !== el) el.value = Math.round(st.volume * 100); });

  // Ride mode: big previous / pause-resume / next buttons (for everyone).
  $('#ride-music').hidden = !now;
  $('#ride-song').textContent = now ? now.title + (st.paused ? ' · paused' : '') : '';

  updateMediaSession();
}

/* ---------------- hands-free: Bluetooth buttons ---------------- */
// Headset buttons, Bluetooth handlebar remotes and the lock screen send "media button" actions to
// whichever app the phone treats as the music player. Phones only pick a page that is itself playing
// a media file, so during a call every phone loops a tiny silent sound. That way any rider's remote
// controls the music for everyone, even on phones that are only listening. Remotes that act as a
// keyboard send media keys, which are handled too.

let keepAlive = null;
function silentWavUrl() {
  const rate = 8000, n = rate; // 1 s of 8 kHz 16-bit mono silence
  const v = new DataView(new ArrayBuffer(44 + n * 2));
  const str = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, n * 2, true);
  return URL.createObjectURL(new Blob([v.buffer], { type: 'audio/wav' }));
}
function startMediaButtons() {
  if (!keepAlive) {
    keepAlive = new Audio(silentWavUrl());
    keepAlive.loop = true;
    keepAlive.setAttribute('playsinline', '');
  }
  keepAlive.play().catch(() => { /* retried on the next tap */ });
  updateMediaSession();
}
function stopMediaButtons() {
  keepAlive?.pause();
  updateMediaSession();
}

const ACTION_LABEL = { play: 'Play', pause: 'Pause', playpause: 'Play/Pause', nexttrack: 'Next', previoustrack: 'Previous' };
function mediaAction(action) {
  if (S.btTest) return btTestGot(action);
  const q = S.queue;
  if (!q || !q.canControl()) return; // the host turned music controls off for this rider
  if (action === 'play') q.play();
  else if (action === 'pause') { if (q.state.now) q.setPaused(true); }
  else if (action === 'playpause') q.togglePause();
  else if (action === 'nexttrack') q.skip();
  else if (action === 'previoustrack') q.prev();
}

function updateMediaSession() {
  if (!('mediaSession' in navigator)) return;
  const ms = navigator.mediaSession;
  const set = (action, fn) => { try { ms.setActionHandler(action, fn); } catch { /* unsupported action */ } };
  const inCall = !!S.queue && !!keepAlive && !keepAlive.paused;
  const st = S.queue?.state;
  const now = st?.now;
  if (inCall) {
    if (window.MediaMetadata) {
      ms.metadata = new MediaMetadata(now
        ? { title: now.title, artist: 'Added by ' + now.by + ' · BikeCom' }
        : { title: 'BikeCom music', artist: 'Add songs to the list' });
    }
    ms.playbackState = now && !st.paused ? 'playing' : 'paused';
    for (const a of ['play', 'pause', 'nexttrack', 'previoustrack']) set(a, () => mediaAction(a));
    // Floating window: mute and hang-up buttons, and auto-float when the user leaves the page.
    set('togglemicrophone', () => setMuted(!S.muted));
    set('hangup', () => endCall(null));
    if (FLOAT) set('enterpictureinpicture', () => { floatCard.open().catch((e) => console.warn('Float failed', e)); });
    setMicActive();
  } else {
    ms.metadata = null;
    ms.playbackState = 'none';
    for (const a of ['play', 'pause', 'nexttrack', 'previoustrack', 'togglemicrophone', 'hangup', 'enterpictureinpicture']) set(a, null);
  }
}

function setMicActive() {
  try { navigator.mediaSession?.setMicrophoneActive?.(!S.muted); } catch { /* unsupported */ }
}

/* ---------------- floating window (Picture-in-Picture) ---------------- */
// A status card that floats over other apps (Maps…). See js/float.js. Its buttons are the Media
// Session actions above: music play/pause/next/previous, plus mic mute and hang up.

function floatInfo() {
  const info = { muted: S.muted };
  const g = S.group;
  if (g) {
    const total = g.roster().length;
    const ok = g.connectedCount;
    if (!total) Object.assign(info, { state: 'Waiting for riders', level: 'warn' });
    else if (ok === total) Object.assign(info, { state: 'Connected', level: 'ok' });
    else if (ok) Object.assign(info, { state: 'Reconnecting', level: 'warn' });
    else Object.assign(info, { state: 'Signal lost', level: 'bad' });
    info.route = 'Team call';
    if (total) info.team = `${ok} of ${total} connected`;
  } else {
    const st = S.link?.state;
    if (st === 'connected') Object.assign(info, { state: 'Connected', level: 'ok' });
    else if (st === 'disconnected') Object.assign(info, { state: 'Signal lost', level: 'bad' });
    else Object.assign(info, { state: S.everConnected ? 'Reconnecting' : 'Connecting', level: 'warn' });
    info.route = { local: 'Local Wi-Fi', internet: 'Internet', relay: 'Relay' }[S.route] || '';
  }
  const other = g ? 'Others' : S.role === 'rider' ? 'Pillion' : 'Rider';
  const me = !!S.speaking && !S.muted;
  const them = S.remoteSpeaking;
  info.talkOn = me || them;
  info.talk = me && them ? `You + ${other.toLowerCase()} talking` : me ? 'You are talking' : them ? `${other} talking` : 'Quiet';
  const now = S.queue?.state?.now;
  info.song = now ? { title: now.title, paused: !!S.queue.state.paused } : null;
  return info;
}

const FLOAT = FloatCard.supported;
const floatCard = FLOAT ? new FloatCard($('#float-video'), floatInfo) : null;
function renderFloatButtons() {
  all('[data-float]', (b) => {
    b.hidden = !FLOAT;
    const on = !!floatCard?.floating;
    b.classList.toggle('on', on);
    b.textContent = on ? 'Close float' : 'Float';
  });
}
if (FLOAT) {
  floatCard.addEventListener('change', renderFloatButtons);
  // Floating window closed: check the link, the same as when the page becomes visible again.
  floatCard.addEventListener('close', () => { checkHealth(); updatePath(); });
}
all('[data-float]', (b) => {
  b.onclick = (e) => {
    e.stopPropagation(); // in Ride mode, don't also exit Ride mode
    if (floatCard.floating) floatCard.close();
    else floatCard.open().catch(fail);
  };
});
renderFloatButtons();

// Remotes that pair as a keyboard send media keys instead.
const MEDIA_KEYS = { MediaPlayPause: 'playpause', MediaPlay: 'play', MediaPause: 'pause', MediaTrackNext: 'nexttrack', MediaTrackPrevious: 'previoustrack' };
document.addEventListener('keydown', (e) => {
  const action = MEDIA_KEYS[e.key];
  if (!action || !S.queue) return;
  e.preventDefault();
  mediaAction(action);
});

// "Test Bluetooth button": for 20 s, report button presses instead of acting on them.
function btStatus(text) { all('[data-bt-status]', (el) => { el.textContent = text; }); }
function btTestStart() {
  clearTimeout(S.btTest);
  startMediaButtons();
  btStatus('Press play/pause, next or previous on your remote or headset now…');
  S.btSeen = new Set();
  S.btTest = setTimeout(() => {
    S.btTest = null;
    btStatus(S.btSeen.size
      ? `Works ✓ BikeCom received: ${[...S.btSeen].join(', ')}.`
      : 'Nothing received. Check the remote is connected to this phone and has music buttons (play/next). '
        + "Camera-shutter remotes only send volume keys, which browsers can't use.");
  }, 20000);
}
function btTestGot(action) {
  S.btSeen.add(ACTION_LABEL[action] || action);
  btStatus(`Got “${ACTION_LABEL[action] || action}” ✓ Your button works with BikeCom. (Testing for a few more seconds…)`);
}

function pickSongs() {
  if (!S.queue) return;
  S.queue.ensurePlayer(); // inside the tap, so this phone may play its songs later
  $('#music-files').value = '';
  $('#music-files').click();
}

$('#music-files').addEventListener('change', (e) => guard(() => {
  if (e.target.files.length) S.queue?.addFiles(e.target.files);
})());
all('[data-music-add]', (b) => { b.onclick = pickSongs; });
all('[data-music-mute]', (b) => { b.onclick = (e) => { e.stopPropagation(); setMusicMuted(!S.queue?.localMuted); }; });
all('[data-bt-test]', (b) => { b.onclick = btTestStart; });
all('[data-music-toggle]', (b) => { b.onclick = (e) => { e.stopPropagation(); S.queue?.togglePause(); }; });
all('[data-music-next]', (b) => { b.onclick = (e) => { e.stopPropagation(); S.queue?.skip(); }; });
all('[data-music-prev]', (b) => { b.onclick = (e) => { e.stopPropagation(); S.queue?.prev(); }; });
all('[data-music-queue]', (ol) => {
  ol.addEventListener('click', (e) => {
    const rm = e.target.closest('[data-remove]')?.dataset.remove;
    if (rm) return S.queue?.remove(rm);
    const jump = e.target.closest('[data-jump]')?.dataset.jump;
    if (jump) S.queue?.jump(jump);
  });
});
all('[data-music-vol]', (r) => {
  r.addEventListener('input', () => all('[data-music-vol]', (o) => { if (o !== r) o.value = r.value; }));
  r.addEventListener('change', () => S.queue?.set('volume', Number(r.value) / 100)); // sent when released
});
$('#ride-music').addEventListener('click', (e) => e.stopPropagation()); // taps near the buttons don't exit ride mode

/* ---------------- OFFLINE (QR) pairing ---------------- */

// Short code when possible (~130 chars, easy QR), full description otherwise.
async function offlineCode(t, sdp) {
  return compactSdp(sdp, t) || pack({ t, sdp });
}

// "Send code" (share sheet: Quick Share / AirDrop work with no internet) and "Paste code".
function updateCodeActions() {
  const hasCode = !$('#qr-box').hidden && !!$('#qr-text-out').value;
  $('#btn-share').hidden = !hasCode;
  $('#btn-paste').hidden = !S.qrHandler;
  $('#code-actions').hidden = !hasCode && !S.qrHandler;
}
async function shareCode() {
  const code = $('#qr-text-out').value;
  if (navigator.share) {
    // The rider's code goes as a link, so tapping it opens BikeCom with the code filled in.
    const data = S.role === 'rider' ? { text: 'BikeCom pairing code (tap the link):', url: offerLink(code) } : { text: code };
    try { await navigator.share(data); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  await navigator.clipboard?.writeText(code);
  setStatus('Code copied. Send it to the other phone any way you like, then they tap "Paste code".');
}
async function pasteCode() {
  let text = '';
  try { text = await navigator.clipboard.readText(); } catch { /* blocked: fall back to the text box */ }
  if (!text.trim()) {
    document.querySelector('#screen-qr details').open = true;
    $('#qr-text-in').focus();
    return setStatus('Paste the code into the box below, then tap "Use pasted code".');
  }
  await handleCode(text);
}

// The rider's offline QR is a link: the pillion can scan it with the normal camera app and BikeCom opens
// with the code in it (works with no internet once BikeCom has been opened on that phone before).
const offerLink = (code) => `${location.origin}${location.pathname}#o=${code}`;
function offerFromText(text) {
  const m = String(text).match(/[#&]o=([A-Za-z0-9_-]+)/);
  return m ? m[1] : null;
}
function qrShow(code, step, { asLink = false } = {}) {
  stopScan();
  drawQr($('#qr-canvas'), asLink ? offerLink(code) : code);
  $('#qr-box').hidden = false;
  $('#code-out').hidden = false;
  $('#qr-text-out').value = code;
  $('#qr-step').textContent = step;
  updateCodeActions();
  console.log(`[BikeCom] QR payload: ${code.length} chars`);
}
function qrAction(label, handler) {
  const btn = $('#btn-qr-action');
  btn.hidden = !label;
  btn.textContent = label || '';
  btn.onclick = label ? guard(startScan) : null;
  S.qrHandler = handler;
  updateCodeActions();
}
async function startScan() {
  $('#qr-box').hidden = true;
  $('#code-out').hidden = true;
  $('#scan-box').hidden = false;
  $('#btn-qr-action').hidden = true;
  setStatus('Point the camera at the other phone\'s QR code…');
  if (S.role === 'rider') setSteps('riderQr', 1);
  S.scanner = scanQr($('#scan-video'));
  let text;
  try { text = await S.scanner.promise; } catch (e) {
    if (e.message === 'cancelled') return;
    $('#scan-box').hidden = true;
    $('#btn-qr-action').hidden = false;
    throw e;
  }
  $('#scan-box').hidden = true;
  await handleCode(text);
}
function stopScan() {
  S.scanner?.stop(); S.scanner = null;
  for (const id of ['#scan-box', '#team-scan-box', '#join-scan-box']) $(id).hidden = true;
}
async function handleCode(text) {
  if (!S.qrHandler) return;
  text = offerFromText(text) || String(text).trim();
  let data;
  try { data = isCompact(text) ? expandSdp(text) : await unpack(text); } catch { throw new Error("That isn't a BikeCom code. Try again."); }
  await S.qrHandler(data);
}

async function hostQr(note = '') {
  S.role = 'rider'; S.mode = 'offline';
  S.signal?.close(); S.signal = null;
  clearTimeout(S.joinRetry);
  await ensureMic();
  requestWake();
  show('qr');
  setSteps('riderQr', 0);
  saveActive({ kind: 'pair', mode: 'offline', role: 'rider' });
  $('#qr-box').hidden = $('#code-out').hidden = true;
  $('#qr-text-out').value = $('#qr-text-in').value = '';
  $('#qr-step').textContent = 'Preparing…';
  qrAction(null, null);
  setStatus('');
  const link = newLink(true);
  const sdp = await link.createOffer();
  qrShow(await offlineCode('o', sdp), "Let the pillion scan this QR (or send them the code). Then scan the pillion's QR.", { asLink: true });
  if (note) setStatus(note);
  qrAction("Scan pillion's code", async (data) => {
    if (data.t !== 'a') throw new Error("That's not the pillion's answer code.");
    await link.acceptAnswer(data.sdp);
    setSteps('riderQr', 2);
    setStatus('Connecting…');
    stuckHint(HOTSPOT_STUCK, 15000);
  });
}

const HOTSPOT_STUCK = "Not connecting? The pillion's phone must be connected to the rider's hotspot (Wi-Fi), "
  + 'and stay on it even if it says "No internet". Check that, then tap Cancel and pair again.';

// offer: the rider's code when it's already known (opened from the rider's QR link, or scanned on the code screen).
async function joinQr(offer = null) {
  S.role = 'pillion'; S.mode = 'offline';
  S.signal?.close(); S.signal = null;
  clearTimeout(S.joinRetry);
  await ensureMic();
  requestWake();
  show('qr');
  setSteps('pillionQr', 0);
  saveActive({ kind: 'pair', mode: 'offline', role: 'pillion' });
  $('#qr-box').hidden = $('#code-out').hidden = true;
  $('#qr-text-out').value = $('#qr-text-in').value = '';
  $('#qr-step').textContent = "Scan the rider's QR, or paste the code they sent you.";
  setStatus('');
  qrAction("Scan rider's code", async (data) => {
    if (data.t !== 'o') throw new Error("That's not the rider's code.");
    const link = newLink(true);
    $('#qr-step').textContent = 'Preparing your code…';
    const sdp = await link.acceptOffer(data.sdp);
    setSteps('pillionQr', 1);
    qrShow(await offlineCode('a', sdp), 'Now let the rider scan this QR (or send the code back to them).');
    qrAction(null, null);
    setStatus('Waiting for the rider to scan…');
    stuckHint(HOTSPOT_STUCK, 45000);
  });
  if (offer) await handleCode(offer);
}

/* ---------------- OFFLINE: hotspot setup checklist ---------------- */

function setupSkipped() { try { return localStorage.getItem('bikecom-offline-setup') === 'skip'; } catch { return false; } }
// Offline mode: hotspot checklist first, then the 6-character code (if there's any signal),
// with the QR swap as the backup.
const offlinePair = (role) => (role === 'rider' ? hostOnline(undefined, { qrFallback: true }) : showJoinOnline());
// qr: go to the QR swap after the checklist (the "No signal? Pair by offline QR" buttons).
function startOffline(role, { qr = false } = {}) {
  const next = () => (qr ? (role === 'rider' ? hostQr() : joinQr()) : offlinePair(role));
  if (setupSkipped() || S.setupSeen) return next();
  S.setupRole = role;
  S.setupNext = next;
  show('offline-setup');
  document.querySelectorAll('[data-setup]').forEach((el) => { el.hidden = el.dataset.setup !== role; });
  $('#setup-skip').checked = false;
  // Android Chrome can tell whether this phone is on Wi-Fi; the pillion needs to be.
  const type = navigator.connection?.type;
  const net = $('#setup-net');
  net.hidden = role !== 'pillion' || !type || type === 'unknown';
  if (!net.hidden) {
    net.textContent = type === 'wifi'
      ? "✓ This phone is on Wi-Fi. Make sure it's the rider's hotspot."
      : "This phone isn't on Wi-Fi yet. Join the rider's hotspot first (step 1).";
  }
}
$('#btn-setup-go').onclick = guard(() => {
  try { if ($('#setup-skip').checked) localStorage.setItem('bikecom-offline-setup', 'skip'); } catch { /* storage blocked */ }
  S.setupSeen = true;
  return S.setupNext();
});

/* ---------------- end call ---------------- */

// Online rider ⇄ pillion: the code + QR stay on the call screen, so a phone that dropped or reloaded can come back.
function renderCallInvite() {
  const code = S.mode === 'online' ? S.active?.code : null;
  $('#call-invite').hidden = !code;
  if (!code || $('#call-code').textContent === code) return;
  $('#call-code').textContent = code;
  drawQr($('#call-qr'), roomLink(code));
  $('#call-invite').open = false;
}

function endCall(reason) {
  clearActive();
  stuckHint(null);
  $('#call-invite').hidden = true;
  $('#call-code').textContent = '';
  if (S.signal && reason == null) S.signal.send({ type: 'bye' }).catch(() => {});
  // Tell the other phone we hung up, also when offline (data channel); give it a moment to go out.
  const saidBye = reason == null && S.link?.sendData({ t: 'bye' });
  const oldLink = S.link;
  clearTimeout(S.joinRetry);
  stopScan();
  S.queue?.close(); S.queue = null;
  clearTimeout(S.btTest); S.btTest = null; btStatus('');
  floatCard?.stop();
  stopMediaButtons();
  musicSink.close();
  S.group?.leave(); S.group = null;
  $('#btn-g-unblock').hidden = true;
  $('#group-msg').hidden = true;
  if (saidBye) setTimeout(() => oldLink.close(), 300); else oldLink?.close();
  S.link = null;
  S.signal?.close(); S.signal = null;
  S.raw?.getTracks().forEach((t) => t.stop()); S.raw = null;
  S.gate?.close(); S.gate = null;
  S.stream = null; S.speaking = null; S.remoteSpeaking = false; S.route = null;
  remoteAudio.srcObject = null;
  S.everConnected = false; S.session = null;
  setMuted(false);
  $('#ride').hidden = true;
  $('#call-path').textContent = '';
  releaseWake();
  show('home');
  if (reason) $('#mode-hint').textContent = reason;
}

/* ---------------- wire up buttons ---------------- */

$('#btn-host').onclick = guard(() => (selectedMode() === 'online' ? hostOnline() : startOffline('rider')));
$('#btn-join').onclick = guard(() => (selectedMode() === 'offline' ? startOffline('pillion') : showJoinOnline()));
$('#btn-join-scan').onclick = guard(scanRoom);
$('#btn-room-share').onclick = guard(shareRoom);
$('#btn-room-wa').onclick = () => shareRoomWhatsApp($('#room-code').textContent);
$('#btn-call-wa').onclick = () => shareRoomWhatsApp($('#call-code').textContent);
$('#btn-invite-wa').onclick = shareInviteWhatsApp;
$('#btn-host-qr').onclick = guard(() => startOffline('rider', { qr: true }));
$('#btn-join-qr').onclick = guard(() => { stopScan(); return startOffline('pillion', { qr: true }); });
$('#btn-resume-no').onclick = () => { clearActive(); show('home'); };
$('#btn-join-go').onclick = guard(joinOnline);
$('#join-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') guard(joinOnline)(); });
document.querySelectorAll('[data-name]').forEach((el) => el.addEventListener('input', () => {
  document.querySelectorAll('[data-name]').forEach((o) => { if (o !== el) o.value = el.value; });
}));
// Connection relay setting (home screen)
try { $('#relay-input').value = localStorage.getItem('bikecom-turn') || ''; } catch { /* storage blocked */ }
if (!$('#relay-input').value && relaySetting().trim() && relaySetting() !== '[]') $('#relay-status').textContent = 'Using the relay set up in the app (config.js).';
$('#btn-relay-test').onclick = async () => {
  const text = $('#relay-input').value.trim() || relaySetting();
  $('#relay-status').textContent = 'Testing…';
  const r = await testRelay(text);
  $('#relay-status').textContent = r.msg;
};
$('#btn-relay-save').onclick = () => {
  saveRelaySetting($('#relay-input').value);
  $('#relay-status').textContent = $('#relay-input').value.trim() ? 'Saved. Used from the next call.' : 'Cleared.';
};

// Tapping "BikeCom" in the header goes to the home page (asks first if that would end a call).
$('#home-link').addEventListener('click', (e) => {
  e.preventDefault();
  if (current === 'home') return;
  const inCall = current === 'call' || current === 'group';
  if (inCall && !confirm(current === 'group' ? 'Leave the team call and go to the home page?' : 'Hang up and go to the home page?')) return;
  endCall(null);
});

$('#btn-team-host').onclick = guard(hostTeam);
$('#btn-team-join').onclick = () => showTeamJoin();
$('#btn-team-go').onclick = guard(joinTeam);
$('#btn-team-scan').onclick = guard(scanInvite);
$('#btn-invite-share').onclick = guard(shareInvite);
$('#team-code').addEventListener('input', (e) => {
  e.target.value = normaliseCode(e.target.value);
  highlightJoin();
});
$('#team-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') guard(joinTeam)(); });
$('#join-code').addEventListener('input', (e) => { e.target.value = normaliseCode(e.target.value); highlightPillionJoin(); });
document.querySelectorAll('[data-cancel]').forEach((b) => { b.onclick = () => endCall(null); });

$('#btn-copy').onclick = () => {
  const t = $('#qr-text-out');
  navigator.clipboard?.writeText(t.value).catch(() => { t.select(); document.execCommand('copy'); });
};
$('#btn-share').onclick = guard(shareCode);
$('#btn-paste').onclick = guard(pasteCode);
$('#btn-paste-go').onclick = guard(() => handleCode($('#qr-text-in').value));

function setMuted(muted) {
  S.muted = muted;
  // Disable both the raw mic and the filtered track that every link shares.
  [S.raw, S.stream].forEach((s) => s?.getAudioTracks().forEach((t) => { t.enabled = !muted; }));
  document.querySelectorAll('[data-mute]').forEach((b) => {
    b.classList.toggle('muted', muted);
    b.textContent = muted ? 'Unmute mic' : 'Mute mic';
  });
  renderGate();
  renderGroup();
  setMicActive();
}
document.querySelectorAll('[data-gate]').forEach((b) => { b.onclick = cycleGate; });
document.querySelectorAll('[data-mute]').forEach((b) => { b.onclick = () => setMuted(!S.muted); });
document.querySelectorAll('[data-ride]').forEach((b) => { b.onclick = () => { $('#ride').hidden = false; }; });
$('#ride').onclick = () => { $('#ride').hidden = true; };
document.querySelectorAll('[data-hangup]').forEach((b) => { b.onclick = () => endCall(null); });
// Any tap wakes up audio the browser held back (e.g. after rejoining by itself on reload).
document.addEventListener('pointerdown', () => {
  S.gate?.resume();
  if (remoteAudio.srcObject && remoteAudio.paused) remoteAudio.play().catch(() => {});
}, { capture: true });
$('#btn-g-unblock').onclick = () => Promise.all([S.gate?.resume(), S.group?.resumeAudio(), S.queue?.player?.entryId ? S.queue.player.resume() : null]).then(() => { $('#btn-g-unblock').hidden = true; }).catch(fail);
$('#btn-unblock').onclick = () => Promise.all([S.gate?.resume(), remoteAudio.play(), musicAudio.srcObject ? musicSink.resume() : null, S.queue?.player?.entryId ? S.queue.player.resume() : null]).then(() => { $('#btn-unblock').hidden = true; }).catch(fail);
$('#btn-repair').onclick = guard(() => {
  S.everConnected = false;
  S.signal?.close(); S.signal = null;
  return S.role === 'rider' ? hostQr() : joinQr();
});

/* ---------------- start ---------------- */

/* ---------------- accounts: welcome (log in / guest) and account screens ---------------- */

function setNameEverywhere(name) {
  document.querySelectorAll('[data-name]').forEach((el) => { el.value = name; });
  try { localStorage.setItem('bikecom-name', name); } catch { /* storage blocked */ }
}
function renderUser() {
  const u = currentUser();
  const label = !u ? '' : u.type === 'account' ? (u.name || u.email) : (u.name ? u.name + ' (guest)' : 'Guest');
  const pic = isAvatar(u?.avatar) ? avatarSvg(u.avatar) : '';
  $('#user-btn').innerHTML = pic; // our own SVG, from a fixed list
  $('#user-btn').append((pic ? '' : '👤 ') + label);
  $('#user-btn').classList.toggle('no-pic', !pic);
  $('#user-btn').hidden = current !== 'home' || !u || !CONFIG.accountsOn;
  if (u?.type === 'account' && u.name) setNameEverywhere(u.name);
}
const authMode = () => document.querySelector('input[name=authmode]:checked').value;
function renderAuthForm() {
  const signup = authMode() === 'signup';
  document.querySelector('[data-signup-only]').hidden = !signup;
  $('#btn-auth').textContent = signup ? 'Create account' : 'Log in';
  $('#auth-pass').autocomplete = signup ? 'new-password' : 'current-password';
  $('#btn-forgot').hidden = signup;
  $('#auth-form').hidden = !accountsEnabled();
  $('#auth-off').hidden = accountsEnabled();
}
// "Continue with Google": Google's sign-in script is loaded only when the welcome screen opens online.
let googleScript = null;
function loadGoogle() {
  googleScript ||= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.onload = () => resolve(window.google);
    s.onerror = () => { googleScript = null; reject(new Error('Google sign-in could not load')); };
    document.head.appendChild(s);
  });
  return googleScript;
}
async function renderGoogleButton() {
  const show = googleEnabled() && navigator.onLine;
  $('#google-box').hidden = $('#google-or').hidden = !show;
  if (!show) return;
  try {
    const google = await loadGoogle();
    google.accounts.id.initialize({
      client_id: CONFIG.googleClientId,
      callback: (res) => guard(onGoogleCredential)(res.credential),
      ux_mode: 'popup',
      use_fedcm_for_button: true,
    });
    google.accounts.id.renderButton($('#google-btn'), {
      theme: 'filled_black', size: 'large', shape: 'pill', text: 'continue_with', logo_alignment: 'left',
      width: Math.min(400, $('#google-box').clientWidth || 320),
    });
  } catch (e) {
    console.warn('[google]', e);
    $('#google-box').hidden = $('#google-or').hidden = true;
  }
}
async function onGoogleCredential(credential) {
  setStatus('Logging in with Google…');
  const user = await signInWithGoogle(credential);
  setStatus('');
  afterLogin(user);
}

// Signed in: pick up a picture saved in the account (another phone); if there's none yet, open the picker.
async function afterLogin(user) {
  setNameEverywhere(user.name);
  user = (await refreshAccount().catch(() => null)) || user;
  if (user.avatar) {
    goHome();
    $('#mode-hint').textContent = `Hi ${user.name}! Pick how to connect below.`;
    return;
  }
  openAccount();
  $('#acct-who').textContent = `Welcome, ${user.name}! Choose your avatar. Others see it in group calls.`;
  $('#btn-acct-back').textContent = 'Skip for now';
}

function showWelcome() {
  show('welcome');
  renderAuthForm();
  renderGoogleButton();
  setStatus(accountsEnabled() && !navigator.onLine ? 'No internet: logging in needs internet once. You can continue as a guest.' : '');
}
function goHome() { show('home'); renderUser(); }

document.querySelectorAll('input[name=authmode]').forEach((r) => r.addEventListener('change', () => { renderAuthForm(); setStatus(''); }));
$('#auth-form').addEventListener('submit', (e) => {
  e.preventDefault();
  guard(async () => {
    const email = $('#auth-email').value, pass = $('#auth-pass').value;
    if (!email.trim() || !pass) return setStatus('Enter your email and password.');
    $('#btn-auth').disabled = true;
    setStatus(authMode() === 'signup' ? 'Creating your account…' : 'Logging in…');
    try {
      const user = authMode() === 'signup' ? await signUp($('#auth-name').value, email, pass) : await signIn(email, pass);
      $('#auth-pass').value = '';
      setStatus('');
      afterLogin(user);
    } finally { $('#btn-auth').disabled = false; }
  })();
});
$('#btn-forgot').onclick = guard(async () => {
  await resetPassword($('#auth-email').value);
  setStatus('Password reset email sent. Check your inbox (and spam folder).');
});
$('#btn-guest').onclick = () => {
  let name = '';
  try { name = localStorage.getItem('bikecom-name') || ''; } catch { /* storage blocked */ }
  continueAsGuest(name);
  goHome();
};
$('#user-btn').onclick = () => openAccount();
function openAccount() {
  const u = currentUser();
  if (!u) return showWelcome();
  show('account');
  $('#btn-acct-back').textContent = 'Back';
  $('#acct-who').textContent = u.type === 'account' ? `Logged in as ${u.email}` : 'You are using BikeCom as a guest.';
  try { $('#acct-name').value = u.name || localStorage.getItem('bikecom-name') || ''; } catch { $('#acct-name').value = u.name || ''; }
  renderAvatarGrid(u.avatar);
  $('#btn-acct-login').hidden = u.type === 'account' || !accountsEnabled();
  $('#btn-logout').hidden = u.type !== 'account';
}
// Picture picker: "no picture" plus every avatar; the chosen one is outlined.
let pickedAvatar = null;
function renderAvatarGrid(selected) {
  pickedAvatar = isAvatar(selected) ? avatarId(selected) : null;
  const grid = $('#avatar-grid');
  const choice = (id, label, inner) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-label', label);
    b.setAttribute('aria-checked', String(id === pickedAvatar));
    b.title = label;
    if (id) b.innerHTML = inner; else { b.className = 'none'; b.textContent = 'None'; }
    b.onclick = () => { renderAvatarGrid(id); };
    return b;
  };
  grid.replaceChildren(choice(null, 'No picture'), ...AVATARS.map((a) => choice(a.id, a.name, avatarSvg(a.id))));
}
$('#btn-acct-save').onclick = guard(async () => {
  const name = $('#acct-name').value.trim().slice(0, 20);
  if (!name) return setStatus('Type a name first.');
  $('#btn-acct-save').disabled = true;
  try { await saveProfile(name, pickedAvatar); } finally { $('#btn-acct-save').disabled = false; }
  setNameEverywhere(name);
  S.group?.setProfile(name, pickedAvatar);
  goHome();
  $('#mode-hint').textContent = `Saved: others will see you as ${name}.`;
});
$('#btn-acct-login').onclick = () => { signOut(); showWelcome(); };
$('#btn-logout').onclick = () => {
  if (!confirm('Log out of BikeCom on this phone?')) return;
  signOut();
  showWelcome();
};
$('#btn-acct-back').onclick = goHome;

/* ---------------- start ---------------- */

updateNet();
document.querySelector(`input[name=mode][value=${navigator.onLine ? 'online' : 'offline'}]`).checked = true;
updateModeHint();
try { const n = localStorage.getItem('bikecom-name') || ''; document.querySelectorAll('[data-name]').forEach((el) => { el.value = n; }); } catch { /* storage blocked */ }
renderUser();

{
  // What opened the page decides the first screen: a link from the other phone, then a call to rejoin,
  // then the welcome screen on a first visit.
  const roomCode = codeFromRoomLink(location.hash);
  const teamCode = codeFromInvite(location.hash);
  const offer = offerFromText(location.hash);
  if (location.hash) history.replaceState(null, '', location.pathname + location.search); // don't reuse on reload
  const rec = loadActive();
  const age = rec ? Date.now() - (rec.at || 0) : Infinity;
  if (offer) {
    // Opened from the rider's offline QR / link: start the offline swap with the rider's code.
    document.querySelector('input[name=mode][value=offline]').checked = true;
    updateModeHint();
    S.setupSeen = true;
    guard(joinQr)(offer);
  } else if (roomCode) {
    // Opened from the rider's QR / link: go straight to "Join the rider" with the code filled in.
    document.querySelector('input[name=mode][value=online]').checked = true;
    document.querySelector('input[name=kind][value=pair]').checked = true;
    updateModeHint();
    showJoinOnline(roomCode);
  } else if (teamCode) {
    // Opened from an invite link / QR: go straight to "Join team call" with the code filled in.
    document.querySelector('input[name=mode][value=online]').checked = true;
    document.querySelector('input[name=kind][value=group]').checked = true;
    updateModeHint();
    showTeamJoin(teamCode);
  } else if (rec && age < CONFIG.resumeAutoMs && rec.mode === 'online') {
    // Reloaded during an online call (or the browser dropped the page): rejoin by itself.
    showResume(rec);
    setStatus('Rejoining your call…');
    guard(async () => {
      await resumeCall(rec);
      // Started without a tap: the browser may hold sound and the mic filter until the screen is touched.
      if (S.gate?.ctx && S.gate.ctx.state !== 'running') {
        $('#btn-unblock').hidden = false;
        $('#btn-g-unblock').hidden = false;
      }
    })();
  } else if (rec && age < CONFIG.resumeAskMs) {
    showResume(rec);
  } else {
    if (rec) clearActive();
    if (!currentUser() && CONFIG.accountsOn) showWelcome(); // login paused while accountsOn is false
  }
}
// Account deleted or disabled elsewhere: back to the welcome screen (only if nothing else is going on).
if (CONFIG.accountsOn) refreshAccount().then((u) => { renderUser(); if (!u && current === 'home') showWelcome(); }).catch(() => {});
try { const g = localStorage.getItem('bikecom-gate'); if (GATE_MODES.includes(g)) S.gateMode = g; } catch { /* storage blocked */ }
renderGate();
renderMusic();
if (!window.isSecureContext) $('#mode-hint').textContent = '⚠️ Open this page over https (or localhost). Browsers block the mic on plain http.';
if (FAKE_MIC) { $('#net').textContent += ' · test tone'; window.bikecom = S; window.bikecomFloat = floatCard; } // debug handles in test mode

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW failed', e));
}
