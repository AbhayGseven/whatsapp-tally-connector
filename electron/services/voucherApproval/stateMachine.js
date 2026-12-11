// The ONLY place where an approval's status may change. Any transition that is
// not listed here is rejected.
//
//   PENDING_CHECKER  -> PENDING_APPROVER | REJECTED | CANCELLED
//   PENDING_APPROVER -> APPROVED | REJECTED | CANCELLED
//   APPROVED         -> POSTED | POST_FAILED | CANCELLED
//   POST_FAILED      -> POSTED | POST_FAILED (retry failed again) | CANCELLED
//
// APPROVED/POST_FAILED -> CANCELLED: the voucher was edited, deleted or made
// regular in Tally after approval, so it must not be posted (decision b).
// NO_RULE is a start status for vouchers no rule covers; nothing follows it.
import { getDb } from '../database.js';

export const STATUS = Object.freeze({
  PENDING_CHECKER: 'PENDING_CHECKER',
  PENDING_APPROVER: 'PENDING_APPROVER',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  CANCELLED: 'CANCELLED',
  POSTED: 'POSTED',
  POST_FAILED: 'POST_FAILED',
  NO_RULE: 'NO_RULE',
});

const S = STATUS;
const TRANSITIONS = Object.freeze({
  [S.PENDING_CHECKER]: [S.PENDING_APPROVER, S.REJECTED, S.CANCELLED],
  [S.PENDING_APPROVER]: [S.APPROVED, S.REJECTED, S.CANCELLED],
  [S.APPROVED]: [S.POSTED, S.POST_FAILED, S.CANCELLED],
  [S.POST_FAILED]: [S.POSTED, S.POST_FAILED, S.CANCELLED],
  [S.REJECTED]: [],
  [S.CANCELLED]: [],
  [S.POSTED]: [],
  [S.NO_RULE]: [],
});

// Statuses a new approval may start in.
export const START_STATUSES = Object.freeze([S.PENDING_CHECKER, S.PENDING_APPROVER, S.NO_RULE]);
// Waiting for a WhatsApp reply.
export const PENDING_STATUSES = Object.freeze([S.PENDING_CHECKER, S.PENDING_APPROVER]);
// Can never change again.
export const FINAL_STATUSES = Object.freeze([S.REJECTED, S.CANCELLED, S.POSTED, S.NO_RULE]);

export class TransitionError extends Error {
  constructor(message, { from, to, code = 'INVALID' } = {}) {
    super(message);
    this.from = from;
    this.to = to;
    this.code = code; // INVALID | CONFLICT | NOT_FOUND
  }
}

export function canTransition(from, to) {
  return Boolean(TRANSITIONS[from]?.includes(to));
}

export function assertTransition(from, to) {
  if (!(to in TRANSITIONS)) throw new TransitionError(`Unknown status ${to}.`, { from, to });
  if (!canTransition(from, to)) throw new TransitionError(`An approval cannot go from ${from} to ${to}.`, { from, to });
}

// The level whose reply is awaited in a status (for logs and authorisation).
export function levelOf(status) {
  if (status === S.PENDING_CHECKER) return 'checker';
  if (status === S.PENDING_APPROVER) return 'approver';
  return 'system';
}

// Where a new approval starts: at the Checker, straight at the Approver when
// the rule has no Checker, or NO_RULE when no rule matched.
export function startStatus(rule) {
  if (!rule) return S.NO_RULE;
  return rule.checkerType ? S.PENDING_CHECKER : S.PENDING_APPROVER;
}

// Changes the status in the database. Compare-and-set on the current status, so
// two replies arriving together (e.g. two group members) cannot both win: the
// second one gets a CONFLICT error. `error` is stored with the row (null clears it).
export function transition(approvalId, from, to, { error = null } = {}) {
  assertTransition(from, to);
  const result = getDb()
    .prepare('UPDATE va_approvals SET status = ?, error = ?, updated_at = ? WHERE id = ? AND status = ?')
    .run(to, error, Date.now(), approvalId, from);
  if (result.changes === 1) return;
  const row = getDb().prepare('SELECT status FROM va_approvals WHERE id = ?').get(approvalId);
  if (!row) throw new TransitionError(`Approval ${approvalId} not found.`, { from, to, code: 'NOT_FOUND' });
  throw new TransitionError(`Approval ${approvalId} is ${row.status}, not ${from}.`, { from: row.status, to, code: 'CONFLICT' });
}
