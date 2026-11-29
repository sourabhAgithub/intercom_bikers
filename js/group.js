// Group call: everyone talks to everyone (a "mesh" of direct phone-to-phone voice links).
// Each phone keeps one VoiceLink per other member. The ntfy.sh relay is used only to find each
// other and swap connection details, exactly like rider ⇄ pillion online mode.
//
// Messages (all JSON over the relay; `to` means "only for this member"):
//   g-hello  { name, to? }        "I'm here" (broadcast on join, and again while someone is missing)
//   g-here   { name, to }         reply to a hello so the newcomer learns about us
//   g-offer  { to, session, sdp } / g-answer { to, session, sdp }
//   g-bye    {}                   leaving
// For every pair, the member with the smaller id makes the offer, so two phones never offer
// to each other at the same time.
import { CONFIG } from './config.js';
import { VoiceLink } from './rtc.js';
import { OnlineSignal } from './signal-online.js';
import { pack, unpack } from './pack.js';

/** Events: 'change' (roster or a link state changed), 'members' (someone joined/left/reconnected),
 *  'relayerror' (detail: Error: the relay refused a message, e.g. its daily limit),
 *  'blocked' (browser blocked autoplay), 'track' (detail: { track, kind: 'voice' | 'music' }),
 *  'data' (detail: { from, msg }: an app message from a member, e.g. the shared music queue) */
export class GroupCall extends EventTarget {
  constructor(code, stream, name) {
    super();
    this.code = code;
    this.stream = stream;
    this.name = name;
    this.signal = new OnlineSignal(code, CONFIG.groupTopicPrefix);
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
    this.musicMuted = false; // listener choice: don't play others' music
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
    return this.send({ type: 'g-hello', name: this.name, ...(to ? { to } : {}) });
  }

  upsert(id, name) {
    let p = this.peers.get(id);
    const isNew = !p;
    if (!p) {
      p = { id, name, link: null, audio: null, musicAudio: null, session: null, offeredAt: 0, lostAt: Date.now() };
      this.peers.set(id, p);
    } else if (name) {
      p.name = name;
    }
    if (isNew) { this.emit('change'); this.emit('members'); }
    return { p, isNew };
  }

  async onMessage(m) {
    if (this.closed || !m.from) return;
    if (m.to && m.to !== this.id) return; // meant for someone else

    if (m.type === 'g-hello') {
      const { p, isNew } = this.upsert(m.from, m.name);
      if (isNew || p.link?.state !== 'connected') await this.send({ type: 'g-here', to: p.id, name: this.name });
      this.maybeOffer(p);
    } else if (m.type === 'g-here') {
      const { p } = this.upsert(m.from, m.name);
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
      const { track, kind } = e.detail;
      const key = kind === 'music' ? 'musicAudio' : 'audio';
      if (!p[key]) {
        p[key] = document.createElement('audio');
        p[key].autoplay = true;
        p[key].setAttribute('playsinline', '');
        this.audioBox.appendChild(p[key]);
      }
      p[key].srcObject = new MediaStream([track]);
      if (kind === 'music') p[key].muted = this.musicMuted;
      this.emit('track', e.detail);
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
    if (!missing) this.helloGap = 8000;
    else if (now - this.lastHello > this.helloGap) {
      this.hello();
      this.helloGap = Math.min(60000, this.helloGap * 1.5);
    }
  }

  resumeAudio() {
    return Promise.all([...this.peers.values()].flatMap((p) => [p.audio, p.musicAudio]).filter(Boolean).map((a) => a.play()));
  }

  // Become the DJ (track) or stop (null): our music goes to every member, including later joiners.
  setMusicTrack(track) {
    this.musicTrack = track;
    for (const p of this.peers.values()) p.link?.setMusicTrack(track);
  }

  setMusicMuted(muted) {
    this.musicMuted = muted;
    for (const p of this.peers.values()) if (p.musicAudio) p.musicAudio.muted = muted;
  }

  memberIds() { return [...this.peers.keys()]; }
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
