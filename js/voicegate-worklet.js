// Noise gate that runs on the audio thread, so it keeps working when the page is in the background.
// Input 0: the audio to send. Input 1: the same audio band-passed to the speech range, used only to
// decide whether someone is talking (wind and engine rumble sit mostly below that range).
//
// The gate compares the speech-band level with a running estimate of the background noise, so it
// adapts as the noise changes with speed. Output is delayed by 30 ms ("look-ahead") so the gate is
// already open when the first syllable arrives.

const MODES = {
  // margin: how far above the background speech must be (dB). minDb: never open below this level.
  normal: { margin: 9, minDb: -58, holdMs: 450 },
  strong: { margin: 15, minDb: -50, holdMs: 300 },
};

class VoiceGateProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.mode = options.processorOptions?.mode || 'normal';
    this.floor = -60;          // background noise estimate, dB
    this.energy = 1e-9;        // speech-band power, smoothed over ~30 ms (single blocks are too jumpy)
    this.isOpen = false;
    this.holdLeft = 0;         // seconds the gate stays open after speech stops
    this.gain = 0;
    this.delay = new Float32Array(Math.round(sampleRate * 0.03));
    this.pos = 0;
    this.attack = 1 - Math.exp(-1 / (sampleRate * 0.005));  // ~5 ms fade in
    this.release = 1 - Math.exp(-1 / (sampleRate * 0.12));  // ~120 ms fade out
    this.reported = null;
    this.port.onmessage = (e) => { if (e.data?.mode) this.mode = e.data.mode; };
  }

  process(inputs, outputs) {
    const out = outputs[0]?.[0];
    if (!out) return true;
    const audio = inputs[0]?.[0];
    const detect = inputs[1]?.[0] || audio;
    const n = out.length;
    const dt = n / sampleRate;

    let sum = 0;
    if (detect) for (let i = 0; i < n; i++) sum += detect[i] * detect[i];
    this.energy += (sum / n - this.energy) * (1 - Math.exp(-dt / 0.03));
    const level = 10 * Math.log10(this.energy + 1e-12);

    const cfg = MODES[this.mode];
    if (!cfg) {
      this.isOpen = true; // filter off: send everything
    } else {
      const openAt = Math.max(this.floor + cfg.margin, cfg.minDb);
      if (level > openAt) {
        this.isOpen = true; this.holdLeft = cfg.holdMs / 1000;
      } else if (this.isOpen && level > openAt - 4) {
        this.holdLeft = cfg.holdMs / 1000; // still talking, just a bit quieter
      } else if (this.isOpen) {
        this.holdLeft -= dt;
        if (this.holdLeft <= 0) this.isOpen = false;
      }
    }

    // Background estimate: drops quickly to quiet moments (gaps between words), creeps up slowly
    // (4 dB/s while quiet, 1 dB/s while talking so long sentences don't close the gate).
    if (level < this.floor) this.floor += (level - this.floor) * (1 - Math.exp(-dt / 0.15));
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
    if (speaking !== this.reported) {
      this.reported = speaking;
      this.port.postMessage({ speaking });
    }
    return true;
  }
}

registerProcessor('voice-gate', VoiceGateProcessor);
