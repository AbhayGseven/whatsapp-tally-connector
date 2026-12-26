// Uninstall: everything is cleared - except the Voucher Approval scan position and the license.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openTempDb, addCompany } from './helpers/tempDb.js';
import { getDb, getSetting, insertCompany, openDatabase, setSetting, takeRemovedCompanyId } from '../electron/services/database.js';
import * as va from '../electron/services/voucherApproval/store.js';
import { resetForUninstall } from '../electron/services/uninstallReset.js';

test('uninstall reset: a fresh app, but the scan position ("Scanned up to AlterID") and the license stay', () => {
  const dir = openTempDb();
  addCompany('c1', 'Test Company');

  // set up: a rule, settings, a scan position, the license, an AI key, a log row
  va.saveRule('c1', null, { voucherType: 'Sales', amountLimit: 1000, checkerType: 'number', checkerValue: '919811111111', approverType: 'number', approverValue: '919800000000', active: true });
  va.saveSettings('c1', { enabled: true });
  va.saveTypeSync('c1', 'Sales', { lastAlterId: 4512, lastSyncAt: 1_700_000_000_000 });
  va.saveSyncState('c1', { lastAlterId: 4512, lastSyncAt: 1_700_000_000_000 });
  setSetting('device_uuid', 'dev-123');
  setSetting('license.record', 'encrypted');
  setSetting('company.c1.openai_key', 'secret');
  setSetting('startup.configured', true);
  getDb().prepare("INSERT INTO removed_companies (id, guid, name, removed_at) VALUES ('old', 'guid-old', 'Old Co', 1)").run();

  // files of the app folder
  fs.mkdirSync(path.join(dir, 'sessions', 'acc1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'sessions', 'acc1', 'creds.json'), '{}');
  fs.mkdirSync(path.join(dir, 'voucher-approval'));
  fs.writeFileSync(path.join(dir, 'voucher-approval', 'VCH-000001.pdf'), 'pdf');
  fs.mkdirSync(path.join(dir, 'GPUCache'));
  fs.writeFileSync(path.join(dir, 'tally-open-companies.json'), '[]');
  fs.writeFileSync(path.join(dir, 'Local State'), '{"os_crypt":{}}');

  const done = resetForUninstall(dir);
  assert.equal(done.companies, 1);

  // files: only the database and Chromium's key file stay
  assert.deepEqual(fs.readdirSync(dir).filter((f) => !/^connector\.db-(wal|shm)$/.test(f)).sort(), ['Local State', 'connector.db']);
  assert.ok(fs.existsSync(path.join(dir, 'Local State')), 'the license key file stays');
  for (const gone of ['sessions', 'voucher-approval', 'GPUCache', 'tally-open-companies.json']) assert.ok(!fs.existsSync(path.join(dir, gone)), `${gone} removed`);

  openDatabase(dir);
  const db = getDb();
  const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  assert.equal(count('tally_companies'), 0, 'no companies: the app looks new');
  assert.equal(count('va_rules'), 0, 'rules removed');
  assert.equal(count('va_settings'), 0);
  assert.equal(getSetting('company.c1.openai_key'), null, 'AI key removed');
  assert.equal(getSetting('startup.configured'), null);
  // kept: license
  assert.equal(getSetting('device_uuid'), 'dev-123');
  assert.equal(getSetting('license.record'), 'encrypted');
  // kept: the scan position
  assert.equal(va.getSyncState('c1').lastAlterId, 4512);
  assert.equal(va.getTypeSync('c1', 'Sales').lastAlterId, 4512);
  assert.equal(count('removed_companies'), 2, 'an older removed company stays remembered too');

  // the same Tally company added again gets its old ID: Voucher Approval reads on from AlterID 4512
  const id = takeRemovedCompanyId({ guid: 'guid-c1', name: 'Test Company' });
  assert.equal(id, 'c1');
  insertCompany({ id, guid: 'guid-c1', name: 'Test Company', companyNumber: '1', booksFrom: '1-Apr-2026' });
  const ts = va.getTypeSync('c1', 'Sales');
  assert.equal(ts.lastAlterId, 4512);
  assert.ok(ts.lastSyncAt, 'not a first scan: old Optional vouchers are not sent again');
  assert.equal(va.listRules('c1').length, 0, 'rules are set up again by the user');
});
