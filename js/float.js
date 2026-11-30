// Floating window (Picture-in-Picture): a live status card drawn on a canvas, turned into a silent
// video and floated over other apps (e.g. Maps). The video has no sound and never touches the call
// or music audio. Buttons in the floating window come from Media Session (see app.js).

const W = 480, H = 270;          // 16:9, the shape floating windows like best
const FPS = 2;                   // redraw rate: low for battery, but frames must keep coming
const COLOR = { ok: '#34d17a', warn: '#ffb020', bad: '#ff5a5a', text: '#eef0f3', muted: '#9aa3af', bg: '#0e1014', line: '#2a2f38' };

function canWebkitPip() {
  const v = document.createElement('video');
  return typeof v.webkitSetPresentationMode === 'function'
    && typeof v.webkitSupportsPresentationMode === 'function'
    && v.webkitSupportsPresentationMode('picture-in-picture');
}

/** Events: 'change' (opened or closed), 'close' (the floating window went away). */
export class FloatCard extends EventTarget {
  static get supported() {
    if (!('captureStream' in HTMLCanvasElement.prototype)) return false;
    const std = !!document.pictureInPictureEnabled && 'requestPictureInPicture' in HTMLVideoElement.prototype;
    return std || canWebkitPip();
  }

  /** @param video a muted, playsinline <video>; @param getInfo () => card contents (see draw) */
  constructor(video, getInfo) {
    super();
    this.video = video;
    this.getInfo = getInfo;
    this.canvas = null;
    this.timer = 0;
    this.floating = false;
    video.muted = true;
    video.playsInline = true;
    video.addEventListener('enterpictureinpicture', () => this.entered());
    video.addEventListener('leavepictureinpicture', () => this.left());
    video.addEventListener('webkitpresentationmodechanged', () => {
      if (video.webkitPresentationMode === 'picture-in-picture') this.entered(); else this.left();
    });
    // If the floating window's own pause button stops the video, start it again so frames keep coming.
    video.addEventListener('pause', () => { if (this.floating) video.play().catch(() => {}); });

    // Android Chrome doesn't always fire "leavepictureinpicture" when the user expands the floating
    // window back to the full app (and the page counts as visible the whole time). So also re-check
    // on other signals, and treat "the page is big again" or "the user touched the page" as back in the app.
    const sync = () => this.sync();
    for (const ev of ['resize', 'focus', 'pageshow']) window.addEventListener(ev, sync);
    document.addEventListener('visibilitychange', sync);
    window.addEventListener('resize', () => this.checkExpanded());
    document.addEventListener('pointerdown', (e) => {
      // On a phone the page can't be touched while it floats, so a touch means the app is full size again.
      if (this.floating && e.pointerType === 'touch' && !e.target.closest?.('[data-float]')) this.close();
    }, true);
  }

  // Is the browser actually showing our floating window?
  isOpen() {
    return document.pictureInPictureElement === this.video || this.video.webkitPresentationMode === 'picture-in-picture';
  }

  // Our "floating" flag says yes but the browser says no: it closed without telling us.
  sync() {
    if (this.floating && !this.isOpen()) this.left();
  }

  // Android floats the whole page: it shrinks to the small window, then grows back when expanded.
  checkExpanded() {
    if (!this.floating || !this.startSize) return;
    const w = window.innerWidth, h = window.innerHeight;
    if (w < this.startSize.w * 0.6 || h < this.startSize.h * 0.6) this.shrunk = true;
    else if (this.shrunk && w >= this.startSize.w * 0.9 && h >= this.startSize.h * 0.8) this.close();
  }

  // At call start: get the silent video playing, so the float (and auto-float) can open instantly.
  prepare() {
    if (!this.canvas) {
      this.canvas = document.createElement('canvas');
      this.canvas.width = W;
      this.canvas.height = H;
    }
    if (!this.video.srcObject) {
      this.video.srcObject = this.canvas.captureStream(FPS);
      this.draw(); // first frame, so the video has a size
    }
    // Where supported, float automatically when the user leaves the page.
    if ('autoPictureInPicture' in this.video) this.video.autoPictureInPicture = true;
    this.video.setAttribute('autopictureinpicture', '');
    return this.video.play().catch(() => {});
  }

  async open() {
    if (this.floating) return;
    if (!this.video.srcObject) this.prepare(); // don't await: keep the tap's permission to open
    this.draw();
    this.video.play().catch(() => {});
    this.startSize = { w: window.innerWidth, h: window.innerHeight };
    this.shrunk = false;
    if (document.pictureInPictureEnabled && this.video.requestPictureInPicture) {
      await this.video.requestPictureInPicture();
    } else {
      this.video.webkitSetPresentationMode('picture-in-picture');
    }
    // The browser may think it's still floating from last time and then fires no "enter" event.
    if (this.isOpen()) this.entered();
  }

  // Close the floating window. Our state is reset straight away, so the Float button always responds,
  // even when the browser never reports that the window went away.
  close() {
    if (document.pictureInPictureElement === this.video) document.exitPictureInPicture().catch(() => {});
    else if (this.video.webkitPresentationMode === 'picture-in-picture') this.video.webkitSetPresentationMode('inline');
    this.left();
  }

  // Call ended: close and release the video.
  stop() {
    this.close();
    this.left();
    this.video.pause();
    this.video.srcObject = null;
  }

  entered() {
    if (this.floating) return;
    this.floating = true;
    this.draw();
    clearInterval(this.timer);
    this.timer = setInterval(() => {
      if (!this.isOpen()) return this.left(); // closed without an event: stop and reset the button
      this.draw();
    }, 1000 / FPS);
    this.dispatchEvent(new Event('change'));
  }

  left() {
    clearInterval(this.timer);
    this.timer = 0;
    if (!this.floating) return;
    this.floating = false;
    this.dispatchEvent(new Event('change'));
    this.dispatchEvent(new Event('close'));
  }

  /* info: { state, level: 'ok'|'warn'|'bad', route, talk, talkOn, muted, team, song: { title, paused } | null } */
  draw() {
    if (!this.canvas) return;
    const info = this.getInfo() || {};
    const c = this.canvas.getContext('2d');
    c.fillStyle = COLOR.bg;
    c.fillRect(0, 0, W, H);
    c.textBaseline = 'middle';
    const font = (px, weight = 700) => `${weight} ${px}px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
    const fit = (text, maxW) => {
      let t = String(text || '');
      if (c.measureText(t).width <= maxW) return t;
      while (t.length > 1 && c.measureText(t + '…').width > maxW) t = t.slice(0, -1);
      return t + '…';
    };

    // 1. Connection state with a colour dot.
    const lvl = COLOR[info.level] || COLOR.muted;
    c.fillStyle = lvl;
    c.beginPath(); c.arc(40, 44, 16, 0, Math.PI * 2); c.fill();
    c.fillStyle = COLOR.text;
    c.font = font(42);
    c.fillText(fit(info.state || 'BikeCom', W - 90), 70, 46);

    // 2. Route (or team count).
    c.fillStyle = COLOR.muted;
    c.font = font(26, 500);
    c.fillText(fit([info.route, info.team].filter(Boolean).join(' · '), W - 48), 24, 98);

    // 3. Mic: muted, or who is talking.
    c.fillStyle = COLOR.line;
    c.fillRect(0, 128, W, 2);
    if (info.muted) {
      c.fillStyle = COLOR.bad;
      c.beginPath();
      if (c.roundRect) c.roundRect(20, 142, W - 40, 54, 12); else c.rect(20, 142, W - 40, 54);
      c.fill();
      c.fillStyle = '#fff';
      c.font = font(32);
      c.fillText(fit('MIC MUTED' + (info.talk && info.talkOn ? ' · ' + info.talk : ''), W - 70), 36, 170);
    } else {
      c.fillStyle = info.talkOn ? COLOR.ok : COLOR.line;
      c.beginPath(); c.arc(40, 170, 12, 0, Math.PI * 2); c.fill();
      c.fillStyle = info.talkOn ? COLOR.ok : COLOR.muted;
      c.font = font(34);
      c.fillText(fit(info.talk || 'Mic on', W - 90), 64, 171);
    }

    // 4. Shared music.
    if (info.song) {
      c.fillStyle = info.song.paused ? COLOR.muted : '#ffb020';
      c.font = font(28);
      c.fillText((info.song.paused ? '⏸ ' : '▶ ') + fit(info.song.title, W - 90), 24, 234);
    }
  }
}
