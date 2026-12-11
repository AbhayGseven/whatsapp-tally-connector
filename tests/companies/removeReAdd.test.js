// Removing a company and adding the same company again: its Voucher Approval and
// Outstanding Reminders setup comes back (turned off). Fake Tally only.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { openTempDb } from '../helpers/tempDb.js';
import { insertCompany, listCompanies } from '../../electron/services/database.js';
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

test('remove + add the same company again: approval and reminder setup comes back, turned off', async () => {
  va.saveSettings('c-test', { enabled: true, syncIntervalMin: 7 });
  va.saveRule('c-test', null, validateRule({
    voucherType: 'Sales', amountLimit: 10000, checkerType: 'number', checkerValue: '9000000001', checkerName: 'Abhishek',
    approverType: 'number', approverValue: '9000000002', approverName: 'Naman', reminderHours: 2, messageTemplate: 'Check {id}',
  }));
  va.saveSyncState('c-test', { lastAlterId: 55 });
  or.saveSettings('c-test', { enabled: true, minAmount: 500, sendIntervalHours: 48 });
  or.setSkip('c-test', 'Cash Party', true);

  await tallyService.removeCompany('c-test');
  prune();
  assert.equal(listCompanies().some((c) => c.id === 'c-test'), false, 'company removed from the list');
  // Kept, only turned off.
  assert.equal(va.getSettings('c-test').enabled, false);
  assert.equal(va.listRules('c-test').length, 1);
  assert.equal(or.getSettings('c-test').enabled, false);
  assert.ok(or.skippedLedgers('c-test').has('Cash Party'));

  const added = await tallyService.addCompany({ guid: TEST.guid, name: TEST.name });
  assert.equal(added.id, 'c-test', 'the old ID is reused');
  prune(); // runs again on "companies-changed": nothing more happens
  const [rule] = va.listRules('c-test');
  assert.deepEqual(
    [rule.voucherType, rule.amountLimit, rule.checkerName, rule.approverName, rule.reminderHours, rule.messageTemplate],
    ['Sales', 10000, 'Abhishek', 'Naman', 2, 'Check {id}'],
  );
  const s = va.getSettings('c-test');
  assert.deepEqual([s.enabled, s.syncIntervalMin], [false, 7], 'settings back, still off');
  assert.equal(va.getSyncState('c-test').lastAlterId, 55, 'scanning continues from where it was');
  const o = or.getSettings('c-test');
  assert.deepEqual([o.enabled, o.minAmount, o.sendIntervalHours], [false, 500, 48]);
  assert.ok(or.skippedLedgers('c-test').has('Cash Party'));
});

test('another company is untouched, and a company never removed gets a new ID', async () => {
  va.saveRule('c-other', null, validateRule({ voucherType: 'Payment', amountLimit: 5000, approverType: 'number', approverValue: '9000000003' }));
  await tallyService.removeCompany('c-test');
  prune();
  assert.equal(va.listRules('c-other').length, 1);
  await tallyService.addCompany({ guid: TEST.guid, name: TEST.name }); // back again, same ID
  assert.ok(listCompanies().some((c) => c.id === 'c-test'));

  await tallyService.removeCompany('c-other');
  await tallyService.addCompany({ guid: OTHER.guid, name: OTHER.name });
  assert.ok(listCompanies().some((c) => c.id === 'c-other'), 'removed twice? still the same ID');
});

test('remove + add the same company again: Settings (API key and AI model) come back', async () => {
  await aiSvc.setApiKey('c-test', 'sk-test_abcdefghijklmnopqrstuvwxyz9876');
  await aiSvc.setModel('c-test', 'gpt-5-mini');

  await tallyService.removeCompany('c-test');
  prune();
  assert.equal(listCompanies().some((c) => c.id === 'c-test'), false);

  const added = await tallyService.addCompany({ guid: TEST.guid, name: TEST.name });
  assert.equal(added.id, 'c-test');
  prune();
  const info = await aiSvc.get('c-test');
  assert.deepEqual([info.apiKey.saved, info.apiKey.hint], [true, 'sk-…9876'], 'API key kept');
  assert.deepEqual([info.model.name, info.model.isDefault], ['gpt-5-mini', false], 'AI model kept');
});
