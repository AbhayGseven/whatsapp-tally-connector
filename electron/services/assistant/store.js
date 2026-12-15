// AI Assistant - database access (tables as_*, migration 44). Nothing here reads or writes
// the tables of the other features.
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

// What a person may ask the assistant for (ticked per person on the screen).
//   reports    Profit & Loss, Balance Sheet, stock, sales bills, one bill's print
//   ledger     find a party, ledger statement, outstanding (who owes how much)
//   approvals  Voucher Approval status (APR codes, pending list) - read only
//   send       send a WhatsApp message / the last PDF to someone (after OK)
//   create     create a voucher in Tally (after OK)
//   edit       change a voucher the assistant created (after OK; also needs "edit" ON)
export const PERMISSIONS = Object.freeze(['reports', 'ledger', 'approvals', 'send', 'create', 'masters', 'edit']);
export const ROLE_DEFAULTS = Object.freeze({
  owner: Object.freeze([...PERMISSIONS]),
  staff: Object.freeze(['reports', 'ledger', 'approvals']),
});

// ---------------------------------------------------------------- company settings

export const DEFAULT_CLAUDE_MODEL = 'claude-opus-5-5';
export const DEFAULT_OPENAI_MODEL = 'gpt-6';
export const DEFAULT_SETTINGS = Object.freeze({
  enabled: false,
  provider: 'claude',
  claudeModel: DEFAULT_CLAUDE_MODEL,
  openaiModel: DEFAULT_OPENAI_MODEL,
  instructions: '',
  createAs: 'optional',
  allowEdit: false,
  dailyLimit: 200,
  ledgerMonths: 12,
  memoryHours: 24,
});

export function getSettings(companyId) {
  const r = db().prepare('SELECT * FROM as_settings WHERE company_id = ?').get(companyId);
  if (!r) return { ...DEFAULT_SETTINGS };
  return {
    enabled: bool(r.enabled),
    provider: r.provider === 'openai' ? 'openai' : 'claude',
    claudeModel: r.claude_model || DEFAULT_CLAUDE_MODEL,
    openaiModel: r.openai_model || DEFAULT_OPENAI_MODEL,
    instructions: r.instructions ?? '',
    createAs: r.create_as === 'regular' ? 'regular' : 'optional',
    allowEdit: bool(r.allow_edit),
    dailyLimit: Number.isInteger(r.daily_limit) ? r.daily_limit : DEFAULT_SETTINGS.dailyLimit,
    ledgerMonths: Number.isInteger(r.ledger_months) ? r.ledger_months : DEFAULT_SETTINGS.ledgerMonths,
    memoryHours: Number.isInteger(r.memory_hours) ? r.memory_hours : DEFAULT_SETTINGS.memoryHours,
  };
}

export function saveSettings(companyId, patch, now = Date.now()) {
  const s = { ...getSettings(companyId), ...patch };
  db()
    .prepare(
      `INSERT INTO as_settings (company_id, enabled, provider, claude_model, openai_model, instructions, create_as, allow_edit, daily_limit, ledger_months, memory_hours, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(company_id) DO UPDATE SET enabled = excluded.enabled, provider = excluded.provider, claude_model = excluded.claude_model,
         openai_model = excluded.openai_model, instructions = excluded.instructions, create_as = excluded.create_as, allow_edit = excluded.allow_edit,
         daily_limit = excluded.daily_limit, ledger_months = excluded.ledger_months, memory_hours = excluded.memory_hours, updated_at = excluded.updated_at`,
    )
    .run(companyId, s.enabled ? 1 : 0, s.provider, s.claudeModel, s.openaiModel, s.instructions, s.createAs, s.allowEdit ? 1 : 0, s.dailyLimit, s.ledgerMonths, s.memoryHours, now);
  return getSettings(companyId);
}

export const enabledCompanyIds = () =>
  db()
    .prepare('SELECT company_id FROM as_settings WHERE enabled = 1')
    .all()
    .map((r) => r.company_id);

// ---------------------------------------------------------------- people

const permissionsOf = (text) => String(text ?? '').split(',').filter((k) => PERMISSIONS.includes(k));
const mapPerson = (r) =>
  r
    ? {
        id: r.id,
        companyId: r.company_id,
        name: r.name,
        number: r.number,
        role: r.role,
        tools: permissionsOf(r.tools),
        enabled: bool(r.enabled),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }
    : null;

export const listPeople = (companyId) =>
  db().prepare('SELECT * FROM as_people WHERE company_id = ? ORDER BY name COLLATE NOCASE').all(companyId).map(mapPerson);
export const getPerson = (id) => mapPerson(db().prepare('SELECT * FROM as_people WHERE id = ?').get(id));
export const personByNumber = (companyId, number) =>
  number ? mapPerson(db().prepare('SELECT * FROM as_people WHERE company_id = ? AND number = ?').get(companyId, number)) : null;

export function savePerson(companyId, id, p, now = Date.now()) {
  const tools = PERMISSIONS.filter((k) => p.tools.includes(k)).join(',');
  if (id) {
    db()
      .prepare('UPDATE as_people SET name = ?, number = ?, role = ?, tools = ?, enabled = ?, updated_at = ? WHERE id = ? AND company_id = ?')
      .run(p.name, p.number, p.role, tools, p.enabled ? 1 : 0, now, id, companyId);
    return getPerson(id);
  }
  const { lastInsertRowid } = db()
    .prepare('INSERT INTO as_people (company_id, name, number, role, tools, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(companyId, p.name, p.number, p.role, tools, p.enabled ? 1 : 0, now, now);
  return getPerson(Number(lastInsertRowid));
}

export const deletePerson = (companyId, id) => db().prepare('DELETE FROM as_people WHERE id = ? AND company_id = ?').run(id, companyId).changes > 0;

// ---------------------------------------------------------------- chat messages

const mapMessage = (r) => ({ id: r.id, number: r.number, direction: r.direction, text: r.text, createdAt: r.created_at, ...(r.media_path ? { mediaPath: r.media_path } : {}) });

// -> false when this WhatsApp message was saved before (the same message twice).
// mediaPath: the saved photo of the message (a bill), if it came with one.
export function addMessage(companyId, number, direction, text, { waMessageId = null, now = Date.now(), mediaPath = null } = {}) {
  const { changes } = db()
    .prepare('INSERT OR IGNORE INTO as_messages (company_id, number, direction, text, wa_message_id, created_at, media_path) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(companyId, number, direction, String(text ?? ''), waMessageId, now, mediaPath);
  return changes > 0;
}

// The last `limit` messages of a person's chat since `since`, oldest first.
export function recentMessages(companyId, number, since, limit = 30) {
  return db()
    .prepare('SELECT * FROM as_messages WHERE company_id = ? AND number = ? AND created_at >= ? ORDER BY id DESC LIMIT ?')
    .all(companyId, number, since, limit)
    .reverse()
    .map(mapMessage);
}

export function listMessages(companyId, number, { limit = 50, offset = 0 } = {}) {
  const total = db().prepare('SELECT COUNT(*) AS n FROM as_messages WHERE company_id = ? AND number = ?').get(companyId, number).n;
  const rows = db()
    .prepare('SELECT * FROM as_messages WHERE company_id = ? AND number = ? ORDER BY id DESC LIMIT ? OFFSET ?')
    .all(companyId, number, limit, offset)
    .map(mapMessage);
  return { total, rows };
}

// "Reset": the chat is forgotten by the AI (the rows are deleted).
export const clearMessages = (companyId, number) => db().prepare('DELETE FROM as_messages WHERE company_id = ? AND number = ?').run(companyId, number).changes;

// ---------------------------------------------------------------- waiting for OK

const mapPending = (r) =>
  r ? { id: r.id, companyId: r.company_id, number: r.number, kind: r.kind, payload: json(r.payload, {}), summary: r.summary, createdAt: r.created_at, expiresAt: r.expires_at } : null;

export const getPending = (companyId, number) => mapPending(db().prepare('SELECT * FROM as_pending WHERE company_id = ? AND number = ?').get(companyId, number));

// One action per person waits for OK: a new one replaces the old one.
export function setPending(companyId, number, kind, payload, summary, expiresAt, now = Date.now()) {
  db().prepare('DELETE FROM as_pending WHERE company_id = ? AND number = ?').run(companyId, number);
  const { lastInsertRowid } = db()
    .prepare('INSERT INTO as_pending (company_id, number, kind, payload, summary, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(companyId, number, kind, JSON.stringify(payload), summary, now, expiresAt);
  return mapPending(db().prepare('SELECT * FROM as_pending WHERE id = ?').get(Number(lastInsertRowid)));
}

export const clearPending = (companyId, number) => db().prepare('DELETE FROM as_pending WHERE company_id = ? AND number = ?').run(companyId, number).changes > 0;

// ---------------------------------------------------------------- log

export function addLog(companyId, number, kind, title, detail = null, now = Date.now()) {
  db()
    .prepare('INSERT INTO as_log (company_id, number, kind, title, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(companyId, number ?? null, kind, String(title).slice(0, 300), detail === null || detail === undefined ? null : String(detail).slice(0, 4000), now);
}

export function listLog(companyId, { limit = 50, offset = 0, number = '' } = {}) {
  const where = number ? 'company_id = ? AND number = ?' : 'company_id = ?';
  const args = number ? [companyId, number] : [companyId];
  const total = db().prepare(`SELECT COUNT(*) AS n FROM as_log WHERE ${where}`).get(...args).n;
  const rows = db()
    .prepare(`SELECT * FROM as_log WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all(...args, limit, offset)
    .map((r) => ({ id: r.id, number: r.number, kind: r.kind, title: r.title, detail: r.detail, createdAt: r.created_at }));
  return { total, rows };
}

// ---------------------------------------------------------------- usage per day

export function addUsage(companyId, day, { messages = 0, aiCalls = 0, inputTokens = 0, outputTokens = 0 }) {
  db()
    .prepare(
      `INSERT INTO as_usage (company_id, day, messages, ai_calls, input_tokens, output_tokens) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(company_id, day) DO UPDATE SET messages = messages + excluded.messages, ai_calls = ai_calls + excluded.ai_calls,
         input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens`,
    )
    .run(companyId, day, messages, aiCalls, inputTokens, outputTokens);
}

const mapUsage = (r) => ({ messages: r?.messages ?? 0, aiCalls: r?.ai_calls ?? 0, inputTokens: r?.input_tokens ?? 0, outputTokens: r?.output_tokens ?? 0 });
export const usageOn = (companyId, day) => mapUsage(db().prepare('SELECT * FROM as_usage WHERE company_id = ? AND day = ?').get(companyId, day));
export const usageSince = (companyId, fromDay) =>
  mapUsage(
    db()
      .prepare('SELECT SUM(messages) AS messages, SUM(ai_calls) AS ai_calls, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens FROM as_usage WHERE company_id = ? AND day >= ?')
      .get(companyId, fromDay),
  );

// ---------------------------------------------------------------- vouchers made by the assistant

const mapVoucher = (r) =>
  r
    ? {
        id: r.id,
        companyId: r.company_id,
        number: r.number,
        code: r.code,
        guid: r.guid,
        masterId: r.master_id,
        voucherNo: r.voucher_no,
        voucherType: r.voucher_type,
        date: r.date,
        data: json(r.data, {}),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }
    : null;

export function addVoucher(v, now = Date.now()) {
  const { lastInsertRowid } = db()
    .prepare('INSERT INTO as_vouchers (company_id, number, code, guid, master_id, voucher_no, voucher_type, date, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(v.companyId, v.number, v.code, v.guid ?? null, v.masterId ?? null, v.voucherNo ?? null, v.voucherType, v.date, JSON.stringify(v.data), now, now);
  return getVoucher(Number(lastInsertRowid));
}

export function updateVoucher(id, patch, now = Date.now()) {
  const v = getVoucher(id);
  if (!v) return null;
  const n = { ...v, ...patch };
  db()
    .prepare('UPDATE as_vouchers SET guid = ?, master_id = ?, voucher_no = ?, voucher_type = ?, date = ?, data = ?, updated_at = ? WHERE id = ?')
    .run(n.guid ?? null, n.masterId ?? null, n.voucherNo ?? null, n.voucherType, n.date, JSON.stringify(n.data), now, id);
  return getVoucher(id);
}

export const getVoucher = (id) => mapVoucher(db().prepare('SELECT * FROM as_vouchers WHERE id = ?').get(id));
export const voucherByCode = (companyId, code) => mapVoucher(db().prepare('SELECT * FROM as_vouchers WHERE company_id = ? AND code = ?').get(companyId, code));
// Masters created by the assistant (only a record: Tally keeps the master itself).
const mapMaster = (r) => (r ? { id: r.id, companyId: r.company_id, number: r.number, type: r.type, name: r.name, group: r.group_name ?? '', createdAt: r.created_at } : null);
export function addMaster(m, now = Date.now()) {
  const { lastInsertRowid } = db()
    .prepare('INSERT INTO as_masters (company_id, number, type, name, group_name, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(m.companyId, m.number, m.type, m.name, m.group ?? null, JSON.stringify(m.data ?? {}), now);
  return mapMaster(db().prepare('SELECT * FROM as_masters WHERE id = ?').get(Number(lastInsertRowid)));
}
export const listMasters = (companyId, limit = 50) =>
  db().prepare('SELECT * FROM as_masters WHERE company_id = ? ORDER BY id DESC LIMIT ?').all(companyId, limit).map(mapMaster);

export const listVouchers = (companyId, limit = 50) =>
  db().prepare('SELECT * FROM as_vouchers WHERE company_id = ? ORDER BY id DESC LIMIT ?').all(companyId, limit).map(mapVoucher);
