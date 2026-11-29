// Wraps the microphone in a noise gate: other riders hear you only while you're talking.
// Returns null when the browser can't do it (very old Safari); the raw mic is used then.

export const GATE_MODES = ['off', 'normal', 'strong'];
export const GATE_LABEL = { off: 'Off', normal: 'Normal', strong: 'Strong' };

/** Events: 'speaking' (detail: true | false | null when the filter is off),
 *  'remote' (detail: true while the other side is talking) */
export class VoiceGate extends EventTarget {
  static async create(rawStream, mode) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC || !('audioWorklet' in AC.prototype)) return null;
    const ctx = new AC();
    try {
      await ctx.audioWorklet.addModule(new URL('./voicegate-worklet.js', import.meta.url));
      return new VoiceGate(ctx, rawStream, mode);
    } catch (e) {
      ctx.close().catch(() => {});
      throw e;
    }
  }

  constructor(ctx, rawStream, mode) {
    super();
    this.ctx = ctx;
    const src = ctx.createMediaStreamSource(rawStream);

    // Audio path: cut deep rumble (wind buffeting, engine) that carries no speech.
    const highpass = ctx.createBiquadFilter();
    highpass.type = 'highpass';
    highpass.frequency.value = 120;

    // Detection path: roughly the 300–3000 Hz speech band.
    const band = ctx.createBiquadFilter();
    band.type = 'bandpass';
    band.frequency.value = 1000;
    band.Q.value = 0.7;

    this.node = new AudioWorkletNode(ctx, 'voice-gate', {
      numberOfInputs: 3, // 0: audio to send, 1: speech band for detection, 2: what we hear from others
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: { mode },
    });
    const dest = ctx.createMediaStreamDestination();
    src.connect(highpass).connect(this.node, 0, 0);
    src.connect(band).connect(this.node, 0, 1);
    this.node.connect(dest);
    this.stream = dest.stream;
    this.remotes = new Map(); // track id → source node feeding input 2

    let last = {};
    this.node.port.onmessage = (e) => {
      const { speaking, remote } = e.data;
      if (speaking !== last.speaking) this.dispatchEvent(new CustomEvent('speaking', { detail: speaking }));
      if (remote !== last.remote) this.dispatchEvent(new CustomEvent('remote', { detail: remote }));
      last = e.data;
    };
    // Phone calls, Siri etc. can suspend audio; pick it up again when possible.
    ctx.onstatechange = () => { if (ctx.state !== 'running' && ctx.state !== 'closed') this.resume(); };
    this.resume();
  }

  // Let the gate hear what the other phone(s) send, so it can tell their voice (leaking into our
  // mic) apart from ours. This only analyses the audio; playback still goes through <audio>.
  addRemote(track) {
    for (const [id, r] of this.remotes) {
      if (r.track.readyState === 'ended') { r.src.disconnect(); this.remotes.delete(id); }
    }
    if (this.remotes.has(track.id)) return;
    const src = this.ctx.createMediaStreamSource(new MediaStream([track]));
    src.connect(this.node, 0, 2);
    this.remotes.set(track.id, { track, src });
  }

  setMode(mode) { this.node.port.postMessage({ mode }); }

  resume() { return this.ctx.state === 'closed' ? Promise.resolve() : this.ctx.resume().catch(() => {}); }

  close() { this.ctx.close().catch(() => {}); }
}
