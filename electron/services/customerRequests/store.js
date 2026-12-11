// Customer Requests - database access (tables cr_*, migration 35).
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

// ---------------------------------------------------------------- company settings

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: false,
  groupsEnabled: false,
  allowLedger: true,
  allowInvoice: true,
  allowOrder: true,
  lastSyncAt: null,
  lastSyncError: null,
  syncHours: 6,
  useAi: true,
  ledgerMonths: 12,
  invoiceMonths: 12,
});

const SETTING_COLUMNS = {
  syncHours: 'sync_hours',
  useAi: 'use_ai',
  ledgerMonths: 'ledger_months',
  invoiceMonths: 'invoice_months',
  enabled: 'enabled',
  groupsEnabled: 'groups_enabled',
  allowLedger: 'allow_ledger',
  allowInvoice: 'allow_invoice',
  allowOrder: 'allow_order',
  lastSyncAt: 'last_sync_at',
  lastSyncError: 'last_sync_error',
};
const BOOL_SETTINGS = new Set(['enabled', 'groupsEnabled', 'allowLedger', 'allowInvoice', 'allowOrder', 'useAi']);

export function getSettings(companyId) {
  const r = db().prepare('SELECT * FROM cr_settings WHERE company_id = ?').get(companyId);
  if (!r) return { ...DEFAULT_SETTINGS };
  return {
    enabled: bool(r.enabled),
    groupsEnabled: bool(r.groups_enabled),
    allowLedger: bool(r.allow_ledger),
    allowInvoice: bool(r.allow_invoice),
    allowOrder: bool(r.allow_order),
    lastSyncAt: r.last_sync_at ?? null,
    lastSyncError: r.last_sync_error ?? null,
    syncHours: Number.isInteger(r.sync_hours) ? r.sync_hours : DEFAULT_SETTINGS.syncHours,
    useAi: r.use_ai === undefined ? DEFAULT_SETTINGS.useAi : bool(r.use_ai),
    ledgerMonths: Number.isInteger(r.ledger_months) ? r.ledger_months : DEFAULT_SETTINGS.ledgerMonths,
    invoiceMonths: Number.isInteger(r.invoice_months) ? r.invoice_months : DEFAULT_SETTINGS.invoiceMonths,
  };
}

// ---------------------------------------------------------------- menu sent to a chat

// When the menu ('menu') / "only these options" ('invalid') was last sent to the chat.
export const lastPrompt = (companyId, chatId, kind) => db().prepare('SELECT sent_at FROM cr_prompts WHERE company_id = ? AND chat_id = ? AND kind = ?').get(companyId, chatId, kind)?.sent_at ?? null;
export const savePrompt = (companyId, chatId, kind, at) =>
  db()
    .prepare('INSERT INTO cr_prompts (company_id, chat_id, kind, sent_at) VALUES (?, ?, ?, ?) ON CONFLICT(company_id, chat_id, kind) DO UPDATE SET sent_at = excluded.sent_at')
    .run(companyId, chatId, kind, at);

export function saveSettings(companyId, patch, now = Date.now()) {
  const next = { ...getSettings(companyId) };
  for (const key of Object.keys(SETTING_COLUMNS)) if (key in patch) next[key] = patch[key];
  const cols = Object.values(SETTING_COLUMNS);
  const values = Object.keys(SETTING_COLUMNS).map((k) => (BOOL_SETTINGS.has(k) ? (next[k] ? 1 : 0) : next[k] ?? null));
  db()
    .prepare(
      `INSERT INTO cr_settings (company_id, ${cols.join(', ')}, updated_at) VALUES (?, ${cols.map(() => '?').join(', ')}, ?)
       ON CONFLICT(company_id) DO UPDATE SET ${cols.map((c) => `${c} = excluded.${c}`).join(', ')}, updated_at = excluded.updated_at`,
    )
    .run(companyId, ...values, now);
  return getSettings(companyId);
}

export const enabledCompanyIds = () =>
  db()
    .prepare('SELECT company_id FROM cr_settings WHERE enabled = 1')
    .all()
    .map((r) => r.company_id);

// ---------------------------------------------------------------- contacts (synced from Tally)

// rows: [{ ledger, kind: 'number' | 'group', target }] - replaces the company's list.
// parties: every party ledger's name (to choose from when a group is linked on the screen).
export function replaceContacts(companyId, rows, now = Date.now(), parties = null) {
  const d = db();
  d.exec('BEGIN IMMEDIATE');
  try {
    d.prepare('DELETE FROM cr_contacts WHERE company_id = ?').run(companyId);
    const insert = d.prepare('INSERT INTO cr_contacts (company_id, ledger, kind, target, synced_at) VALUES (?, ?, ?, ?, ?)');
    for (const r of rows) insert.run(companyId, r.ledger, r.kind, r.target, now);
    if (parties) {
      d.prepare('DELETE FROM cr_parties WHERE company_id = ?').run(companyId);
      const party = d.prepare('INSERT OR IGNORE INTO cr_parties (company_id, ledger) VALUES (?, ?)');
      for (const name of parties) party.run(companyId, name);
    }
    d.exec('COMMIT');
  } catch (error) {
    d.exec('ROLLBACK');
    throw error;
  }
}

export const listContacts = (companyId) =>
  db()
    .prepare('SELECT ledger, kind, target FROM cr_contacts WHERE company_id = ? ORDER BY ledger COLLATE NOCASE, kind, target')
    .all(companyId)
    .map((r) => ({ ledger: r.ledger, kind: r.kind, target: r.target }));

// The ledgers a number / group belongs to (more than one = not answered): written in the
// ledger in Tally, or (a group) linked on the app's screen.
export const ledgersFor = (companyId, kind, target) =>
  db()
    .prepare(
      `SELECT ledger FROM cr_contacts WHERE company_id = ? AND kind = ? AND target = ?
       UNION SELECT ledger FROM cr_group_links WHERE company_id = ? AND ? = 'group' AND group_id = ?
       ORDER BY ledger`,
    )
    .all(companyId, kind, target, companyId, kind, target)
    .map((r) => r.ledger);

export const listParties = (companyId) =>
  db()
    .prepare('SELECT ledger FROM cr_parties WHERE company_id = ? ORDER BY ledger COLLATE NOCASE')
    .all(companyId)
    .map((r) => r.ledger);

export const isParty = (companyId, ledger) => Boolean(db().prepare('SELECT 1 FROM cr_parties WHERE company_id = ? AND ledger = ?').get(companyId, ledger));

// ---------------------------------------------------------------- groups linked on the screen

export const groupLinks = (companyId) =>
  db()
    .prepare('SELECT group_id, group_name, ledger, members, created_at FROM cr_group_links WHERE company_id = ? ORDER BY ledger COLLATE NOCASE, group_name')
    .all(companyId)
    .map((r) => ({ groupId: r.group_id, groupName: r.group_name ?? null, ledger: r.ledger, members: r.members === 'all' ? 'all' : 'ledger', createdAt: r.created_at }));

// One ledger per group (linking again moves the group to the new ledger).
// members: 'ledger' = only numbers written in the ledger may ask; 'all' = any group member.
export function linkGroup(companyId, groupId, groupName, ledger, now = Date.now(), members = 'ledger') {
  db()
    .prepare(
      `INSERT INTO cr_group_links (company_id, group_id, group_name, ledger, members, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(company_id, group_id) DO UPDATE SET group_name = excluded.group_name, ledger = excluded.ledger, members = excluded.members, created_at = excluded.created_at`,
    )
    .run(companyId, groupId, groupName ?? null, ledger, members === 'all' ? 'all' : 'ledger', now);
}

export const setGroupMembers = (companyId, groupId, members) =>
  db().prepare('UPDATE cr_group_links SET members = ? WHERE company_id = ? AND group_id = ?').run(members === 'all' ? 'all' : 'ledger', companyId, groupId).changes > 0;

// Who in this group may ask: 'all' only when set so on the screen (a group written in Tally:
// only the ledger's numbers).
export const groupMembers = (companyId, groupId) =>
  db().prepare('SELECT members FROM cr_group_links WHERE company_id = ? AND group_id = ?').get(companyId, groupId)?.members === 'all' ? 'all' : 'ledger';

export const unlinkGroup = (companyId, groupId) => db().prepare('DELETE FROM cr_group_links WHERE company_id = ? AND group_id = ?').run(companyId, groupId).changes > 0;

// ---------------------------------------------------------------- requests

const mapRequest = (r) =>
  r
    ? {
        id: r.id,
        code: r.code,
        companyId: r.company_id,
        accountId: r.account_id,
        chatId: r.chat_id,
        isGroup: bool(r.is_group),
        senderNumber: r.sender_number ?? null,
        senderName: r.sender_name ?? null,
        ledger: r.ledger ?? null,
        kind: r.kind,
        detail: json(r.detail, {}),
        text: r.text,
        status: r.status,
        result: r.result ?? null,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }
    : null;

export const getRequest = (id) => mapRequest(db().prepare('SELECT * FROM cr_requests WHERE id = ?').get(id));

export const requestByMessage = (accountId, waMessageId) =>
  waMessageId ? mapRequest(db().prepare('SELECT * FROM cr_requests WHERE account_id = ? AND wa_message_id = ?').get(accountId, waMessageId)) : null;

export function addRequest(r, now = Date.now()) {
  const { lastInsertRowid } = db()
    .prepare(
      `INSERT INTO cr_requests (company_id, account_id, chat_id, is_group, wa_message_id, sender_number, sender_name, ledger, kind, detail, text, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
    )
    .run(
      r.companyId,
      r.accountId ?? null,
      r.chatId,
      r.isGroup ? 1 : 0,
      r.waMessageId ?? null,
      r.senderNumber ?? null,
      r.senderName ?? null,
      r.ledger ?? null,
      r.kind,
      JSON.stringify(r.detail ?? {}),
      String(r.text ?? '').slice(0, 2000),
      r.createdAt ?? now,
      now,
    );
  const id = Number(lastInsertRowid);
  db().prepare('UPDATE cr_requests SET code = ? WHERE id = ?').run(`CR-${String(id).padStart(6, '0')}`, id);
  return getRequest(id);
}

export function updateRequest(id, patch, now = Date.now()) {
  const cols = { status: 'status', result: 'result', ledger: 'ledger' };
  const sets = [];
  const values = [];
  for (const [k, c] of Object.entries(cols)) {
    if (!(k in patch)) continue;
    sets.push(`${c} = ?`);
    values.push(patch[k] ?? null);
  }
  if (sets.length) db().prepare(`UPDATE cr_requests SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(...values, now, id);
  return getRequest(id);
}

// Requests answered in one chat (by one member in a group) since `since`.
export const countSince = (companyId, chatId, senderNumber, since) =>
  db()
    .prepare(
      `SELECT COUNT(*) n FROM cr_requests WHERE company_id = ? AND chat_id = ? AND IFNULL(sender_number, '') = ? AND created_at >= ? AND status IN ('sent', 'queued')`,
    )
    .get(companyId, chatId, senderNumber ?? '', since).n;

export function listRequests(companyId, { limit = 20, offset = 0, status = '' } = {}) {
  const where = ['company_id = ?'];
  const args = [companyId];
  if (status) {
    where.push('status = ?');
    args.push(status);
  }
  const total = db().prepare(`SELECT COUNT(*) n FROM cr_requests WHERE ${where.join(' AND ')}`).get(...args).n;
  const rows = db()
    .prepare(`SELECT * FROM cr_requests WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all(...args, limit, offset)
    .map(mapRequest);
  return { total, rows };
}
