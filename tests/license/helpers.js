// A license server key pair and token signer, in the server's format
// (gwt_connector/utils/signing.py).
import crypto from 'node:crypto';

export function serverKeys() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return { privateKey, publicKey: publicKey.export({ format: 'jwk' }).x };
}

export function signToken(privateKey, payload) {
  const body = Buffer.from(JSON.stringify({ ...payload, typ: 'gwt-license', v: 1 })).toString('base64url');
  const sig = crypto.sign(null, Buffer.from(body, 'ascii'), privateKey).toString('base64url');
  return `${body}.${sig}`;
}

export const DAY = 86_400;

export function payload(overrides = {}) {
  const now = overrides.now ?? Math.floor(Date.now() / 1000);
  return {
    license_key: 'GSV-ABCD-EFGH-JKLM-NPQR',
    customer: 'CUST-1',
    customer_name: 'Test Traders',
    plan: 'Yearly',
    status: 'Active',
    start_date: '2026-01-01',
    expiry_date: '2026-12-31',
    expires_at: now + 30 * DAY,
    valid_until: now + 3 * DAY,
    issued_at: now,
    max_devices: 1,
    max_whatsapp_accounts: 2,
    api_enabled: false,
    daily_message_limit: 0,
    device_id: 'dev1',
    machine_id: 'm'.repeat(64),
    ...overrides,
  };
}

// The server side of the encrypted transport (gwt_connector/utils/envelope.py).
export function serverEnvelope(signingPrivateKey) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('x25519');
  const key = publicKey.export({ format: 'jwk' }).x;
  const published = {
    ok: true,
    key,
    signature: crypto.sign(null, Buffer.from(`gwt-encryption-key-v1\n${key}`, 'ascii'), signingPrivateKey).toString('base64url'),
  };
  const aad = (path, direction) => Buffer.from(`${path}\n${direction}`, 'ascii');
  return {
    published,
    // -> { plain: Buffer, replyKey }; throws if it does not decrypt
    open(body, path) {
      const epk = Buffer.from(body.epk, 'base64url');
      const shared = crypto.diffieHellman({
        privateKey,
        publicKey: crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: body.epk }, format: 'jwk' }),
      });
      const keys = Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.concat([epk, Buffer.from(key, 'base64url')]), 'gwt-envelope-v1', 64));
      const data = Buffer.from(body.ct, 'base64url');
      const decipher = crypto.createDecipheriv('aes-256-gcm', keys.subarray(0, 32), Buffer.from(body.iv, 'base64url'));
      decipher.setAAD(aad(path, 'request'));
      decipher.setAuthTag(data.subarray(data.length - 16));
      const plain = Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]);
      return { plain, replyKey: keys.subarray(32) };
    },
    seal(replyKey, path, message) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', replyKey, iv);
      cipher.setAAD(aad(path, 'reply'));
      const ct = Buffer.concat([cipher.update(JSON.stringify(message)), cipher.final(), cipher.getAuthTag()]);
      return { v: 1, iv: iv.toString('base64url'), ct: ct.toString('base64url') };
    },
  };
}
