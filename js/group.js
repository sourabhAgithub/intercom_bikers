// Group call: everyone talks to everyone (a "mesh" of direct phone-to-phone voice links).
// Each phone keeps one VoiceLink per other member. The ntfy.sh relay is used only to find each
// other and swap connection details, exactly like rider ⇄ pillion online mode.
//
// Messages (all JSON over the relay; `to` means "only for this member"):
//   g-hello  { name, host?, to? } "I'm here" (broadcast on join, and again while someone is missing)
//   g-here   { name, host?, to }  reply to a hello so the newcomer learns about us
// host: true from the member who tapped "Host a team call" (they decide who controls the music).
// color: each member's own color (see pickColor), so everyone shows the same color for them.
//   g-offer  { to, session, sdp } / g-answer { to, session, sdp }
//   g-bye    {}                   leaving
// For every pair, the member with the smaller id makes the offer, so two phones never offer
// to each other at the same time.
import { CONFIG } from './config.js';
import { VoiceLink } from './rtc.js';
import { OnlineSignal } from './signal-online.js';
import { pack, unpack } from './pack.js';
import { MusicSink } from './musicsync.js';
import { isAvatar } from './avatars.js';

// Rider colors, most distinct first. Each member keeps one nobody else in the call is using.
export const RIDER_COLORS = ['#ffb020', '#4cc3ff', '#ff6b9a', '#5fe08f', '#b693ff', '#2fd6c4', '#ff5a5a', '#c6e84f', '#6f8cff', '#d8dbe6'];

/** Events: 'change' (roster or a link state changed), 'members' (someone joined/left/reconnected),
 *  'relayerror' (detail: Error: the relay refused a message, e.g. its daily limit),
 *  'blocked' (browser blocked autoplay), 'track' (detail: { track, kind: 'voice' | 'music' }),
 *  'data' (detail: { from, msg }: an app message from a member, e.g. the shared music queue) */
export class GroupCall extends EventTarget {
  constructor(code, stream, name, { host = false, id = null, avatar = null } = {}) {
    super();
    this.code = code;
    this.stream = stream;
    this.name = name;
    this.host = host;
    this.avatar = isAvatar(avatar) ? avatar : null; // picture id (avatars.js), shown to everyone
    this.color = RIDER_COLORS[Math.floor(Math.random() * 6)]; // one of the 6 most distinct, until we see who's here
    this.signal = new OnlineSignal(code, CONFIG.groupTopicPrefix, id);
    this.id = this.signal.id;
    this.peers = new Map(); // id → { id, name, link, audio, session, offeredAt, lostAt }
    this.lastHello = 0;
    // Re-announce while someone is missing, backing off 8 s → 60 s: the free relay has a daily message
    // quota per internet connection, and newcomers announce themselves anyway when they join.
    this.helloGap = 8000;
    this.timer = null;
    this.closed = false;
    this.audioBox = document.getElementById('group-audio');
    this.musicTrack = null;  // our music (when one of our songs is playing), sent to every member
    this.musicMuted = false; // music muted on this phone only
  }

  async start() {
    this.signal.addEventListener('message', (e) => {
      this.onMessage(e.detail).catch((err) => console.warn('[group]', err));
    });
    await this.signal.open();
    await this.hello();
    this.timer = setInterval(() => this.tick(), 3000);
  }

  get connectedCount() {
    let n = 0;
    for (const p of this.peers.values()) if (p.link?.state === 'connected') n++;
    return n;
  }

  roster() {
    return [...this.peers.values()].map((p) => ({
      id: p.id,
      name: p.name || 'Rider ' + p.id.slice(0, 3).toUpperCase(),
      state: p.link?.state || 'new',
      host: p.host,
      color: p.color,
      avatar: p.avatar,
      stuck: p.link?.state !== 'connected' && !!p.lostAt && Date.now() - p.lostAt > 25000, // can't get through
    }));
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  send(msg) {
    return this.signal.send(msg)
      .then(() => { if (this.relayError) { this.relayError = null; this.emit('relayerror', null); } })
      .catch((e) => { this.relayError = e; this.emit('relayerror', e); });
  }

  hello(to) {
    this.lastHello = Date.now();
    return this.send({ type: 'g-hello', name: this.name, host: this.host, color: this.color, avatar: this.avatar, ...(to ? { to } : {}) });
  }

  upsert(id, name, host, color, avatar) {
    let p = this.peers.get(id);
    const isNew = !p;
    if (avatar !== undefined) avatar = isAvatar(avatar) ? avatar : null; // undefined: an older app that doesn't send one
    if (!p) {
      p = { id, name, host: !!host, color, avatar: avatar || null, link: null, audio: null, musicAudio: null, session: null, offeredAt: 0, lostAt: Date.now() };
      this.peers.set(id, p);
    } else {
      if (name) p.name = name;
      if (host !== undefined && !!host !== p.host) { p.host = !!host; this.emit('members'); }
      if (color && color !== p.color) { p.color = color; this.emit('change'); }
      if (avatar !== undefined && avatar !== p.avatar) { p.avatar = avatar; this.emit('change'); }
    }
    this.pickColor();
    if (isNew) { this.emit('change'); this.emit('members'); }
    return { p, isNew };
  }

  async onMessage(m) {
    if (this.closed || !m.from) return;
    if (m.to && m.to !== this.id) return; // meant for someone else

    if (m.type === 'g-hello') {
      const { p, isNew } = this.upsert(m.from, m.name, m.host, m.color, m.avatar);
      if (isNew || p.link?.state !== 'connected') await this.send({ type: 'g-here', to: p.id, name: this.name, host: this.host, color: this.color, avatar: this.avatar });
      this.maybeOffer(p);
    } else if (m.type === 'g-here') {
      const { p } = this.upsert(m.from, m.name, m.host, m.color, m.avatar);
      this.maybeOffer(p);
    } else if (m.type === 'g-offer') {
      const { p } = this.upsert(m.from);
      p.session = m.session;
      const link = this.newLink(p);
      const { sdp } = await unpack(m.sdp);
      const answer = await link.acceptOffer(sdp);
      if (p.session !== m.session || this.closed) return; // a newer offer arrived meanwhile
      await this.send({ type: 'g-answer', to: p.id, session: m.session, sdp: await pack({ sdp: answer }) });
    } else if (m.type === 'g-answer') {
      const p = this.peers.get(m.from);
      if (!p || !p.link || p.session !== m.session) return;
      const { sdp } = await unpack(m.sdp);
      await p.link.acceptAnswer(sdp);
    } else if (m.type === 'g-bye') {
      this.removePeer(m.from);
    }
  }

  // Start (or restart) the link to `p` if it's our turn to offer and nothing is in progress.
  maybeOffer(p) {
    if (this.id > p.id) return; // the other side offers
    const st = p.link?.state;
    if (st === 'connected') return;
    const inProgress = p.link && (st === 'new' || st === 'connecting') && Date.now() - p.offeredAt < 15000;
    if (inProgress) return;
    this.offer(p).catch((err) => console.warn('[group] offer', err));
  }

  async offer(p) {
    const session = crypto.randomUUID().slice(0, 8);
    p.session = session;
    p.offeredAt = Date.now();
    const link = this.newLink(p);
    const sdp = await link.createOffer();
    if (p.session !== session || this.closed) return;
    await this.send({ type: 'g-offer', to: p.id, session, sdp: await pack({ sdp }) });
  }

  newLink(p) {
    p.link?.close();
    const link = new VoiceLink(this.stream, { offline: false });
    link.setMusicTrack(this.musicTrack);
    p.link = link;
    link.addEventListener('data', (e) => { if (p.link === link) this.emit('data', { from: p.id, msg: e.detail }); });
    link.addEventListener('dataopen', () => { if (p.link === link) this.emit('members'); });
    link.addEventListener('track', (e) => {
      if (p.link !== link) return;
      const { track, kind, receiver } = e.detail;
      const key = kind === 'music' ? 'musicAudio' : 'audio';
      if (!p[key]) {
        p[key] = document.createElement('audio');
        p[key].autoplay = true;
        p[key].setAttribute('playsinline', '');
        this.audioBox.appendChild(p[key]);
      }
      this.emit('track', e.detail);
      if (kind === 'music') {
        // In sync with everyone else, and mutable on this phone only (musicsync.js).
        p.musicSink ||= new MusicSink(p[key]);
        p.musicSink.muted = this.musicMuted;
        p.musicSink.attach(track, receiver).catch(() => this.emit('blocked'));
        this.syncMusic(p);
        return;
      }
      p[key].srcObject = new MediaStream([track]);
      p[key].play().catch(() => this.emit('blocked'));
    });
    link.addEventListener('state', (e) => {
      if (p.link !== link) return;
      if (e.detail === 'connected') p.lostAt = 0;
      else if (!p.lostAt) p.lostAt = Date.now();
      this.emit('change');
    });
    return link;
  }

  removePeer(id) {
    const p = this.peers.get(id);
    if (!p) return;
    p.link?.close();
    p.musicSink?.close();
    for (const a of [p.audio, p.musicAudio]) if (a) { a.srcObject = null; a.remove(); }
    this.peers.delete(id);
    this.emit('change');
    this.emit('members');
  }

  // Runs every 3 s: repair dropped links, forget members gone for a while, keep knocking.
  tick() {
    if (this.closed) return;
    const now = Date.now();
    let missing = this.peers.size === 0;
    for (const p of [...this.peers.values()]) {
      const st = p.link?.state;
      if (st === 'connected') continue;
      missing = true;
      if (p.lostAt && now - p.lostAt > CONFIG.groupDropAfterMs) { this.removePeer(p.id); continue; }
      if (this.id > p.id) continue; // they will re-offer; our hello below nudges them
      const broken = !p.link || st === 'failed' || st === 'closed'
        || (st === 'disconnected' && now - p.lostAt > CONFIG.reconnectAfterMs);
      const stale = now - p.offeredAt > 15000;
      if ((broken || stale) && now - p.offeredAt > 6000) this.offer(p).catch(() => {});
    }
    for (const p of this.peers.values()) this.syncMusic(p);
    if (!missing) this.helloGap = 8000;
    else if (now - this.lastHello > this.helloGap) {
      this.hello();
      this.helloGap = Math.min(60000, this.helloGap * 1.5);
    }
  }

  resumeAudio() {
    return Promise.all([...this.peers.values()].flatMap((p) => [p.audio?.play(), p.musicSink?.resume()]).filter(Boolean));
  }

  setMusicMuted(muted) {
    this.musicMuted = muted;
    for (const p of this.peers.values()) p.musicSink?.setMuted(muted);
  }

  // Keep each member's incoming music at the shared delay (their network delay changes over time).
  async syncMusic(p) {
    if (!p.musicSink || p.link?.state !== 'connected') return;
    const info = await p.link.pathInfo().catch(() => null);
    await p.musicSink.sync(info?.rttMs ?? 0);
  }

  // Become the DJ (track) or stop (null): our music goes to every member, including later joiners.
  setMusicTrack(track) {
    this.musicTrack = track;
    for (const p of this.peers.values()) p.link?.setMusicTrack(track);
  }


  memberIds() { return [...this.peers.keys()]; }

  // Name or picture changed during the call: tell everyone.
  setProfile(name, avatar) {
    this.name = name || this.name;
    this.avatar = isAvatar(avatar) ? avatar : null;
    this.emit('change');
    this.hello();
  }

  // If someone already has our color, the newer pick (larger id) moves to a free one and re-announces.
  pickColor() {
    const taken = new Set([...this.peers.values()].map((p) => p.color).filter(Boolean));
    const clash = [...this.peers.values()].some((p) => p.color === this.color && p.id < this.id);
    if (!clash) return;
    this.color = RIDER_COLORS.find((c) => !taken.has(c)) || this.color;
    this.emit('change');
    this.hello(); // tell everyone our new color
  }
  colorOf(id) { return id === this.id ? this.color : this.peers.get(id)?.color; }
  // The host's id (us, or the member who announced host: true), or null if the host has left.
  hostId() { return this.host ? this.id : [...this.peers.values()].find((p) => p.host)?.id || null; }
  reachableIds() { return [...this.peers.values()].filter((p) => p.link?.dataOpen).map((p) => p.id); }
  sendTo(id, msg) { return this.peers.get(id)?.link?.sendData(msg) || false; }
  nameOf(id) { return this.roster().find((p) => p.id === id)?.name || 'Someone'; }

  leave() {
    if (this.closed) return;
    this.closed = true;
    this.send({ type: 'g-bye' });
    clearInterval(this.timer);
    for (const id of [...this.peers.keys()]) this.removePeer(id);
    // Give the bye a moment to go out before dropping the relay connection.
    setTimeout(() => this.signal.close(), 300);
  }
}
