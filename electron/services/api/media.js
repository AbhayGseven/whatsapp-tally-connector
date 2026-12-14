// Attachments for Cloud API messages: downloading a customer's URL safely, and
// turning a file into the right WhatsApp message (image / video / audio / document).
import dns from 'node:dns/promises';
import net from 'node:net';

export const MAX_MEDIA_BYTES = 64 * 1024 * 1024; // the server's limit is at most this
const DOWNLOAD_TIMEOUT_MS = 60_000;
const MAX_REDIRECTS = 3;

export class MediaError extends Error {}

// Addresses that are not on the public internet: the PC must never be used to
// reach the customer's own network (router, NAS, Tally) through a URL.
export function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) || a >= 224
    );
  }
  if (net.isIPv6(ip)) {
    const v = ip.toLowerCase();
    if (v === '::' || v === '::1') return true;
    const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]);
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(v);
  }
  return true;
}

async function checkUrl(raw, lookup) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new MediaError('The attachment URL is not valid.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new MediaError('The attachment URL must be a public http(s) address.');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = net.isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [])).map((a) => a.address);
  if (!addresses.length) throw new MediaError(`The attachment server ${host} could not be found.`);
  if (addresses.some(isPrivateAddress)) throw new MediaError('The attachment URL points to a private network address.');
  return url;
}

// Downloads a public URL (max `maxBytes`), following at most 3 redirects, each checked.
export async function downloadMedia(raw, { fetch = globalThis.fetch, lookup = dns.lookup, maxBytes = MAX_MEDIA_BYTES } = {}) {
  let url = await checkUrl(raw, lookup);
  for (let hop = 0; ; hop += 1) {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      if (hop >= MAX_REDIRECTS) throw new MediaError('The attachment URL redirects too often.');
      url = await checkUrl(new URL(response.headers.get('location') ?? '', url).href, lookup);
      continue;
    }
    if (!response.ok) throw new MediaError(`The attachment URL answered HTTP ${response.status}.`);
    const declared = Number(response.headers.get('content-length'));
    if (declared > maxBytes) throw new MediaError(`The attachment is larger than ${Math.round(maxBytes / 1048576)} MB.`);
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > maxBytes) throw new MediaError(`The attachment is larger than ${Math.round(maxBytes / 1048576)} MB.`);
      chunks.push(chunk);
    }
    return { buffer: Buffer.concat(chunks), contentType: response.headers.get('content-type')?.split(';')[0].trim() || null };
  }
}

// The Baileys message for a file. SVG and other unusual images go as documents.
export function mediaMessage(buffer, { mimetype, filename, caption }) {
  const type = String(mimetype || 'application/octet-stream').toLowerCase();
  const withCaption = caption ? { caption } : {};
  if (/^image\/(jpeg|png|webp|gif)$/.test(type)) return { image: buffer, mimetype: type, ...withCaption };
  if (/^video\/(mp4|3gpp|quicktime)$/.test(type)) return { video: buffer, mimetype: type, ...withCaption };
  if (/^audio\//.test(type)) return { audio: buffer, mimetype: type };
  return { document: buffer, mimetype: type, fileName: filename || 'file', ...withCaption };
}
