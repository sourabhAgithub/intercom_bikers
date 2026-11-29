// Relay (TURN) servers: the fallback path for when two phones can't reach each other directly,
// e.g. one on home Wi-Fi and one on mobile data. Configured in config.js for everyone, or per phone
// in the "Connection relay" setting (saved in this browser), which wins if set.
//
// Accepted forms:
//   https://….metered.live/api/v1/turn/credentials?apiKey=…   (fetched; returns the server list)
//   [{"urls":"turn:host:3478","username":"u","credential":"p"}]  (JSON)
//   turn:host:3478 username password                         (one server, spaces between)
import { CONFIG } from './config.js';

const KEY = 'bikecom-turn';
let relays = [];       // TURN servers currently in use
let loadedFrom = null; // the setting they came from
let loadedAt = 0;

export const forceRelay = new URLSearchParams(location.search).has('relay'); // ?relay: test the relay

export function relaySetting() {
  try { const own = localStorage.getItem(KEY); if (own) return own; } catch { /* storage blocked */ }
  return typeof CONFIG.turn === 'string' ? CONFIG.turn : JSON.stringify(CONFIG.turn || []);
}

export function saveRelaySetting(text) {
  try {
    if (text.trim()) localStorage.setItem(KEY, text.trim());
    else localStorage.removeItem(KEY);
  } catch { /* storage blocked */ }
  loadedFrom = null;
}

export const hasRelay = () => relays.length > 0;

/** ICE servers for an online link: STUN, plus the relay if one is set up. */
export function iceServers() { return [...CONFIG.iceServers, ...relays]; }

async function parse(text) {
  text = (text || '').trim();
  if (!text || text === '[]') return [];
  if (/^https?:\/\//i.test(text)) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    try {
      const res = await fetch(text, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`the relay provider answered ${res.status}`);
      return normalise(await res.json());
    } finally { clearTimeout(timer); }
  }
  if (/^[[{]/.test(text)) return normalise(JSON.parse(text));
  const [urls, username, credential] = text.split(/\s+/);
  if (!/^turns?:/i.test(urls)) throw new Error('expected a link, JSON, or "turn:host:port username password"');
  return [{ urls, username, credential }];
}

function normalise(list) {
  const arr = (Array.isArray(list) ? list : list.iceServers || [list])
    .filter((s) => s && s.urls && [].concat(s.urls).some((u) => /^turns?:/i.test(u)));
  if (!arr.length) throw new Error('no TURN servers found in that setting');
  return arr;
}

/**
 * Load the relay before starting an online call. Never throws: a broken relay setting must not
 * stop calls that can connect directly. Returns an error message, or null.
 */
export async function prepareRelay() {
  const setting = relaySetting();
  if (setting === loadedFrom && Date.now() - loadedAt < 30 * 60 * 1000) return null; // fresh enough
  try {
    relays = await parse(setting);
    loadedFrom = setting;
    loadedAt = Date.now();
    return null;
  } catch (e) {
    relays = [];
    return 'Connection relay not used: ' + (e.name === 'AbortError' ? 'the provider did not answer' : e.message);
  }
}

/** Check that the relay actually hands out a relay address (takes up to ~6 s). */
export async function testRelay(text) {
  let servers;
  try { servers = await parse(text); } catch (e) { return { ok: false, msg: e.name === 'AbortError' ? 'The provider did not answer.' : e.message }; }
  if (!servers.length) return { ok: false, msg: 'No relay set.' };
  const pc = new RTCPeerConnection({ iceServers: servers, iceTransportPolicy: 'relay' });
  pc.createDataChannel('test');
  const found = new Promise((resolve) => {
    pc.onicecandidate = (e) => { if (e.candidate?.type === 'relay' || / typ relay /.test(e.candidate?.candidate || '')) resolve(true); if (!e.candidate) resolve(false); };
    setTimeout(() => resolve(false), 6000);
  });
  await pc.setLocalDescription(await pc.createOffer());
  const ok = await found;
  pc.close();
  return ok ? { ok: true, msg: 'Relay works ✓' } : { ok: false, msg: 'The relay did not respond. Check the details (and that this network allows it).' };
}
