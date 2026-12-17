// Voucher with AI - database access (tables vai_*, migration 26).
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

// Only "enabled" is set on the screen. (createAs / defaultPrompt moved to the senders in
// migration 27; salesLedger / purchaseLedger: the AI chooses from Tally's list.)
export const DEFAULT_COMPANY_SETTINGS = Object.freeze({
  enabled: false,
  defaultPrompt: null,
  createAs: 'optional',
  salesLedger: null,
  purchaseLedger: null,
});

export function getSettings(companyId) {
  const row = db().prepare('SELECT * FROM vai_settings WHERE company_id = ?').get(companyId);
  if (!row) return { ...DEFAULT_COMPANY_SETTINGS };
  return {
    enabled: bool(row.enabled),
    defaultPrompt: row.default_prompt ?? null,
    createAs: row.create_as === 'regular' ? 'regular' : 'optional',
    salesLedger: row.sales_ledger ?? null,
    purchaseLedger: row.purchase_ledger ?? null,
  };
}

export function saveSettings(companyId, patch, now = Date.now()) {
  const next = { ...getSettings(companyId), ...patch };
  db()
    .prepare(
      `INSERT INTO vai_settings (company_id, enabled, default_prompt, create_as, sales_ledger, purchase_ledger, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (company_id) DO UPDATE SET enabled = excluded.enabled, default_prompt = excluded.default_prompt,
         create_as = excluded.create_as, sales_ledger = excluded.sales_ledger, purchase_ledger = excluded.purchase_ledger,
         updated_at = excluded.updated_at`,
    )
    .run(companyId, next.enabled ? 1 : 0, next.defaultPrompt, next.createAs, next.salesLedger, next.purchaseLedger, now);
  return getSettings(companyId);
}

export const enabledCompanyIds = () => db().prepare('SELECT company_id FROM vai_settings WHERE enabled = 1').all().map((r) => r.company_id);

// ---------------------------------------------------------------- senders

const mapSender = (r) =>
  r
    ? {
        id: r.id,
        companyId: r.company_id,
        kind: r.kind,
        target: r.target,
        name: r.name ?? '',
        accountId: r.account_id ?? null,
        enabled: bool(r.enabled),
        voucherType: r.voucher_type,
        voucherBase: r.voucher_base,
        prompt: r.prompt ?? null,
        history: r.history,
        confirm: bool(r.confirm),
        createAs: r.create_as === 'regular' ? 'regular' : 'optional',
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }
    : null;

export const listSenders = (companyId) =>
  db().prepare('SELECT * FROM vai_senders WHERE company_id = ? ORDER BY name COLLATE NOCASE, id').all(companyId).map(mapSender);
export const getSender = (id) => mapSender(db().prepare('SELECT * FROM vai_senders WHERE id = ?').get(id));
export const findSender = (companyId, kind, target) =>
  mapSender(db().prepare('SELECT * FROM vai_senders WHERE company_id = ? AND kind = ? AND target = ?').get(companyId, kind, target));

export function saveSender(companyId, id, f, now = Date.now()) {
  if (id) {
    db()
      .prepare(
        `UPDATE vai_senders SET kind = ?, target = ?, name = ?, account_id = ?, enabled = ?, voucher_type = ?, voucher_base = ?,
           prompt = ?, history = ?, confirm = ?, create_as = ?, updated_at = ? WHERE id = ? AND company_id = ?`,
      )
      .run(f.kind, f.target, f.name, f.accountId, f.enabled ? 1 : 0, f.voucherType, f.voucherBase, f.prompt, f.history, f.confirm ? 1 : 0, f.createAs, now, id, companyId);
    return getSender(id);
  }
  const { lastInsertRowid } = db()
    .prepare(
      `INSERT INTO vai_senders (company_id, kind, target, name, account_id, enabled, voucher_type, voucher_base, prompt, history, confirm, create_as, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(companyId, f.kind, f.target, f.name, f.accountId, f.enabled ? 1 : 0, f.voucherType, f.voucherBase, f.prompt, f.history, f.confirm ? 1 : 0, f.createAs, now, now);
  return getSender(Number(lastInsertRowid));
}

export const deleteSender = (id) => db().prepare('DELETE FROM vai_senders WHERE id = ?').run(id);

// ---------------------------------------------------------------- messages

const mapMessage = (r) =>
  r
    ? {
        id: r.id,
        companyId: r.company_id,
        senderId: r.sender_id,
        accountId: r.account_id,
        chatId: r.chat_id,
        waMessageId: r.wa_message_id,
        direction: r.direction,
        senderNumber: r.sender_number,
        senderName: r.sender_name,
        text: r.text,
        mediaPath: r.media_path ?? null,
        member: r.member ?? '',
        status: r.status,
        entryId: r.entry_id,
        createdAt: r.created_at,
      }
    : null;

// -> the saved message, or null when this WhatsApp message was saved before (delivered twice).
export function addMessage(m) {
  const result = db()
    .prepare(
      `INSERT OR IGNORE INTO vai_messages (company_id, sender_id, account_id, chat_id, wa_message_id, direction, sender_number, sender_name, text, media_path, status, entry_id, created_at, member)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      m.companyId,
      m.senderId,
      m.accountId ?? null,
      m.chatId,
      m.waMessageId ?? null,
      m.direction,
      m.senderNumber ?? null,
      m.senderName ?? null,
      String(m.text ?? ''),
      m.mediaPath ?? null,
      m.status ?? (m.direction === 'in' ? 'new' : 'used'),
      m.entryId ?? null,
      m.createdAt,
      m.member ?? '',
    );
  return result.changes ? mapMessage(db().prepare('SELECT * FROM vai_messages WHERE id = ?').get(Number(result.lastInsertRowid))) : null;
}

// member: in a group, whose messages ('' = a private chat).
export const newMessages = (senderId, chatId, member = '') =>
  db()
    .prepare("SELECT * FROM vai_messages WHERE sender_id = ? AND chat_id = ? AND member = ? AND status = 'new' ORDER BY created_at, id")
    .all(senderId, chatId, member)
    .map(mapMessage);

// The last `limit` messages before message id `beforeId` (both directions), oldest first.
export function historyBefore(senderId, chatId, beforeId, limit, member = '') {
  if (!(limit > 0)) return [];
  return db()
    .prepare('SELECT * FROM vai_messages WHERE sender_id = ? AND chat_id = ? AND member = ? AND id < ? ORDER BY id DESC LIMIT ?')
    .all(senderId, chatId, member, beforeId, limit)
    .map(mapMessage)
    .reverse();
}

export function markMessages(ids, status, entryId = null) {
  const stmt = db().prepare('UPDATE vai_messages SET status = ?, entry_id = COALESCE(?, entry_id) WHERE id = ?');
  for (const id of ids) stmt.run(status, entryId, id);
}

export const entryMessages = (entryId) =>
  db().prepare('SELECT * FROM vai_messages WHERE entry_id = ? ORDER BY created_at, id').all(entryId).map(mapMessage);

export const chatsWithNewMessages = () =>
  db().prepare("SELECT DISTINCT company_id, sender_id, chat_id, member FROM vai_messages WHERE status = 'new'").all();

// The name a group member last wrote with (for the answers in the group).
export const memberName = (senderId, chatId, member) =>
  db()
    .prepare("SELECT sender_name FROM vai_messages WHERE sender_id = ? AND chat_id = ? AND member = ? AND direction = 'in' AND sender_name IS NOT NULL ORDER BY id DESC LIMIT 1")
    .get(senderId, chatId, member)?.sender_name ?? null;

// ---------------------------------------------------------------- entries

const mapEntry = (r) =>
  r
    ? {
        id: r.id,
        code: r.code,
        companyId: r.company_id,
        senderId: r.sender_id,
        accountId: r.account_id,
        chatId: r.chat_id,
        voucherType: r.voucher_type,
        voucherBase: r.voucher_base,
        status: r.status,
        data: json(r.data, null),
        question: r.question ?? null,
        error: r.error ?? null,
        total: r.total ?? null,
        member: r.member ?? '',
        tallyMasterId: r.tally_master_id ?? null,
        voucherNumber: r.voucher_number ?? null,
        postStartedAt: r.post_started_at ?? null,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }
    : null;

export const OPEN_STATUSES = Object.freeze(['collecting', 'confirming']);

export function addEntry(e, now = Date.now()) {
  const { lastInsertRowid } = db()
    .prepare(
      `INSERT INTO vai_entries (company_id, sender_id, account_id, chat_id, voucher_type, voucher_base, status, data, created_at, updated_at, member)
       VALUES (?, ?, ?, ?, ?, ?, 'collecting', ?, ?, ?, ?)`,
    )
    .run(e.companyId, e.senderId, e.accountId ?? null, e.chatId, e.voucherType, e.voucherBase, JSON.stringify(e.data ?? null), now, now, e.member ?? '');
  const id = Number(lastInsertRowid);
  db().prepare('UPDATE vai_entries SET code = ? WHERE id = ?').run(`VAI-${String(id).padStart(6, '0')}`, id);
  return getEntry(id);
}

const ENTRY_COLUMNS = {
  status: 'status',
  data: 'data',
  question: 'question',
  error: 'error',
  total: 'total',
  tallyMasterId: 'tally_master_id',
  voucherNumber: 'voucher_number',
  postStartedAt: 'post_started_at',
  voucherType: 'voucher_type',
  voucherBase: 'voucher_base',
};

export function updateEntry(id, patch, now = Date.now()) {
  const sets = [];
  const values = [];
  for (const [key, column] of Object.entries(ENTRY_COLUMNS)) {
    if (!(key in patch)) continue;
    sets.push(`${column} = ?`);
    values.push(key === 'data' ? JSON.stringify(patch.data ?? null) : patch[key] ?? null);
  }
  if (sets.length) db().prepare(`UPDATE vai_entries SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(...values, now, id);
  return getEntry(id);
}

// Created vouchers of a company, newest first (for the last rate of an item).
export const createdEntries = (companyId, limit = 300) =>
  db()
    .prepare("SELECT * FROM vai_entries WHERE company_id = ? AND status = 'created' ORDER BY id DESC LIMIT ?")
    .all(companyId, limit)
    .map(mapEntry);

export const getEntry = (id) => mapEntry(db().prepare('SELECT * FROM vai_entries WHERE id = ?').get(id));

export const openEntry = (senderId, chatId, member = '') =>
  mapEntry(
    db()
      .prepare("SELECT * FROM vai_entries WHERE sender_id = ? AND chat_id = ? AND member = ? AND status IN ('collecting', 'confirming') ORDER BY id DESC LIMIT 1")
      .get(senderId, chatId, member),
  );

// Vouchers still waiting for details, not changed since `before`, with no message from the
// sender in that chat since then.
export const idleEntries = (before) =>
  db()
    .prepare(
      `SELECT e.* FROM vai_entries e
        WHERE e.status = 'collecting' AND e.updated_at < ?
          AND NOT EXISTS (SELECT 1 FROM vai_messages m
                           WHERE m.sender_id = e.sender_id AND m.chat_id = e.chat_id AND m.member = e.member
                             AND m.direction = 'in' AND m.created_at >= ?)
        ORDER BY e.id`,
    )
    .all(before, before)
    .map(mapEntry);

export function listEntries(companyId, { limit = 50, offset = 0, status = '' } = {}) {
  const where = ['company_id = ?'];
  const args = [companyId];
  if (status) {
    where.push('status = ?');
    args.push(status);
  }
  const total = db().prepare(`SELECT COUNT(*) n FROM vai_entries WHERE ${where.join(' AND ')}`).get(...args).n;
  const rows = db()
    .prepare(`SELECT * FROM vai_entries WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all(...args, limit, offset)
    .map(mapEntry);
  return { total, rows };
}

// ---------------------------------------------------------------- log

export function addLog(entryId, action, detail = null, at = Date.now()) {
  db().prepare('INSERT INTO vai_log (entry_id, at, action, detail) VALUES (?, ?, ?, ?)').run(entryId, at, action, detail == null ? null : String(detail).slice(0, 4000));
}

export const listLog = (entryId) =>
  db()
    .prepare('SELECT * FROM vai_log WHERE entry_id = ? ORDER BY id')
    .all(entryId)
    .map((r) => ({ id: r.id, at: r.at, action: r.action, detail: r.detail }));

// All vouchers' steps of a company, newest first (for the activity log).
export const listCompanyLog = (companyId, { limit = 300 } = {}) =>
  db()
    .prepare(
      `SELECT l.id, l.at, l.action, l.detail, e.code, e.voucher_type, e.voucher_number
         FROM vai_log l JOIN vai_entries e ON e.id = l.entry_id
        WHERE e.company_id = ? ORDER BY l.id DESC LIMIT ?`,
    )
    .all(companyId, limit)
    .map((r) => ({ id: r.id, at: r.at, action: r.action, detail: r.detail, code: r.code, voucherType: r.voucher_type, voucherNumber: r.voucher_number }));
