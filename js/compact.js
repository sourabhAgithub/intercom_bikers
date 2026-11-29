// Short offline pairing codes.
// A full WebRTC description is ~1000 characters, which makes a dense QR that's hard to scan.
// For a call over the rider's hotspot only a few fields matter: the ICE username/password, the
// encryption fingerprint, the local address(es) and the Opus codec number. We pack just those into
// ~80 bytes, write them with QR "alphanumeric" characters (0-9 A-V), and rebuild a minimal
// description on the other phone. The QR ends up about 3x coarser, so it scans almost instantly.
//
// Layout (v3): ver, kind, setup, pt, midExtId, m, m × ssrc(4), data, ufragLen, ufrag, pwdLen, pwd,
//              fingerprint(32), n, n × (4 + IPv4 address, or 16 + mDNS name as UUID bytes) + port(2)
// m is the number of audio channels (2 = voice + music, see rtc.js); data = 1 when there's a data
// channel section after them (all its settings are standard, so nothing else is needed).
// v1 (voice only) and v2 (no data channel) codes still decode.
// (Browsers may hide the local IP behind a random "<uuid>.local" name; that works on the hotspot too.)

const PREFIX = 'K';
const VERSION = 3;
const B32 = '0123456789ABCDEFGHIJKLMNOPQRSTUV';
const SETUPS = ['actpass', 'active', 'passive'];

export const isCompact = (text) => text.trim().toUpperCase().startsWith(PREFIX);

/** Returns a short code, or null if this description can't be shortened (then use the long format). */
export function compactSdp(sdp, kind) {
  const get = (re) => sdp.match(re)?.[1];
  const ufrag = get(/^a=ice-ufrag:(\S+)/m);
  const pwd = get(/^a=ice-pwd:(\S+)/m);
  const fp = get(/^a=fingerprint:sha-256 ([0-9A-Fa-f:]+)/m);
  const setup = SETUPS.indexOf(get(/^a=setup:(\w+)/m));
  const pt = Number(get(/^a=rtpmap:(\d+) opus\/48000/im));
  const midExt = Number(get(/^a=extmap:(\d+) urn:ietf:params:rtp-hdrext:sdes:mid/m) || 0);
  // One ssrc per audio section, in order (the first a=ssrc line of each "m=audio" section).
  const ssrcs = sdp.split(/\r?\nm=/).slice(1).filter((m) => m.startsWith('audio'))
    .map((m) => Number(m.match(/^a=ssrc:(\d+) /m)?.[1] || 0)).slice(0, 4);
  const hasData = /^m=application \d+ UDP\/DTLS\/SCTP webrtc-datachannel/m.test(sdp) ? 1 : 0;
  const cands = [...sdp.matchAll(/^a=candidate:\S+ 1 udp \d+ (\S+) (\d+) typ host/gim)]
    .map((m) => ({ addr: packAddr(m[1]), port: Number(m[2]) }))
    .filter((c) => c.addr)
    .slice(0, 4);
  if (!ufrag || !pwd || !fp || setup < 0 || !pt || !cands.length || !ssrcs.length || midExt > 255) return null;
  if (!/^[A-Za-z0-9+/]{1,64}$/.test(ufrag) || !/^[A-Za-z0-9+/]{1,64}$/.test(pwd)) return null;
  const fpBytes = fp.split(':').map((h) => parseInt(h, 16));
  if (fpBytes.length !== 32) return null;

  const bytes = [
    VERSION, kind === 'o' ? 0 : 1, setup, pt, midExt,
    ssrcs.length, ...ssrcs.flatMap((x) => [(x >>> 24) & 255, (x >>> 16) & 255, (x >>> 8) & 255, x & 255]),
    hasData,
    ufrag.length, ...[...ufrag].map((c) => c.charCodeAt(0)),
    pwd.length, ...[...pwd].map((c) => c.charCodeAt(0)),
    ...fpBytes,
    cands.length, ...cands.flatMap((c) => [...c.addr, c.port >> 8, c.port & 255]),
  ];
  return PREFIX + toB32(bytes);
}

/** Rebuilds { t: 'o' | 'a', sdp } from a short code. */
export function expandSdp(code) {
  const b = fromB32(code.trim().toUpperCase().slice(PREFIX.length));
  let i = 0;
  const take = (n) => { if (i + n > b.length) throw new Error('code is cut off'); const s = b.slice(i, i + n); i += n; return s; };
  const ascii = (n) => String.fromCharCode(...take(n));
  const ver = take(1)[0];
  if (ver < 1 || ver > 3) throw new Error('code from a different app version');
  const t = take(1)[0] === 0 ? 'o' : 'a';
  const setup = SETUPS[take(1)[0]];
  const pt = take(1)[0];
  const midExt = ver >= 2 ? take(1)[0] : 0;
  const ssrc32 = () => take(4).reduce((a, x) => a * 256 + x, 0);
  const ssrcs = ver >= 2 ? Array.from({ length: take(1)[0] }, ssrc32) : [ssrc32()];
  const hasData = ver >= 3 ? take(1)[0] === 1 : false;
  const ufrag = ascii(take(1)[0]);
  const pwd = ascii(take(1)[0]);
  const fp = take(32).map((x) => x.toString(16).toUpperCase().padStart(2, '0')).join(':');
  const n = take(1)[0];
  const cands = [];
  for (let k = 0; k < n; k++) {
    const ip = unpackAddr(take(1)[0], take);
    const [hi, lo] = take(2);
    cands.push({ ip, port: hi * 256 + lo });
  }
  if (!setup || !cands.length || !ssrcs.length) throw new Error('bad code');

  // All channels share one connection (BUNDLE), so candidates only go in the first section.
  const section = (k, ssrc) => [
    `m=audio ${k ? 9 : cands[0].port} UDP/TLS/RTP/SAVPF ${pt}`,
    'c=IN IP4 0.0.0.0',
    'a=rtcp:9 IN IP4 0.0.0.0',
    ...(k ? [] : cands.map((c, j) => `a=candidate:${j + 1} 1 udp ${2122260223 - j} ${c.ip} ${c.port} typ host generation 0`)),
    `a=ice-ufrag:${ufrag}`,
    `a=ice-pwd:${pwd}`,
    `a=fingerprint:sha-256 ${fp}`,
    `a=setup:${setup}`,
    `a=mid:${k}`,
    ...(midExt ? [`a=extmap:${midExt} urn:ietf:params:rtp-hdrext:sdes:mid`] : []),
    'a=sendrecv',
    `a=msid:bikecom audio${k}`,
    'a=rtcp-mux',
    `a=rtpmap:${pt} opus/48000/2`,
    `a=fmtp:${pt} minptime=10;useinbandfec=1`,
    ...(ssrc ? [`a=ssrc:${ssrc} cname:bikecom`, `a=ssrc:${ssrc} msid:bikecom audio${k}`] : []),
  ];
  const dataMid = ssrcs.length;
  const dataSection = [
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    `a=ice-ufrag:${ufrag}`,
    `a=ice-pwd:${pwd}`,
    `a=fingerprint:sha-256 ${fp}`,
    `a=setup:${setup}`,
    `a=mid:${dataMid}`,
    'a=sctp-port:5000',
    'a=max-message-size:262144',
  ];
  const mids = ssrcs.map((_, k) => k).concat(hasData ? [dataMid] : []);
  const lines = [
    'v=0',
    `o=- ${Date.now()} 2 IN IP4 127.0.0.1`,
    's=-',
    't=0 0',
    `a=group:BUNDLE ${mids.join(' ')}`,
    'a=msid-semantic: WMS bikecom',
    ...ssrcs.flatMap((ssrc, k) => section(k, ssrc)),
    ...(hasData ? dataSection : []),
    '',
  ];
  return { t, sdp: lines.join('\r\n') };
}

// IPv4 → [4, a, b, c, d]; "<uuid>.local" → [16, …16 bytes]; anything else (IPv6) → null (skipped).
function packAddr(addr) {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(addr)) return [4, ...addr.split('.').map(Number)];
  const m = addr.toLowerCase().match(/^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})\.local$/);
  if (!m) return null;
  return [16, ...m.slice(1).join('').match(/../g).map((h) => parseInt(h, 16))];
}
function unpackAddr(kind, take) {
  if (kind === 4) return take(4).join('.');
  if (kind !== 16) throw new Error('bad address');
  const h = take(16).map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}.local`;
}

function toB32(bytes) {
  let out = '', buf = 0, bits = 0;
  for (const x of bytes) {
    buf = (buf << 8) | x; bits += 8;
    while (bits >= 5) { out += B32[(buf >> (bits - 5)) & 31]; bits -= 5; }
    buf &= (1 << bits) - 1;
  }
  if (bits) out += B32[(buf << (5 - bits)) & 31];
  return out;
}

function fromB32(str) {
  const out = [];
  let buf = 0, bits = 0;
  for (const ch of str.replace(/[^0-9A-V]/g, '')) {
    buf = (buf << 5) | B32.indexOf(ch); bits += 5;
    if (bits >= 8) { out.push((buf >> (bits - 8)) & 255); bits -= 8; buf &= (1 << bits) - 1; }
  }
  return out;
}
