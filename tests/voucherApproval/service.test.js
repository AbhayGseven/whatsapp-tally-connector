import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { openTempDb, addCompany } from '../helpers/tempDb.js';
import { getDb, insertAccount, deleteCompany } from '../../electron/services/database.js';
import { VoucherApprovalService, VaError, currentFinancialYear } from '../../electron/services/voucherApproval/index.js';
import { withRanges } from '../../electron/services/voucherApproval/rules.js';
import * as store from '../../electron/services/voucherApproval/store.js';

const svc = new VoucherApprovalService();
const fakeSocket = {
  groupFetchAllParticipating: async () => ({
    'g2@g.us': { id: '120363-2@g.us', subject: 'Owners' },
    'g1@g.us': { id: '120363-1@g.us', subject: 'Accounts Group' },
  }),
};

before(() => {
  const dir = openTempDb();
  addCompany('c1', 'Test');
  addCompany('c2', 'Test Sudhir');
  insertAccount({ id: 'acc1', label: 'WA 1', companyId: 'c1' });
  insertAccount({ id: 'acc2', label: 'WA 2', companyId: 'c2' });
  svc.init({
    tallyClient: { listVoucherTypes: async (_cfg, name) => [{ name: 'Sales', parent: 'Sales' }, { name: `Purchase (${name})`, parent: 'Purchase' }] },
    getTallyConfig: () => ({ host: 'localhost', port: 9000 }),
    whatsapp: { getSocket: (id) => (id === 'acc1' ? fakeSocket : null) },
    dataDir: dir,
    renderPdf: async () => {},
    start: false,
  });
});

test('migration 13 adds contact names to rules', () => {
  const cols = getDb().prepare('PRAGMA table_info(va_rules)').all().map((c) => c.name);
  assert.ok(cols.includes('checker_name') && cols.includes('approver_name'));
  assert.ok(getDb().prepare('PRAGMA user_version').get().user_version >= 13);
});

test('settings: default 5-minute scan, posting not paused; saved per company', () => {
  const s = svc.getSettings('c1');
  assert.equal(s.syncIntervalMin, 5);
  assert.equal(s.postingPaused, false);
  assert.equal('dryRun' in s, false, 'dry-run is removed');
  assert.equal(s.syncState.lastAlterId, 0);
  const saved = svc.saveSettings('c1', { syncIntervalMin: 10, senderSessionId: 'acc1', reminderHours: 2, messageTemplate: '  Hi {id}  ', enabled: true });
  assert.deepEqual([saved.syncIntervalMin, saved.senderSessionId, saved.reminderHours, saved.messageTemplate, saved.enabled], [10, 'acc1', 2, 'Hi {id}', true]);
  assert.equal(svc.getSettings('c2').syncIntervalMin, 5, 'other company keeps the default');
});

test('settings validation', () => {
  assert.throws(() => svc.saveSettings('c1', { syncIntervalMin: 0 }), /1 to 1440/);
  assert.throws(() => svc.saveSettings('c1', { syncIntervalMin: 2.5 }), /whole number/);
  assert.throws(() => svc.saveSettings('c1', { reminderHours: -1 }), /0 \(off\)/);
  assert.throws(() => svc.saveSettings('c1', { senderSessionId: 'acc2' }), /number of this company/, "another company's number");
  assert.throws(() => svc.saveSettings('c1', { messageTemplate: 'x'.repeat(1001) }), /at most 1000/);
  assert.throws(() => svc.getSettings('nope'), VaError);
});

test('rules: saved with voucher type, limit, checker and approver contact details', () => {
  let list = svc.saveRule('c1', {
    voucherType: 'Sales', amountLimit: '1,000',
    checkerType: 'number', checkerValue: '98765 43210', checkerName: 'Ramesh',
    approverType: 'group', approverValue: '120363-1@g.us', approverName: 'Accounts Group',
    senderSessionId: 'acc1', reminderHours: 3,
  });
  list = svc.saveRule('c1', {
    voucherType: 'Sales', minAmount: '1,000.01', amountLimit: '100000',
    checkerType: 'number', checkerValue: '98765 00002', checkerName: 'Suresh',
    approverType: 'number', approverValue: '98765 00003', approverName: 'Owner',
    senderSessionId: 'acc1',
  });
  assert.equal(list.length, 2);
  const [small, big] = list;
  assert.deepEqual(
    [small.checkerName, small.checkerValue, small.approverName, small.approverType],
    ['Ramesh', '919876543210', 'Accounts Group', 'group'],
  );
  assert.equal(small.rangeFrom, 0, '₹0 – ₹1,000');
  assert.equal(big.rangeFrom, 1000.01, '₹1,000.01 – ₹1,00,000');
  assert.equal(big.approverName, 'Owner');
  assert.deepEqual([small.senderSessionId, small.reminderHours, big.reminderHours], ['acc1', 3, 0]);
  // Checker / Approver numbers are saved as contacts (groups are not), for suggestions.
  assert.deepEqual(svc.listContacts('c1'), [
    { phone: '919876500003', name: 'Owner' },
    { phone: '919876543210', name: 'Ramesh' },
    { phone: '919876500002', name: 'Suresh' },
  ]);
});

test('rules: edit, validation errors become VaError, delete', () => {
  const [small] = svc.listRules('c1');
  const edited = svc.saveRule('c1', { ...small, amountLimit: '2000', checkerType: 'none' });
  const after = edited.find((r) => r.id === small.id);
  assert.equal(after.amountLimit, 2000);
  assert.equal(after.checkerType, null);
  assert.equal(after.checkerName, null, 'no checker -> no checker name');
  assert.throws(() => svc.saveRule('c1', { voucherType: 'Sales', minAmount: '1000.01', amountLimit: '100000', approverType: 'number', approverValue: '9876500009' }), (e) => e instanceof VaError && /already/.test(e.message));
  assert.throws(() => svc.saveRule('c1', { voucherType: 'Sales', minAmount: '9000', amountLimit: '5000', approverType: 'number', approverValue: '9876500009' }), /cannot be more than the Max/);
  assert.throws(() => svc.saveRule('c1', { voucherType: 'Sales', amountLimit: '5' }), /Approver is required/);
  // "Send approvals from" is automatic: the company's one WhatsApp number, whatever is sent.
  const auto = svc.saveRule('c1', { voucherType: 'Purchase', amountLimit: '5', approverType: 'number', approverValue: '9876500009', senderSessionId: 'acc2' });
  assert.equal(auto.find((r) => r.voucherType === 'Purchase').senderSessionId, 'acc1');
  svc.deleteRule('c1', auto.find((r) => r.voucherType === 'Purchase').id);
  assert.throws(() => svc.saveRule('c1', { voucherType: 'Sales', amountLimit: '5', approverType: 'number', approverValue: '9876500009', senderSessionId: 'acc1', reminderHours: 200 }), /0 \(off\) to 168/);
  assert.throws(() => svc.saveRule('c1', { id: 'missing', voucherType: 'Sales', amountLimit: '5', approverType: 'number', approverValue: '9876500009' }), /Rule not found/);
  assert.throws(() => svc.deleteRule('c2', small.id), /Rule not found/, "cannot delete another company's rule");
  assert.equal(svc.deleteRule('c1', small.id).length, 1);
});

test('withRanges per voucher type', () => {
  const r = withRanges([
    { id: 'a', voucherType: 'Sales', minAmount: 1000.01, amountLimit: 100000 },
    { id: 'b', voucherType: 'Payment', amountLimit: 5000 },
    { id: 'c', voucherType: 'sales', minAmount: 0, amountLimit: 1000 },
  ]);
  assert.deepEqual(r.map((x) => [x.id, x.rangeFrom]), [['a', 1000.01], ['b', 0], ['c', 0]], 'each rule shows its own Min');
});

test('lookups: voucher types from Tally, groups from the WhatsApp number', async () => {
  const types = await svc.listVoucherTypes('c1');
  assert.equal(types[1].name, 'Purchase (Test)', 'asked for the right company');
  const groups = await svc.listGroups('c1');
  assert.deepEqual(groups.map((g) => g.name), ['Accounts Group', 'Owners']);
  await assert.rejects(svc.listGroups('c2'), /No WhatsApp number of this company is connected/);
  // With the rule's "Send approvals from": only that number's groups.
  assert.deepEqual((await svc.listGroups('c1', 'acc1')).map((g) => g.name), ['Accounts Group', 'Owners']);
  await assert.rejects(svc.listGroups('c1', 'acc2'), /number of this company/, "another company's number");
  await assert.rejects(svc.listGroups('c2', 'acc2'), /not connected/);
});

test('removing a company turns approval off but keeps its settings and rules', () => {
  svc.saveRule('c2', { voucherType: 'Sales', amountLimit: '10', approverType: 'number', approverValue: '9876500009', senderSessionId: 'acc2' });
  svc.saveSettings('c2', { enabled: true });
  deleteCompany('c2');
  svc.pruneCompanies();
  assert.equal(store.getSettings('c2').enabled, false);
  assert.equal(store.listRules('c2').length, 1);
  assert.equal(store.listRules('c1').length, 1, 'other company untouched');
});

test('settings: date range of the vouchers asked from Tally', () => {
  assert.equal(svc.getSettings('c1').dateFrom, null, 'no range by default');
  const saved = svc.saveSettings('c1', { dateFrom: '2026-04-01', dateTo: '2027-03-31' });
  assert.equal(saved.dateFrom, '20260401');
  assert.equal(saved.dateTo, '20270331');
  assert.equal(svc.saveSettings('c1', { dateTo: '' }).dateTo, null, 'empty = no limit');
  assert.equal(svc.getSettings('c1').dateFrom, '20260401', 'the other side is kept');
  assert.throws(() => svc.saveSettings('c1', { dateFrom: '2026-02-30' }), /"From" is not a valid date/);
  assert.throws(() => svc.saveSettings('c1', { dateFrom: '2027-04-01', dateTo: '2027-03-31' }), /on or before/);
  assert.equal(svc.saveSettings('c1', { dateFrom: '', dateTo: '' }).dateFrom, null);
});

test('default date range of every voucher type: the current financial year (moves on on 1 April)', () => {
  assert.deepEqual(currentFinancialYear(new Date(2026, 11, 16)), { from: '20260401', to: '20270331' });
  assert.deepEqual(currentFinancialYear(new Date(2027, 2, 31)), { from: '20260401', to: '20270331' });
  assert.deepEqual(currentFinancialYear(new Date(2027, 3, 1)), { from: '20270401', to: '20280331' });
  const s = svc.getSettings('c1');
  assert.deepEqual(s.defaultRange, { dateFrom: currentFinancialYear().from, dateTo: currentFinancialYear().to, source: 'computer', offsetMs: null });
});
