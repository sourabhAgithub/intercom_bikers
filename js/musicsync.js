// Plays the music arriving from another phone, in sync with everyone else.
//
// Without help, each phone hears the music at a different moment: the phone playing the song hears
// it instantly, the others after their own network delay plus buffering (different per phone).
// So everyone aims for the same total delay, CONFIG.musicSyncMs, after the song's phone plays it:
//   - the song's phone delays its own speaker by that amount (music.js);
//   - each receiving phone holds the music for (total − its network delay − fixed processing time).
// Chrome/Android: the browser's jitter buffer is told to hold that long (jitterBufferTarget).
// Safari/iPhone (no such setting): the app adds the missing delay itself with Web Audio.
//
// Also handles muting the music on this phone only.
import { CONFIG } from './config.js';

const forceAppDelay = new URLSearchParams(location.search).has('appdelay'); // test the Safari path in Chrome

export class MusicSink {
  constructor(el) {
    this.el = el;          // <audio> element for this music stream
    this.muted = false;
    this.receiver = null;
    this.native = false;   // true: browser holds the music (jitterBufferTarget)
    this.ctx = null;       // Web Audio path (Safari)
    this.lastJb = null;    // for measuring the recent buffering delay
  }

  attach(track, receiver) {
    this.receiver = receiver || null;
    this.native = !forceAppDelay && !!receiver && 'jitterBufferTarget' in receiver;
    const stream = new MediaStream([track]);
    this.el.srcObject = stream;
    if (!this.native) {
      if (!this.ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        this.ctx = new AC();
        this.delay = this.ctx.createDelay(4);
        this.gain = this.ctx.createGain();
        this.delay.connect(this.gain).connect(this.ctx.destination);
      }
      this.src?.disconnect();
      this.src = this.ctx.createMediaStreamSource(stream);
      this.src.connect(this.delay);
      this.ctx.resume().catch(() => {});
    }
    this.applyMute();
    return this.el.play();
  }

  resume() { return Promise.all([this.el.play(), this.ctx?.resume()]); }

  setMuted(muted) { this.muted = muted; this.applyMute(); }

  applyMute() {
    // Web Audio path: the element only feeds Web Audio (it stays muted, or we'd hear it twice).
    this.el.muted = this.native ? this.muted : true;
    if (this.gain) this.gain.gain.value = this.muted ? 0 : 1;
  }

  /** Re-aim at the shared delay. rttMs: round-trip time to the phone playing the song. */
  async sync(rttMs) {
    if (!this.receiver) return;
    const want = CONFIG.musicSyncMs - (rttMs || 0) / 2 - CONFIG.musicSyncFixedMs; // ms of buffering we want
    if (this.native) {
      this.receiver.jitterBufferTarget = Math.max(0, Math.min(4000, Math.round(want)));
      return;
    }
    // Web Audio path: add whatever the browser's own buffering doesn't already cover.
    let jbMs = 60; // typical, until measured
    try {
      (await this.receiver.getStats()).forEach((s) => {
        if (s.type !== 'inbound-rtp') return;
        const cur = { d: s.jitterBufferDelay, n: s.jitterBufferEmittedCount };
        if (this.lastJb && cur.n > this.lastJb.n) jbMs = ((cur.d - this.lastJb.d) / (cur.n - this.lastJb.n)) * 1000;
        else if (cur.n) jbMs = (cur.d / cur.n) * 1000;
        this.lastJb = cur;
      });
    } catch { /* keep the typical value */ }
    const extra = Math.max(0, Math.min(3.5, (want - jbMs) / 1000));
    if (this.ctx && Math.abs(this.delay.delayTime.value - extra) > 0.01) {
      this.delay.delayTime.setTargetAtTime(extra, this.ctx.currentTime, 0.3); // glide, no clicks
    }
  }

  close() {
    this.src?.disconnect();
    this.el.srcObject = null;
    this.ctx?.close().catch(() => {});
    this.ctx = null;
  }
}
