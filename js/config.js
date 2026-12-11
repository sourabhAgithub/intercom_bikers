// All the knobs in one place.
export const CONFIG = {
  // Free public message relay used ONLY to swap connection details when online.
  // Voice never goes through it. You can self-host ntfy and point this at your own server.
  ntfyBase: 'https://ntfy.sh',

  // Login / Guest screen on first visit, and the 👤 button. false = the app opens straight on the home screen.
  // Set to true to show the welcome screen (Log in / Continue as guest) and the 👤 button.
  accountsOn: true,

  // Accounts (optional): the "Web API key" of your free Firebase project
  // (Firebase console → ⚙ Project settings → General → Web API key), with Email/Password sign-in
  // switched on. Leave empty to offer Guest only. This key is meant to be public.
  firebaseApiKey: 'AIzaSyC2_913fLvAwxlJXY5pwUN1QrRBCC8PdMM',
  // "Continue with Google": the Web client ID from Firebase → Authentication → Sign-in method → Google →
  // Web SDK configuration (ends in .apps.googleusercontent.com). Empty = no Google button.
  // The site's address must be listed under that client's "Authorised JavaScript origins" in Google Cloud.
  googleClientId: '706550363550-7hgbtf8cao6mje917lme7fuu90fmuh3k.apps.googleusercontent.com',

  // After a reload the app rejoins the same call by itself if it was in it this recently;
  // older calls (up to resumeAskMs) get a "Rejoin?" button instead.
  resumeAutoMs: 10 * 60 * 1000,
  resumeAskMs: 12 * 60 * 60 * 1000,
  topicPrefix: 'bikecom-v1-',
  groupTopicPrefix: 'bikecom-grp-v1-', // group calls use their own topics, so codes never clash

  // Group calls: every phone sends its voice to every other phone, so more people means more
  // upload and battery. Around 6 works well on mobile data.
  groupSoftMax: 6,
  // Forget a group member whose link has been down this long (they probably left or lost signal).
  groupDropAfterMs: 45000,

  // STUN lets two phones on different networks find each other over the internet.
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ],

  // Relay (TURN) for when phones can't reach each other directly, typically one on home Wi-Fi and
  // one on mobile data (router + carrier address sharing block the direct path). Used only as a
  // fallback. Set ONE of these for everyone (each phone can also set its own under
  // "Connection relay" on the home screen):
  //   turn: 'https://YOURAPP.metered.live/api/v1/turn/credentials?apiKey=YOUR_KEY'   (Metered, free plan)
  //   turn: [{ urls: 'turn:relay.example.com:3478', username: 'user', credential: 'pass' }]
  // Note: anything here is visible to whoever opens the app, so use a free/limited account.
  // Offline / hotspot calls never need it.
  turn: '',

  // Shared music is sent in stereo at this bitrate (voice uses Opus defaults, ~32 kbps mono).
  musicBitrate: 96000,
  // Music sync: every phone hears the music this long after the song's phone starts it (its own
  // speaker is delayed to match). Must cover the slowest phone's network + buffering delay.
  musicSyncMs: 400,
  // Encoding, packet and playback time a receiving phone adds on top of network + buffering.
  musicSyncFixedMs: 30,

  // How long to wait for connection candidates before sending the offer/answer
  // (a bit longer with a relay, whose candidates take a moment to arrive).
  iceGatherTimeoutMs: 3000,
  iceGatherTimeoutWithRelayMs: 5000,

  // How long a "disconnected" call may last before we try to reconnect.
  reconnectAfterMs: 4000,
};
