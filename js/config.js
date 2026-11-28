// All the knobs in one place.
export const CONFIG = {
  // Free public message relay used ONLY to swap connection details when online.
  // Voice never goes through it. You can self-host ntfy and point this at your own server.
  ntfyBase: 'https://ntfy.sh',
  topicPrefix: 'bikecom-v1-',

  // STUN lets two phones on different mobile networks find each other over the internet.
  // On mobile carriers with strict NAT (common), a direct internet connection can fail. If so,
  // add a TURN server here, e.g. { urls: 'turn:host:3478', username: '...', credential: '...' }.
  // The hotspot setup never needs one.
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ],

  // How long to wait for connection candidates before sending the offer/answer.
  iceGatherTimeoutMs: 3000,

  // How long a "disconnected" call may last before we try to reconnect.
  reconnectAfterMs: 4000,
};
