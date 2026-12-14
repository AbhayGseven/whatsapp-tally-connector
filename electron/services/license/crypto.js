// Ed25519 signing shared with the license server (ERPNext app gwt_connector,
// gwt_connector/utils/signing.py). Formats must stay identical on both sides:
//
//   Keys      raw 32-byte Ed25519 keys, base64url without padding (JWK "x").
//   License   "<payload>.<signature>": payload = base64url(JSON), signature =
//   token     Ed25519 over the ASCII bytes of <payload>, signed by the server.
//   Request   the device signs "<path>\n<timestamp>\n<nonce>\n<sha256 hex of body>"
//             with its own key (headers X-GWT-Timestamp / -Nonce / -Signature).
import crypto from 'node:crypto';

export const TOKEN_TYPE = 'gwt-license';
export const TOKEN_VERSION = 1;

export function generateDeviceKey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return {
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    publicKey: publicKey.export({ format: 'jwk' }).x,
  };
}

export function publicKeyOf(privatePem) {
  return crypto.createPublicKey(crypto.createPrivateKey(privatePem)).export({ format: 'jwk' }).x;
}

export function isValidPublicKey(key) {
  if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(key)) return false;
  try {
    crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: key }, format: 'jwk' });
    return true;
  } catch {
    return false;
  }
}

export function newNonce() {
  return crypto.randomBytes(18).toString('base64url'); // 24 chars
}

export function requestMessage(path, timestamp, nonce, body) {
  const digest = crypto.createHash('sha256').update(body ?? Buffer.alloc(0)).digest('hex');
  return Buffer.from(`${path}\n${timestamp}\n${nonce}\n${digest}`, 'utf8');
}

export function signRequest(privatePem, path, timestamp, nonce, body) {
  return crypto.sign(null, requestMessage(path, timestamp, nonce, body), privatePem).toString('base64url');
}

// Returns the payload of a token signed with `publicKey`, or null.
export function verifyToken(token, publicKey) {
  if (typeof token !== 'string' || !isValidPublicKey(publicKey)) return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !parts.every((p) => /^[A-Za-z0-9_-]+$/.test(p))) return null;
  const [body, signature] = parts;
  let valid = false;
  try {
    const key = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey }, format: 'jwk' });
    valid = crypto.verify(null, Buffer.from(body, 'ascii'), key, Buffer.from(signature, 'base64url'));
  } catch {
    return null;
  }
  if (!valid) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload || typeof payload !== 'object' || payload.typ !== TOKEN_TYPE || payload.v !== TOKEN_VERSION) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

// The machine id sent to the server: a hash, so the raw Windows id never leaves the PC.
export function hashMachineId(raw) {
  return crypto.createHash('sha256').update(`gwt-machine-v1:${String(raw).trim().toLowerCase()}`).digest('hex');
}

// What a customer types -> canonical key, or null. Mirrors gwt_connector/utils/license_key.py.
const KEY_ALPHABET = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{16}$/;
export function normalizeLicenseKey(value) {
  if (typeof value !== 'string') return null;
  const compact = value.replace(/[\s-]/g, '').toUpperCase();
  if (!compact.startsWith('GSV')) return null;
  const body = compact.slice(3);
  if (!KEY_ALPHABET.test(body)) return null;
  return ['GSV', ...body.match(/.{4}/g)].join('-');
}

// A Tally serial number as typed (spaces / dashes ignored) -> digits, or null.
export function normalizeTallySerial(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const digits = String(value).replace(/[\s-]/g, '');
  return /^\d{6,20}$/.test(digits) ? digits : null;
}
