import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { openTempDb, addCompany } from '../helpers/tempDb.js';
import { getDb } from '../../electron/services/database.js';
import * as store from '../../electron/services/voucherApproval/store.js';
import { validateRule } from '../../electron/services/voucherApproval/rules.js';
import { STATUS as S, transition } from '../../electron/services/voucherApproval/stateMachine.js';

before(() => {
  openTempDb();
  addCompany('c1', 'Test');
  addCompany('c2', 'Test Sudhir');
});

test('migrations 11-12 create the va_* tables; no Tally MASTERID column', () => {
  const tables = getDb()
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'va!_%' ESCAPE '!' ORDER BY name")
    .all()
    .map((r) => r.name);
  assert.deepEqual(tables, ['va_approvals', 'va_contacts', 'va_log', 'va_rules', 'va_settings', 'va_sync_state', 'va_type_sync', 'va_vouchers']);
  assert.ok(getDb().prepare('PRAGMA user_version').get().user_version >= 12);
  const columns = getDb().prepare('PRAGMA table_info(va_approvals)').all().map((c) => c.name);
  assert.ok(columns.includes('voucher_id'));
  assert.ok(!columns.includes('tally_master_id'));
});

test('every voucher gets its own VCH-000001 ID, kept across edits', () => {
  const v1 = store.ensureVoucher('c1', 'guid-vch-1');
  assert.match(v1.uid, /^VCH-\d{6}$/);
  assert.equal(store.ensureVoucher('c1', 'guid-vch-1').uid, v1.uid, 'same voucher -> same ID');
  const v2 = store.ensureVoucher('c1', 'guid-vch-2');
  assert.notEqual(v2.uid, v1.uid, 'different voucher -> different ID');
  const otherCompany = store.ensureVoucher('c2', 'guid-vch-1');
  assert.notEqual(otherCompany.uid, v1.uid, 'same GUID in another company is another voucher');
  assert.equal(store.getVoucherByUid(v1.uid.toLowerCase()).guid, 'guid-vch-1');

  // Two approval rounds (voucher edited in between) share the voucher ID.
  const first = store.insertApproval({ companyId: 'c1', guid: 'guid-vch-1', alterId: 50, status: S.PENDING_CHECKER });
  const second = store.insertApproval({ companyId: 'c1', guid: 'guid-vch-1', alterId: 55, status: S.PENDING_CHECKER });
  assert.equal(first.voucherUid, v1.uid);
  assert.equal(second.voucherUid, v1.uid);
  assert.notEqual(first.code, second.code, 'each round has its own APR code');
  assert.deepEqual(store.approvalsForVoucher(v1.uid).map((a) => a.id), [first.id, second.id]);
  assert.equal(store.listApprovals('c1', { search: v1.uid }).length, 2, 'searchable by VCH ID');
});

test('settings: defaults (off, 5 min, posting not paused) and per-company save', () => {
  const d = store.getSettings('c1');
  assert.equal(d.enabled, false);
  assert.equal(d.syncIntervalMin, 5);
  assert.equal(d.postingPaused, false);
  assert.equal(d.reminderHours, 0);
  store.saveSettings('c1', { enabled: true, syncIntervalMin: 10, senderSessionId: 'acc1', reminderHours: 2 });
  const s = store.getSettings('c1');
  assert.deepEqual(
    [s.enabled, s.syncIntervalMin, s.senderSessionId, s.reminderHours, s.postingPaused],
    [true, 10, 'acc1', 2, false],
  );
  assert.equal(store.getSettings('c2').enabled, false, 'other company untouched');
  assert.deepEqual(store.enabledCompanyIds(), ['c1']);
});

test('sync state: last AlterID per company', () => {
  assert.equal(store.getSyncState('c1').lastAlterId, 0);
  store.saveSyncState('c1', { lastAlterId: 42, lastSyncAt: 1 });
  assert.equal(store.getSyncState('c1').lastAlterId, 42);
  assert.equal(store.getSyncState('c2').lastAlterId, 0);
});

test('rules: save, list sorted, edit, delete', () => {
  const a = store.saveRule('c1', null, validateRule({ voucherType: 'Sales', amountLimit: 100000, approverType: 'number', approverValue: '9000000003' }));
  const b = store.saveRule('c1', null, validateRule({
    voucherType: 'Sales', amountLimit: 1000, checkerType: 'number', checkerValue: '9000000001', approverType: 'group', approverValue: '120363-1@g.us',
  }));
  assert.deepEqual(store.listRules('c1').map((r) => r.amountLimit), [1000, 100000]);
  assert.equal(store.getRule(b.id).checkerValue, '919000000001');
  store.saveRule('c1', a.id, validateRule({ voucherType: 'Sales', amountLimit: 200000, approverType: 'number', approverValue: '9000000003' }));
  assert.equal(store.getRule(a.id).amountLimit, 200000);
  store.deleteRule(a.id);
  assert.equal(store.listRules('c1').length, 1);
  assert.equal(store.listRules('c2').length, 0);
});

test('approvals get APR-000123 style codes', () => {
  const a = store.insertApproval({ companyId: 'c1', guid: 'g1', alterId: 11, voucherType: 'Sales', voucherNo: 'S-1', amount: 800, status: S.PENDING_CHECKER });
  assert.match(a.code, /^APR-\d{6}$/);
  assert.equal(a.code, store.formatCode(a.id));
  assert.equal(store.getApprovalByCode(a.code.toLowerCase()).id, a.id, 'code lookup ignores case');
  const b = store.insertApproval({ companyId: 'c1', guid: 'g2', alterId: 12, status: S.PENDING_APPROVER });
  assert.notEqual(a.code, b.code);
});

test('approvals cannot start in a middle status', () => {
  assert.throws(() => store.insertApproval({ companyId: 'c1', guid: 'x', alterId: 1, status: S.APPROVED }), /cannot start/);
});

test('NO_RULE is stored as an approval row (decision a) and logged', () => {
  const a = store.insertApproval({ companyId: 'c1', guid: 'g-big', alterId: 13, voucherType: 'Sales', amount: 200000, status: S.NO_RULE });
  store.addLog(a.id, { action: 'NO_RULE', rawText: 'No rule covers Sales for ₹2,00,000.00' });
  assert.equal(store.listLog(a.id)[0].action, 'NO_RULE');
  assert.equal(store.listApprovals('c1', { status: S.NO_RULE }).length, 1);
});

test('latestForGuid returns the newest approval of a voucher', () => {
  store.insertApproval({ companyId: 'c1', guid: 'g-edit', alterId: 20, status: S.PENDING_CHECKER });
  const newer = store.insertApproval({ companyId: 'c1', guid: 'g-edit', alterId: 25, status: S.PENDING_CHECKER });
  assert.equal(store.latestForGuid('c1', 'g-edit').id, newer.id);
  assert.equal(store.latestForGuid('c2', 'g-edit'), null);
});

test('log: unknown actions are refused; quoted-message and chat lookups work', () => {
  const a = store.insertApproval({ companyId: 'c1', guid: 'g-log', alterId: 30, status: S.PENDING_CHECKER });
  assert.throws(() => store.addLog(a.id, { action: 'HELLO' }), /Unknown log action/);
  store.addLog(a.id, { level: 'checker', action: 'SENT', chatId: '919000000001@s.whatsapp.net', waMessageId: 'WA1' });
  assert.equal(store.approvalForMessage('WA1').id, a.id);
  assert.equal(store.approvalForMessage('nope'), null);
  assert.deepEqual(store.pendingInChat('919000000001@s.whatsapp.net').map((x) => x.id), [a.id]);
  assert.ok(store.lastSentAt(a.id, 'checker') > 0);
  assert.equal(store.lastSentAt(a.id, 'approver'), null);

  // Once it moves to the approver, the checker's chat no longer has it pending.
  transition(a.id, S.PENDING_CHECKER, S.PENDING_APPROVER);
  assert.deepEqual(store.pendingInChat('919000000001@s.whatsapp.net'), []);
});

test('Approval Log filters: status, type, search', () => {
  store.insertApproval({ companyId: 'c2', guid: 'p1', alterId: 1, voucherType: 'Payment', voucherNo: 'P-77', party: 'ABC Traders', status: S.PENDING_APPROVER });
  store.insertApproval({ companyId: 'c2', guid: 'p2', alterId: 2, voucherType: 'Sales', voucherNo: 'S-9', party: 'XYZ Ltd', status: S.NO_RULE });
  assert.equal(store.listApprovals('c2').length, 2);
  assert.equal(store.listApprovals('c2', { voucherType: 'payment' }).length, 1);
  assert.equal(store.listApprovals('c2', { search: 'abc' })[0].voucherNo, 'P-77');
  assert.equal(store.listApprovals('c2', { search: '%' }).length, 0, 'LIKE wildcards are escaped');
  assert.equal(store.listApprovals('c2', { status: S.NO_RULE })[0].party, 'XYZ Ltd');
});

test('removing a company deletes its config, keeps approval history', () => {
  store.saveSettings('c2', { enabled: true });
  store.saveRule('c2', null, validateRule({ voucherType: 'Sales', amountLimit: 10, approverType: 'number', approverValue: '9000000003' }));
  store.deleteCompanyConfig('c2');
  assert.equal(store.getSettings('c2').enabled, false);
  assert.equal(store.listRules('c2').length, 0);
  assert.equal(store.listApprovals('c2').length, 2, 'history kept');
});

test('listCompanyLog: the activity of all approvals of one company, newest first, with the voucher', () => {
  const a = store.insertApproval({ companyId: 'c1', guid: 'guid-log-1', alterId: 900, status: S.PENDING_CHECKER, voucherType: 'Sales', voucherNo: 'S-9', party: 'Raj Traders', amount: 1180 });
  store.addLog(a.id, { level: 'checker', action: 'SENT', chatId: '919800000000@s.whatsapp.net', rawText: 'Approval needed' });
  store.addLog(a.id, { level: 'checker', action: 'YES', actorNumber: '919800000000', rawText: 'yes' });
  const log = store.listCompanyLog('c1');
  assert.equal(log[0].action, 'YES', 'newest first');
  assert.equal(log[1].action, 'SENT');
  assert.equal(log[0].code, a.code);
  assert.equal(log[0].voucherNo, 'S-9');
  assert.equal(log[0].party, 'Raj Traders');
  assert.equal(store.listCompanyLog('no-such-company').length, 0);
});
