// Online signalling over ntfy.sh: a free public pub/sub relay.
// Both phones subscribe to the same topic (derived from the room code) and post small JSON
// messages to swap the offer/answer. Only connection details pass through it, never voice.
import { CONFIG } from './config.js';

export const RELAY_LIMIT = 'The free pairing relay (ntfy.sh) has reached its daily limit for this internet connection, '
  + 'so phones can\'t find each other through it right now. Switch this phone to mobile data and try again, '
  + 'or use Offline QR (rider ⇄ pillion).';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I to avoid misreading

export function newRoomCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join('');
}

export function normaliseCode(code) {
  return (code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
}

/** Events: 'message' (detail: { type, from, ...payload }) */
export class OnlineSignal extends EventTarget {
  constructor(room, prefix = CONFIG.topicPrefix, id = null) {
    super();
    this.id = id || crypto.randomUUID(); // kept after a reload, so the others see the same member
    this.topic = prefix + room;
    this.es = null;
  }

  open(timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      const es = new EventSource(`${CONFIG.ntfyBase}/${this.topic}/sse`);
      this.es = es;
      const timer = setTimeout(() => reject(new Error('Could not reach the signalling relay')), timeoutMs);
      es.onopen = () => { clearTimeout(timer); resolve(); };
      es.onmessage = (e) => {
        let outer, msg;
        try { outer = JSON.parse(e.data); } catch { return; }
        if (outer.event !== 'message' || !outer.message) return;
        try { msg = JSON.parse(outer.message); } catch { return; }
        if (!msg || msg.from === this.id) return; // ignore our own echo
        this.dispatchEvent(new CustomEvent('message', { detail: msg }));
      };
      // EventSource reconnects by itself after errors; nothing else to do here.
    });
  }

  get connected() { return this.es?.readyState === EventSource.OPEN; }

  async send(msg) {
    // cache=no: the relay doesn't store the message, it only forwards it to current subscribers.
    const res = await fetch(`${CONFIG.ntfyBase}/${this.topic}?cache=no`, {
      method: 'POST',
      body: JSON.stringify({ ...msg, from: this.id }),
    });
    if (res.status === 429) throw new Error(RELAY_LIMIT);
    if (!res.ok) throw new Error(`Relay error ${res.status}`);
  }

  close() {
    this.es?.close();
    this.es = null;
  }
}
