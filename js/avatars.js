// Profile pictures: original cartoon motorbike helmets in different colours and with different accessories,
// drawn as small SVGs (no image files, works offline). Only ids from this list are ever drawn, so an id
// received from another phone can't inject anything.

// The helmet outline (also used to clip decals so they stay on the shell).
const SHELL = 'M10 40 C10 18 22 9 32 9 C42 9 54 18 54 40 L54 50 Q54 56 48 56 L16 56 Q10 56 10 50 Z';
const VISOR = 'M14 30 Q32 24 50 30 L50 41 Q32 46 14 41 Z';

// Gradients and the clip shape. avatarSvg() renames the ids per picture: shared ids break when the first
// picture with them is hidden (the browser then can't paint the others, e.g. the mirror visor goes missing).
const DEFS = `<defs>
  <clipPath id="bc-shell"><path d="${SHELL}"/></clipPath>
  <linearGradient id="bc-mirror" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="#ff5ad1"/><stop offset=".5" stop-color="#ffb020"/><stop offset="1" stop-color="#4cc3ff"/>
  </linearGradient>
  <linearGradient id="bc-chrome" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#8d99ab"/>
  </linearGradient>
</defs>`;

/**
 * shell: helmet colour; stripe: centre stripe colour (null = none); visor: colour or 'mirror';
 * behind: drawn before the shell (ears, horns, wings, crest); decal: on the shell, clipped to it;
 * front: drawn on top of everything (peak, goggles, camera); outline: a line around the shell so very
 * light or very dark helmets stand out from the background.
 */
function helmet({ shell, stripe = null, visor = '#1d2433', behind = '', decal = '', front = '', outline = null }) {
  return `${DEFS}${behind}
  <path d="${SHELL}" fill="${shell}"/>
  <g clip-path="url(#bc-shell)">${stripe ? `<rect x="30" y="8" width="4" height="20" fill="${stripe}"/>` : ''}${decal}</g>
  <path d="${VISOR}" fill="${visor === 'mirror' ? 'url(#bc-mirror)' : visor}"/>
  <path d="M18 31 Q26 28 33 28.5" stroke="#ffffff" stroke-opacity=".55" stroke-width="2.5" fill="none" stroke-linecap="round"/>
  <rect x="22" y="49" width="20" height="3" rx="1.5" fill="#000" opacity=".25"/>
  ${outline ? `<path d="${SHELL}" fill="none" stroke="${outline}" stroke-width="2.4" stroke-linejoin="round"/>
  <path d="${VISOR}" fill="none" stroke="${outline}" stroke-width="1.6" stroke-linejoin="round"/>` : ''}${front}`;
}

// Accessories
const flames = (c1, c2) => `
  <path d="M8 58 L8 46 Q12 50 13 44 Q16 50 18 42 Q20 49 23 45 Q24 51 27 48 L28 58 Z" fill="${c1}"/>
  <path d="M56 58 L56 46 Q52 50 51 44 Q48 50 46 42 Q44 49 41 45 Q40 51 37 48 L36 58 Z" fill="${c1}"/>
  <path d="M8 58 L9 50 Q12 53 14 49 Q16 53 19 48 Q20 53 23 51 L24 58 Z M56 58 L55 50 Q52 53 50 49 Q48 53 45 48 Q44 53 41 51 L40 58 Z" fill="${c2}"/>`;
const bolt = (c) => `<path d="M36 10 L27 22 L32 22 L26 29 L39 18 L33 18 L38 10 Z" fill="${c}" stroke="#1b1b1f" stroke-width="1" stroke-linejoin="round"/>`;
const number = (n, c) => `<circle cx="32" cy="18" r="7.5" fill="#ffffff"/><text x="32" y="21.5" font-family="Arial, sans-serif" font-size="9.5" font-weight="900" text-anchor="middle" fill="${c}">${n}</text>`;
const checks = () => Array.from({ length: 4 }, (_, r) => Array.from({ length: 8 }, (_, c) =>
  (r + c) % 2 ? `<rect x="${12 + c * 5}" y="${8 + r * 4.5}" width="5" height="4.5" fill="#1b1b1f"/>` : '').join('')).join('');
const catEars = (c, inner) => `<path d="M13 26 L15 6 L28 14 Z M51 26 L49 6 L36 14 Z" fill="${c}"/><path d="M16.5 20 L17.5 10.5 L24.5 15 Z M47.5 20 L46.5 10.5 L39.5 15 Z" fill="${inner}"/>`;
const horns = (c) => `<path d="M17 18 Q9 12 11 3 Q15 11 23 13 Z M47 18 Q55 12 53 3 Q49 11 41 13 Z" fill="${c}" stroke="#1b1b1f" stroke-width="1" stroke-opacity=".35"/>`;
const crest = (c1, c2) => `<path d="M26.5 22 L22 6 L28 10 L32 0.5 L36 10 L42 6 L37.5 22 Z" fill="${c1}" stroke="#1b1b1f" stroke-width="1" stroke-opacity=".3"/><path d="M29 21 L27.5 12 L32 15 L36.5 12 L35 21 Z" fill="${c2}"/>`;
const wings = (c) => `<path d="M12 34 Q2 30 1 20 Q6 24 9 23 Q4 19 4 13 Q9 19 14 21 Z M52 34 Q62 30 63 20 Q58 24 55 23 Q60 19 60 13 Q55 19 50 21 Z" fill="${c}" stroke="#1b1b1f" stroke-width="1" stroke-opacity=".3"/>`;
const spikes = (c) => `<path d="M15 20 L12 9 L20 15 Z M23 13 L22 3 L28 10 Z M32 10 L32 1 L36 9.5 Z M41 13 L42 3 L36 10 Z M49 20 L52 9 L44 15 Z" fill="${c}" stroke="#1b1b1f" stroke-width="1" stroke-opacity=".35"/>`;
const peak = (c) => `<path d="M9 27 Q32 14 55 27 L57 21 Q32 7 7 21 Z" fill="${c}" stroke="#1b1b1f" stroke-width="1" stroke-opacity=".3"/>`;
const goggles = (strap, lens) => `<rect x="9" y="28" width="46" height="5" rx="2.5" fill="${strap}"/>
  <rect x="15" y="25" width="15" height="11" rx="5" fill="${lens}" stroke="#d5dbe4" stroke-width="2"/><rect x="34" y="25" width="15" height="11" rx="5" fill="${lens}" stroke="#d5dbe4" stroke-width="2"/>
  <path d="M18 28 l4 -1.5 M37 28 l4 -1.5" stroke="#fff" stroke-width="1.6" stroke-linecap="round" stroke-opacity=".7"/>`;
const camera = () => `<rect x="29.5" y="6.5" width="5" height="4" fill="#3a3f4a"/><rect x="26.5" y="2" width="11" height="6.5" rx="2" fill="#2a2f38" stroke="#9aa3af" stroke-width="1"/><circle cx="32" cy="5.2" r="2.1" fill="#4cc3ff"/><circle cx="35.6" cy="3.7" r=".8" fill="#ff5a5a"/>`;
const antenna = () => `<path d="M41 12 L46 6.5" stroke="#9aa3af" stroke-width="1.8" stroke-linecap="round"/><circle cx="46.5" cy="6" r="2.3" fill="#5fe08f"/>`;
const stars = (c) => `<path d="M20 17 l1.6 3.3 3.6.5 -2.6 2.5 .6 3.6 -3.2-1.7 -3.2 1.7 .6-3.6 -2.6-2.5 3.6-.5 Z M44 17 l1.6 3.3 3.6.5 -2.6 2.5 .6 3.6 -3.2-1.7 -3.2 1.7 .6-3.6 -2.6-2.5 3.6-.5 Z" fill="${c}"/>`;

export const AVATARS = [
  { id: 'rider-amber', name: 'Amber helmet', bg: '#2b2f3a', art: helmet({ shell: '#ffb020', stripe: '#1d2433' }) },
  { id: 'rider-sky', name: 'Sky helmet', bg: '#1f3347', art: helmet({ shell: '#4cc3ff', stripe: '#ffffff' }) },
  { id: 'rider-red', name: 'Red helmet', bg: '#3a2328', art: helmet({ shell: '#ff5a5a', stripe: '#ffd84d', visor: '#20151a' }) },
  { id: 'helmet-mirror', name: 'Mirror visor', bg: '#262c36', art: helmet({ shell: '#f4f6f8', stripe: '#ff5ad1', visor: 'mirror', outline: '#111317' }) },
  { id: 'helmet-flames', name: 'Flames', bg: '#4a2316', art: helmet({ shell: '#16181d', decal: flames('#ff5a1a', '#ffd84d'), visor: '#3a3f4a', outline: '#f4f6f8' }) },
  { id: 'helmet-bolt', name: 'Lightning', bg: '#1b2238', art: helmet({ shell: '#2f5fd0', decal: bolt('#ffd84d') }) },
  { id: 'helmet-racer', name: 'Racer 07', bg: '#1d3326', art: helmet({ shell: '#38c172', decal: number('07', '#1b1b1f') }) },
  { id: 'helmet-checker', name: 'Checkered', bg: '#3a2328', art: helmet({ shell: '#f4f6f8', decal: checks(), visor: '#ff5a5a', outline: '#111317' }) },
  { id: 'helmet-cat', name: 'Cat ears', bg: '#3a2335', art: helmet({ shell: '#ff8ac4', stripe: '#ffffff', behind: catEars('#ff8ac4', '#ffd1e8') }) },
  { id: 'helmet-horns', name: 'Horns', bg: '#2d1f22', art: helmet({ shell: '#b3262e', visor: '#140c0e', behind: horns('#f1e4c8') }) },
  { id: 'helmet-mohawk', name: 'Mohawk', bg: '#1f2e33', art: helmet({ shell: '#2fd6c4', front: crest('#ff5a5a', '#ffb020') }) },
  { id: 'helmet-wings', name: 'Wings', bg: '#1b2238', art: helmet({ shell: '#6f8cff', stripe: '#ffd84d', behind: wings('#f4f6f8') }) },
  { id: 'helmet-spikes', name: 'Spikes', bg: '#2b2f3a', art: helmet({ shell: '#c6e84f', visor: '#1b1f12', behind: spikes('url(#bc-chrome)') }) },
  { id: 'helmet-dirt', name: 'Dirt bike', bg: '#3a2a1b', art: helmet({ shell: '#ff7a1a', stripe: '#1d2433', visor: '#3a3f4a', front: peak('#ff7a1a') + goggles('#1d2433', '#ffb020') }) },
  { id: 'helmet-cam', name: 'Action cam', bg: '#262c36', art: helmet({ shell: 'url(#bc-chrome)', stripe: '#ff5a5a', front: camera(), outline: '#111317' }) },
  { id: 'helmet-stars', name: 'Stars', bg: '#30263f', art: helmet({ shell: '#b693ff', decal: stars('#ffd84d'), front: antenna() }) },
];

// Pictures from the first set map to a helmet, so nobody who picked one loses their picture.
const OLD = {
  'ninja-shadow': 'helmet-stars', 'ninja-crimson': 'helmet-horns', 'hero-flame': 'helmet-flames',
  'hero-storm': 'helmet-bolt', 'hero-leaf': 'helmet-racer', fox: 'helmet-dirt', tiger: 'rider-amber',
  panda: 'helmet-checker', wolf: 'helmet-cam', robot: 'helmet-cam', 'goggle-cat': 'helmet-cat', astro: 'helmet-wings',
};
export const avatarId = (id) => OLD[id] || id;

const byId = new Map(AVATARS.map((a) => [a.id, a]));
export const isAvatar = (id) => byId.has(avatarId(id));

let uid = 0;
/** SVG markup for an avatar id (empty string for an unknown id). Each call gets its own gradient ids. */
export function avatarSvg(id) {
  const a = byId.get(avatarId(id));
  if (!a) return '';
  const art = a.art.replace(/bc-/g, `bc${++uid}-`);
  return `<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${a.name}">`
    + `<circle cx="32" cy="32" r="32" fill="${a.bg}"/>${art}</svg>`;
}
