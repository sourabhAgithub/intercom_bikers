// Noise gate that runs on the audio thread, so it keeps working when the page is in the background.
// Input 0: the audio to send. Input 1: the same audio band-passed to the speech range, used only to
// decide whether someone is talking (wind and engine rumble sit mostly below that range).
// Input 2: what we're hearing from the other phone(s), used to stop sending their voice back.
//
// The gate opens only when all of these hold:
//  1. Above the background: speech must beat a running noise estimate (adapts as wind changes).
//  2. Near-talk: speech must be close to how loud *this phone's wearer* normally sounds. A headset
//     mic hears its own wearer far louder than the pillion half a metre away, so the partner's voice
//     leaking into this mic (the main cause of echo on a bike) stays below the bar.
//  3. Echo guard: while the other side is talking, the bar is raised further, so their voice
//     arriving through the air (or the phone speaker) isn't sent back to them. Talking over them
//     still works because your own voice is much louder at your mic.
// Output is delayed by 30 ms ("look-ahead") so the gate is already open when the first syllable arrives.

const MODES = {
  // margin: dB above background. minDb: absolute minimum. holdMs: stay open after speech.
  // nearDb: how far below the wearer's usual speech level a sound may be and still count as them.
  // duckDb: extra dB required while the other side is talking.
  normal: { margin: 9, minDb: -58, holdMs: 450, nearDb: 12, duckDb: 8 },
  strong: { margin: 15, minDb: -50, holdMs: 300, nearDb: 10, duckDb: 10 },
};

const smooth = (tau, dt) => 1 - Math.exp(-dt / tau);

class VoiceGateProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.mode = options.processorOptions?.mode || 'normal';
    this.floor = -60;          // background noise estimate, dB
    this.energy = 1e-9;        // speech-band power, smoothed over ~30 ms (single blocks are too jumpy)
    this.voice = -100;         // the wearer's usual speech level, dB (learned while they talk)
    this.remoteEnergy = 1e-12;
    this.remoteFloor = -70;
    this.remoteHold = 0;       // seconds the "other side is talking" flag stays on
    this.isOpen = false;
    this.holdLeft = 0;         // seconds the gate stays open after speech stops
    this.gain = 0;
    this.delay = new Float32Array(Math.round(sampleRate * 0.03));
    this.pos = 0;
    this.attack = 1 - Math.exp(-1 / (sampleRate * 0.005));  // ~5 ms fade in
    this.release = 1 - Math.exp(-1 / (sampleRate * 0.12));  // ~120 ms fade out
    this.reported = null;
    this.reportedRemote = false;
    this.port.onmessage = (e) => { if (e.data?.mode) this.mode = e.data.mode; };
  }

  static level(block, prev, k) {
    let sum = 0;
    if (block) for (let i = 0; i < block.length; i++) sum += block[i] * block[i];
    return prev + ((block ? sum / block.length : 0) - prev) * k;
  }

  process(inputs, outputs) {
    const out = outputs[0]?.[0];
    if (!out) return true;
    const audio = inputs[0]?.[0];
    const detect = inputs[1]?.[0] || audio;
    const remote = inputs[2]?.[0];
    const n = out.length;
    const dt = n / sampleRate;

    this.energy = VoiceGateProcessor.level(detect, this.energy, smooth(0.03, dt));
    const level = 10 * Math.log10(this.energy + 1e-12);

    // Is the other side talking? (Their audio is usually silence between phrases, since their
    // phone gates too; the floor handles a sender with the filter off.)
    this.remoteEnergy = VoiceGateProcessor.level(remote, this.remoteEnergy, smooth(0.05, dt));
    const rLevel = 10 * Math.log10(this.remoteEnergy + 1e-12);
    if (rLevel < this.remoteFloor) this.remoteFloor += (rLevel - this.remoteFloor) * smooth(0.3, dt);
    else this.remoteFloor += 2 * dt;
    this.remoteFloor = Math.min(-30, Math.max(-100, this.remoteFloor));
    if (rLevel > Math.max(-55, this.remoteFloor + 8)) this.remoteHold = 0.35;
    else this.remoteHold = Math.max(0, this.remoteHold - dt);
    const remoteTalking = this.remoteHold > 0;

    const cfg = MODES[this.mode];
    if (!cfg) {
      this.isOpen = true; // filter off: send everything
    } else {
      const openAt = Math.max(this.floor + cfg.margin, cfg.minDb, this.voice - cfg.nearDb)
        + (remoteTalking ? cfg.duckDb : 0);
      // Their voice reaches our mic ~0.1–0.3 s before their audio arrives over the network, so the
      // gate may already have opened on it. While they talk, give no leeway and a short hold, so a
      // gate opened by their voice closes quickly instead of carrying it back to them.
      const hold = (remoteTalking ? 0.12 : cfg.holdMs / 1000);
      if (level > openAt) {
        this.isOpen = true; this.holdLeft = hold;
      } else if (this.isOpen && !remoteTalking && level > openAt - 4) {
        this.holdLeft = hold; // still talking, just a bit quieter
      } else if (this.isOpen) {
        this.holdLeft = Math.min(this.holdLeft, hold) - dt;
        if (this.holdLeft <= 0) this.isOpen = false;
      }
    }

    // Learn the wearer's speech level: only while the gate is open, the sound is clearly speech, and
    // the other side is quiet (otherwise we might learn the partner's voice instead). It rises over
    // ~1 s, so a short bang or gust barely moves it, and sinks 0.5 dB/s so it can re-learn.
    if (this.isOpen && !remoteTalking && level > this.floor + 12 && level > this.voice) {
      this.voice += (level - this.voice) * smooth(1.0, dt);
    } else {
      this.voice = Math.max(-100, this.voice - 0.5 * dt);
    }

    // Background estimate: drops quickly to quiet moments (gaps between words), creeps up slowly
    // (4 dB/s while quiet, 1 dB/s while talking so long sentences don't close the gate).
    if (level < this.floor) this.floor += (level - this.floor) * smooth(0.15, dt);
    else this.floor += (this.isOpen ? 1 : 4) * dt;
    this.floor = Math.min(-20, Math.max(-90, this.floor));

    const target = this.isOpen ? 1 : 0;
    const d = this.delay;
    for (let i = 0; i < n; i++) {
      const x = audio ? audio[i] : 0;
      const delayed = d[this.pos];
      d[this.pos] = x;
      this.pos = (this.pos + 1) % d.length;
      this.gain += (target - this.gain) * (target > this.gain ? this.attack : this.release);
      out[i] = delayed * this.gain;
    }

    const speaking = cfg ? this.isOpen : null;
    if (speaking !== this.reported || remoteTalking !== this.reportedRemote) {
      this.reported = speaking;
      this.reportedRemote = remoteTalking;
      this.port.postMessage({ speaking, remote: remoteTalking }); // also used to dip shared music
    }
    return true;
  }
}

registerProcessor('voice-gate', VoiceGateProcessor);
