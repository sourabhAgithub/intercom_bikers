// BikeCom: screens, pairing flows, reconnect logic, wake lock and ride mode.
import { CONFIG } from './config.js';
import { getMic, VoiceLink } from './rtc.js';
import { OnlineSignal, newRoomCode, normaliseCode } from './signal-online.js';
import { drawQr, scanQr } from './qr.js';
import { pack, unpack } from './pack.js';
import { GroupCall } from './group.js';
import { compactSdp, expandSdp, isCompact } from './compact.js';
import { VoiceGate, GATE_MODES, GATE_LABEL } from './voicegate.js';
import { MusicQueue } from './musicqueue.js';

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
  remoteTalking: false, // the other side is talking (from the gate), used to dip shared music
  queue: null,       // MusicQueue: the shared music queue for this call
  relayError: null,  // group: the relay refused a message (e.g. daily limit), shown on the call screen
  inviteClosed: false, // group: invite box folded away after the first rider joined
  musicMuted: false, // don't play the music on this phone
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
    S.gate?.addEventListener('speaking', (e) => { S.speaking = e.detail; renderGate(); renderGroup(); duckMusic(); });
    S.gate?.addEventListener('remote', (e) => { S.remoteTalking = e.detail; duckMusic(); });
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
  link.addEventListener('data', (e) => { if (S.link === link) S.queue?.onMessage(otherRole(), e.detail); });
  link.addEventListener('dataopen', () => { if (S.link === link) S.queue?.membersChanged(); });
  link.addEventListener('track', (e) => {
    if (S.link !== link) return;
    if (e.detail.kind === 'music') playMusicIn(e.detail.track);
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
    if (current !== 'call') setStatus('Rider found, connecting…');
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

async function startGroup(code) {
  const name = groupName();
  try { localStorage.setItem('bikecom-team', code); } catch { /* storage blocked */ }
  S.role = 'member'; S.mode = 'group';
  S.relayError = null;
  await ensureMic();
  requestWake();
  $('#group-code').textContent = code;
  drawQr($('#invite-qr'), inviteLink(code));
  $('#invite').open = true;
  S.inviteClosed = false;
  $('#roster').innerHTML = '';
  $('#group-msg').hidden = true;
  show('group');
  setStatus('Connecting to relay…');
  S.group?.leave();
  const group = new GroupCall(code, S.stream, name);
  S.group = group;
  group.addEventListener('change', () => { if (S.group === group) renderGroup(); });
  group.addEventListener('track', (e) => { if (e.detail.kind === 'voice') S.gate?.addRemote(e.detail.track); });
  group.setMusicMuted(S.musicMuted);
  newQueue(group.id, name || 'Rider ' + group.id.slice(0, 3).toUpperCase(), {
    members: () => group.memberIds(),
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
const hostTeam = () => startGroup(newRoomCode());

// Join: scan the host's invite QR, or type the code.
function showTeamJoin(code) {
  show('team-join');
  setStatus('');
  if (code) $('#team-code').value = normaliseCode(code);
  else try { $('#team-code').value = normaliseCode(localStorage.getItem('bikecom-team')); } catch { /* storage blocked */ }
  highlightJoin();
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
  const dj = S.queue?.state.now?.owner;
  for (const p of people) addRow(p.name, (STATE_LABEL[p.state] || p.state) + (p.id === dj ? ' · ♫ playing' : ''), p.state === 'connected' ? 'ok' : 'warn');
  renderMusic();

  let text, level;
  if (!total) { text = 'Waiting for others to join…'; level = 'warn'; }
  else { text = `${ok} of ${total} connected`; level = ok === total ? 'ok' : ok ? 'warn' : 'bad'; }
  if (current === 'group') setStatus(total ? text : 'Share the code. Waiting for others to join…');
  renderRide('Group · ' + text, level);

  // Fold the invite away once someone has joined (riders can open it again to invite more).
  if (ok > 0 && !S.inviteClosed) { $('#invite').open = false; S.inviteClosed = true; }

  const msg = $('#group-msg');
  if (S.relayError) {
    msg.textContent = '⚠️ ' + S.relayError.message;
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
function playMusicIn(track) {
  musicAudio.srcObject = new MediaStream([track]);
  musicAudio.muted = S.musicMuted;
  musicAudio.play().catch(() => { $('#btn-unblock').hidden = false; });
}

function duckMusic() { S.queue?.player?.duck(S.speaking === true || S.remoteTalking); }

const otherRole = () => (S.role === 'rider' ? 'pillion' : 'rider');

function newQueue(myId, myName, transport) {
  S.queue?.close();
  const q = new MusicQueue(myId, myName, transport);
  q.addEventListener('change', () => { if (S.queue === q) { renderMusic(); renderGroup(); duckMusic(); } });
  q.addEventListener('blocked', () => { $('#btn-unblock').hidden = false; $('#btn-g-unblock').hidden = false; });
  S.queue = q;
  renderMusic();
  return q;
}

function newPairQueue() {
  return newQueue(S.role, S.role === 'rider' ? 'Rider' : 'Pillion', {
    members: () => (S.link ? [otherRole()] : []),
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
  const mine = !!(now && now.owner === q.me);

  let sub = 'Add songs from your phone. Everyone can add to the queue.';
  if (now) {
    sub = (mine ? 'Playing from your phone' : 'Added by ' + now.by)
      + (st.paused ? ' · paused' : '') + (S.musicMuted && !mine ? ' · off on this phone' : '');
  }
  all('[data-music]', (el) => el.classList.toggle('on', !!now && !st.paused));
  all('[data-music-title]', (el) => { el.textContent = now ? now.title : 'Music'; });
  all('[data-music-sub]', (el) => { el.textContent = sub; });
  all('[data-music-now]', (el) => { el.hidden = !now; });
  all('[data-music-toggle]', (el) => { el.textContent = st?.paused ? '▶ Resume' : '⏸ Pause'; });
  all('[data-music-mute]', (el) => {
    el.hidden = !now || mine;
    el.classList.toggle('muted', S.musicMuted);
    el.textContent = S.musicMuted ? 'Unmute music' : 'Mute music';
  });
  all('[data-music-next-head]', (el) => { el.hidden = !next.length; el.textContent = `Up next (${next.length})`; });
  all('[data-music-queue]', (ol) => {
    ol.replaceChildren(...next.map((e, i) => {
      const li = document.createElement('li');
      const n = document.createElement('span'); n.className = 'n'; n.textContent = i + 1;
      const t = document.createElement('span'); t.className = 't';
      const b = document.createElement('b'); b.textContent = e.title;
      const by = document.createElement('small'); by.textContent = e.owner === q.me ? 'Added by you' : 'Added by ' + e.by;
      t.append(b, by);
      const x = document.createElement('button'); x.textContent = '×'; x.dataset.remove = e.id;
      x.setAttribute('aria-label', 'Remove ' + e.title);
      li.append(n, t, x);
      return li;
    }));
  });
  all('[data-music-settings]', (el) => { el.hidden = !now && !next.length; });
  all('[data-music-talk]', (el) => { el.textContent = 'While someone talks: ' + (st?.talk === 'dip' ? 'music lower' : 'music off'); });
  all('[data-music-vol]', (el) => { if (st && document.activeElement !== el) el.value = Math.round(st.volume * 100); });

  // Ride mode: one big button that pauses/resumes the music for everyone.
  const rideBtn = $('#ride-music');
  rideBtn.hidden = !now;
  rideBtn.textContent = now && !st.paused ? '♫ Music on' : '♫ Music off';
  rideBtn.classList.toggle('on', !!now && !st.paused);

  updateMediaSession(now, st);
}

// Headset / lock-screen media buttons: play/pause (for everyone) and next (skip).
function updateMediaSession(now, st) {
  if (!('mediaSession' in navigator)) return;
  const ms = navigator.mediaSession;
  const set = (action, fn) => { try { ms.setActionHandler(action, fn); } catch { /* unsupported action */ } };
  if (now) {
    if (window.MediaMetadata) ms.metadata = new MediaMetadata({ title: now.title, artist: 'Added by ' + now.by + ' · BikeCom' });
    ms.playbackState = st.paused ? 'paused' : 'playing';
    set('play', () => S.queue?.setPaused(false));
    set('pause', () => S.queue?.setPaused(true));
    set('nexttrack', () => S.queue?.skip());
  } else {
    ms.metadata = null;
    ms.playbackState = 'none';
    for (const a of ['play', 'pause', 'nexttrack']) set(a, null);
  }
}

function setMusicMuted(muted) {
  S.musicMuted = muted;
  musicAudio.muted = muted;
  S.group?.setMusicMuted(muted);
  renderMusic();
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
all('[data-music-toggle]', (b) => { b.onclick = () => S.queue?.togglePause(); });
all('[data-music-skip]', (b) => { b.onclick = () => S.queue?.skip(); });
all('[data-music-mute]', (b) => { b.onclick = () => setMusicMuted(!S.musicMuted); });
all('[data-music-queue]', (ol) => {
  ol.addEventListener('click', (e) => { const id = e.target.closest('[data-remove]')?.dataset.remove; if (id) S.queue?.remove(id); });
});
all('[data-music-talk]', (b) => { b.onclick = () => S.queue?.set('talk', S.queue.state.talk === 'dip' ? 'mute' : 'dip'); });
all('[data-music-vol]', (r) => {
  r.addEventListener('input', () => all('[data-music-vol]', (o) => { if (o !== r) o.value = r.value; }));
  r.addEventListener('change', () => S.queue?.set('volume', Number(r.value) / 100)); // sent when released
});
$('#ride-music').addEventListener('click', (e) => { e.stopPropagation(); S.queue?.togglePause(); });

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
function stopScan() { S.scanner?.stop(); S.scanner = null; $('#scan-box').hidden = true; $('#team-scan-box').hidden = true; }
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
  clearTimeout(S.joinRetry);
  stopScan();
  S.queue?.close(); S.queue = null;
  musicAudio.srcObject = null;
  S.remoteTalking = false;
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
document.querySelectorAll('[data-name]').forEach((el) => el.addEventListener('input', () => {
  document.querySelectorAll('[data-name]').forEach((o) => { if (o !== el) o.value = el.value; });
}));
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
$('#btn-g-unblock').onclick = () => Promise.all([S.group?.resumeAudio(), S.queue?.player?.entryId ? S.queue.player.resume() : null]).then(() => { $('#btn-g-unblock').hidden = true; }).catch(fail);
$('#btn-unblock').onclick = () => Promise.all([remoteAudio.play(), musicAudio.srcObject ? musicAudio.play() : null, S.queue?.player?.entryId ? S.queue.player.resume() : null]).then(() => { $('#btn-unblock').hidden = true; }).catch(fail);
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
try { const n = localStorage.getItem('bikecom-name') || ''; document.querySelectorAll('[data-name]').forEach((el) => { el.value = n; }); } catch { /* storage blocked */ }
if (codeFromInvite(location.hash)) {
  // Opened from an invite link / QR: go straight to "Join team call" with the code filled in.
  document.querySelector('input[name=mode][value=online]').checked = true;
  document.querySelector('input[name=kind][value=group]').checked = true;
  updateModeHint();
  showTeamJoin(codeFromInvite(location.hash));
  history.replaceState(null, '', location.pathname + location.search); // don't rejoin on reload
}
try { const g = localStorage.getItem('bikecom-gate'); if (GATE_MODES.includes(g)) S.gateMode = g; } catch { /* storage blocked */ }
renderGate();
renderMusic();
if (!window.isSecureContext) $('#mode-hint').textContent = '⚠️ Open this page over https (or localhost). Browsers block the mic on plain http.';
if (FAKE_MIC) { $('#net').textContent += ' · test tone'; window.bikecom = S; } // debug handle in test mode

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW failed', e));
}
