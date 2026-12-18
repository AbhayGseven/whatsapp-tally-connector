// The Remove button on the Connect Company page: the company's setup in every feature is
// deleted (rules, settings, AI key ...); its history stays; adding it again starts empty.
// Tally / WhatsApp disconnecting never deletes anything. Fake Tally only.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { openTempDb } from '../helpers/tempDb.js';
import { insertCompany, listCompanies, getDb, COMPANY_SETUP_TABLES } from '../../electron/services/database.js';
import { tallyService } from '../../electron/services/tallyService.js';
import { VoucherApprovalService } from '../../electron/services/voucherApproval/index.js';
import { validateRule } from '../../electron/services/voucherApproval/rules.js';
import * as va from '../../electron/services/voucherApproval/store.js';
import { OutstandingReminderService } from '../../electron/services/outstanding/index.js';
import * as or from '../../electron/services/outstanding/store.js';
import { CompanySettingsService } from '../../electron/services/companySettingsService.js';

const TEST = { guid: 'guid-test', name: 'Test', companyNumber: '1', booksFrom: '1-Apr-2026' };
const OTHER = { guid: 'guid-other', name: 'Other', companyNumber: '2', booksFrom: '1-Apr-2026' };
const vaSvc = new VoucherApprovalService();
const orSvc = new OutstandingReminderService();
const aiSvc = new CompanySettingsService();
aiSvc.init({ encrypt: async (t) => Buffer.from(t).toString('base64'), decrypt: async (b) => Buffer.from(b, 'base64').toString() });

before(() => {
  openTempDb();
  // Fake "open in Tally" list: both companies are open.
  tallyService.listOpenCompanies = async () =>
    [TEST, OTHER].map((c) => ({ ...c, connectedId: listCompanies().find((x) => x.guid === c.guid)?.id ?? null }));
  insertCompany({ id: 'c-test', ...TEST });
  insertCompany({ id: 'c-other', ...OTHER });
});

const prune = () => {
  vaSvc.pruneCompanies();
  orSvc.pruneCompanies();
  aiSvc.pruneCompanies();
};
const RULE = {
  voucherType: 'Sales', amountLimit: 10000, checkerType: 'number', checkerValue: '9000000001', checkerName: 'Abhishek',
  approverType: 'number', approverValue: '9000000002', approverName: 'Naman', reminderHours: 2, messageTemplate: 'Check {id}',
};
const rowsOf = (companyId) =>
  Object.fromEntries(COMPANY_SETUP_TABLES.map((t) => [t, getDb().prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE company_id = ?`).get(companyId).n]));
const setup = async (companyId) => {
  va.saveSettings(companyId, { enabled: true, syncIntervalMin: 7 });
  va.saveRule(companyId, null, validateRule(RULE));
  va.saveSyncState(companyId, { lastAlterId: 55 });
  va.setTypeAlterId(companyId, 'Sales', 55);
  va.saveContact(companyId, 'Naman', '919000000002');
  or.saveSettings(companyId, { enabled: true, minAmount: 500, sendIntervalHours: 48 });
  or.setSkip(companyId, 'Cash Party', true);
  await aiSvc.setApiKey(companyId, 'sk-test_abcdefghijklmnopqrstuvwxyz9876');
  await aiSvc.setModel(companyId, 'gpt-5-mini');
};

test('Remove: rules, settings, scan positions, contacts and the AI key of the company are deleted; its history stays', async () => {
  await setup('c-test');
  or.addReminder({ companyId: 'c-test', ledger: 'ABC', mode: 'bill', amount: 100, total: 100, message: 'Hi', status: 'SENT', trigger: 'manual' });

  await tallyService.removeCompany('c-test');
  prune(); // runs on "companies-changed" in the app
  assert.equal(listCompanies().some((c) => c.id === 'c-test'), false, 'company removed from the list');
  assert.deepEqual(Object.entries(rowsOf('c-test')).filter(([, n]) => n > 0), [], 'no setup row left in any feature');
  assert.equal(va.listRules('c-test').length, 0);
  assert.equal(va.getSettings('c-test').enabled, false);
  assert.equal(or.getSettings('c-test').enabled, false);
  assert.equal(or.skippedLedgers('c-test').has('Cash Party'), false);
  assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'company.c-test.%'").get().n, 0, 'AI key and model deleted');
  assert.equal(or.listReminders('c-test', { limit: 10 }).length, 1, 'history (reminders sent) is kept');
});

test('Remove + add the same company again: it starts with an empty setup (nothing comes back)', async () => {
  const added = await tallyService.addCompany({ guid: TEST.guid, name: TEST.name });
  assert.equal(added.id, 'c-test', 'same ID, so its old approvals are still known (no second message for vouchers already done)');
  prune();
  assert.equal(va.listRules('c-test').length, 0, 'no rules');
  const s = va.getSettings('c-test');
  assert.equal(s.enabled, false);
  assert.notEqual(s.syncIntervalMin, 7, 'settings are the defaults');
  assert.equal(va.getSyncState('c-test').lastAlterId, 0, 'scan starts fresh');
  assert.equal(or.getSettings('c-test').enabled, false);
  assert.notEqual(or.getSettings('c-test').minAmount, 500);
  const info = await aiSvc.get('c-test');
  assert.equal(info.apiKey.saved, false, 'no AI key');
  assert.equal(info.model.isDefault, true, 'default AI model');
});

test('another company is untouched, and removing it twice keeps its ID', async () => {
  await setup('c-other');
  const before = rowsOf('c-other');
  await tallyService.removeCompany('c-test');
  prune();
  assert.deepEqual(rowsOf('c-other'), before, 'Other keeps every rule and setting');
  assert.equal(va.getSettings('c-other').enabled, true, 'and stays on');
  assert.equal((await aiSvc.get('c-other')).apiKey.saved, true);

  await tallyService.addCompany({ guid: TEST.guid, name: TEST.name });
  await tallyService.removeCompany('c-other');
  await tallyService.addCompany({ guid: OTHER.guid, name: OTHER.name });
  assert.ok(listCompanies().some((c) => c.id === 'c-other'), 'removed twice? still the same ID');
});

test('no Remove (Tally closed, company not open, WhatsApp off): nothing is deleted', async () => {
  await setup('c-test');
  const before = rowsOf('c-test');
  tallyService.listOpenCompanies = async () => []; // Tally closed / company not open
  prune(); // what runs when the company list changes for any other reason
  assert.deepEqual(rowsOf('c-test'), before, 'every rule and setting kept');
  assert.equal(va.listRules('c-test').length, 1);
  assert.equal((await aiSvc.get('c-test')).apiKey.saved, true);
});
