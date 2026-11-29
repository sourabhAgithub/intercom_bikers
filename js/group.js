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

/** Events: 'change' (roster or a link state changed), 'blocked' (browser blocked autoplay) */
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
    this.timer = null;
    this.closed = false;
    this.audioBox = document.getElementById('group-audio');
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

  send(msg) { return this.signal.send(msg).catch(() => {}); }

  hello(to) {
    this.lastHello = Date.now();
    return this.send({ type: 'g-hello', name: this.name, ...(to ? { to } : {}) });
  }

  upsert(id, name) {
    let p = this.peers.get(id);
    const isNew = !p;
    if (!p) {
      p = { id, name, link: null, audio: null, session: null, offeredAt: 0, lostAt: Date.now() };
      this.peers.set(id, p);
    } else if (name) {
      p.name = name;
    }
    if (isNew) this.emit('change');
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
    p.link = link;
    link.addEventListener('track', (e) => {
      if (p.link !== link) return;
      if (!p.audio) {
        p.audio = document.createElement('audio');
        p.audio.autoplay = true;
        p.audio.setAttribute('playsinline', '');
        this.audioBox.appendChild(p.audio);
      }
      p.audio.srcObject = new MediaStream([e.detail]);
      p.audio.play().catch(() => this.emit('blocked'));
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
    if (p.audio) { p.audio.srcObject = null; p.audio.remove(); }
    this.peers.delete(id);
    this.emit('change');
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
    if (missing && now - this.lastHello > 8000) this.hello();
  }

  resumeAudio() {
    return Promise.all([...this.peers.values()].filter((p) => p.audio).map((p) => p.audio.play()));
  }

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
