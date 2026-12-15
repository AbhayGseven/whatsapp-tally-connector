// The license decision from the last confirmed record (pure).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateLicense } from '../../electron/services/license/evaluate.js';
import { endOfDay } from '../../electron/services/license/dates.js';

const DAY = 86_400;
const NOW = Date.UTC(2027, 0, 15, 6) / 1000; // 2027-01-15 11:30 India
const record = (o = {}) => ({
  v: 1, serial: '784525671', machine: 'm1', status: 'Active', customerName: 'Test Traders', plan: 'Yearly',
  startDate: '2026-12-12', endDate: '2027-12-11', maxPcs: 1, maxWhatsappAccounts: 2, apiEnabled: true,
  dailyMessageLimit: 0, checkedAt: NOW, slot: 1, ...o,
});
const run = (o = {}, args = {}) => evaluateLicense({ record: record(o), machineId: 'm1', now: NOW, ...args });

test('active: usable, with the plan details', () => {
  const r = run();
  assert.equal(r.state, 'active');
  assert.equal(r.usable, true);
  assert.equal(r.license.customerName, 'Test Traders');
  assert.equal(r.license.maxWhatsappAccounts, 2);
  assert.equal(r.license.expiresAt, endOfDay('2027-12-11'));
  assert.equal(r.warning, false);
});

test('no record: not activated; another PC or damaged: invalid', () => {
  assert.equal(evaluateLicense({ record: null, machineId: 'm1', now: NOW }).state, 'not_activated');
  assert.equal(run({}, { machineId: 'm2' }).state, 'invalid');
  assert.equal(run({ v: 2 }).state, 'invalid');
});

test('valid through the whole end date (India time), expired after', () => {
  const end = endOfDay('2027-01-15');
  assert.equal(end, Date.UTC(2027, 0, 15, 18, 30) / 1000);
  assert.equal(run({ endDate: '2027-01-15', checkedAt: end - 60 }, { now: end - 1 }).state, 'active');
  assert.equal(run({ endDate: '2027-01-15', checkedAt: end - 60 }, { now: end }).state, 'expired');
});

test('warning in the last 7 days', () => {
  const r = run({ endDate: '2027-01-20' });
  assert.equal(r.usable, true);
  assert.equal(r.warning, true);
  assert.equal(r.daysLeft, 6);
});

test('blocked, other status, no end date, not started yet: suspended', () => {
  assert.equal(run({ status: 'Blocked' }).state, 'suspended');
  assert.equal(run({ status: 'Paused' }).state, 'suspended');
  assert.equal(run({ endDate: null }).state, 'suspended');
  assert.equal(run({ startDate: '2027-02-01' }).state, 'suspended');
});

test('offline longer than 3 days locks', () => {
  assert.equal(run({}, { now: NOW + 3 * DAY - 1 }).state, 'active');
  assert.equal(run({}, { now: NOW + 3 * DAY }).state, 'offline');
});

test('clock set back: locked', () => {
  assert.equal(run({}, { now: NOW - 2 * 3600 }).state, 'clock_error');
  assert.equal(run({}, { now: NOW, lastSeen: NOW + 3600 }).state, 'clock_error');
  assert.equal(run({}, { now: NOW, lastSeen: NOW + 60 }).state, 'active', 'small differences are fine');
});

test('a different Tally locks; an unknown (closed) Tally does not', () => {
  assert.equal(run({}, { tallySerial: '700000001' }).state, 'tally_mismatch');
  assert.equal(run({}, { tallySerial: null }).state, 'active');
});
