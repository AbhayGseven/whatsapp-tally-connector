// Licensing: when the connector may run, from the server-signed license alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateLicense, ROLLBACK_TOLERANCE_S } from '../../electron/services/license/evaluate.js';
import { DAY, payload, serverKeys, signToken } from './helpers.js';

const { privateKey, publicKey } = serverKeys();
const now = 1_800_000_000;
const machineId = 'm'.repeat(64);
const evaluate = (overrides = {}, opts = {}) =>
  evaluateLicense({
    token: signToken(privateKey, payload({ now, ...overrides })),
    publicKey,
    machineId,
    now,
    ...opts,
  });

test('active license is usable with days left', () => {
  const r = evaluate();
  assert.equal(r.state, 'active');
  assert.equal(r.usable, true);
  assert.equal(r.daysLeft, 30);
  assert.equal(r.warning, false);
  assert.equal(r.license.customerName, 'Test Traders');
  assert.equal(r.license.maxWhatsappAccounts, 2);
});

test('trial, and a warning in the last 7 days', () => {
  assert.equal(evaluate({ status: 'Trial' }).state, 'trial');
  const r = evaluate({ expires_at: now + 5 * DAY });
  assert.equal(r.usable, true);
  assert.equal(r.warning, true);
  assert.equal(r.daysLeft, 5);
});

test('no token means not activated', () => {
  assert.deepEqual(evaluateLicense({ token: null, publicKey, machineId, now }), {
    state: 'not_activated',
    usable: false,
    license: null,
  });
});

test('expires exactly at expires_at, even offline, and on server status', () => {
  assert.equal(evaluate({ expires_at: now }).state, 'expired');
  assert.equal(evaluate({ expires_at: now + 1 }).usable, true);
  const r = evaluate({ status: 'Expired' });
  assert.equal(r.state, 'expired');
  assert.equal(r.usable, false);
});

test('suspended', () => {
  assert.equal(evaluate({ status: 'Suspended' }).state, 'suspended');
});

test('offline grace ends at valid_until', () => {
  assert.equal(evaluate({ valid_until: now }).state, 'offline');
  assert.equal(evaluate({ valid_until: now + 60 }).usable, true);
});

test('forged, other key, or other PC is invalid', () => {
  const token = signToken(privateKey, payload({ now }));
  const [body, sig] = token.split('.');
  const forged = Buffer.from(
    Buffer.from(body, 'base64url').toString().replace('"Active"', '"Active" '),
  ).toString('base64url');
  assert.equal(evaluateLicense({ token: `${forged}.${sig}`, publicKey, machineId, now }).state, 'invalid');
  assert.equal(evaluateLicense({ token, publicKey: serverKeys().publicKey, machineId, now }).state, 'invalid');
  assert.equal(evaluateLicense({ token, publicKey, machineId: 'x'.repeat(64), now }).state, 'invalid');
  assert.equal(evaluateLicense({ token: 'garbage', publicKey, machineId, now }).state, 'invalid');
  assert.equal(evaluate({ status: 'Weird' }).state, 'invalid');
});

test('clock set back is detected', () => {
  assert.equal(evaluate({}, { lastSeen: now + ROLLBACK_TOLERANCE_S + 1 }).state, 'clock_error');
  assert.equal(evaluate({}, { lastSeen: now + ROLLBACK_TOLERANCE_S - 1 }).usable, true);
  // PC clock far behind the time the server issued the license
  assert.equal(evaluate({ issued_at: now + 2 * 3600 }).state, 'clock_error');
});

test('bound to a Tally serial: another Tally locks, an unknown Tally does not', () => {
  assert.equal(evaluate({ tally_serial: '712345678' }, { tallySerial: '712345678' }).usable, true);
  assert.equal(evaluate({ tally_serial: '712345678' }, { tallySerial: null }).usable, true, 'Tally never reached');
  assert.equal(evaluate({ tally_serial: '712345678' }, { tallySerial: '799999999' }).state, 'tally_mismatch');
  assert.equal(evaluate({}, { tallySerial: '799999999' }).usable, true, 'a license without a serial is not bound');
});
