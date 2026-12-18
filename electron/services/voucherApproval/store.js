// SQLite access for Voucher Approval (tables from migration 11).
// Status is never written here except at insert: changes go through stateMachine.js.
import { randomUUID } from 'node:crypto';
import { getDb } from '../database.js';
import { START_STATUSES, PENDING_STATUSES } from './stateMachine.js';

export const DEFAULT_INTERVAL_MIN = 5;
export const LOG_ACTIONS = Object.freeze([
  'SENT', 'REMINDER', 'YES', 'NO', 'POSTED', 'POST_FAILED', 'CANCELLED', 'NO_RULE', 'IGNORED_REPLY', 'DRY_RUN', 'PDF', 'NARRATION',
]);

const db = () => getDb();

// ---- settings -----------------------------------------------------------------

const SETTINGS_DEFAULTS = {
  enabled: false,
  syncIntervalMin: DEFAULT_INTERVAL_MIN,
  senderSessionId: null,
  reminderHours: 0,
  messageTemplate: null,
  postingPaused: false,
  postingPausedReason: null,
  dateFrom: null, // YYYYMMDD: vouchers from this date (null = no limit)
  dateTo: null, // YYYYMMDD: vouchers up to this date (null = no limit)
};

export function getSettings(companyId) {
  const row = db().prepare('SELECT * FROM va_settings WHERE company_id = ?').get(companyId);
  if (!row) return { companyId, ...SETTINGS_DEFAULTS };
  return {
    companyId,
    enabled: row.enabled === 1,
    syncIntervalMin: row.sync_interval_min,
    senderSessionId: row.sender_session_id,
    reminderHours: row.reminder_hours,
    messageTemplate: row.message_template,
    postingPaused: row.posting_paused === 1,
    postingPausedReason: row.posting_paused_reason ?? null,
    dateFrom: row.date_from ?? null,
    dateTo: row.date_to ?? null,
  };
}

export function saveSettings(companyId, patch) {
  const next = { ...getSettings(companyId), ...patch };
  db()
    .prepare(
      `INSERT INTO va_settings (company_id, enabled, sync_interval_min, sender_session_id, reminder_hours, message_template, dry_run, pdf_source,
         posting_paused, posting_paused_reason, date_from, date_to, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(company_id) DO UPDATE SET enabled = excluded.enabled, sync_interval_min = excluded.sync_interval_min,
         sender_session_id = excluded.sender_session_id, reminder_hours = excluded.reminder_hours,
         message_template = excluded.message_template, dry_run = excluded.dry_run, pdf_source = excluded.pdf_source,
         posting_paused = excluded.posting_paused, posting_paused_reason = excluded.posting_paused_reason,
         date_from = excluded.date_from, date_to = excluded.date_to, updated_at = excluded.updated_at`,
    )
    .run(
      companyId,
      next.enabled ? 1 : 0,
      next.syncIntervalMin,
      next.senderSessionId ?? null,
      next.reminderHours,
      next.messageTemplate ?? null,
      0, // dry_run (migration 11): removed - approved vouchers are always changed in Tally
      'tally', // pdf_source (migration 15): only Tally's original print is used
      next.postingPaused ? 1 : 0,
      next.postingPaused ? next.postingPausedReason ?? null : null,
      next.dateFrom ?? null,
      next.dateTo ?? null,
      Date.now(),
    );
  return getSettings(companyId);
}

export function enabledCompanyIds() {
  return db().prepare('SELECT company_id FROM va_settings WHERE enabled = 1').all().map((r) => r.company_id);
}

// Every company that has any approval settings, sync state or rules.
export function configuredCompanyIds() {
  return db()
    .prepare(
      `SELECT company_id FROM va_settings UNION SELECT company_id FROM va_sync_state
       UNION SELECT company_id FROM va_rules`,
    )
    .all()
    .map((r) => r.company_id);
}

// ---- sync state ---------------------------------------------------------------

export function getSyncState(companyId) {
  const row = db().prepare('SELECT * FROM va_sync_state WHERE company_id = ?').get(companyId);
  return {
    companyId,
    lastAlterId: row?.last_alter_id ?? 0,
    lastSyncAt: row?.last_sync_at ?? null,
    lastError: row?.last_error ?? null,
  };
}

export function saveSyncState(companyId, patch) {
  const next = { ...getSyncState(companyId), ...patch };
  db()
    .prepare(
      `INSERT INTO va_sync_state (company_id, last_alter_id, last_sync_at, last_error) VALUES (?, ?, ?, ?)
       ON CONFLICT(company_id) DO UPDATE SET last_alter_id = excluded.last_alter_id,
         last_sync_at = excluded.last_sync_at, last_error = excluded.last_error`,
    )
    .run(companyId, next.lastAlterId, next.lastSyncAt ?? null, next.lastError ?? null);
  return getSyncState(companyId);
}

// ---- scan progress per voucher type (migration 29) -------------------------------

export const typeKey = (voucherType) => String(voucherType ?? '').trim().toLowerCase();

const mapTypeSync = (row) =>
  row
    ? {
        voucherType: row.voucher_type,
        lastAlterId: row.last_alter_id ?? 0,
        lastSyncAt: row.last_sync_at ?? null,
        lastFound: row.last_found ?? 0,
        lastError: row.last_error ?? null,
        dateFrom: row.date_from ?? null, // this type's own date range (null = the company's)
        dateTo: row.date_to ?? null,
      }
    : null;

export const getTypeSync = (companyId, voucherType) =>
  mapTypeSync(db().prepare('SELECT * FROM va_type_sync WHERE company_id = ? AND type_key = ?').get(companyId, typeKey(voucherType)));

export const listTypeSync = (companyId) =>
  db().prepare('SELECT * FROM va_type_sync WHERE company_id = ? ORDER BY voucher_type COLLATE NOCASE').all(companyId).map(mapTypeSync);

// Add-on: only the scan position of one voucher type ("Scanned up to AlterID"), moved by the
// user on the screen. The next scan reads that type from there.
export function setTypeAlterId(companyId, voucherType, alterId) {
  saveTypeSync(companyId, voucherType, { lastAlterId: alterId, lastError: null });
}

export function saveTypeSync(companyId, voucherType, patch) {
  const next = {
    lastAlterId: 0, lastSyncAt: null, lastFound: 0, lastError: null, dateFrom: null, dateTo: null,
    ...getTypeSync(companyId, voucherType), ...patch,
  };
  db()
    .prepare(
      `INSERT INTO va_type_sync (company_id, type_key, voucher_type, last_alter_id, last_sync_at, last_found, last_error, date_from, date_to)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (company_id, type_key) DO UPDATE SET voucher_type = excluded.voucher_type, last_alter_id = excluded.last_alter_id,
         last_sync_at = excluded.last_sync_at, last_found = excluded.last_found, last_error = excluded.last_error,
         date_from = excluded.date_from, date_to = excluded.date_to`,
    )
    .run(companyId, typeKey(voucherType), String(voucherType).trim(), next.lastAlterId, next.lastSyncAt, next.lastFound, next.lastError,
      next.dateFrom ?? null, next.dateTo ?? null);
  return getTypeSync(companyId, voucherType);
}

// ---- rules ----------------------------------------------------------------------

function mapRule(row) {
  return row
    ? {
        id: row.id,
        companyId: row.company_id,
        voucherType: row.voucher_type,
        minAmount: row.min_amount ?? 0,
        amountLimit: row.amount_limit, // the Max amount
        checkerType: row.checker_type,
        checkerValue: row.checker_value,
        checkerName: row.checker_name ?? null,
        approverType: row.approver_type,
        approverValue: row.approver_value,
        approverName: row.approver_name ?? null,
        senderSessionId: row.sender_session_id ?? null,
        messageTemplate: row.message_template ?? null,
        reminderHours: row.reminder_hours ?? 0,
        active: row.active === 1,
      }
    : null;
}

export function listRules(companyId) {
  return db()
    .prepare('SELECT * FROM va_rules WHERE company_id = ? ORDER BY voucher_type COLLATE NOCASE, amount_limit')
    .all(companyId)
    .map(mapRule);
}

export function getRule(id) {
  return mapRule(db().prepare('SELECT * FROM va_rules WHERE id = ?').get(id));
}

// fields: the output of rules.validateRule().
export function saveRule(companyId, id, fields) {
  const now = Date.now();
  const ruleId = id || randomUUID();
  db()
    .prepare(
      `INSERT INTO va_rules (id, company_id, voucher_type, amount_limit, checker_type, checker_value, checker_name,
         approver_type, approver_value, approver_name, sender_session_id, message_template, reminder_hours, active, created_at, updated_at, min_amount)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET voucher_type = excluded.voucher_type, amount_limit = excluded.amount_limit, min_amount = excluded.min_amount,
         checker_type = excluded.checker_type, checker_value = excluded.checker_value, checker_name = excluded.checker_name,
         approver_type = excluded.approver_type, approver_value = excluded.approver_value, approver_name = excluded.approver_name,
         sender_session_id = excluded.sender_session_id, message_template = excluded.message_template,
         reminder_hours = excluded.reminder_hours, active = excluded.active, updated_at = excluded.updated_at`,
    )
    .run(
      ruleId, companyId, fields.voucherType, fields.amountLimit, fields.checkerType, fields.checkerValue,
      fields.checkerName ?? null, fields.approverType, fields.approverValue, fields.approverName ?? null,
      fields.senderSessionId ?? null, fields.messageTemplate ?? null, fields.reminderHours ?? 0, fields.active ? 1 : 0, now, now,
      fields.minAmount ?? 0,
    );
  return getRule(ruleId);
}

export function deleteRule(id) {
  db().prepare('DELETE FROM va_rules WHERE id = ?').run(id);
}

// ---- vouchers (our own unique ID per voucher) -------------------------------------

export const formatVoucherUid = (id) => `VCH-${String(id).padStart(6, '0')}`;

function mapVoucher(row) {
  return row ? { id: row.id, uid: row.voucher_uid, companyId: row.company_id, guid: row.tally_guid, firstSeenAt: row.first_seen_at } : null;
}

// The voucher's own ID (VCH-000001): created the first time a Tally voucher is
// seen, and the same every time after (also when the voucher is edited).
export function ensureVoucher(companyId, guid) {
  const existing = db().prepare('SELECT * FROM va_vouchers WHERE company_id = ? AND tally_guid = ?').get(companyId, guid);
  if (existing) return mapVoucher(existing);
  const d = db();
  d.exec('BEGIN IMMEDIATE');
  try {
    const { lastInsertRowid } = d
      .prepare('INSERT INTO va_vouchers (voucher_uid, company_id, tally_guid, first_seen_at) VALUES (?, ?, ?, ?)')
      .run(`TMP-${randomUUID()}`, companyId, guid, Date.now());
    const id = Number(lastInsertRowid);
    d.prepare('UPDATE va_vouchers SET voucher_uid = ? WHERE id = ?').run(formatVoucherUid(id), id);
    d.exec('COMMIT');
    return getVoucher(id);
  } catch (error) {
    d.exec('ROLLBACK');
    throw error;
  }
}

export function getVoucher(id) {
  return mapVoucher(db().prepare('SELECT * FROM va_vouchers WHERE id = ?').get(id));
}

export function getVoucherByUid(uid) {
  return mapVoucher(db().prepare('SELECT * FROM va_vouchers WHERE voucher_uid = ? COLLATE NOCASE').get(uid));
}

// ---- approvals ------------------------------------------------------------------

function mapApproval(row) {
  return row
    ? {
        id: row.id,
        code: row.approval_code,
        companyId: row.company_id,
        voucherId: row.voucher_id,
        voucherUid: row.voucher_uid ?? null,
        guid: row.tally_guid,
        alterId: row.tally_alter_id,
        voucherType: row.voucher_type,
        voucherNo: row.voucher_no,
        voucherDate: row.voucher_date,
        party: row.party,
        amount: row.amount,
        ruleId: row.rule_id,
        status: row.status,
        checker: row.checker_type ? { type: row.checker_type, value: row.checker_value, name: row.checker_name } : null,
        approver: row.approver_type ? { type: row.approver_type, value: row.approver_value, name: row.approver_name } : null,
        pdfPath: row.pdf_path,
        senderSessionId: row.sender_session_id ?? null,
        senderNumber: row.sender_number ?? null,
        autoRetry: row.auto_retry === 1,
        postBlocked: row.post_blocked === 1,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        error: row.error,
      }
    : null;
}

export const formatCode = (id) => `APR-${String(id).padStart(6, '0')}`;

const APPROVAL_SELECT = 'SELECT a.*, v.voucher_uid FROM va_approvals a LEFT JOIN va_vouchers v ON v.id = a.voucher_id';

// Creates an approval in a start status and gives it its APR-000123 code. The
// voucher gets (or keeps) its own VCH-000001 ID.
export function insertApproval(a) {
  if (!START_STATUSES.includes(a.status)) throw new Error(`An approval cannot start as ${a.status}.`);
  const voucher = ensureVoucher(a.companyId, a.guid);
  const now = Date.now();
  const d = db();
  d.exec('BEGIN IMMEDIATE');
  try {
    const { lastInsertRowid } = d
      .prepare(
        `INSERT INTO va_approvals (approval_code, company_id, voucher_id, tally_guid, tally_alter_id, voucher_type,
           voucher_no, voucher_date, party, amount, rule_id, status, pdf_path, created_at, updated_at, error,
           checker_type, checker_value, checker_name, approver_type, approver_value, approver_name, sender_session_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `TMP-${randomUUID()}`, a.companyId, voucher.id, a.guid, a.alterId, a.voucherType ?? null,
        a.voucherNo ?? null, a.voucherDate ?? null, a.party ?? null, a.amount ?? null, a.ruleId ?? null,
        a.status, now, now, a.error ?? null,
        a.checker?.type ?? null, a.checker?.value ?? null, a.checker?.name ?? null,
        a.approver?.type ?? null, a.approver?.value ?? null, a.approver?.name ?? null, a.senderSessionId ?? null,
      );
    const id = Number(lastInsertRowid);
    d.prepare('UPDATE va_approvals SET approval_code = ? WHERE id = ?').run(formatCode(id), id);
    d.exec('COMMIT');
    return getApproval(id);
  } catch (error) {
    d.exec('ROLLBACK');
    throw error;
  }
}

// The voucher's AlterID after this app changed it in Tally (the rejection narration),
// so the next scan does not take that change as an edit.
export function setAlterId(id, alterId) {
  db().prepare('UPDATE va_approvals SET tally_alter_id = ?, updated_at = ? WHERE id = ?').run(alterId, Date.now(), id);
}

export function setPdfPath(id, pdfPath) {
  db().prepare('UPDATE va_approvals SET pdf_path = ?, updated_at = ? WHERE id = ?').run(pdfPath, Date.now(), id);
}

// Resuming posting: failed posts of the company may be sent to Tally again.
export function unblockFailedPosts(companyId) {
  return db()
    .prepare("UPDATE va_approvals SET post_blocked = 0, auto_retry = 1, updated_at = ? WHERE company_id = ? AND status = 'POST_FAILED'")
    .run(Date.now(), companyId).changes;
}

// After a failed post: retry automatically (Tally unreachable) / never post again.
export function setPostFlags(id, { autoRetry = false, blocked = false }) {
  db()
    .prepare('UPDATE va_approvals SET auto_retry = ?, post_blocked = ?, updated_at = ? WHERE id = ?')
    .run(autoRetry ? 1 : 0, blocked ? 1 : 0, Date.now(), id);
}

// A waiting approval takes the rule's new Checker / Approver (after the rule was edited).
export function setContacts(id, checker, approver) {
  db()
    .prepare(
      `UPDATE va_approvals SET checker_type = ?, checker_value = ?, checker_name = ?,
         approver_type = ?, approver_value = ?, approver_name = ?, updated_at = ? WHERE id = ?`,
    )
    .run(
      checker?.type ?? null, checker?.value ?? null, checker?.name ?? null,
      approver?.type ?? null, approver?.value ?? null, approver?.name ?? null, Date.now(), id,
    );
}

// The WhatsApp number this approval is sent from (kept for all its messages and the log).
export function setSender(id, senderSessionId, senderNumber) {
  db()
    .prepare('UPDATE va_approvals SET sender_session_id = ?, sender_number = ?, updated_at = ? WHERE id = ?')
    .run(senderSessionId ?? null, senderNumber ?? null, Date.now(), id);
}

export function setError(id, error) {
  db().prepare('UPDATE va_approvals SET error = ?, updated_at = ? WHERE id = ?').run(error ?? null, Date.now(), id);
}

export function getApproval(id) {
  return mapApproval(db().prepare(`${APPROVAL_SELECT} WHERE a.id = ?`).get(id));
}

export function getApprovalByCode(code) {
  return mapApproval(db().prepare(`${APPROVAL_SELECT} WHERE a.approval_code = ? COLLATE NOCASE`).get(code));
}

// Every approval round of one voucher (by its VCH ID), oldest first.
export function approvalsForVoucher(voucherUid) {
  return db()
    .prepare(`${APPROVAL_SELECT} WHERE v.voucher_uid = ? COLLATE NOCASE ORDER BY a.id`)
    .all(voucherUid)
    .map(mapApproval);
}

// The newest approval for a voucher (same GUID) in a company.
export function latestForGuid(companyId, guid) {
  return mapApproval(
    db().prepare(`${APPROVAL_SELECT} WHERE a.company_id = ? AND a.tally_guid = ? ORDER BY a.id DESC LIMIT 1`).get(companyId, guid),
  );
}

export function listByStatus(companyId, statuses) {
  const marks = statuses.map(() => '?').join(', ');
  return db()
    .prepare(`${APPROVAL_SELECT} WHERE a.company_id = ? AND a.status IN (${marks}) ORDER BY a.id`)
    .all(companyId, ...statuses)
    .map(mapApproval);
}

// Approval Log screen: filters by status, voucher type, date range (created) and a search text.
export function listApprovals(companyId, { status, voucherType, from, to, search, limit = 500 } = {}) {
  const where = ['a.company_id = ?'];
  const values = [companyId];
  if (status) {
    where.push('a.status = ?');
    values.push(status);
  }
  if (voucherType) {
    where.push('a.voucher_type = ? COLLATE NOCASE');
    values.push(voucherType);
  }
  if (from) {
    where.push('a.created_at >= ?');
    values.push(from);
  }
  if (to) {
    where.push('a.created_at <= ?');
    values.push(to);
  }
  if (search) {
    const like = `%${String(search).replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    where.push(
      "(a.approval_code LIKE ? ESCAPE '\\' OR v.voucher_uid LIKE ? ESCAPE '\\' OR a.voucher_no LIKE ? ESCAPE '\\' OR a.party LIKE ? ESCAPE '\\' OR a.voucher_type LIKE ? ESCAPE '\\')",
    );
    values.push(like, like, like, like, like);
  }
  values.push(Math.min(Math.max(1, Number(limit) || 500), 5000));
  return db()
    .prepare(`${APPROVAL_SELECT} WHERE ${where.join(' AND ')} ORDER BY a.id DESC LIMIT ?`)
    .all(...values)
    .map(mapApproval);
}

// ---- log ------------------------------------------------------------------------

export function addLog(approvalId, { level = 'system', action, actorNumber = null, chatId = null, waMessageId = null, rawText = null, senderNumber = null }) {
  if (!LOG_ACTIONS.includes(action)) throw new Error(`Unknown log action ${action}.`);
  db()
    .prepare(
      `INSERT INTO va_log (approval_id, level, action, actor_number, chat_id, wa_message_id, raw_text, sender_number, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(approvalId, level, action, actorNumber, chatId, waMessageId, rawText === null ? null : String(rawText).slice(0, 4000), senderNumber, Date.now());
}

function mapLog(row) {
  return {
    id: row.id,
    approvalId: row.approval_id,
    level: row.level,
    action: row.action,
    actorNumber: row.actor_number,
    chatId: row.chat_id,
    waMessageId: row.wa_message_id,
    rawText: row.raw_text,
    senderNumber: row.sender_number ?? null,
    createdAt: row.created_at,
  };
}

export function listLog(approvalId) {
  return db().prepare('SELECT * FROM va_log WHERE approval_id = ? ORDER BY id').all(approvalId).map(mapLog);
}

// The company's latest activity of every approval (sent on WhatsApp, replies, posted to
// Tally, cancelled ...), newest first, with the voucher it is about - for the log screen.
export function listCompanyLog(companyId, { limit = 300 } = {}) {
  return db()
    .prepare(
      `SELECT l.*, a.approval_code, a.voucher_type, a.voucher_no, a.party, a.amount
       FROM va_log l JOIN va_approvals a ON a.id = l.approval_id
       WHERE a.company_id = ? ORDER BY l.id DESC LIMIT ?`,
    )
    .all(companyId, Math.max(1, Math.min(1000, Number(limit) || 300)))
    .map((row) => ({
      ...mapLog(row),
      code: row.approval_code,
      voucherType: row.voucher_type,
      voucherNo: row.voucher_no,
      party: row.party,
      amount: row.amount,
    }));
}

// The approval a WhatsApp message we sent (SENT / REMINDER) belongs to - for quoted replies.
export function approvalForMessage(waMessageId) {
  const row = db()
    .prepare("SELECT approval_id FROM va_log WHERE wa_message_id = ? AND action IN ('SENT', 'REMINDER') LIMIT 1")
    .get(waMessageId);
  return row ? getApproval(row.approval_id) : null;
}

// A received WhatsApp message that was already handled (a reply is logged with its message
// ID). WhatsApp may deliver a message again (e.g. after the computer was off): never twice.
export function replyHandled(waMessageId) {
  if (!waMessageId) return false;
  return Boolean(
    db().prepare("SELECT 1 FROM va_log WHERE wa_message_id = ? AND action NOT IN ('SENT', 'REMINDER') LIMIT 1").get(waMessageId),
  );
}

// Approvals waiting in a chat: their latest SENT/REMINDER at the current level went to chatId.
export function pendingInChat(chatId) {
  const marks = PENDING_STATUSES.map(() => '?').join(', ');
  return db()
    .prepare(
      `SELECT DISTINCT a.*, v.voucher_uid FROM va_approvals a
       LEFT JOIN va_vouchers v ON v.id = a.voucher_id
       JOIN va_log l ON l.approval_id = a.id
       WHERE a.status IN (${marks}) AND l.chat_id = ? AND l.action IN ('SENT', 'REMINDER')
         AND l.level = CASE a.status WHEN 'PENDING_CHECKER' THEN 'checker' ELSE 'approver' END
       ORDER BY a.id`,
    )
    .all(...PENDING_STATUSES, chatId)
    .map(mapApproval);
}

// Order of the last SENT/REMINDER of an approval in a chat (log ids only grow):
// a plain YES/NO answers the voucher message sent last in that chat.
export function lastSentOrderInChat(approvalId, chatId) {
  return (
    db()
      .prepare("SELECT MAX(id) AS id FROM va_log WHERE approval_id = ? AND chat_id = ? AND action IN ('SENT', 'REMINDER')")
      .get(approvalId, chatId)?.id ?? 0
  );
}

// Time of the last SENT/REMINDER at a level (for reminders).
export function lastSentAt(approvalId, level) {
  return (
    db()
      .prepare("SELECT MAX(created_at) AS at FROM va_log WHERE approval_id = ? AND level = ? AND action IN ('SENT', 'REMINDER')")
      .get(approvalId, level)?.at ?? null
  );
}

// A removed company: turned off only - settings, rules, approvals and log are kept, so
// they come back when the same company is added again.
export function disableCompany(companyId) {
  db().prepare('UPDATE va_settings SET enabled = 0, updated_at = ? WHERE company_id = ?').run(Date.now(), companyId);
}

// Deletes a company's settings, sync state and rules (approvals and log stay). Not used
// when a company is removed any more (see disableCompany).
export function deleteCompanyConfig(companyId) {
  const d = db();
  d.prepare('DELETE FROM va_settings WHERE company_id = ?').run(companyId);
  d.prepare('DELETE FROM va_sync_state WHERE company_id = ?').run(companyId);
  d.prepare('DELETE FROM va_rules WHERE company_id = ?').run(companyId);
}

// ---------------------------------------------------------------- contacts
// Saved names + WhatsApp numbers, only to suggest a Checker / Approver in the rule form.

export function listContacts(companyId) {
  return db()
    .prepare('SELECT phone, name FROM va_contacts WHERE company_id = ? ORDER BY name COLLATE NOCASE')
    .all(companyId)
    .map((r) => ({ phone: r.phone, name: r.name }));
}

// One row per number: saving the same number with another name keeps the newest name.
export function saveContact(companyId, name, phone) {
  const n = String(name ?? '').trim();
  const p = String(phone ?? '').trim();
  if (!n || !p) return;
  db()
    .prepare(
      `INSERT INTO va_contacts (company_id, phone, name, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (company_id, phone) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at`,
    )
    .run(companyId, p, n, Date.now());
}
