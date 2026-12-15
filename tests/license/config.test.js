// Licensing: which Firebase project holds the licenses (baked in at build time).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveLicenseConfig } from '../../electron/services/license/config.js';
import { hashMachineId, normalizeTallySerial } from '../../electron/services/license/crypto.js';

const meta = { projectId: 'gseventallysync', apiKey: 'AIzaSyExampleExampleExample12345' };

test('packaged: only the baked-in project counts', () => {
  const env = { GWT_FIREBASE_PROJECT_ID: 'evil-project', GWT_FIREBASE_API_KEY: 'AIzaSyEvilEvilEvilEvilEvil1234567' };
  const c = resolveLicenseConfig({ meta, env, isPackaged: true });
  assert.deepEqual(c, { configured: true, projectId: 'gseventallysync', apiKey: meta.apiKey, untrustedCertificates: false, devBypass: false });
  const none = resolveLicenseConfig({ meta: null, env, isPackaged: true });
  assert.equal(none.configured, false);
  assert.equal(none.devBypass, false, 'a packaged app never runs unlicensed');
  assert.equal(resolveLicenseConfig({ meta: { projectId: 'Bad/Project' }, isPackaged: true }).configured, false);
});

test('packaged: extra trusted certificates are noticed', () => {
  assert.equal(resolveLicenseConfig({ meta, env: { NODE_EXTRA_CA_CERTS: '/tmp/ca.pem' }, isPackaged: true }).untrustedCertificates, true);
  assert.equal(resolveLicenseConfig({ meta, env: { NODE_EXTRA_CA_CERTS: '/tmp/ca.pem' }, isPackaged: false }).untrustedCertificates, false);
});

test('development: env overrides; nothing set = licensing off', () => {
  const c = resolveLicenseConfig({ meta: null, env: { GWT_FIREBASE_PROJECT_ID: 'my-test-project' }, isPackaged: false });
  assert.equal(c.configured, true);
  assert.equal(c.projectId, 'my-test-project');
  assert.equal(c.apiKey, null);
  assert.equal(resolveLicenseConfig({ meta: null, env: {}, isPackaged: false }).devBypass, true);
});

test('machine id is hashed and stable; serials are digits', () => {
  assert.equal(hashMachineId(' ABC '), hashMachineId('abc'));
  assert.match(hashMachineId('abc'), /^[0-9a-f]{64}$/);
  assert.equal(normalizeTallySerial('784 525-671'), '784525671');
  assert.equal(normalizeTallySerial('12ab'), null);
});
