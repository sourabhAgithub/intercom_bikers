// All the knobs in one place.
export const CONFIG = {
  // Free public message relay used ONLY to swap connection details when online.
  // Voice never goes through it. You can self-host ntfy and point this at your own server.
  ntfyBase: 'https://ntfy.sh',
  topicPrefix: 'bikecom-v1-',
  groupTopicPrefix: 'bikecom-grp-v1-', // group calls use their own topics, so codes never clash

  // Group calls: every phone sends its voice to every other phone, so more people means more
  // upload and battery. Around 6 works well on mobile data.
  groupSoftMax: 6,
  // Forget a group member whose link has been down this long (they probably left or lost signal).
  groupDropAfterMs: 45000,

  // STUN lets two phones on different mobile networks find each other over the internet.
  // On mobile carriers with strict NAT (common), a direct internet connection can fail. If so,
  // add a TURN server here, e.g. { urls: 'turn:host:3478', username: '...', credential: '...' }.
  // The hotspot setup never needs one.
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ],

  // Shared music is sent in stereo at this bitrate (voice uses Opus defaults, ~32 kbps mono).
  musicBitrate: 96000,

  // How long to wait for connection candidates before sending the offer/answer.
  iceGatherTimeoutMs: 3000,

  // How long a "disconnected" call may last before we try to reconnect.
  reconnectAfterMs: 4000,
};
