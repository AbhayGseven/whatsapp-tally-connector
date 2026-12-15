// Reports with AI - database access (tables rai_*, migrations 41-42).
import { getDb } from '../database.js';

const db = () => getDb();
const bool = (v) => v === 1 || v === true;
const json = (text, fallback) => {
  try {
    return text ? JSON.parse(text) : fallback;
  } catch {
    return fallback;
  }
};

// The preset reports: 1 Profit & Loss, 2 Balance Sheet, 3 Stock level, 4 Sales bills, 5 Customer ledger.
export const REPORTS = Object.freeze(['pl', 'bs', 'stock', 'bill', 'ledger']);
// What each role gets by default (changed per person on the screen).
export const ROLE_DEFAULTS = Object.freeze({
  owner: Object.freeze({ reports: ['pl', 'bs', 'stock', 'bill', 'ledger'], showValue: true }),
  sales: Object.freeze({ reports: ['stock', 'bill'], showValue: false }),
});

// ---------------------------------------------------------------- company settings

export const DEFAULT_SETTINGS = Object.freeze({ enabled: false, useAi: true, plMonths: 12, stockMonths: 12, billMonths: 12, ledgerMonths: 12 });

export function getSettings(companyId) {
  const r = db().prepare('SELECT * FROM rai_settings WHERE company_id = ?').get(companyId);
  if (!r) return { ...DEFAULT_SETTINGS };
  return {
    enabled: bool(r.enabled),
    useAi: bool(r.use_ai),
    plMonths: Number.isInteger(r.pl_months) ? r.pl_months : DEFAULT_SETTINGS.plMonths,
    stockMonths: Number.isInteger(r.stock_months) ? r.stock_months : DEFAULT_SETTINGS.stockMonths,
    billMonths: Number.isInteger(r.bill_months) ? r.bill_months : DEFAULT_SETTINGS.billMonths,
    ledgerMonths: Number.isInteger(r.ledger_months) ? r.ledger_months : DEFAULT_SETTINGS.ledgerMonths,
  };
}

export function saveSettings(companyId, patch, now = Date.now()) {
  const next = { ...getSettings(companyId), ...patch };
  db()
    .prepare(
      `INSERT INTO rai_settings (company_id, enabled, use_ai, pl_months, stock_months, bill_months, ledger_months, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(company_id) DO UPDATE SET enabled = excluded.enabled, use_ai = excluded.use_ai, pl_months = excluded.pl_months, stock_months = excluded.stock_months, bill_months = excluded.bill_months, ledger_months = excluded.ledger_months, updated_at = excluded.updated_at`,
    )
    .run(companyId, next.enabled ? 1 : 0, next.useAi ? 1 : 0, next.plMonths, next.stockMonths, next.billMonths, next.ledgerMonths, now);
  return getSettings(companyId);
}

export const enabledCompanyIds = () =>
  db()
    .prepare('SELECT company_id FROM rai_settings WHERE enabled = 1')
    .all()
    .map((r) => r.company_id);

// ---------------------------------------------------------------- authorised people

const reportsOf = (text) => String(text ?? '').split(',').filter((k) => REPORTS.includes(k));

const mapUser = (r) =>
  r
    ? {
        id: r.id,
        companyId: r.company_id,
        name: r.name,
        number: r.number,
        role: r.role,
        reports: reportsOf(r.reports),
        showValue: bool(r.show_value),
        enabled: bool(r.enabled),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }
    : null;

export const listUsers = (companyId) =>
  db().prepare('SELECT * FROM rai_users WHERE company_id = ? ORDER BY role, name COLLATE NOCASE').all(companyId).map(mapUser);

export const getUser = (id) => mapUser(db().prepare('SELECT * FROM rai_users WHERE id = ?').get(id));

export const userByNumber = (companyId, number) =>
  number ? mapUser(db().prepare('SELECT * FROM rai_users WHERE company_id = ? AND number = ?').get(companyId, number)) : null;

// u: { name, number, role, reports: [...], showValue, enabled }. id null = a new person.
export function saveUser(companyId, id, u, now = Date.now()) {
  const reports = REPORTS.filter((k) => u.reports.includes(k)).join(',');
  if (id) {
    db()
      .prepare('UPDATE rai_users SET name = ?, number = ?, role = ?, reports = ?, show_value = ?, enabled = ?, updated_at = ? WHERE id = ? AND company_id = ?')
      .run(u.name, u.number, u.role, reports, u.showValue ? 1 : 0, u.enabled ? 1 : 0, now, id, companyId);
    return getUser(id);
  }
  const { lastInsertRowid } = db()
    .prepare('INSERT INTO rai_users (company_id, name, number, role, reports, show_value, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(companyId, u.name, u.number, u.role, reports, u.showValue ? 1 : 0, u.enabled ? 1 : 0, now, now);
  return getUser(Number(lastInsertRowid));
}

export const deleteUser = (companyId, id) => db().prepare('DELETE FROM rai_users WHERE id = ? AND company_id = ?').run(id, companyId).changes > 0;

// ---------------------------------------------------------------- requests

const mapRequest = (r) =>
  r
    ? {
        id: r.id,
        code: r.code,
        companyId: r.company_id,
        accountId: r.account_id,
        chatId: r.chat_id,
        senderNumber: r.sender_number ?? null,
        userName: r.user_name ?? null,
        kind: r.kind,
        detail: json(r.detail, {}),
        text: r.text,
        status: r.status,
        result: r.result ?? null,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }
    : null;

export const getRequest = (id) => mapRequest(db().prepare('SELECT * FROM rai_requests WHERE id = ?').get(id));

export const requestByMessage = (accountId, waMessageId) =>
  waMessageId ? mapRequest(db().prepare('SELECT * FROM rai_requests WHERE account_id = ? AND wa_message_id = ?').get(accountId, waMessageId)) : null;

export function addRequest(r, now = Date.now()) {
  const { lastInsertRowid } = db()
    .prepare(
      `INSERT INTO rai_requests (company_id, account_id, chat_id, wa_message_id, sender_number, user_name, kind, detail, text, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
    )
    .run(
      r.companyId,
      r.accountId ?? null,
      r.chatId,
      r.waMessageId ?? null,
      r.senderNumber ?? null,
      r.userName ?? null,
      r.kind,
      JSON.stringify(r.detail ?? {}),
      String(r.text ?? '').slice(0, 2000),
      r.createdAt ?? now,
      now,
    );
  const id = Number(lastInsertRowid);
  db().prepare('UPDATE rai_requests SET code = ? WHERE id = ?').run(`RAI-${String(id).padStart(6, '0')}`, id);
  return getRequest(id);
}

export function updateRequest(id, patch, now = Date.now()) {
  const sets = [];
  const values = [];
  for (const k of ['status', 'result']) {
    if (!(k in patch)) continue;
    sets.push(`${k} = ?`);
    values.push(patch[k] ?? null);
  }
  if (sets.length) db().prepare(`UPDATE rai_requests SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(...values, now, id);
  return getRequest(id);
}

// Reports asked for by one person since `since` (the hourly limit).
export const countSince = (companyId, senderNumber, since) =>
  db()
    .prepare(`SELECT COUNT(*) n FROM rai_requests WHERE company_id = ? AND IFNULL(sender_number, '') = ? AND created_at >= ? AND status IN ('sent', 'queued')`)
    .get(companyId, senderNumber ?? '', since).n;

// For the screen: requests since `since` (today) by status.
export function requestStats(companyId, since) {
  const rows = db().prepare('SELECT status, COUNT(*) n FROM rai_requests WHERE company_id = ? AND created_at >= ? GROUP BY status').all(companyId, since);
  const by = Object.fromEntries(rows.map((r) => [r.status, r.n]));
  return { today: rows.reduce((s, r) => s + r.n, 0), sent: by.sent ?? 0, denied: by.denied ?? 0, failed: by.failed ?? 0 };
}

export function listRequests(companyId, { limit = 20, offset = 0, status = '' } = {}) {
  const where = ['company_id = ?'];
  const args = [companyId];
  if (status) {
    where.push('status = ?');
    args.push(status);
  }
  const total = db().prepare(`SELECT COUNT(*) n FROM rai_requests WHERE ${where.join(' AND ')}`).get(...args).n;
  const rows = db()
    .prepare(`SELECT * FROM rai_requests WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all(...args, limit, offset)
    .map(mapRequest);
  return { total, rows };
}
