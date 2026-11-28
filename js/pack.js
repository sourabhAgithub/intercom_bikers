// Turn an object into a short text string (for QR codes and the relay), and back.
// Format: "Z" + base64url(deflate(json)), or "J" + base64url(json) on old browsers.

const hasCompression = typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';

function toB64url(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(str) {
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function pipe(bytes, stream) {
  const buf = await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer();
  return new Uint8Array(buf);
}

export async function pack(obj) {
  const json = new TextEncoder().encode(JSON.stringify(obj));
  if (!hasCompression) return 'J' + toB64url(json);
  return 'Z' + toB64url(await pipe(json, new CompressionStream('deflate-raw')));
}

export async function unpack(str) {
  str = str.trim();
  const kind = str[0];
  let bytes = fromB64url(str.slice(1));
  if (kind === 'Z') bytes = await pipe(bytes, new DecompressionStream('deflate-raw'));
  else if (kind !== 'J') throw new Error('Not a BikeCom code');
  return JSON.parse(new TextDecoder().decode(bytes));
}
