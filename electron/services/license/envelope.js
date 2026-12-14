// Encrypted requests and replies with the license server. Mirrors the ERPNext app
// (gwt_connector/utils/envelope.py) exactly:
//
//   Server key  X25519 public key, published signed with the license signing key
//               (Ed25519, message "gwt-encryption-key-v1\n<key>"), so only the real
//               server is trusted.
//   Request     a new X25519 key pair per request; shared = X25519(ephemeral, server);
//               HKDF-SHA256(shared, salt = epk || server key, info "gwt-envelope-v1",
//               64 bytes) -> request key | reply key; AES-256-GCM with
//               aad "<path>\nrequest" / "<path>\nreply". "ct" ends with the 16-byte tag.
//   Body        {v: 1, epk, iv, ct}; reply {v: 1, iv, ct}; binary as base64url.
import crypto from 'node:crypto';

export const ENVELOPE_VERSION = 1;
const KEY_MESSAGE = 'gwt-encryption-key-v1\n';
const B64URL = /^[A-Za-z0-9_-]+$/;

export class EnvelopeError extends Error {}

const x25519Public = (raw) => crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: raw }, format: 'jwk' });

// The server's encryption key if its signature is right (signingPublicKey: the
// Ed25519 key built into this app), else null.
export function verifyServerKey(published, signingPublicKey) {
  const key = published?.key;
  const signature = published?.signature;
  if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(key) || typeof signature !== 'string' || !B64URL.test(signature)) {
    return null;
  }
  try {
    const signer = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: signingPublicKey }, format: 'jwk' });
    const ok = crypto.verify(null, Buffer.from(`${KEY_MESSAGE}${key}`, 'ascii'), signer, Buffer.from(signature, 'base64url'));
    if (!ok) return null;
    x25519Public(key); // must be a usable X25519 key
    return key;
  } catch {
    return null;
  }
}

const aad = (path, direction) => Buffer.from(`${path}\n${direction}`, 'ascii');

function sessionKeys(shared, epk, serverPub) {
  const keys = Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.concat([epk, serverPub]), 'gwt-envelope-v1', 64));
  return { requestKey: keys.subarray(0, 32), replyKey: keys.subarray(32) };
}

// Encrypts a request body (Buffer). Returns { body: the JSON object to send, replyKey }.
export function sealRequest(serverKey, path, plain) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('x25519');
  const epk = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  const serverPub = Buffer.from(serverKey, 'base64url');
  const shared = crypto.diffieHellman({ privateKey, publicKey: x25519Public(serverKey) });
  const { requestKey, replyKey } = sessionKeys(shared, epk, serverPub);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', requestKey, iv);
  cipher.setAAD(aad(path, 'request'));
  const ct = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  return {
    body: { v: ENVELOPE_VERSION, epk: epk.toString('base64url'), iv: iv.toString('base64url'), ct: ct.toString('base64url') },
    replyKey,
  };
}

export function isEnvelope(value) {
  return Boolean(value) && typeof value === 'object' && value.v === ENVELOPE_VERSION && typeof value.ct === 'string' && typeof value.iv === 'string';
}

// Decrypts the server's reply to the request that made `replyKey`; throws EnvelopeError.
export function openReply(replyKey, path, envelope) {
  if (!isEnvelope(envelope) || !B64URL.test(envelope.iv) || !B64URL.test(envelope.ct)) {
    throw new EnvelopeError('The reply is not encrypted.');
  }
  const iv = Buffer.from(envelope.iv, 'base64url');
  const data = Buffer.from(envelope.ct, 'base64url');
  if (iv.length !== 12 || data.length < 16) throw new EnvelopeError('The reply is damaged.');
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', replyKey, iv);
    decipher.setAAD(aad(path, 'reply'));
    decipher.setAuthTag(data.subarray(data.length - 16));
    const plain = Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]);
    return JSON.parse(plain.toString('utf8'));
  } catch {
    throw new EnvelopeError('The reply could not be decrypted.');
  }
}
