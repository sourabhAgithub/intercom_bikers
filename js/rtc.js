// WebRTC voice link between the two phones.
// We use "non-trickle" ICE: wait until all connection candidates are known, then send one
// offer/answer blob. That makes QR pairing possible (one code each way, no server).
import { CONFIG } from './config.js';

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

/**
 * Events: 'track' (detail: MediaStreamTrack), 'state' (detail: connectionState)
 */
export class VoiceLink extends EventTarget {
  constructor(stream, { offline = false } = {}) {
    super();
    this.stream = stream;
    this.offline = offline;
    this.pc = new RTCPeerConnection({ iceServers: offline ? [] : CONFIG.iceServers });
    this.pc.addEventListener('track', (e) => this.emit('track', e.track));
    this.pc.addEventListener('connectionstatechange', () => this.emit('state', this.pc.connectionState));
    this.trackAttached = false;
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  get state() { return this.pc.connectionState; }

  async blob() {
    await waitForIce(this.pc, this.offline ? 1500 : CONFIG.iceGatherTimeoutMs);
    return trimSdp(this.pc.localDescription.sdp, { localOnly: this.offline });
  }

  // Rider side
  async createOffer({ iceRestart = false } = {}) {
    if (!this.trackAttached) {
      const tr = this.pc.addTransceiver(this.stream.getAudioTracks()[0], { direction: 'sendrecv', streams: [this.stream] });
      preferOpus(tr);
      this.trackAttached = true;
    }
    await this.pc.setLocalDescription(await this.pc.createOffer({ iceRestart }));
    return this.blob();
  }

  // Pillion side
  async acceptOffer(sdp) {
    await this.pc.setRemoteDescription({ type: 'offer', sdp });
    if (!this.trackAttached) {
      const tr = this.pc.getTransceivers()[0];
      await tr.sender.replaceTrack(this.stream.getAudioTracks()[0]);
      tr.sender.setStreams?.(this.stream);
      tr.direction = 'sendrecv';
      this.trackAttached = true;
    }
    await this.pc.setLocalDescription(await this.pc.createAnswer());
    return this.blob();
  }

  // Rider side
  async acceptAnswer(sdp) {
    await this.pc.setRemoteDescription({ type: 'answer', sdp });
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
