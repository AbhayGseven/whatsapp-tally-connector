// Feature 2 - Outstanding Reminders: database access (tables or_*, migration 18).
import { getDb } from '../database.js';

const db = () => getDb();
const now = () => Date.now();

// ---------------------------------------------------------------- settings

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: false,
  syncIntervalMin: 60, // default: sync Tally once an hour
  sendIntervalHours: 24,
  minAmount: 0,
  maxAmount: 0, // 0 = no upper limit
  minOverdueDays: 0,
  mode: 'billwise',
  senderSessionId: null,
  messageTemplate: null,
  testMode: true,
  testNumber: null,
  sendFromHour: 9,
  sendToHour: 21,
  attachPdf: true, // bill-wise: send each overdue bill's Tally invoice print too
  ledgerGroups: null, // Tally groups whose customers get reminders (null = all groups)
});

const jsonList = (text) => {
  try {
    const v = JSON.parse(text);
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
};

function mapSettings(row) {
  if (!row) return { ...DEFAULT_SETTINGS };
  return {
    enabled: row.enabled === 1,
    syncIntervalMin: row.sync_interval_min,
    sendIntervalHours: row.send_interval_hours,
    minAmount: row.min_amount,
    maxAmount: row.max_amount ?? 0,
    minOverdueDays: row.min_overdue_days,
    mode: row.mode === 'total' ? 'ledger' : row.mode, // 'total' (old name) = ledger-wise
    senderSessionId: row.sender_session_id,
    messageTemplate: row.message_template,
    testMode: row.test_mode === 1,
    testNumber: row.test_number,
    sendFromHour: row.send_from_hour,
    sendToHour: row.send_to_hour,
    attachPdf: row.attach_pdf !== 0,
    ledgerGroups: row.ledger_groups ? jsonList(row.ledger_groups) : null,
  };
}

export function getSettings(companyId) {
  return mapSettings(db().prepare('SELECT * FROM or_settings WHERE company_id = ?').get(companyId));
}

export function saveSettings(companyId, patch) {
  const s = { ...getSettings(companyId), ...patch };
  db()
    .prepare(
      `INSERT INTO or_settings (company_id, enabled, sync_interval_min, send_interval_hours, min_amount, max_amount, min_overdue_days, mode,
         sender_session_id, message_template, test_mode, test_number, send_from_hour, send_to_hour, attach_pdf, ledger_groups, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (company_id) DO UPDATE SET enabled = excluded.enabled, sync_interval_min = excluded.sync_interval_min,
         send_interval_hours = excluded.send_interval_hours, min_amount = excluded.min_amount, max_amount = excluded.max_amount, min_overdue_days = excluded.min_overdue_days,
         mode = excluded.mode, sender_session_id = excluded.sender_session_id, message_template = excluded.message_template,
         test_mode = excluded.test_mode, test_number = excluded.test_number, send_from_hour = excluded.send_from_hour,
         send_to_hour = excluded.send_to_hour, attach_pdf = excluded.attach_pdf, ledger_groups = excluded.ledger_groups, updated_at = excluded.updated_at`,
    )
    .run(
      companyId, s.enabled ? 1 : 0, s.syncIntervalMin, s.sendIntervalHours, s.minAmount, s.maxAmount ?? 0, s.minOverdueDays, s.mode === 'ledger' ? 'total' : s.mode,
      s.senderSessionId ?? null, s.messageTemplate ?? null, s.testMode ? 1 : 0, s.testNumber ?? null, s.sendFromHour, s.sendToHour, s.attachPdf === false ? 0 : 1,
      Array.isArray(s.ledgerGroups) && s.ledgerGroups.length ? JSON.stringify(s.ledgerGroups) : null, now(),
    );
  return getSettings(companyId);
}

export function enabledCompanyIds() {
  return db().prepare('SELECT company_id FROM or_settings WHERE enabled = 1').all().map((r) => r.company_id);
}

// ---------------------------------------------------------------- sync state

export function getSyncState(companyId) {
  const row = db().prepare('SELECT * FROM or_sync_state WHERE company_id = ?').get(companyId);
  return {
    lastSyncAt: row?.last_sync_at ?? null,
    lastSendAt: row?.last_send_at ?? null,
    lastError: row?.last_error ?? null,
    sendNote: row?.send_note ?? null,
  };
}

// The company's groups under Sundry Debtors from the last sync: [{ name, parent }].
export function getDebtorGroups(companyId) {
  const row = db().prepare('SELECT debtor_groups FROM or_sync_state WHERE company_id = ?').get(companyId);
  return (row?.debtor_groups ? jsonList(row.debtor_groups) : null) ?? [];
}

export function saveDebtorGroups(companyId, groups) {
  db().prepare('INSERT INTO or_sync_state (company_id) VALUES (?) ON CONFLICT (company_id) DO NOTHING').run(companyId);
  db().prepare('UPDATE or_sync_state SET debtor_groups = ? WHERE company_id = ?').run(JSON.stringify(groups ?? []), companyId);
}

export function saveSyncState(companyId, patch) {
  const s = { ...getSyncState(companyId), ...patch };
  db()
    .prepare(
      `INSERT INTO or_sync_state (company_id, last_sync_at, last_send_at, last_error, send_note) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (company_id) DO UPDATE SET last_sync_at = excluded.last_sync_at, last_send_at = excluded.last_send_at,
         last_error = excluded.last_error, send_note = excluded.send_note`,
    )
    .run(companyId, s.lastSyncAt, s.lastSendAt, s.lastError, s.sendNote);
}

// ---------------------------------------------------------------- outstanding snapshot (last sync)

// Replaces the company's snapshot with the customers that owe money now.
export function replaceParties(companyId, evaluations, syncedAt = now()) {
  const d = db();
  d.exec('BEGIN IMMEDIATE');
  try {
    d.prepare('DELETE FROM or_parties WHERE company_id = ?').run(companyId);
    const insert = d.prepare(
      `INSERT INTO or_parties (company_id, ledger, ledger_group, mobile_raw, phone, total, overdue_amount, max_overdue_days, bills, synced_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const e of evaluations) {
      insert.run(companyId, e.ledger, e.group ?? null, e.mobileRaw, e.phone, e.total, e.overdueAmount, e.maxOverdueDays, JSON.stringify(e.bills), syncedAt);
    }
    d.exec('COMMIT');
  } catch (error) {
    d.exec('ROLLBACK');
    throw error;
  }
}

export function listParties(companyId) {
  return db()
    .prepare('SELECT * FROM or_parties WHERE company_id = ? ORDER BY overdue_amount DESC, total DESC, ledger')
    .all(companyId)
    .map((r) => ({
      ledger: r.ledger,
      group: r.ledger_group ?? null,
      mobile: r.mobile_raw,
      total: r.total,
      bills: JSON.parse(r.bills).map(({ overdueDays, ...b }) => b), // overdue days are worked out again for today
      syncedAt: r.synced_at,
    }));
}

// ---------------------------------------------------------------- customers not to remind

export function skippedLedgers(companyId) {
  return new Set(db().prepare('SELECT ledger FROM or_skip WHERE company_id = ?').all(companyId).map((r) => r.ledger));
}

export function setSkip(companyId, ledger, skip) {
  if (skip) db().prepare('INSERT OR IGNORE INTO or_skip (company_id, ledger, created_at) VALUES (?, ?, ?)').run(companyId, ledger, now());
  else db().prepare('DELETE FROM or_skip WHERE company_id = ? AND ledger = ?').run(companyId, ledger);
}

// ---------------------------------------------------------------- reminder log

export const formatCode = (id) => `REM-${String(id).padStart(6, '0')}`;

function mapReminder(r) {
  return r
    ? {
        id: r.id,
        code: r.code,
        companyId: r.company_id,
        ledger: r.ledger,
        phone: r.phone,
        sentTo: r.sent_to,
        test: r.test === 1,
        mode: r.mode,
        amount: r.amount,
        total: r.total,
        overdueDays: r.overdue_days,
        bills: JSON.parse(r.bills),
        message: r.message,
        status: r.status,
        error: r.error,
        waMessageId: r.wa_message_id,
        trigger: r.trigger,
        senderSessionId: r.sender_session_id ?? null,
        senderNumber: r.sender_number ?? null,
        createdAt: r.created_at,
      }
    : null;
}

export function addReminder(entry, createdAt = now()) {
  const d = db();
  d.exec('BEGIN IMMEDIATE');
  try {
    const { lastInsertRowid } = d
      .prepare(
        `INSERT INTO or_reminders (company_id, ledger, phone, sent_to, test, mode, amount, total, overdue_days, bills, message,
           status, error, wa_message_id, trigger, created_at, sender_session_id, sender_number)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.companyId, entry.ledger, entry.phone ?? null, entry.sentTo ?? null, entry.test ? 1 : 0, entry.mode, entry.amount, entry.total,
        entry.overdueDays ?? null, JSON.stringify(entry.bills ?? []), entry.message, entry.status, entry.error ?? null,
        entry.waMessageId ?? null, entry.trigger, createdAt, entry.senderSessionId ?? null, entry.senderNumber ?? null,
      );
    const id = Number(lastInsertRowid);
    d.prepare('UPDATE or_reminders SET code = ? WHERE id = ?').run(formatCode(id), id);
    d.exec('COMMIT');
    return getReminder(id);
  } catch (error) {
    d.exec('ROLLBACK');
    throw error;
  }
}

export function getReminder(id) {
  return mapReminder(db().prepare('SELECT * FROM or_reminders WHERE id = ?').get(id));
}

// Last reminder attempt (sent or failed) to a customer, in test or real mode.
// The sending interval counts from here.
export function lastAttemptAt(companyId, ledger, test) {
  return (
    db()
      .prepare('SELECT MAX(created_at) AS at FROM or_reminders WHERE company_id = ? AND ledger = ? AND test = ?')
      .get(companyId, ledger, test ? 1 : 0)?.at ?? null
  );
}

// The newest attempt for a customer: { at, status } or null.
export function lastAttempt(companyId, ledger, test) {
  const row = db()
    .prepare('SELECT created_at AS at, status FROM or_reminders WHERE company_id = ? AND ledger = ? AND test = ? ORDER BY created_at DESC, id DESC LIMIT 1')
    .get(companyId, ledger, test ? 1 : 0);
  return row ? { at: row.at, status: row.status } : null;
}

export function lastSentAt(companyId, ledger) {
  return db().prepare("SELECT MAX(created_at) AS at FROM or_reminders WHERE company_id = ? AND ledger = ? AND status = 'SENT'").get(companyId, ledger)?.at ?? null;
}

export function listReminders(companyId, { status, search, from, to, limit = 500 } = {}) {
  const where = ['company_id = ?'];
  const args = [companyId];
  if (status === 'TEST') where.push('test = 1');
  else if (status) {
    where.push('status = ?');
    args.push(status);
  }
  if (search) {
    const like = `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    where.push("(code LIKE ? ESCAPE '\\' OR ledger LIKE ? ESCAPE '\\' OR phone LIKE ? ESCAPE '\\' OR sent_to LIKE ? ESCAPE '\\' OR sender_number LIKE ? ESCAPE '\\')");
    args.push(like, like, like, like, like);
  }
  if (from) {
    where.push('created_at >= ?');
    args.push(from);
  }
  if (to) {
    where.push('created_at <= ?');
    args.push(to);
  }
  args.push(limit);
  return db()
    .prepare(`SELECT * FROM or_reminders WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`)
    .all(...args)
    .map(mapReminder);
}

// ---------------------------------------------------------------- removed companies

export function configuredCompanyIds() {
  return db()
    .prepare('SELECT company_id FROM or_settings UNION SELECT company_id FROM or_parties UNION SELECT company_id FROM or_skip UNION SELECT company_id FROM or_sync_state')
    .all()
    .map((r) => r.company_id);
}

// A removed company: turned off only - settings, parties, skip list and log are kept, so
// they come back when the same company is added again.
export function disableCompany(companyId) {
  db().prepare('UPDATE or_settings SET enabled = 0 WHERE company_id = ?').run(companyId);
}

// Settings, snapshot and skip list go; the reminder log stays as history. Not used when
// a company is removed any more (see disableCompany).
export function deleteCompanyConfig(companyId) {
  const d = db();
  for (const table of ['or_settings', 'or_sync_state', 'or_parties', 'or_skip']) {
    d.prepare(`DELETE FROM ${table} WHERE company_id = ?`).run(companyId);
  }
}
