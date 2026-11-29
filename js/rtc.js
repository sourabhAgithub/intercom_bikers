// WebRTC voice link between the two phones.
// We use "non-trickle" ICE: wait until all connection candidates are known, then send one
// offer/answer blob. That makes QR pairing possible (one code each way, no server).
import { CONFIG } from './config.js';
import { iceServers, hasRelay, forceRelay } from './turn.js';

export async function getMic({ fake = false } = {}) {
  if (fake) {
    // Test mode: a beeping tone over steady hiss instead of the microphone (for desktop testing).
    // The hiss stands in for wind noise, so the noise filter has something to remove.
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 440;
    gain.gain.value = 0;
    let tick = 0; // 0.6 s beep, then 1.8 s pause, like short phrases with gaps
    setInterval(() => { tick = (tick + 1) % 4; gain.gain.value = tick === 0 ? 0.05 : 0; }, 600);
    const dest = ctx.createMediaStreamDestination();
    osc.connect(gain).connect(dest);
    osc.start();
    const noise = ctx.createBufferSource();
    noise.buffer = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
    const data = noise.buffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = (Math.random() * 2 - 1) * 0.01;
    noise.loop = true;
    noise.connect(dest);
    noise.start();
    return dest.stream;
  }
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    video: false,
  });
}

function waitForIce(pc, timeoutMs) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', onState);
      pc.removeEventListener('icecandidate', onCand);
      resolve();
    };
    const onState = () => { if (pc.iceGatheringState === 'complete') done(); };
    const onCand = (e) => { if (!e.candidate) done(); };
    const timer = setTimeout(done, timeoutMs);
    pc.addEventListener('icegatheringstatechange', onState);
    pc.addEventListener('icecandidate', onCand);
  });
}

// Make the blob smaller: drop TCP candidates (useless for voice here) and, when offline, anything
// that isn't a local-network candidate.
function trimSdp(sdp, { localOnly }) {
  return sdp
    .split('\r\n')
    .filter((line) => {
      if (!line.startsWith('a=candidate')) return true;
      if (/ tcp /i.test(line)) return false;
      if (localOnly && !/ typ host/.test(line)) return false;
      return true;
    })
    .join('\r\n');
}

function preferOpus(transceiver) {
  const caps = window.RTCRtpReceiver?.getCapabilities?.('audio');
  if (!caps || !transceiver.setCodecPreferences) return;
  const opus = caps.codecs.filter((c) => /opus/i.test(c.mimeType));
  if (opus.length) {
    try { transceiver.setCodecPreferences(opus); } catch { /* not fatal */ }
  }
}

// Ask the other side to send music in stereo at a music-friendly bitrate. Applied to the *second*
// audio section of a description we receive (the music channel); the voice section is untouched.
export function tuneMusicSdp(sdp) {
  const parts = sdp.split(/\r\n(?=m=)/);
  if (parts.length < 3) return sdp; // session + voice only: an older peer without a music channel
  parts[2] = parts[2].replace(/^(a=fmtp:\d+ )(.*)$/m, (line, head, params) =>
    params.includes('maxaveragebitrate') ? line : `${head}${params};stereo=1;sprop-stereo=1;maxaveragebitrate=${CONFIG.musicBitrate}`);
  return parts.join('\r\n');
}

/**
 * Each link carries two audio channels, [0] voice and [1] music, plus a small data channel for app
 * messages (the shared music queue). All exist from the start (the music channel sends nothing until
 * needed), so nothing has to be renegotiated later, which matters for offline QR pairing.
 *
 * Events: 'track' (detail: { track, kind: 'voice' | 'music' }), 'state' (detail: connectionState),
 *         'data' (detail: a message object from the other phone), 'dataopen'
 */
export class VoiceLink extends EventTarget {
  constructor(stream, { offline = false } = {}) {
    super();
    this.stream = stream;
    this.offline = offline;
    this.pc = new RTCPeerConnection({
      iceServers: offline ? [] : iceServers(), // STUN + relay (TURN) if set up; none needed on the hotspot
      iceTransportPolicy: !offline && forceRelay ? 'relay' : 'all',
      bundlePolicy: 'max-bundle',
    });
    this.pc.addEventListener('track', (e) => {
      const kind = this.pc.getTransceivers().indexOf(e.transceiver) === 1 ? 'music' : 'voice';
      this.emit('track', { track: e.track, kind, receiver: e.receiver });
    });
    this.pc.addEventListener('connectionstatechange', () => this.emit('state', this.pc.connectionState));
    this.trackAttached = false;
    this.musicTrack = null;
    this.dc = null;
    this.createdAt = Date.now();
  }

  // Same id on both phones ("negotiated"), so no extra handshake is needed to open it.
  openData() {
    if (this.dc) return;
    this.dc = this.pc.createDataChannel('bikecom', { negotiated: true, id: 0 });
    this.dc.onopen = () => this.emit('dataopen');
    this.dc.onmessage = (e) => {
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      this.emit('data', msg);
    };
  }

  get dataOpen() { return this.dc?.readyState === 'open'; }

  sendData(msg) {
    if (!this.dataOpen) return false;
    try { this.dc.send(JSON.stringify(msg)); return true; } catch { return false; }
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  get state() { return this.pc.connectionState; }

  async blob() {
    await waitForIce(this.pc, this.offline ? 1500 : hasRelay() ? CONFIG.iceGatherTimeoutWithRelayMs : CONFIG.iceGatherTimeoutMs);
    return trimSdp(this.pc.localDescription.sdp, { localOnly: this.offline });
  }

  // Rider side
  async createOffer({ iceRestart = false } = {}) {
    if (!this.trackAttached) {
      const tr = this.pc.addTransceiver(this.stream.getAudioTracks()[0], { direction: 'sendrecv', streams: [this.stream] });
      preferOpus(tr);
      const music = this.pc.addTransceiver(this.musicTrack || 'audio', { direction: 'sendrecv' });
      preferOpus(music);
      this.openData(); // after the audio channels, so the description lists voice, music, data
      this.trackAttached = true;
    }
    await this.pc.setLocalDescription(await this.pc.createOffer({ iceRestart }));
    return this.blob();
  }

  // Pillion side
  async acceptOffer(sdp) {
    if (/^m=application/m.test(sdp)) this.openData();
    await this.pc.setRemoteDescription({ type: 'offer', sdp: tuneMusicSdp(sdp) });
    if (!this.trackAttached) {
      const [tr, music] = this.pc.getTransceivers();
      await tr.sender.replaceTrack(this.stream.getAudioTracks()[0]);
      tr.sender.setStreams?.(this.stream);
      tr.direction = 'sendrecv';
      if (music) { // absent when the other phone runs an older version
        music.direction = 'sendrecv';
        if (this.musicTrack) await music.sender.replaceTrack(this.musicTrack);
      }
      this.trackAttached = true;
    }
    await this.pc.setLocalDescription(await this.pc.createAnswer());
    return this.blob();
  }

  // Rider side
  async acceptAnswer(sdp) {
    await this.pc.setRemoteDescription({ type: 'answer', sdp: tuneMusicSdp(sdp) });
  }

  // Start (track) or stop (null) sending music on the music channel.
  async setMusicTrack(track) {
    this.musicTrack = track;
    const music = this.pc.getTransceivers()[1];
    if (!music || this.pc.signalingState === 'closed') return;
    await music.sender.replaceTrack(track).catch(() => {});
  }

  setMuted(muted) {
    this.stream.getAudioTracks().forEach((t) => { t.enabled = !muted; });
  }

  // Which route is the audio taking, and how fast?
  async pathInfo() {
    const stats = await this.pc.getStats();
    let pair = null;
    stats.forEach((s) => {
      if (s.type === 'transport' && s.selectedCandidatePairId) pair = stats.get(s.selectedCandidatePairId);
    });
    if (!pair) stats.forEach((s) => { if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = pair || s; });
    if (!pair) return null;
    const local = stats.get(pair.localCandidateId);
    const remote = stats.get(pair.remoteCandidateId);
    const types = [local?.candidateType, remote?.candidateType];
    let route = 'internet';
    if (types.includes('relay')) route = 'relay';
    else if (types.every((t) => t === 'host')) route = 'local';
    return { route, rttMs: pair.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) : null };
  }

  close() {
    try { this.pc.close(); } catch { /* ignore */ }
  }
}
