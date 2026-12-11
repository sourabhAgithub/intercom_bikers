// Profile pictures: a set of original cartoon avatars, drawn as small SVGs (no image files, works offline).
// Only ids from this list are ever drawn, so an id received from another phone can't inject anything.

const SKIN = '#f4c7a1';
const SKIN2 = '#d9a07a';
const eyes = (y = 34, c = '#1b1b1f') => `<circle cx="25" cy="${y}" r="2.6" fill="${c}"/><circle cx="39" cy="${y}" r="2.6" fill="${c}"/>`;
const smile = (y = 42) => `<path d="M26 ${y} q6 5 12 0" stroke="#1b1b1f" stroke-width="2.2" fill="none" stroke-linecap="round"/>`;

// A full-face helmet with a visor and a stripe.
const helmet = (shell, stripe, visor = '#1d2433') => `
  <path d="M10 40 C10 18 22 9 32 9 C42 9 54 18 54 40 L54 50 Q54 56 48 56 L16 56 Q10 56 10 50 Z" fill="${shell}"/>
  <path d="M30 9.2 h4 v18 h-4 z" fill="${stripe}"/>
  <path d="M14 30 Q32 24 50 30 L50 41 Q32 46 14 41 Z" fill="${visor}"/>
  <path d="M18 31 Q26 28 33 28.5" stroke="#ffffff" stroke-opacity=".55" stroke-width="2.5" fill="none" stroke-linecap="round"/>
  <rect x="22" y="49" width="20" height="3" rx="1.5" fill="#000" opacity=".25"/>`;

// A masked ninja: hood, eye slit, plain headband with tails.
const ninja = (hood, band) => `
  <circle cx="32" cy="34" r="21" fill="${hood}"/>
  <rect x="13" y="28" width="38" height="12" rx="6" fill="${SKIN}"/>
  ${eyes(34)}
  <path d="M21 31 l7 1.5 M43 31 l-7 1.5" stroke="#1b1b1f" stroke-width="2" stroke-linecap="round"/>
  <rect x="11" y="20" width="42" height="7" rx="3.5" fill="${band}"/>
  <rect x="27" y="21" width="10" height="5" rx="1.5" fill="#cfd6e0"/>
  <path d="M51 22 q8 2 9 9 M51 25 q6 4 5 10" stroke="${band}" stroke-width="3.5" fill="none" stroke-linecap="round"/>`;

// A face with big spiky hair.
const spiky = (hair, shade) => `
  <path d="M10 34 L6 14 L18 22 L20 5 L28 18 L34 3 L38 18 L47 6 L46 22 L58 14 L54 34 Z" fill="${hair}"/>
  <circle cx="32" cy="38" r="16" fill="${SKIN}"/>
  <path d="M16 32 L22 22 L27 29 L32 20 L37 29 L42 22 L48 32 Q32 26 16 32 Z" fill="${shade}"/>
  ${eyes(39)}${smile(46)}
  <circle cx="21" cy="44" r="2.5" fill="#ff8a8a" opacity=".5"/><circle cx="43" cy="44" r="2.5" fill="#ff8a8a" opacity=".5"/>`;

// Two ears, a face and a muzzle: animal heads share this shape.
const animal = ({ fur, inner, muzzle, ear = 'point', marks = '', nose = '#1b1b1f', eyeColor = '#1b1b1f' }) => `
  ${ear === 'point'
    ? `<path d="M12 30 L14 8 L28 20 Z M52 30 L50 8 L36 20 Z" fill="${fur}"/><path d="M16 24 L17 13 L24 20 Z M48 24 L47 13 L40 20 Z" fill="${inner}"/>`
    : `<circle cx="16" cy="18" r="8" fill="${fur}"/><circle cx="48" cy="18" r="8" fill="${fur}"/><circle cx="16" cy="18" r="4" fill="${inner}"/><circle cx="48" cy="18" r="4" fill="${inner}"/>`}
  <circle cx="32" cy="36" r="20" fill="${fur}"/>
  ${marks}
  <ellipse cx="32" cy="44" rx="10" ry="7.5" fill="${muzzle}"/>
  ${eyes(33, eyeColor)}
  <ellipse cx="32" cy="40.5" rx="3.2" ry="2.3" fill="${nose}"/>
  <path d="M32 43 v2 M28.5 46 q3.5 2.5 7 0" stroke="#1b1b1f" stroke-width="1.6" fill="none" stroke-linecap="round"/>`;

export const AVATARS = [
  { id: 'rider-amber', name: 'Amber rider', bg: '#2b2f3a', art: helmet('#ffb020', '#1d2433') },
  { id: 'rider-sky', name: 'Sky rider', bg: '#1f3347', art: helmet('#4cc3ff', '#ffffff') },
  { id: 'rider-red', name: 'Red rider', bg: '#3a2328', art: helmet('#ff5a5a', '#ffd84d', '#20151a') },
  { id: 'ninja-shadow', name: 'Shadow ninja', bg: '#30263f', art: ninja('#4b3f70', '#b693ff') },
  { id: 'ninja-crimson', name: 'Crimson ninja', bg: '#3d2426', art: ninja('#6a2b33', '#ffb020') },
  { id: 'hero-flame', name: 'Flame hero', bg: '#3a2a1b', art: spiky('#ff7a1a', '#e0600d') },
  { id: 'hero-storm', name: 'Storm hero', bg: '#1d2b3d', art: spiky('#3a8bff', '#2a6fd6') },
  { id: 'hero-leaf', name: 'Leaf hero', bg: '#1d3326', art: spiky('#38c172', '#26a05c') },
  { id: 'fox', name: 'Fox', bg: '#3a2a1b', art: animal({ fur: '#ff8a2a', inner: '#ffd2a8', muzzle: '#fff3e6' }) },
  { id: 'tiger', name: 'Tiger', bg: '#3a301b', art: animal({ fur: '#ffb020', inner: '#ffe3a8', muzzle: '#fff6e0',
    marks: '<path d="M32 16 v7 M24 18 l3 6 M40 18 l-3 6 M13 34 h6 M13 39 h5 M51 34 h-6 M51 39 h-5" stroke="#1b1b1f" stroke-width="2.4" stroke-linecap="round"/>' }) },
  { id: 'panda', name: 'Panda', bg: '#233038', art: animal({ fur: '#f4f6f8', inner: '#1b1b1f', muzzle: '#ffffff', ear: 'round', eyeColor: '#ffffff',
    marks: '<ellipse cx="25" cy="33" rx="5" ry="6" fill="#1b1b1f" transform="rotate(-20 25 33)"/><ellipse cx="39" cy="33" rx="5" ry="6" fill="#1b1b1f" transform="rotate(20 39 33)"/>' }).replace(/<circle cx="16" cy="18" r="8" fill="#f4f6f8"\/><circle cx="48" cy="18" r="8" fill="#f4f6f8"\/>/, '<circle cx="16" cy="18" r="8" fill="#1b1b1f"/><circle cx="48" cy="18" r="8" fill="#1b1b1f"/>') },
  { id: 'wolf', name: 'Wolf', bg: '#262c36', art: animal({ fur: '#8d99ab', inner: '#d5dbe4', muzzle: '#e9edf2', eyeColor: '#2fd6c4' }) },
  { id: 'robot', name: 'Robot', bg: '#1f2e33', art: `
    <rect x="30" y="4" width="4" height="9" fill="#9aa3af"/><circle cx="32" cy="5" r="3.5" fill="#ff5a5a"/>
    <rect x="12" y="13" width="40" height="40" rx="10" fill="#c6ccd6"/>
    <rect x="17" y="21" width="30" height="15" rx="7" fill="#1d2433"/>
    <circle cx="25" cy="28.5" r="3.5" fill="#2fd6c4"/><circle cx="39" cy="28.5" r="3.5" fill="#2fd6c4"/>
    <rect x="22" y="42" width="20" height="5" rx="2.5" fill="#9aa3af"/>
    <path d="M26 42 v5 M30 42 v5 M34 42 v5 M38 42 v5" stroke="#6b7480" stroke-width="1.2"/>
    <rect x="6" y="27" width="6" height="12" rx="3" fill="#9aa3af"/><rect x="52" y="27" width="6" height="12" rx="3" fill="#9aa3af"/>` },
  { id: 'goggle-cat', name: 'Goggle cat', bg: '#2d2638', art: animal({ fur: '#5b4a73', inner: '#ff9ec4', muzzle: '#d9cfe6', eyeColor: '#1b1b1f',
    marks: '<rect x="15" y="20" width="34" height="5" rx="2.5" fill="#3a2f4a"/><circle cx="25" cy="23" r="6" fill="#ffd84d" stroke="#3a2f4a" stroke-width="2.5"/><circle cx="39" cy="23" r="6" fill="#ffd84d" stroke="#3a2f4a" stroke-width="2.5"/><circle cx="23.5" cy="21.5" r="1.6" fill="#fff"/><circle cx="37.5" cy="21.5" r="1.6" fill="#fff"/>' }) },
  { id: 'astro', name: 'Astronaut', bg: '#1b2238', art: `
    <circle cx="32" cy="34" r="22" fill="#eef1f6"/>
    <rect x="14" y="22" width="36" height="25" rx="12.5" fill="#1d2433"/>
    <circle cx="32" cy="35" r="9" fill="${SKIN2}"/>
    ${eyes(34, '#1b1b1f')}<path d="M28.5 38.5 q3.5 2.5 7 0" stroke="#1b1b1f" stroke-width="1.6" fill="none" stroke-linecap="round"/>
    <path d="M19 27 q6 -4 13 -3" stroke="#ffffff" stroke-opacity=".5" stroke-width="2.5" fill="none" stroke-linecap="round"/>
    <circle cx="12" cy="34" r="4" fill="#ffb020"/><circle cx="52" cy="34" r="4" fill="#ffb020"/>` },
];

const byId = new Map(AVATARS.map((a) => [a.id, a]));
export const isAvatar = (id) => byId.has(id);

/** SVG markup for an avatar id (empty string for an unknown id). */
export function avatarSvg(id) {
  const a = byId.get(id);
  if (!a) return '';
  return `<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${a.name}">`
    + `<circle cx="32" cy="32" r="32" fill="${a.bg}"/>${a.art}</svg>`;
}
