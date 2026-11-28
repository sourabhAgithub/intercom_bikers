// BikeCom: screens, pairing flows, reconnect logic, wake lock and ride mode.
import { CONFIG } from './config.js';
import { getMic, VoiceLink } from './rtc.js';
import { OnlineSignal, newRoomCode, normaliseCode } from './signal-online.js';
import { drawQr, scanQr } from './qr.js';
import { pack, unpack } from './pack.js';

const $ = (sel) => document.querySelector(sel);
const params = new URLSearchParams(location.search);
const FAKE_MIC = params.has('fake'); // ?fake=1 → test tone instead of microphone

const S = {
  role: null,        // 'rider' | 'pillion'
  mode: null,        // 'online' | 'offline'
  stream: null,      // our microphone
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
};

/* ---------------- screens & status ---------------- */

let current = 'home';
function show(name) {
  document.querySelectorAll('.screen').forEach((el) => { el.hidden = el.id !== `screen-${name}`; });
  current = name;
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
function updateModeHint() {
  $('#mode-hint').textContent = selectedMode() === 'online'
    ? 'Both phones need internet to pair. After that, voice goes straight between the phones.'
    : "No internet needed. The pillion's phone must be on the rider's hotspot (or the same Wi-Fi).";
}
window.addEventListener('online', updateNet);
window.addEventListener('offline', updateNet);
document.querySelectorAll('input[name=mode]').forEach((r) => r.addEventListener('change', updateModeHint));

/* ---------------- mic, audio, wake lock ---------------- */

async function ensureMic() {
  if (!window.isSecureContext) throw new Error('Open this page over https (or localhost). Browsers block the mic on plain http.');
  if (!S.stream) S.stream = await getMic({ fake: FAKE_MIC });
  S.stream.getAudioTracks().forEach((t) => { t.enabled = !S.muted; });
}

const remoteAudio = $('#remote-audio');
function playRemote(track) {
  remoteAudio.srcObject = new MediaStream([track]);
  remoteAudio.play().then(() => { $('#btn-unblock').hidden = true; })
    .catch(() => { $('#btn-unblock').hidden = false; });
}

async function requestWake() {
  S.wantWake = true;
  const hint = $('#wake-hint');
  if (!('wakeLock' in navigator)) {
    hint.textContent = "This browser can't keep the screen awake. Set your screen timeout to the maximum, or the call may stop when the screen locks.";
    return;
  }
  if (S.wake || document.visibilityState !== 'visible') return;
  try {
    S.wake = await navigator.wakeLock.request('screen');
    S.wake.addEventListener('release', () => { S.wake = null; });
    hint.textContent = 'The screen stays on during the call. Use Ride mode to black it out and save battery.';
  } catch (e) {
    hint.textContent = 'Could not keep the screen awake (' + e.message + '). Turn off battery saver or raise your screen timeout.';
  }
}
function releaseWake() {
  S.wantWake = false;
  S.wake?.release().catch(() => {});
  S.wake = null;
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (S.wantWake) requestWake();   // wake lock is dropped whenever the page is hidden
  checkHealth();                   // the page may have been paused: re-check the link
});

/* ---------------- the voice link ---------------- */

function newLink(offline) {
  S.link?.close();
  const link = new VoiceLink(S.stream, { offline });
  link.addEventListener('track', (e) => { if (S.link === link) playRemote(e.detail); });
  link.addEventListener('state', (e) => { if (S.link === link) onLinkState(e.detail); });
  S.link = link;
  return link;
}

function onLinkState(state) {
  if (state === 'connected') {
    S.everConnected = true;
    S.disconnectedAt = 0;
    S.scanner?.stop();
    show('call');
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
  }
}

function renderCall(text, level) {
  $('#call-state').textContent = text;
  $('#call-dot').className = 'dot ' + level;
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
  if (!S.link || !S.everConnected) return;
  const st = S.link.state;
  if (st === 'failed' || st === 'closed') recover();
  else if (st === 'disconnected' && Date.now() - S.disconnectedAt > CONFIG.reconnectAfterMs) recover();
}
setInterval(() => { checkHealth(); updatePath(); }, 2500);

/* ---------------- ONLINE pairing ---------------- */

async function startOnlineSignal(code, onMessage) {
  S.signal?.close();
  S.signal = new OnlineSignal(code);
  S.signal.addEventListener('message', (e) => guard(onMessage)(e.detail));
  setStatus('Connecting to relay…');
  await S.signal.open();
}

async function hostOnline() {
  S.role = 'rider'; S.mode = 'online';
  await ensureMic();
  requestWake();
  const code = newRoomCode();
  $('#room-code').textContent = code;
  show('host-online');
  await startOnlineSignal(code, onRiderMessage);
  setStatus('Waiting for pillion…');
  await S.signal.send({ type: 'hello' });
}

async function onRiderMessage(m) {
  if (m.type === 'join') {
    // A pillion joined (or rejoined after a drop): start a fresh link.
    const session = crypto.randomUUID().slice(0, 8);
    S.session = session;
    const link = newLink(false);
    if (current !== 'call') setStatus('Pillion found, connecting…');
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
  if (code.length !== 6) return setStatus('The code has 6 letters/numbers.');
  S.role = 'pillion'; S.mode = 'online';
  await ensureMic();
  requestWake();
  await startOnlineSignal(code, onPillionMessage);
  setStatus('Looking for the rider…');
  await S.signal.send({ type: 'join' });
  // Keep knocking until the rider answers (e.g. the rider opened the page after us).
  clearInterval(S.joinRetry);
  S.joinRetry = setInterval(() => {
    if (!S.signal || S.everConnected) return clearInterval(S.joinRetry);
    if (!S.session) S.signal.send({ type: 'join' }).catch(() => {}); // no offer received yet
  }, 5000);
}

async function onPillionMessage(m) {
  if (m.type === 'hello') {
    await S.signal.send({ type: 'join' });
  } else if (m.type === 'offer') {
    const { sdp } = await unpack(m.sdp);
    const reuse = S.link && m.session === S.session;
    S.session = m.session;
    const link = reuse ? S.link : newLink(false);
    if (current !== 'call') setStatus('Rider found, connecting…');
    const answer = await link.acceptOffer(sdp);
    if (S.session !== m.session) return;
    await S.signal.send({ type: 'answer', session: m.session, sdp: await pack({ sdp: answer }) });
  } else if (m.type === 'bye') {
    endCall('The rider hung up.');
  }
}

/* ---------------- OFFLINE (QR) pairing ---------------- */

function qrShow(code, step) {
  stopScan();
  drawQr($('#qr-canvas'), code);
  $('#qr-box').hidden = false;
  $('#qr-text-out').value = code;
  $('#qr-step').textContent = step;
  console.log(`[BikeCom] QR payload: ${code.length} chars`);
}
function qrAction(label, handler) {
  const btn = $('#btn-qr-action');
  btn.hidden = !label;
  btn.textContent = label || '';
  btn.onclick = label ? guard(startScan) : null;
  S.qrHandler = handler;
}
async function startScan() {
  $('#qr-box').hidden = true;
  $('#scan-box').hidden = false;
  $('#btn-qr-action').hidden = true;
  setStatus('Point the camera at the other phone\'s QR code…');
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
function stopScan() { S.scanner?.stop(); S.scanner = null; $('#scan-box').hidden = true; }
async function handleCode(text) {
  if (!S.qrHandler) return;
  let data;
  try { data = await unpack(text); } catch { throw new Error("That isn't a BikeCom code. Try again."); }
  await S.qrHandler(data);
}

async function hostQr() {
  S.role = 'rider'; S.mode = 'offline';
  S.signal?.close(); S.signal = null;
  await ensureMic();
  requestWake();
  show('qr');
  $('#qr-box').hidden = true;
  $('#qr-text-out').value = $('#qr-text-in').value = '';
  $('#qr-step').textContent = 'Preparing…';
  qrAction(null, null);
  setStatus('');
  const link = newLink(true);
  const sdp = await link.createOffer();
  qrShow(await pack({ t: 'o', sdp }), "Step 1 of 2: let the pillion scan this. Then scan the pillion's code.");
  qrAction("Scan pillion's code", async (data) => {
    if (data.t !== 'a') throw new Error("That's not the pillion's answer code.");
    await link.acceptAnswer(data.sdp);
    setStatus('Connecting…');
  });
}

async function joinQr() {
  S.role = 'pillion'; S.mode = 'offline';
  S.signal?.close(); S.signal = null;
  await ensureMic();
  requestWake();
  show('qr');
  $('#qr-box').hidden = true;
  $('#qr-text-out').value = $('#qr-text-in').value = '';
  $('#qr-step').textContent = "Step 1 of 2: scan the rider's code.";
  setStatus('');
  qrAction("Scan rider's code", async (data) => {
    if (data.t !== 'o') throw new Error("That's not the rider's code.");
    const link = newLink(true);
    $('#qr-step').textContent = 'Preparing your code…';
    const sdp = await link.acceptOffer(data.sdp);
    qrShow(await pack({ t: 'a', sdp }), 'Step 2 of 2: let the rider scan this.');
    qrAction(null, null);
    setStatus('Waiting for the rider to scan…');
  });
}

/* ---------------- end call ---------------- */

function endCall(reason) {
  if (S.signal && reason == null) S.signal.send({ type: 'bye' }).catch(() => {});
  clearInterval(S.joinRetry);
  stopScan();
  S.link?.close(); S.link = null;
  S.signal?.close(); S.signal = null;
  S.stream?.getTracks().forEach((t) => t.stop()); S.stream = null;
  remoteAudio.srcObject = null;
  S.everConnected = false; S.session = null; S.muted = false;
  $('#btn-mute').classList.remove('muted'); $('#btn-mute').textContent = 'Mute mic';
  $('#ride').hidden = true;
  $('#call-path').textContent = '';
  releaseWake();
  show('home');
  if (reason) $('#mode-hint').textContent = reason;
}

/* ---------------- wire up buttons ---------------- */

$('#btn-host').onclick = guard(() => (selectedMode() === 'online' ? hostOnline() : hostQr()));
$('#btn-join').onclick = guard(() => {
  if (selectedMode() === 'offline') return joinQr();
  show('join-online');
  setStatus('');
  $('#join-code').focus();
});
$('#btn-join-go').onclick = guard(joinOnline);
$('#join-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') guard(joinOnline)(); });
$('#join-code').addEventListener('input', (e) => { e.target.value = normaliseCode(e.target.value); });
document.querySelectorAll('[data-cancel]').forEach((b) => { b.onclick = () => endCall(null); });

$('#btn-copy').onclick = () => {
  const t = $('#qr-text-out');
  navigator.clipboard?.writeText(t.value).catch(() => { t.select(); document.execCommand('copy'); });
};
$('#btn-paste-go').onclick = guard(() => handleCode($('#qr-text-in').value));

$('#btn-mute').onclick = () => {
  S.muted = !S.muted;
  S.link?.setMuted(S.muted);
  $('#btn-mute').classList.toggle('muted', S.muted);
  $('#btn-mute').textContent = S.muted ? 'Unmute mic' : 'Mute mic';
};
$('#btn-ride').onclick = () => { $('#ride').hidden = false; };
$('#ride').onclick = () => { $('#ride').hidden = true; };
$('#btn-hangup').onclick = () => endCall(null);
$('#btn-unblock').onclick = () => remoteAudio.play().then(() => { $('#btn-unblock').hidden = true; }).catch(fail);
$('#btn-repair').onclick = guard(() => {
  S.everConnected = false;
  S.signal?.close(); S.signal = null;
  return S.role === 'rider' ? hostQr() : joinQr();
});

/* ---------------- start ---------------- */

updateNet();
document.querySelector(`input[name=mode][value=${navigator.onLine ? 'online' : 'offline'}]`).checked = true;
updateModeHint();
const hashRoom = new URLSearchParams(location.hash.slice(1)).get('room');
if (hashRoom) $('#join-code').value = normaliseCode(hashRoom);
if (!window.isSecureContext) $('#mode-hint').textContent = '⚠️ Open this page over https (or localhost). Browsers block the mic on plain http.';
if (FAKE_MIC) { $('#net').textContent += ' · test tone'; window.bikecom = S; } // debug handle in test mode

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW failed', e));
}
