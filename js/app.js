// BikeCom: screens, pairing flows, reconnect logic, wake lock and ride mode.
import { CONFIG } from './config.js';
import { getMic, VoiceLink } from './rtc.js';
import { OnlineSignal, newRoomCode, normaliseCode } from './signal-online.js';
import { drawQr, scanQr } from './qr.js';
import { pack, unpack } from './pack.js';
import { GroupCall } from './group.js';
import { compactSdp, expandSdp, isCompact } from './compact.js';
import { VoiceGate, GATE_MODES, GATE_LABEL } from './voicegate.js';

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
function selectedKind() { return selectedMode() === 'online' ? document.querySelector('input[name=kind]:checked').value : 'pair'; }
function updateModeHint() {
  const online = selectedMode() === 'online';
  const group = selectedKind() === 'group';
  $('#kind-field').hidden = !online; // group calls need the relay, so they're online only
  $('#pair-actions').hidden = group;
  $('#group-actions').hidden = !group;
  $('#mode-hint').textContent = !online
    ? "No internet needed. The pillion's phone must be on the rider's hotspot (or the same Wi-Fi)."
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
    S.stream = S.gate?.stream || S.raw;
    renderGate();
  }
  setMuted(S.muted);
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
  if (S.wantWake) requestWake();   // wake lock is dropped whenever the page is hidden
  S.gate?.resume();                // audio processing may have been suspended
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

/* ---------------- GROUP call (online) ---------------- */

function groupName() {
  const name = $('#group-name').value.trim().slice(0, 20);
  try { localStorage.setItem('bikecom-name', name); } catch { /* storage blocked: fine */ }
  return name;
}

async function startGroup(code) {
  S.role = 'member'; S.mode = 'group';
  await ensureMic();
  requestWake();
  $('#group-code').textContent = code;
  $('#roster').innerHTML = '';
  $('#group-msg').hidden = true;
  show('group');
  setStatus('Connecting to relay…');
  S.group?.leave();
  const group = new GroupCall(code, S.stream, groupName());
  S.group = group;
  group.addEventListener('change', () => { if (S.group === group) renderGroup(); });
  group.addEventListener('blocked', () => { $('#btn-g-unblock').hidden = false; });
  await group.start();
  renderGroup();
}

// One button for everyone: whoever connects first just waits; the rest find them by the same code.
async function connectTeam() {
  const code = normaliseCode($('#team-code').value);
  if (code.length !== 6) {
    $('#team-code').focus();
    return setStatus(code ? 'The team code has 6 letters/numbers.' : 'Enter your team code, or tap "New code" and share it.');
  }
  try { localStorage.setItem('bikecom-team', code); } catch { /* storage blocked */ }
  await startGroup(code);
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
  const addRow = (name, state, level) => {
    const li = document.createElement('li');
    const dot = document.createElement('span'); dot.className = 'dot ' + level;
    const who = document.createElement('span'); who.className = 'who'; who.textContent = name;
    const st = document.createElement('span'); st.className = 'st'; st.textContent = state;
    li.append(dot, who, st);
    ul.append(li);
  };
  const me = S.muted ? 'Mic muted' : S.speaking ? 'Speaking' : S.speaking === false ? 'Quiet' : 'Mic on';
  addRow((g.name || 'You') + ' (you)', me, S.muted ? 'bad' : 'ok');
  for (const p of people) addRow(p.name, STATE_LABEL[p.state] || p.state, p.state === 'connected' ? 'ok' : 'warn');

  let text, level;
  if (!total) { text = 'Waiting for others to join…'; level = 'warn'; }
  else { text = `${ok} of ${total} connected`; level = ok === total ? 'ok' : ok ? 'warn' : 'bad'; }
  if (current === 'group') setStatus(total ? text : 'Share the code. Waiting for others to join…');
  renderRide('Group · ' + text, level);

  const msg = $('#group-msg');
  if (total + 1 > CONFIG.groupSoftMax) {
    msg.textContent = `${total + 1} people in the group. Each phone sends its voice to everyone, so with this many the sound may break up on weak mobile data.`;
    msg.hidden = false;
  } else if (!navigator.onLine) {
    msg.textContent = 'No internet. Members who drop out will reconnect when signal returns.';
    msg.hidden = false;
  } else {
    msg.hidden = true;
  }
}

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
    try { await navigator.share({ text: code }); return; } catch (e) { if (e.name === 'AbortError') return; }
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

function qrShow(code, step) {
  stopScan();
  drawQr($('#qr-canvas'), code);
  $('#qr-box').hidden = false;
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
  try { data = isCompact(text) ? expandSdp(text) : await unpack(text); } catch { throw new Error("That isn't a BikeCom code. Try again."); }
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
  qrShow(await offlineCode('o', sdp), "Step 1 of 2: send this to the pillion (or let them scan it). Then get the pillion's code back.");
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
    qrShow(await offlineCode('a', sdp), 'Step 2 of 2: send this back to the rider (or let them scan it).');
    qrAction(null, null);
    setStatus('Waiting for the rider to scan…');
  });
}

/* ---------------- end call ---------------- */

function endCall(reason) {
  if (S.signal && reason == null) S.signal.send({ type: 'bye' }).catch(() => {});
  clearInterval(S.joinRetry);
  stopScan();
  S.group?.leave(); S.group = null;
  $('#btn-g-unblock').hidden = true;
  $('#group-msg').hidden = true;
  S.link?.close(); S.link = null;
  S.signal?.close(); S.signal = null;
  S.raw?.getTracks().forEach((t) => t.stop()); S.raw = null;
  S.gate?.close(); S.gate = null;
  S.stream = null; S.speaking = null;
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

$('#btn-host').onclick = guard(() => (selectedMode() === 'online' ? hostOnline() : hostQr()));
$('#btn-join').onclick = guard(() => {
  if (selectedMode() === 'offline') return joinQr();
  show('join-online');
  setStatus('');
  $('#join-code').focus();
});
$('#btn-join-go').onclick = guard(joinOnline);
$('#join-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') guard(joinOnline)(); });
$('#btn-team-go').onclick = guard(connectTeam);
$('#btn-team-new').onclick = () => { $('#team-code').value = newRoomCode(); setStatus('New code made. Share it with your team, then tap Connect.'); };
$('#team-code').addEventListener('input', (e) => { e.target.value = normaliseCode(e.target.value); });
$('#team-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') guard(connectTeam)(); });
$('#join-code').addEventListener('input', (e) => { e.target.value = normaliseCode(e.target.value); });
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
}
document.querySelectorAll('[data-gate]').forEach((b) => { b.onclick = cycleGate; });
document.querySelectorAll('[data-mute]').forEach((b) => { b.onclick = () => setMuted(!S.muted); });
document.querySelectorAll('[data-ride]').forEach((b) => { b.onclick = () => { $('#ride').hidden = false; }; });
$('#ride').onclick = () => { $('#ride').hidden = true; };
document.querySelectorAll('[data-hangup]').forEach((b) => { b.onclick = () => endCall(null); });
$('#btn-g-unblock').onclick = () => S.group?.resumeAudio().then(() => { $('#btn-g-unblock').hidden = true; }).catch(fail);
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
const hash = new URLSearchParams(location.hash.slice(1));
if (hash.get('room')) $('#join-code').value = normaliseCode(hash.get('room'));
try { $('#team-code').value = normaliseCode(localStorage.getItem('bikecom-team')); } catch { /* storage blocked */ }
if (hash.get('group')) {
  $('#team-code').value = normaliseCode(hash.get('group'));
  document.querySelector('input[name=mode][value=online]').checked = true;
  document.querySelector('input[name=kind][value=group]').checked = true;
  updateModeHint();
}
try { $('#group-name').value = localStorage.getItem('bikecom-name') || ''; } catch { /* storage blocked */ }
try { const g = localStorage.getItem('bikecom-gate'); if (GATE_MODES.includes(g)) S.gateMode = g; } catch { /* storage blocked */ }
renderGate();
if (!window.isSecureContext) $('#mode-hint').textContent = '⚠️ Open this page over https (or localhost). Browsers block the mic on plain http.';
if (FAKE_MIC) { $('#net').textContent += ' · test tone'; window.bikecom = S; } // debug handle in test mode

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW failed', e));
}
