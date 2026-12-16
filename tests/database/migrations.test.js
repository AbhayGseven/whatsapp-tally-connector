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
  assert.equal(version(), 51);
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
  assert.equal(version(), 51);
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
  assert.equal(version(), 51);
  assert.ok(tables().has('api_keys'));
  assert.equal(getDb().prepare('SELECT name FROM as_people').get().name, 'Owner', 'assistant data kept');
});
