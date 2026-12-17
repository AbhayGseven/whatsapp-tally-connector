// Master with AI - database access (tables mai_*, migration 34).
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

export function getSettings(companyId) {
  const row = db().prepare('SELECT * FROM mai_settings WHERE company_id = ?').get(companyId);
  return { enabled: row ? bool(row.enabled) : false };
}

export function saveSettings(companyId, patch, now = Date.now()) {
  const next = { ...getSettings(companyId), ...patch };
  db()
    .prepare(
      `INSERT INTO mai_settings (company_id, enabled, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (company_id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`,
    )
    .run(companyId, next.enabled ? 1 : 0, now);
  return getSettings(companyId);
}

export const enabledCompanyIds = () => db().prepare('SELECT company_id FROM mai_settings WHERE enabled = 1').all().map((r) => r.company_id);

// ---------------------------------------------------------------- senders

const EDIT = 'edit';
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
        // The master types it may create; "edit" in the same list = it may also edit masters.
        types: json(r.types, []).filter((t) => t !== EDIT),
        canEdit: json(r.types, []).includes(EDIT),
        prompt: r.prompt ?? null,
        history: r.history,
        confirm: bool(r.confirm),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }
    : null;

export const listSenders = (companyId) =>
  db().prepare('SELECT * FROM mai_senders WHERE company_id = ? ORDER BY name COLLATE NOCASE, id').all(companyId).map(mapSender);
export const getSender = (id) => mapSender(db().prepare('SELECT * FROM mai_senders WHERE id = ?').get(id));
export const findSender = (companyId, kind, target) =>
  mapSender(db().prepare('SELECT * FROM mai_senders WHERE company_id = ? AND kind = ? AND target = ?').get(companyId, kind, target));

export function saveSender(companyId, id, f, now = Date.now()) {
  const types = JSON.stringify([...(f.types ?? []).filter((t) => t !== EDIT), ...(f.canEdit ? [EDIT] : [])]);
  if (id) {
    db()
      .prepare(
        `UPDATE mai_senders SET kind = ?, target = ?, name = ?, account_id = ?, enabled = ?, types = ?, prompt = ?, history = ?,
           confirm = ?, updated_at = ? WHERE id = ? AND company_id = ?`,
      )
      .run(f.kind, f.target, f.name, f.accountId, f.enabled ? 1 : 0, types, f.prompt, f.history, f.confirm ? 1 : 0, now, id, companyId);
    return getSender(id);
  }
  const { lastInsertRowid } = db()
    .prepare(
      `INSERT INTO mai_senders (company_id, kind, target, name, account_id, enabled, types, prompt, history, confirm, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(companyId, f.kind, f.target, f.name, f.accountId, f.enabled ? 1 : 0, types, f.prompt, f.history, f.confirm ? 1 : 0, now, now);
  return getSender(Number(lastInsertRowid));
}

export const deleteSender = (id) => db().prepare('DELETE FROM mai_senders WHERE id = ?').run(id);

// ---------------------------------------------------------------- messages

const mapMessage = (r) =>
  r
    ? {
        id: r.id,
        companyId: r.company_id,
        senderId: r.sender_id,
        accountId: r.account_id,
        chatId: r.chat_id,
        member: r.member ?? '',
        waMessageId: r.wa_message_id,
        direction: r.direction,
        senderNumber: r.sender_number,
        senderName: r.sender_name,
        text: r.text,
        status: r.status,
        entryId: r.entry_id,
        createdAt: r.created_at,
      }
    : null;

// -> the saved message, or null when this WhatsApp message was saved before (delivered twice).
export function addMessage(m) {
  const result = db()
    .prepare(
      `INSERT OR IGNORE INTO mai_messages (company_id, sender_id, account_id, chat_id, member, wa_message_id, direction, sender_number, sender_name, text, status, entry_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      m.companyId,
      m.senderId,
      m.accountId ?? null,
      m.chatId,
      m.member ?? '',
      m.waMessageId ?? null,
      m.direction,
      m.senderNumber ?? null,
      m.senderName ?? null,
      String(m.text ?? ''),
      m.status ?? (m.direction === 'in' ? 'new' : 'used'),
      m.entryId ?? null,
      m.createdAt,
    );
  return result.changes ? mapMessage(db().prepare('SELECT * FROM mai_messages WHERE id = ?').get(Number(result.lastInsertRowid))) : null;
}

export const newMessages = (senderId, chatId, member = '') =>
  db()
    .prepare("SELECT * FROM mai_messages WHERE sender_id = ? AND chat_id = ? AND member = ? AND status = 'new' ORDER BY created_at, id")
    .all(senderId, chatId, member)
    .map(mapMessage);

export function historyBefore(senderId, chatId, beforeId, limit, member = '') {
  if (!(limit > 0)) return [];
  return db()
    .prepare('SELECT * FROM mai_messages WHERE sender_id = ? AND chat_id = ? AND member = ? AND id < ? ORDER BY id DESC LIMIT ?')
    .all(senderId, chatId, member, beforeId, limit)
    .map(mapMessage)
    .reverse();
}

export function markMessages(ids, status, entryId = null) {
  const stmt = db().prepare('UPDATE mai_messages SET status = ?, entry_id = COALESCE(?, entry_id) WHERE id = ?');
  for (const id of ids) stmt.run(status, entryId, id);
}

export const entryMessages = (entryId) =>
  db().prepare('SELECT * FROM mai_messages WHERE entry_id = ? ORDER BY created_at, id').all(entryId).map(mapMessage);

export const chatsWithNewMessages = () =>
  db().prepare("SELECT DISTINCT company_id, sender_id, chat_id, member FROM mai_messages WHERE status = 'new'").all();

export const memberName = (senderId, chatId, member) =>
  db()
    .prepare("SELECT sender_name FROM mai_messages WHERE sender_id = ? AND chat_id = ? AND member = ? AND direction = 'in' AND sender_name IS NOT NULL ORDER BY id DESC LIMIT 1")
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
        member: r.member ?? '',
        masterType: r.master_type ?? null,
        name: r.name ?? null,
        status: r.status,
        data: json(r.data, null),
        question: r.question ?? null,
        error: r.error ?? null,
        postStartedAt: r.post_started_at ?? null,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }
    : null;

export function addEntry(e, now = Date.now()) {
  const { lastInsertRowid } = db()
    .prepare(
      `INSERT INTO mai_entries (company_id, sender_id, account_id, chat_id, member, status, data, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'collecting', NULL, ?, ?)`,
    )
    .run(e.companyId, e.senderId, e.accountId ?? null, e.chatId, e.member ?? '', now, now);
  const id = Number(lastInsertRowid);
  db().prepare('UPDATE mai_entries SET code = ? WHERE id = ?').run(`MAI-${String(id).padStart(6, '0')}`, id);
  return getEntry(id);
}

const ENTRY_COLUMNS = {
  status: 'status',
  data: 'data',
  question: 'question',
  error: 'error',
  masterType: 'master_type',
  name: 'name',
  postStartedAt: 'post_started_at',
};

export function updateEntry(id, patch, now = Date.now()) {
  const sets = [];
  const values = [];
  for (const [key, column] of Object.entries(ENTRY_COLUMNS)) {
    if (!(key in patch)) continue;
    sets.push(`${column} = ?`);
    values.push(key === 'data' ? JSON.stringify(patch.data ?? null) : patch[key] ?? null);
  }
  if (sets.length) db().prepare(`UPDATE mai_entries SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(...values, now, id);
  return getEntry(id);
}

export const getEntry = (id) => mapEntry(db().prepare('SELECT * FROM mai_entries WHERE id = ?').get(id));

export const openEntry = (senderId, chatId, member = '') =>
  mapEntry(
    db()
      .prepare("SELECT * FROM mai_entries WHERE sender_id = ? AND chat_id = ? AND member = ? AND status IN ('collecting', 'confirming') ORDER BY id DESC LIMIT 1")
      .get(senderId, chatId, member),
  );

// All masters of this chat (member) still waiting for details or for OK, oldest first.
export const openEntries = (senderId, chatId, member = '') =>
  db()
    .prepare("SELECT * FROM mai_entries WHERE sender_id = ? AND chat_id = ? AND member = ? AND status IN ('collecting', 'confirming') ORDER BY id")
    .all(senderId, chatId, member)
    .map(mapEntry);

// Other masters of this company that are about to be created (waiting for OK or being created).
export const pendingEntries = (companyId, exceptId) =>
  db()
    .prepare("SELECT * FROM mai_entries WHERE company_id = ? AND id <> ? AND status IN ('confirming', 'queued')")
    .all(companyId, exceptId ?? 0)
    .map(mapEntry);

// Masters still waiting for details, not changed since `before`, with no message from the
// sender (member) in that chat since then.
export const idleEntries = (before) =>
  db()
    .prepare(
      `SELECT e.* FROM mai_entries e
        WHERE e.status = 'collecting' AND e.updated_at < ?
          AND NOT EXISTS (SELECT 1 FROM mai_messages m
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
  const total = db().prepare(`SELECT COUNT(*) n FROM mai_entries WHERE ${where.join(' AND ')}`).get(...args).n;
  const rows = db()
    .prepare(`SELECT * FROM mai_entries WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all(...args, limit, offset)
    .map(mapEntry);
  return { total, rows };
}

// ---------------------------------------------------------------- log

export function addLog(entryId, action, detail = null, at = Date.now()) {
  db().prepare('INSERT INTO mai_log (entry_id, at, action, detail) VALUES (?, ?, ?, ?)').run(entryId, at, action, detail == null ? null : String(detail).slice(0, 4000));
}

// Every master step of a company, newest first, with the master's code, type and name.
export const listCompanyLog = (companyId, { limit = 300 } = {}) =>
  db()
    .prepare(
      `SELECT l.id, l.at, l.action, l.detail, e.code, e.master_type, e.name
         FROM mai_log l JOIN mai_entries e ON e.id = l.entry_id
        WHERE e.company_id = ? ORDER BY l.id DESC LIMIT ?`,
    )
    .all(companyId, limit)
    .map((r) => ({ id: r.id, at: r.at, action: r.action, detail: r.detail, code: r.code, masterType: r.master_type, name: r.name }));

export const listLog = (entryId) =>
  db()
    .prepare('SELECT * FROM mai_log WHERE entry_id = ? ORDER BY id')
    .all(entryId)
    .map((r) => ({ id: r.id, at: r.at, action: r.action, detail: r.detail }));
