// Plays this phone's songs for the shared queue (see musicqueue.js) and streams them to everyone in
// the call over each link's music channel (see rtc.js). This phone hears the same mix locally.
//
//   <audio> (song file) → volume → duck → ├─ this phone's speaker/headset
//                                        └─ MediaStream track → sent to the other phone(s)
//
// While anyone is talking the music is turned off ("mute", default) or lowered ("dip"), so voices
// always come through, then it fades back in.

/** Events: 'ended' (the song finished or couldn't play), 'blocked' (browser wants a tap first) */
export class MusicPlayer extends EventTarget {
  constructor() {
    super();
    const AC = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AC();
    this.el = new Audio();
    this.el.preload = 'auto';
    this.entryId = null; // queue entry being played
    this.url = null;

    const src = this.ctx.createMediaElementSource(this.el);
    this.volume = this.ctx.createGain();
    this.duckGain = this.ctx.createGain();
    const dest = this.ctx.createMediaStreamDestination();
    src.connect(this.volume).connect(this.duckGain);
    this.duckGain.connect(this.ctx.destination);
    this.duckGain.connect(dest);
    this.track = dest.stream.getAudioTracks()[0];

    const finished = () => { if (this.entryId) this.dispatchEvent(new Event('ended')); };
    this.el.addEventListener('ended', finished);
    this.el.addEventListener('error', () => { if (this.el.getAttribute('src')) finished(); });
    this.talkMode = 'mute';
    this.setVolume(0.35);
  }

  // Call from a tap (browsers only allow audio to start after a user gesture).
  unlock() { return this.ctx.resume().catch(() => {}); }

  async playFile(file, entryId) {
    this.entryId = entryId;
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = URL.createObjectURL(file);
    this.el.src = this.url;
    await this.ctx.resume().catch(() => {});
    try {
      await this.el.play();
    } catch (e) {
      if (e.name === 'NotAllowedError') this.dispatchEvent(new Event('blocked'));
      else throw e;
    }
  }

  resume() { return Promise.all([this.ctx.resume(), this.el.play()]); }

  stop() {
    this.entryId = null;
    this.el.pause();
    this.el.removeAttribute('src');
    this.el.load();
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = null;
  }

  setPaused(paused) {
    if (!this.entryId) return;
    if (paused && !this.el.paused) this.el.pause();
    else if (!paused && this.el.paused) this.el.play().catch(() => {});
  }

  // 0..1: how loud the music is for everyone (relative to voices).
  setVolume(v) {
    this.volume.gain.setTargetAtTime(Math.max(0, Math.min(1, v)), this.ctx.currentTime, 0.05);
  }

  // 'mute': music off while someone talks. 'dip': music lowered to 20%.
  setTalkMode(mode) { this.talkMode = mode; }

  // Fade out quickly when someone starts talking; bring the music back gently afterwards.
  duck(on) {
    const low = this.talkMode === 'dip' ? 0.2 : 0;
    this.duckGain.gain.setTargetAtTime(on ? low : 1, this.ctx.currentTime, on ? 0.05 : 0.6);
  }

  close() {
    this.stop();
    this.track.stop();
    this.ctx.close().catch(() => {});
  }
}
