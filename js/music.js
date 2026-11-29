// Plays this phone's songs for the shared queue (see musicqueue.js) and streams them to everyone in
// the call over each link's music channel (see rtc.js). This phone hears the same mix locally.
//
//   <audio> (song file) → volume → ├─ this phone's speaker/headset
//                                 └─ MediaStream track → sent to the other phone(s)
//
// Volume is shared by everyone (set low so people can talk over the music).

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
    const dest = this.ctx.createMediaStreamDestination();
    src.connect(this.volume);
    this.volume.connect(this.ctx.destination);
    this.volume.connect(dest);
    this.track = dest.stream.getAudioTracks()[0];

    const finished = () => { if (this.entryId) this.dispatchEvent(new Event('ended')); };
    this.el.addEventListener('ended', finished);
    this.el.addEventListener('error', () => { if (this.el.getAttribute('src')) finished(); });
    this.setVolume(0.3);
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

  close() {
    this.stop();
    this.track.stop();
    this.ctx.close().catch(() => {});
  }
}
