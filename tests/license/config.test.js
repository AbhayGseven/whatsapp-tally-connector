// Licensing: where the license server is (baked in at build time) and the key helpers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveLicenseConfig } from '../../electron/services/license/config.js';
import {
  generateDeviceKey,
  hashMachineId,
  normalizeLicenseKey,
  publicKeyOf,
  signRequest,
  requestMessage,
} from '../../electron/services/license/crypto.js';
import crypto from 'node:crypto';
import { serverKeys } from './helpers.js';

const { publicKey } = serverKeys();

test('packaged: only the baked-in settings count, https only', () => {
  const meta = { serverUrl: 'https://erp.example.com/', publicKey };
  const env = { GWT_LICENSE_SERVER_URL: 'https://evil.example.com', GWT_LICENSE_PUBLIC_KEY: serverKeys().publicKey };
  const c = resolveLicenseConfig({ meta, env, isPackaged: true });
  assert.deepEqual(c, { configured: true, serverUrl: 'https://erp.example.com', publicKey, devBypass: false });
  assert.equal(resolveLicenseConfig({ meta: { serverUrl: 'http://erp.example.com', publicKey }, isPackaged: true }).configured, false);
  // a license server on the same computer may use plain http (it never leaves the PC)
  assert.equal(resolveLicenseConfig({ meta: { serverUrl: 'http://localhost:8001', publicKey }, isPackaged: true }).configured, true);
  assert.equal(resolveLicenseConfig({ meta: { serverUrl: 'http://127.0.0.1:8001', publicKey }, isPackaged: true }).configured, true);
  assert.equal(resolveLicenseConfig({ meta: { serverUrl: 'http://localhost.evil.com', publicKey }, isPackaged: true }).configured, false);
  const none = resolveLicenseConfig({ meta: null, env, isPackaged: true });
  assert.equal(none.configured, false);
  assert.equal(none.devBypass, false, 'a packaged app never runs unlicensed');
});

test('development: env overrides, http allowed, nothing set = licensing off', () => {
  const c = resolveLicenseConfig({
    meta: null,
    env: { GWT_LICENSE_SERVER_URL: 'http://site.local:8001', GWT_LICENSE_PUBLIC_KEY: publicKey },
    isPackaged: false,
  });
  assert.equal(c.configured, true);
  assert.equal(c.serverUrl, 'http://site.local:8001');
  assert.equal(resolveLicenseConfig({ meta: null, env: {}, isPackaged: false }).devBypass, true);
  // half configured: not silently unlicensed
  const half = resolveLicenseConfig({ meta: null, env: { GWT_LICENSE_SERVER_URL: 'http://x' }, isPackaged: false });
  assert.deepEqual([half.configured, half.devBypass], [false, false]);
});

test('license key typed loosely is normalized like the server does', () => {
  assert.equal(normalizeLicenseKey(' gsv abcd efgh jklm npqr '), 'GSV-ABCD-EFGH-JKLM-NPQR');
  assert.equal(normalizeLicenseKey('GSVABCDEFGHJKLMNPQR'), 'GSV-ABCD-EFGH-JKLM-NPQR');
  for (const bad of ['', 'GSV-ABCD', 'GSV-ABCD-EFGH-JKLM-NPQ0', 'XYZ-ABCD-EFGH-JKLM-NPQR', null]) {
    assert.equal(normalizeLicenseKey(bad), null);
  }
});

test('device key and request signature', () => {
  const device = generateDeviceKey();
  assert.match(device.publicKey, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(publicKeyOf(device.privatePem), device.publicKey);
  const body = Buffer.from('{"a":1}');
  const sig = signRequest(device.privatePem, 'sync', '1700000000', 'n'.repeat(24), body);
  const key = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: device.publicKey }, format: 'jwk' });
  assert.equal(crypto.verify(null, requestMessage('sync', '1700000000', 'n'.repeat(24), body), key, Buffer.from(sig, 'base64url')), true);
});

test('machine id is hashed and stable', () => {
  assert.equal(hashMachineId(' ABC '), hashMachineId('abc'));
  assert.match(hashMachineId('abc'), /^[0-9a-f]{64}$/);
});
