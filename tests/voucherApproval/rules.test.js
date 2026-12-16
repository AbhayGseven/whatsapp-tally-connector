import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchRule, normalizePhone, validateRule, RuleError, NO_LIMIT } from '../../electron/services/voucherApproval/rules.js';

// The example from the spec.
const rules = [
  { id: 'r100k', voucherType: 'Sales', amountLimit: 100000, checkerType: 'number', checkerValue: '919000000002', approverType: 'number', approverValue: '919000000003', active: true },
  { id: 'r1k', voucherType: 'Sales', amountLimit: 1000, checkerType: 'number', checkerValue: '919000000001', approverType: 'group', approverValue: '120363-1@g.us', active: true },
  { id: 'rpay', voucherType: 'Payment', amountLimit: 5000, checkerType: null, checkerValue: null, approverType: 'number', approverValue: '919000000003', active: true },
];

test('₹800 Sales matches the ₹1,000 rule', () => {
  assert.equal(matchRule(rules, { voucherType: 'Sales', amount: 800 }).id, 'r1k');
});

test('exactly ₹1,000 still matches the ₹1,000 rule (amount <= limit)', () => {
  assert.equal(matchRule(rules, { voucherType: 'Sales', amount: 1000 }).id, 'r1k');
  assert.equal(matchRule(rules, { voucherType: 'Sales', amount: 1000.004 }).id, 'r1k', 'paise rounding');
  assert.equal(matchRule(rules, { voucherType: 'Sales', amount: 1000.01 }).id, 'r100k');
});

test('₹50,000 Sales matches the ₹1,00,000 rule, not the ₹1,000 rule', () => {
  assert.equal(matchRule(rules, { voucherType: 'Sales', amount: 50000 }).id, 'r100k');
});

test('₹2,00,000 above the highest limit -> no rule (NO_RULE)', () => {
  assert.equal(matchRule(rules, { voucherType: 'Sales', amount: 200000 }), null);
});

test('other voucher types and inactive rules are ignored', () => {
  assert.equal(matchRule(rules, { voucherType: 'Purchase', amount: 10 }), null);
  assert.equal(matchRule(rules, { voucherType: ' sales ', amount: 10 }).id, 'r1k', 'type match ignores case/spaces');
  const inactive = rules.map((r) => (r.id === 'r1k' ? { ...r, active: false } : r));
  assert.equal(matchRule(inactive, { voucherType: 'Sales', amount: 800 }).id, 'r100k');
});

test('negative amounts (Tally debit sign) use the absolute value', () => {
  assert.equal(matchRule(rules, { voucherType: 'Sales', amount: -800 }).id, 'r1k');
});

test('normalizePhone', () => {
  assert.equal(normalizePhone('98765 43210'), '919876543210');
  assert.equal(normalizePhone('+91 98765-43210'), '919876543210');
  assert.equal(normalizePhone('098765 43210'), '919876543210');
  assert.equal(normalizePhone('12'), null);
});

test('validateRule cleans a valid rule', () => {
  const r = validateRule({
    voucherType: ' Sales ', amountLimit: '1,00,000', checkerType: 'number', checkerValue: '98765 43210',
    approverType: 'group', approverValue: '120363-1@g.us',
  });
  assert.deepEqual(r, {
    voucherType: 'Sales', minAmount: 0, amountLimit: 100000, checkerType: 'number', checkerValue: '919876543210', checkerName: null,
    approverType: 'group', approverValue: '120363-1@g.us', approverName: null, senderSessionId: null, messageTemplate: null, reminderHours: 0, active: true,
  });
});

test('validateRule: "Send approvals from" and message text per rule (empty = company default)', () => {
  const base = { voucherType: 'Sales', amountLimit: 500, approverType: 'number', approverValue: '9876543210' };
  const r = validateRule({ ...base, senderSessionId: ' acc2 ', messageTemplate: '  Please check {id}  ' });
  assert.equal(r.senderSessionId, 'acc2');
  assert.equal(r.messageTemplate, 'Please check {id}');
  const d = validateRule({ ...base, senderSessionId: '', messageTemplate: '   ' });
  assert.equal(d.senderSessionId, null);
  assert.equal(d.messageTemplate, null);
  assert.throws(() => validateRule({ ...base, messageTemplate: 'x'.repeat(1001) }), /at most 1000/);
});

test('validateRule: checker optional, approver required', () => {
  const r = validateRule({ voucherType: 'Sales', amountLimit: 500, checkerType: 'none', approverType: 'number', approverValue: '9876543210' });
  assert.equal(r.checkerType, null);
  assert.equal(r.checkerValue, null);
  assert.throws(() => validateRule({ voucherType: 'Sales', amountLimit: 500 }), /Approver is required/);
});

test('validateRule rejects bad input', () => {
  const base = { voucherType: 'Sales', amountLimit: 500, approverType: 'number', approverValue: '9876543210' };
  assert.throws(() => validateRule({ ...base, voucherType: '' }), RuleError);
  assert.throws(() => validateRule({ ...base, amountLimit: -1 }), /0 \(no limit\) or more/);
  assert.throws(() => validateRule({ ...base, amountLimit: 'abc' }), /0 \(no limit\) or more/);
  assert.throws(() => validateRule({ ...base, approverValue: '12' }), /valid WhatsApp number/);
  assert.throws(() => validateRule({ ...base, approverType: 'group', approverValue: 'not-a-group' }), /choose a WhatsApp group/);
  assert.throws(() => validateRule({ ...base, checkerType: 'email', checkerValue: 'x' }), /Number or Group/);
});

test('validateRule refuses a second rule with the same type and limit', () => {
  const existing = [{ id: 'a', voucherType: 'Sales', amountLimit: 1000 }];
  const input = { voucherType: 'sales', amountLimit: '1000', approverType: 'number', approverValue: '9876543210' };
  assert.throws(() => validateRule(input, existing), /already a sales rule/);
  assert.doesNotThrow(() => validateRule({ ...input, id: 'a' }, existing), 'editing the same rule is fine');
});

test('Min and Max amount: the rule works only inside its range', () => {
  const rule = (id, min, max) => ({ id, voucherType: 'Sales', minAmount: min, amountLimit: max, active: true });
  const rules = [rule('small', 0, 1000), rule('mid', 1000.01, 50000), rule('big', 100000, 500000)];
  const pick = (amount) => matchRule(rules, { voucherType: 'Sales', amount })?.id ?? null;
  assert.equal(pick(500), 'small');
  assert.equal(pick(1000), 'small');
  assert.equal(pick(1000.01), 'mid');
  assert.equal(pick(50000), 'mid');
  assert.equal(pick(75000), null, 'between 50,000 and 1,00,000 no rule: not sent');
  assert.equal(pick(100000), 'big', 'Min is included');
  assert.equal(pick(500001), null);
  // Older rules without a Min work from 0.
  assert.equal(matchRule([{ id: 'old', voucherType: 'Sales', amountLimit: 100, active: true }], { voucherType: 'Sales', amount: 20 })?.id, 'old');
});

test('validateRule: Min amount 0 or more and not above Max', () => {
  const base = { voucherType: 'Sales', amountLimit: '5,000', approverType: 'number', approverValue: '9876543210' };
  assert.equal(validateRule({ ...base, minAmount: '1,000' }).minAmount, 1000);
  assert.equal(validateRule({ ...base, minAmount: '' }).minAmount, 0, 'empty = 0');
  assert.throws(() => validateRule({ ...base, minAmount: '-1' }), /Min amount must be 0 or more/);
  assert.throws(() => validateRule({ ...base, minAmount: '6000' }), /cannot be more than the Max/);
  assert.throws(() => validateRule({ ...base, minAmount: '1000' }, [{ id: 'x', voucherType: 'Sales', minAmount: 1000, amountLimit: 5000 }]), /this Min and Max amount/);
  assert.equal(validateRule({ ...base, minAmount: '2000' }, [{ id: 'x', voucherType: 'Sales', minAmount: 1000, amountLimit: 5000 }]).minAmount, 2000, 'another Min is fine');
});

test('message text: only known placeholders, every { closed, {id} required; empty = standard', async () => {
  const { templateProblem, validateRule } = await import('../../electron/services/voucherApproval/rules.js');
  assert.equal(templateProblem(''), null, 'empty = the standard message');
  assert.equal(templateProblem('🔔 {level} Approval\n{type} No. {number}\nParty: {party}\nAmount: {amount}\nDate: {date}\nID: {id} {voucher_id}'), null);
  assert.match(templateProblem('Party: {partyname} ID {id}'), /unknown placeholder \{partyname\}/);
  assert.match(templateProblem('Amount {Amount} ID {id}'), /unknown placeholder \{Amount\}/);
  assert.match(templateProblem('Party {party ID {id}'), /not closed/);
  assert.match(templateProblem('Party party} ID {id}'), /not closed/);
  assert.match(templateProblem('Please approve {party}'), /add \{id\}/);
  assert.throws(
    () => validateRule({ voucherType: 'Sales', amountLimit: '100', approverType: 'number', approverValue: '9876500009', messageTemplate: 'Hi {name}' }, []),
    /Message text: unknown placeholder/,
  );
});

test('Max amount 0 (or empty) = no limit: the rule covers every amount from its Min up', () => {
  const base = { voucherType: 'Sales', approverType: 'number', approverValue: '9876543210' };
  assert.equal(validateRule({ ...base, minAmount: 0, amountLimit: 0 }).amountLimit, NO_LIMIT);
  assert.equal(validateRule({ ...base, amountLimit: '' }).amountLimit, NO_LIMIT);
  assert.equal(validateRule({ ...base, minAmount: 5000, amountLimit: '0' }).minAmount, 5000, 'Min above 0 with no Max is fine');
  const all = { id: 'all', voucherType: 'Sales', minAmount: 0, amountLimit: NO_LIMIT, active: true };
  assert.equal(matchRule([all], { voucherType: 'Sales', amount: 0 })?.id, 'all');
  assert.equal(matchRule([all], { voucherType: 'Sales', amount: 987654321.5 })?.id, 'all');
  assert.equal(matchRule([all], { voucherType: 'Payment', amount: 10 }), null, 'only its own voucher type');
  // A rule with a real Max still wins for its amounts (the lower Max is used).
  const small = { id: 'small', voucherType: 'Sales', minAmount: 0, amountLimit: 1000, active: true };
  assert.equal(matchRule([all, small], { voucherType: 'Sales', amount: 800 })?.id, 'small');
  assert.equal(matchRule([all, small], { voucherType: 'Sales', amount: 5000 })?.id, 'all');
});
