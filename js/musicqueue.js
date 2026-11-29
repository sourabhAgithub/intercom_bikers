// Shared music queue, like a Spotify Jam but with songs stored on the phones.
//
// Everyone can add songs from their own phone. Song files never leave their owner's phone: when a
// song's turn comes, its owner's phone plays it and streams it to everyone (music.js), then the next
// song's owner takes over. Anyone can go to the previous/next song or pause/resume, for everyone.
// Music only changes when someone presses a button; people talk over it. Tapping a song in the list
// plays it. The call's host can turn music controls off for some riders (they can still add songs).
//
// One phone keeps the master copy of the queue: the "keeper", which is simply the member with the
// smallest id, so every phone agrees without voting. Others send requests (add, skip, pause, …) to
// the keeper; the keeper applies them and sends the new queue to everyone. If the keeper leaves,
// the next smallest id takes over from its last copy.
//
// Messages over each link's data channel:
//   mq-state {state}  keeper → everyone
//   mq-add {entries} · mq-remove {id} · mq-skip {id} · mq-prev {id} · mq-jump {id} · mq-ended {id}
//   mq-pause {paused} · mq-set {key, value} (volume)                         member → keeper
//   mq-block {id, blocked}   host only: turn a rider's music controls off/on   host → keeper
import { MusicPlayer } from './music.js';

/**
 * transport: {
 *   members(): ids of everyone else in the call (even if briefly disconnected)
 *   reachable(): ids we can send to right now
 *   send(id, msg), setMusicTrack(track | null)
 *   hostId(): the call's host (decides who may control the music), or null
 * }
 * Events: 'change' (queue, playback or settings changed), 'blocked' (tap needed to start a song)
 */
export class MusicQueue extends EventTarget {
  constructor(myId, myName, transport) {
    super();
    this.me = myId;
    this.myName = myName;
    this.t = transport;
    // history: songs already played (oldest first), so "previous" can go back.
    // blocked: riders the host turned music controls off for.
    this.state = { v: 0, history: [], now: null, queue: [], paused: false, volume: 0.3, blocked: [] };
    this.files = new Map(); // entry id → File (only our own songs)
    this.counter = 0;
    this.player = null;
    this.localMuted = false; // this phone only (see setLocalMuted)
  }

  // Mute the music on this phone only (also when the song is playing from this phone).
  setLocalMuted(muted) {
    this.localMuted = muted;
    this.player?.setLocalMuted(muted);
    this.emit('change');
  }

  get keeper() { return [this.me, ...this.t.members()].sort()[0]; }

  /** May this rider use the music controls? (The host always may; if the host left, everyone may.) */
  canControl(id = this.me) {
    const host = this.t.hostId();
    if (!host || id === host || ![this.me, ...this.t.members()].includes(host)) return true;
    return !(this.state.blocked || []).includes(id);
  }
  get isHost() { return this.t.hostId() === this.me; }
  get isKeeper() { return this.keeper === this.me; }

  emit(type) { this.dispatchEvent(new Event(type)); }

  // Create the player inside a tap so the browser lets it make sound later.
  ensurePlayer() {
    if (this.player) return this.player;
    this.player = new MusicPlayer();
    this.player.addEventListener('ended', () => {
      if (this.player.entryId) this.request({ t: 'mq-ended', id: this.player.entryId });
    });
    this.player.addEventListener('blocked', () => this.emit('blocked'));
    this.player.unlock();
    return this.player;
  }

  /* ---------- actions from this phone ---------- */

  addFiles(files) {
    const entries = [];
    for (const f of files) {
      if (!f.type.startsWith('audio/') && !/\.(mp3|m4a|aac|wav|ogg|opus|flac)$/i.test(f.name)) continue;
      const id = `${this.me.slice(0, 8)}-${Date.now().toString(36)}-${++this.counter}`;
      this.files.set(id, f);
      entries.push({ id, owner: this.me, by: this.myName, title: f.name.replace(/\.[^.]+$/, '') });
    }
    if (!entries.length) throw new Error('No audio files picked. Choose MP3, M4A, WAV or similar.');
    this.request({ t: 'mq-add', entries });
    return entries.length;
  }
  remove(id) { this.request({ t: 'mq-remove', id }); }
  skip() { if (this.state.now) this.request({ t: 'mq-skip', id: this.state.now.id }); }
  prev() { this.request({ t: 'mq-prev', id: this.state.now?.id || null }); }
  jump(id) { if (id !== this.state.now?.id) this.request({ t: 'mq-jump', id }); }
  setBlocked(id, blocked) { this.request({ t: 'mq-block', id, blocked }); }
  setPaused(paused) { this.request({ t: 'mq-pause', paused }); }
  togglePause() { if (this.state.now) this.setPaused(!this.state.paused); else this.play(); }
  // Play: resume; or, after the list has finished, start the last song again.
  play() {
    if (this.state.now) this.setPaused(false);
    else if (this.state.history.length) this.prev();
  }
  set(key, value) { this.request({ t: 'mq-set', key, value }); }

  request(msg) {
    if (this.isKeeper) this.apply(msg, this.me);
    else this.t.send(this.keeper, msg);
  }

  /* ---------- messages from other phones ---------- */

  onMessage(from, msg) {
    if (!msg?.t?.startsWith('mq-')) return;
    if (msg.t === 'mq-state') {
      // Trust the keeper; otherwise only take a newer copy (e.g. while views of who's keeper differ).
      if (from === this.keeper || msg.state.v > this.state.v) {
        this.state = msg.state;
        this.sync();
      }
    } else if (this.isKeeper) {
      this.apply(msg, from);
    } else {
      this.t.send(this.keeper, msg); // sent to us by mistake (keeper just changed): pass it on
    }
  }

  // Someone joined, left or reconnected.
  membersChanged() {
    if (!this.isKeeper) return;
    const here = new Set([this.me, ...this.t.members()]);
    const s = this.state;
    const before = s.queue.length;
    s.queue = s.queue.filter((e) => here.has(e.owner)); // songs of people who left can't be played
    const hBefore = s.history.length;
    s.history = s.history.filter((e) => here.has(e.owner));
    let changed = s.queue.length !== before || s.history.length !== hBefore;
    if (s.now && !here.has(s.now.owner)) { this.advance(); changed = true; }
    if (changed) s.v++;
    this.broadcast(); // also gives newcomers the current queue
    this.sync();
  }

  /* ---------- keeper logic ---------- */

  apply(msg, from) {
    const s = this.state;
    s.blocked = s.blocked || [];
    const CONTROLS = ['mq-remove', 'mq-skip', 'mq-prev', 'mq-jump', 'mq-pause', 'mq-set'];
    if (CONTROLS.includes(msg.t) && !this.canControl(from)) return; // host turned their controls off
    switch (msg.t) {
      case 'mq-add':
        s.queue.push(...(msg.entries || []).filter((e) => e.owner === from).slice(0, 200));
        if (!s.now) this.advance();
        break;
      case 'mq-remove':
        s.queue = s.queue.filter((e) => e.id !== msg.id);
        break;
      case 'mq-skip':
      case 'mq-ended':
        if (s.now?.id === msg.id) this.advance();
        break;
      case 'mq-prev':
        if ((s.now?.id || null) !== msg.id || !s.history.length) return; // stale or nothing before
        if (s.now) s.queue.unshift(s.now);
        s.now = s.history.pop();
        s.paused = false;
        break;
      case 'mq-pause':
        if (s.now) s.paused = !!msg.paused;
        break;
      case 'mq-jump': {
        // Play the tapped song now; everything else keeps its place.
        const qi = s.queue.findIndex((e) => e.id === msg.id);
        const hi = s.history.findIndex((e) => e.id === msg.id);
        if (qi >= 0) {
          if (s.now) s.history = [...s.history, s.now].slice(-50);
          s.now = s.queue.splice(qi, 1)[0];
        } else if (hi >= 0) {
          if (s.now) s.queue.unshift(s.now);
          s.now = s.history.splice(hi, 1)[0];
        } else return;
        s.paused = false;
        break;
      }
      case 'mq-block':
        if (from !== this.t.hostId() || msg.id === from) return; // only the host decides
        s.blocked = s.blocked.filter((id) => id !== msg.id).concat(msg.blocked ? [msg.id] : []);
        break;
      case 'mq-set':
        if (msg.key === 'volume') s.volume = Math.max(0, Math.min(1, Number(msg.value) || 0));
        break;
      default:
        return;
    }
    s.v++;
    this.broadcast();
    this.sync();
  }

  advance() {
    const s = this.state;
    if (s.now) s.history = [...s.history, s.now].slice(-50);
    s.now = s.queue.shift() || null;
    s.paused = false;
  }

  broadcast() {
    for (const id of this.t.reachable()) this.t.send(id, { t: 'mq-state', state: this.state });
  }

  /* ---------- play our own song when it's our turn ---------- */

  sync() {
    const { now, paused, volume } = this.state;
    const mine = now && now.owner === this.me;
    if (mine) {
      const file = this.files.get(now.id);
      if (!file) { this.request({ t: 'mq-skip', id: now.id }); return; } // e.g. page was reloaded
      const p = this.ensurePlayer();
      p.setVolume(volume);
      p.setLocalMuted(this.localMuted);
      if (p.entryId !== now.id) {
        p.playFile(file, now.id).catch(() => this.request({ t: 'mq-ended', id: now.id }));
        this.t.setMusicTrack(p.track);
      }
      p.setPaused(paused);
    } else if (this.player?.entryId) {
      this.player.stop();
      this.t.setMusicTrack(null);
    }
    this.emit('change');
  }

  get playingHere() { return !!(this.player?.entryId && this.state.now?.owner === this.me); }

  close() {
    this.player?.close();
    this.player = null;
    this.files.clear();
  }
}
