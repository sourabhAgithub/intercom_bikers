// Accounts: email + password sign-in through Firebase Authentication (free "Spark" plan), or Guest.
// Uses Firebase's public REST API with fetch, so there's no SDK to load. Without a Firebase key in
// config.js, only Guest is offered and the rest of the app works the same.
//
// Saved in this browser (localStorage 'bikecom-user'):
//   { type: 'guest', name }
//   { type: 'account', uid, email, name, refreshToken }
// Signing in needs internet; once signed in, the app works offline (the account is remembered here).
import { CONFIG } from './config.js';
import { isAvatar } from './avatars.js';

const KEY = 'bikecom-user';
const ID_API = 'https://identitytoolkit.googleapis.com/v1/accounts:';
const TOKEN_API = 'https://securetoken.googleapis.com/v1/token';

export const accountsEnabled = () => !!CONFIG.firebaseApiKey;

export function currentUser() {
  try { return JSON.parse(localStorage.getItem(KEY)) || null; } catch { return null; }
}
function save(user) {
  try { localStorage.setItem(KEY, JSON.stringify(user)); } catch { /* storage blocked */ }
  return user;
}
export function signOut() {
  try { localStorage.removeItem(KEY); } catch { /* storage blocked */ }
}

export function continueAsGuest(name = '') {
  return save({ type: 'guest', name: name.trim().slice(0, 20), avatar: localAvatar() });
}

// The picture is saved in the account as photoUrl "bikecom-avatar:<id>", so it follows the user to other phones.
const AVATAR_PREFIX = 'bikecom-avatar:';
function avatarFrom(photoUrl) {
  const id = String(photoUrl || '').startsWith(AVATAR_PREFIX) ? photoUrl.slice(AVATAR_PREFIX.length) : null;
  return isAvatar(id) ? id : null;
}
// Picture chosen on this phone before logging in (kept when logging in, if the account has none).
function localAvatar() {
  const id = currentUser()?.avatar;
  return isAvatar(id) ? id : null;
}

const MESSAGES = {
  EMAIL_EXISTS: 'An account with this email already exists. Tap "Log in" instead.',
  EMAIL_NOT_FOUND: 'Wrong email or password.',
  INVALID_PASSWORD: 'Wrong email or password.',
  INVALID_LOGIN_CREDENTIALS: 'Wrong email or password.',
  INVALID_EMAIL: "That email address doesn't look right.",
  MISSING_PASSWORD: 'Enter a password.',
  WEAK_PASSWORD: 'The password needs at least 6 characters.',
  USER_DISABLED: 'This account has been turned off.',
  TOO_MANY_ATTEMPTS_TRY_LATER: 'Too many tries. Wait a few minutes, then try again.',
  OPERATION_NOT_ALLOWED: 'This sign-in method is not switched on in Firebase yet (Authentication → Sign-in method).',
  INVALID_IDP_RESPONSE: 'Google sign-in did not go through. Try again.',
  CONFIGURATION_NOT_FOUND: 'Firebase Authentication is not set up yet (open Authentication in the Firebase console and tap "Get started").',
  API_KEY_INVALID: 'The Firebase key in config.js is wrong.',
};

async function call(url, body, form = false) {
  if (!accountsEnabled()) throw new Error('Accounts are not set up on this site yet. Use Guest.');
  let res;
  try {
    res = await fetch(`${url}?key=${encodeURIComponent(CONFIG.firebaseApiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json' },
      body: form ? new URLSearchParams(body) : JSON.stringify(body),
    });
  } catch {
    throw new Error('No internet. Logging in needs internet once; or continue as Guest.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const code = String(data?.error?.message || res.status);
    const key = /API key not valid/i.test(code) ? 'API_KEY_INVALID' : code.split(/[ :]/)[0];
    const err = new Error(MESSAGES[key] || `Login failed (${code}).`);
    err.code = key;
    throw err;
  }
  return data;
}

export async function signUp(name, email, password) {
  name = name.trim().slice(0, 20);
  if (!name) throw new Error('Enter your name.');
  const r = await call(ID_API + 'signUp', { email: email.trim(), password, returnSecureToken: true });
  const avatar = localAvatar();
  const u = await call(ID_API + 'update', { idToken: r.idToken, displayName: name, returnSecureToken: true,
    ...(avatar ? { photoUrl: AVATAR_PREFIX + avatar } : {}) });
  return save({ type: 'account', uid: r.localId, email: r.email, name, avatar, refreshToken: u.refreshToken || r.refreshToken });
}

export async function signIn(email, password) {
  const r = await call(ID_API + 'signInWithPassword', { email: email.trim(), password, returnSecureToken: true });
  return save({ type: 'account', uid: r.localId, email: r.email, name: r.displayName || r.email.split('@')[0],
    avatar: avatarFrom(r.profilePicture) || localAvatar(), refreshToken: r.refreshToken });
}

// Google: the button (Google Identity Services, loaded by app.js) hands us a Google ID token,
// which Firebase swaps for a session in the same project as the email accounts.
export const googleEnabled = () => accountsEnabled() && !!CONFIG.googleClientId;
export async function signInWithGoogle(googleIdToken) {
  const r = await call(ID_API + 'signInWithIdp', {
    postBody: `id_token=${encodeURIComponent(googleIdToken)}&providerId=google.com`,
    requestUri: location.origin,
    returnSecureToken: true,
    returnIdpCredential: true,
  });
  if (r.needConfirmation || !r.idToken) {
    throw new Error('This email already has a BikeCom password. Log in with your email and password instead.');
  }
  const name = (r.displayName || r.fullName || r.firstName || r.email.split('@')[0]).slice(0, 20);
  return save({ type: 'account', uid: r.localId, email: r.email, name, refreshToken: r.refreshToken, google: true,
    avatar: avatarFrom(r.photoUrl) || localAvatar() });
}

export async function resetPassword(email) {
  if (!email.trim()) throw new Error('Type your email first.');
  await call(ID_API + 'sendOobCode', { requestType: 'PASSWORD_RESET', email: email.trim() });
}

// Change the name and picture shown to others (guests: saved here only; accounts: also in the account).
export async function saveProfile(name, avatar) {
  const user = currentUser();
  if (!user) return null;
  user.name = name.trim().slice(0, 20);
  user.avatar = isAvatar(avatar) ? avatar : null;
  save(user);
  if (user.type === 'account' && navigator.onLine) {
    try {
      const idToken = await freshIdToken(user);
      await call(ID_API + 'update', { idToken, displayName: user.name, returnSecureToken: false,
        ...(user.avatar ? { photoUrl: AVATAR_PREFIX + user.avatar } : { deleteAttribute: ['PHOTO_URL'] }) });
    } catch (e) { console.warn('[auth] saveProfile', e); }
  }
  return currentUser();
}

async function freshIdToken(user) {
  const r = await call(TOKEN_API, { grant_type: 'refresh_token', refresh_token: user.refreshToken }, true);
  if (r.refresh_token && r.refresh_token !== user.refreshToken) save({ ...user, refreshToken: r.refresh_token });
  return r.id_token;
}

/** On start (when online): check the saved account still exists and pick up a name changed elsewhere.
 *  Returns the user, or null if the account was deleted/disabled (then it's signed out here). */
export async function refreshAccount() {
  const user = currentUser();
  if (user?.type !== 'account' || !navigator.onLine || !accountsEnabled()) return user;
  try {
    const idToken = await freshIdToken(user);
    const r = await call(ID_API + 'lookup', { idToken });
    const info = r.users?.[0];
    const next = { ...currentUser() };
    if (info?.displayName) next.name = info.displayName;
    if (avatarFrom(info?.photoUrl)) next.avatar = avatarFrom(info.photoUrl); // picked on another phone
    return save(next);
  } catch (e) {
    if (['USER_NOT_FOUND', 'USER_DISABLED', 'TOKEN_EXPIRED', 'INVALID_REFRESH_TOKEN'].includes(e.code)) { signOut(); return null; }
    return user; // network trouble: keep the account
  }
}
