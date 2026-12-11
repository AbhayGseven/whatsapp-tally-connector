import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { openTempDb, addCompany } from '../helpers/tempDb.js';
import {
  STATUS as S,
  canTransition,
  assertTransition,
  startStatus,
  levelOf,
  transition,
  TransitionError,
} from '../../electron/services/voucherApproval/stateMachine.js';
import * as store from '../../electron/services/voucherApproval/store.js';

before(() => {
  openTempDb();
  addCompany();
});

const ALLOWED = [
  [S.PENDING_CHECKER, S.PENDING_APPROVER],
  [S.PENDING_CHECKER, S.REJECTED],
  [S.PENDING_CHECKER, S.CANCELLED],
  [S.PENDING_APPROVER, S.APPROVED],
  [S.PENDING_APPROVER, S.REJECTED],
  [S.PENDING_APPROVER, S.CANCELLED],
  [S.APPROVED, S.POSTED],
  [S.APPROVED, S.POST_FAILED],
  [S.APPROVED, S.CANCELLED],
  [S.POST_FAILED, S.POSTED],
  [S.POST_FAILED, S.POST_FAILED],
  [S.POST_FAILED, S.CANCELLED],
];

test('every allowed transition is allowed', () => {
  for (const [from, to] of ALLOWED) assert.ok(canTransition(from, to), `${from} -> ${to}`);
});

test('every other transition is rejected', () => {
  const all = Object.values(S);
  for (const from of all) {
    for (const to of all) {
      const allowed = ALLOWED.some(([f, t]) => f === from && t === to);
      assert.equal(canTransition(from, to), allowed, `${from} -> ${to}`);
      if (!allowed) assert.throws(() => assertTransition(from, to), TransitionError);
    }
  }
});

test('notable forbidden moves', () => {
  assert.equal(canTransition(S.PENDING_CHECKER, S.APPROVED), false, 'cannot skip the Approver');
  assert.equal(canTransition(S.PENDING_CHECKER, S.POSTED), false);
  assert.equal(canTransition(S.REJECTED, S.PENDING_APPROVER), false, 'NO is final');
  assert.equal(canTransition(S.POSTED, S.CANCELLED), false);
  assert.equal(canTransition(S.NO_RULE, S.PENDING_APPROVER), false);
  assert.throws(() => assertTransition(S.APPROVED, 'BOGUS'), /Unknown status/);
});

test('start status follows the rule', () => {
  assert.equal(startStatus({ checkerType: 'number' }), S.PENDING_CHECKER);
  assert.equal(startStatus({ checkerType: null }), S.PENDING_APPROVER, 'no checker -> straight to approver');
  assert.equal(startStatus(null), S.NO_RULE);
});

test('levelOf', () => {
  assert.equal(levelOf(S.PENDING_CHECKER), 'checker');
  assert.equal(levelOf(S.PENDING_APPROVER), 'approver');
  assert.equal(levelOf(S.POSTED), 'system');
});

const newApproval = (status = S.PENDING_CHECKER) =>
  store.insertApproval({ companyId: 'c1', guid: `g-${Math.random()}`, alterId: 10, voucherType: 'Sales', amount: 800, status });

test('transition() changes the status in the database', () => {
  const a = newApproval();
  transition(a.id, S.PENDING_CHECKER, S.PENDING_APPROVER);
  assert.equal(store.getApproval(a.id).status, S.PENDING_APPROVER);
  transition(a.id, S.PENDING_APPROVER, S.APPROVED);
  transition(a.id, S.APPROVED, S.POST_FAILED, { error: 'Tally closed' });
  assert.equal(store.getApproval(a.id).error, 'Tally closed');
  transition(a.id, S.POST_FAILED, S.POSTED);
  const done = store.getApproval(a.id);
  assert.equal(done.status, S.POSTED);
  assert.equal(done.error, null, 'error cleared on success');
});

test('transition() rejects a forbidden move and leaves the row unchanged', () => {
  const a = newApproval();
  assert.throws(() => transition(a.id, S.PENDING_CHECKER, S.POSTED), (e) => e instanceof TransitionError && e.code === 'INVALID');
  assert.equal(store.getApproval(a.id).status, S.PENDING_CHECKER);
});

test('transition() is compare-and-set: the second of two replies loses (CONFLICT)', () => {
  const a = newApproval(S.PENDING_APPROVER);
  transition(a.id, S.PENDING_APPROVER, S.APPROVED); // first group member
  assert.throws(
    () => transition(a.id, S.PENDING_APPROVER, S.REJECTED), // second member, stale view
    (e) => e instanceof TransitionError && e.code === 'CONFLICT' && e.from === S.APPROVED,
  );
  assert.equal(store.getApproval(a.id).status, S.APPROVED);
});

test('transition() on a missing approval -> NOT_FOUND', () => {
  assert.throws(() => transition(999999, S.PENDING_CHECKER, S.CANCELLED), (e) => e.code === 'NOT_FOUND');
});
