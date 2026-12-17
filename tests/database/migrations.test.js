// Database migrations across the whatsapp-api / master merge: a new database, a
// database of master (AI Assistant, v48) and one of the whatsapp-api branch from before
// the merge (WhatsApp API tables as v44, no AI Assistant tables) all end up complete.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { closeDatabase, getDb, openDatabase } from '../../electron/services/database.js';

const dirs = [];
afterEach(() => {
  closeDatabase();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function tempDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wtc-mig-'));
  dirs.push(d);
  return d;
}
const tables = () => new Set(getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
const version = () => getDb().prepare('PRAGMA user_version').get().user_version;

// The database file openDatabase(dir) uses.
function dbFileIn(dir) {
  openDatabase(dir);
  closeDatabase();
  return fs.readdirSync(dir).map((f) => path.join(dir, f)).find((f) => f.endsWith('.db'));
}

test('a new database gets everything', () => {
  openDatabase(tempDir());
  assert.equal(version(), 53);
  const t = tables();
  for (const name of ['as_settings', 'as_pending', 'as_masters', 'api_keys', 'api_jobs', 'api_webhooks', 'api_deliveries', 'rai_settings']) assert.ok(t.has(name), name);
});

test('a database of the whatsapp-api branch (API tables as v44) gets the AI Assistant and keeps its API keys', () => {
  const dir = tempDir();
  const file = dbFileIn(dir);
  // make it look like the branch before the merge: v44 = API tables, no as_* tables
  const raw = new DatabaseSync(file);
  for (const t of ['as_settings', 'as_people', 'as_messages', 'as_pending', 'as_log', 'as_usage', 'as_vouchers', 'as_masters']) raw.exec(`DROP TABLE IF EXISTS ${t}`);
  raw.exec("ALTER TABLE rai_settings DROP COLUMN ledger_months");
  raw.exec("INSERT INTO api_keys (id, label, key_hash, prefix, created_at) VALUES ('k1', 'ERP', 'h', 'wtc_', 1)");
  raw.exec('ALTER TABLE va_settings DROP COLUMN date_from; ALTER TABLE va_settings DROP COLUMN date_to'); // v50
  raw.exec('ALTER TABLE va_type_sync DROP COLUMN date_from; ALTER TABLE va_type_sync DROP COLUMN date_to'); // v51
  raw.exec('PRAGMA user_version = 44');
  raw.close();

  openDatabase(dir);
  assert.equal(version(), 53);
  const t = tables();
  assert.ok(t.has('as_settings') && t.has('as_pending') && t.has('as_masters'), 'AI Assistant tables made');
  assert.ok(getDb().prepare("SELECT 1 FROM pragma_table_info('as_messages') WHERE name = 'media_path'").get());
  assert.equal(getDb().prepare('SELECT label FROM api_keys').get().label, 'ERP', 'API key kept');
});

test('a database of master (v48, AI Assistant) gets the WhatsApp API tables', () => {
  const dir = tempDir();
  const file = dbFileIn(dir);
  const raw = new DatabaseSync(file);
  for (const t of ['api_keys', 'api_jobs', 'api_webhooks', 'api_deliveries']) raw.exec(`DROP TABLE ${t}`);
  raw.exec("INSERT INTO as_people (company_id, name, number, role, tools, created_at, updated_at) VALUES ('c1', 'Owner', '91', 'owner', '[]', 1, 1)");
  raw.exec('ALTER TABLE va_settings DROP COLUMN date_from; ALTER TABLE va_settings DROP COLUMN date_to'); // v50
  raw.exec('ALTER TABLE va_type_sync DROP COLUMN date_from; ALTER TABLE va_type_sync DROP COLUMN date_to'); // v51
  raw.exec('PRAGMA user_version = 48');
  raw.close();

  openDatabase(dir);
  assert.equal(version(), 53);
  assert.ok(tables().has('api_keys'));
  assert.equal(getDb().prepare('SELECT name FROM as_people').get().name, 'Owner', 'assistant data kept');
});

test('migration 52 (queue order): jobs already waiting get their priority, number and fair turn; safe to run twice', () => {
  const dir = tempDir();
  const file = dbFileIn(dir);
  // a v51 database: action_queue without the new columns, with waiting jobs
  const raw = new DatabaseSync(file);
  for (const i of ['action_queue_order', 'action_queue_resource', 'action_queue_started', 'action_queue_fair', 'action_queue_served']) raw.exec(`DROP INDEX ${i}`);
  for (const c of ['priority', 'fair_key', 'fair_rank', 'resource', 'started_at', 'aged']) raw.exec(`ALTER TABLE action_queue DROP COLUMN ${c}`);
  const add = raw.prepare(
    "INSERT INTO action_queue (kind, lane, feature, title, payload, status, created_at, updated_at) VALUES (?, ?, ?, 't', ?, 'pending', 1, 1)",
  );
  add.run('as.reply', 'whatsapp', 'assistant', JSON.stringify({ accountId: 'acc1' }));
  add.run('or.send', 'whatsapp', 'outstanding', JSON.stringify({ companyId: 'c1' }));
  add.run('api.send_text', 'whatsapp', 'whatsapp_api', JSON.stringify({ jobId: 'job_a', accountId: 'acc1' }));
  add.run('api.send_text', 'whatsapp', 'whatsapp_api', JSON.stringify({ jobId: 'job_b', accountId: 'acc1' }));
  add.run('vai.post', 'tally', 'voucher_ai', '{}');
  raw.exec("INSERT INTO api_jobs (id, key_id, type, status, queue_job_id, created_at) VALUES ('job_a', 'k1', 'send_text', 'queued', 3, 1), ('job_b', 'k1', 'send_text', 'queued', 4, 1)");
  raw.exec('PRAGMA user_version = 51');
  raw.close();

  openDatabase(dir);
  assert.equal(version(), 53);
  const rows = getDb().prepare('SELECT kind, priority, resource, fair_key, fair_rank FROM action_queue ORDER BY id').all();
  assert.deepEqual(rows.map((r) => [r.kind, r.priority]), [['as.reply', 1], ['or.send', 3], ['api.send_text', 2], ['api.send_text', 2], ['vai.post', 2]]);
  assert.equal(rows[0].resource, 'wa:acc1');
  assert.equal(rows[1].resource, null, 'found out when it runs');
  assert.equal(rows[4].resource, 'tally');
  assert.deepEqual(rows.slice(2, 4).map((r) => [r.fair_key, r.fair_rank]), [['key:k1', 1], ['key:k1', 2]]);
  closeDatabase();

  // run it again on purpose: nothing breaks, nothing changes
  const again = new DatabaseSync(file);
  again.exec('PRAGMA user_version = 51');
  again.close();
  openDatabase(dir);
  assert.equal(version(), 53);
  assert.deepEqual(getDb().prepare('SELECT kind, priority, fair_rank FROM action_queue ORDER BY id').all().map((r) => r.priority), [1, 3, 2, 2, 2]);
});

test("a database of the whatsapp-api branch (queue order as v50) gets master's Voucher Approval 50 / 51", () => {
  const dir = tempDir();
  const file = dbFileIn(dir);
  // like this branch before the merge: queue columns there, no Voucher Approval date ranges, v50
  const raw = new DatabaseSync(file);
  raw.exec('ALTER TABLE va_settings DROP COLUMN date_from; ALTER TABLE va_settings DROP COLUMN date_to');
  raw.exec('ALTER TABLE va_type_sync DROP COLUMN date_from; ALTER TABLE va_type_sync DROP COLUMN date_to');
  raw.exec("INSERT INTO action_queue (kind, lane, title, payload, status, created_at, updated_at, priority, fair_rank) VALUES ('t', 'whatsapp', 't', '{}', 'pending', 1, 1, 1, 0)");
  raw.exec('PRAGMA user_version = 50');
  raw.close();

  openDatabase(dir);
  assert.equal(version(), 53);
  const has = (table, column) => Boolean(getDb().prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column));
  assert.ok(has('va_settings', 'date_from') && has('va_type_sync', 'date_to'), "master's 50 / 51 ran");
  assert.equal(getDb().prepare('SELECT priority FROM action_queue').get().priority, 1, 'the queue job kept its priority');
});
