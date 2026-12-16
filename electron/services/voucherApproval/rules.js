// Approval rules: Voucher Type | Min amount - Max amount (amountLimit) | Checker | Approver.
//
// Matching: among the active rules for the voucher's type whose range covers the amount
// (Min <= amount <= Max), the one with the lowest Max wins.
// No such rule -> null (the caller logs NO_RULE and sends nothing).

export class RuleError extends Error {}

// Message text placeholders (filled in by flow.renderCaption).
export const PLACEHOLDERS = Object.freeze(['level', 'id', 'voucher_id', 'type', 'number', 'date', 'party', 'amount']);

// Checks a custom message text; returns the problem as text, or null when it is fine.
// Empty = the standard message (fine). A wrong text is never saved, so a message
// can never go out with "{partyname}" or without the approval ID.
export function templateProblem(text) {
  const t = String(text ?? '').trim();
  if (!t) return null;
  if (t.length > 1000) return 'at most 1000 characters.';
  const allowed = PLACEHOLDERS.map((p) => `{${p}}`).join(' ');
  // Every { must close with } and contain only a placeholder name.
  const tokens = t.match(/\{[^{}]*\}/g) ?? [];
  const rest = t.replace(/\{[^{}]*\}/g, '');
  if (/[{}]/.test(rest)) return `a { or } is not closed. Use only: ${allowed}`;
  const unknown = [...new Set(tokens.filter((tok) => !PLACEHOLDERS.includes(tok.slice(1, -1))))];
  if (unknown.length) return `unknown ${unknown.length === 1 ? 'placeholder' : 'placeholders'} ${unknown.join(', ')} (small letters, exactly as shown). Use only: ${allowed}`;
  if (!tokens.includes('{id}')) return 'add {id} - the approval ID the Approver can reply with (e.g. "YES APR-000123").';
  return null;
}

// Max amount 0 (or empty) on the screen = no upper limit: every amount from the Min up.
// Saved as this very large amount (the database needs a Max above 0), shown as "No limit".
export const NO_LIMIT = 1_000_000_000_000;
export const isNoLimit = (amountLimit) => Number(amountLimit) >= NO_LIMIT;

const sameType = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
// Compare in paise so 1000.00 vs 999.999999 rounding cannot change the result.
const paise = (value) => Math.round(Number(value) * 100);

export function matchRule(rules, { voucherType, amount }) {
  const value = paise(Math.abs(Number(amount) || 0));
  return (
    rules
      .filter((r) => r.active !== false && sameType(r.voucherType, voucherType))
      .sort((a, b) => a.amountLimit - b.amountLimit || (b.minAmount ?? 0) - (a.minAmount ?? 0))
      .find((r) => value >= paise(r.minAmount ?? 0) && value <= paise(r.amountLimit)) ?? null
  );
}

// "98765 43210" / "+91 98765-43210" -> "919876543210" (10 digits are taken as India).
export function normalizePhone(value) {
  let digits = String(value ?? '').replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  if (digits.length === 10) digits = `91${digits}`;
  return digits.length >= 8 && digits.length <= 15 ? digits : null;
}

const GROUP_JID = /^[\d-]+@g\.us$/;

// { type: 'number' | 'group', value } -> cleaned target, or null when type is empty.
function cleanTarget(type, value, role) {
  if (type === null || type === undefined || type === '' || type === 'none') return null;
  if (type === 'number') {
    const phone = normalizePhone(value);
    if (!phone) throw new RuleError(`${role}: enter a valid WhatsApp number, e.g. 98765 43210.`);
    return { type, value: phone };
  }
  if (type === 'group') {
    const jid = typeof value === 'string' ? value.trim() : '';
    if (!GROUP_JID.test(jid)) throw new RuleError(`${role}: choose a WhatsApp group.`);
    return { type, value: jid };
  }
  throw new RuleError(`${role}: choose Number or Group.`);
}

// Validates a rule from the UI. Returns the cleaned fields; throws RuleError.
// existing: the company's other rules, to refuse two rules with the same type and limit.
export function validateRule(input, existing = []) {
  const voucherType = typeof input?.voucherType === 'string' ? input.voucherType.trim() : '';
  if (!voucherType) throw new RuleError('Choose a voucher type.');

  const maxText = String(input.amountLimit ?? '').replace(/,/g, '').trim();
  const maxNumber = maxText === '' ? 0 : Number(maxText);
  if (!Number.isFinite(maxNumber) || maxNumber < 0) throw new RuleError('Max amount must be 0 (no limit) or more.');
  const amountLimit = maxNumber === 0 || maxNumber >= NO_LIMIT ? NO_LIMIT : maxNumber;
  const minText = String(input.minAmount ?? '').replace(/,/g, '').trim();
  const minAmount = minText === '' ? 0 : Number(minText);
  if (!Number.isFinite(minAmount) || minAmount < 0) throw new RuleError('Min amount must be 0 or more.');
  if (paise(minAmount) > paise(amountLimit)) throw new RuleError('Min amount cannot be more than the Max amount.');

  const checker = cleanTarget(input.checkerType, input.checkerValue, 'Checker');
  const approver = cleanTarget(input.approverType, input.approverValue, 'Approver');
  if (!approver) throw new RuleError('An Approver is required.');

  const duplicate = existing.find(
    (r) =>
      r.id !== input.id &&
      sameType(r.voucherType, voucherType) &&
      paise(r.amountLimit) === paise(amountLimit) &&
      paise(r.minAmount ?? 0) === paise(minAmount),
  );
  if (duplicate) throw new RuleError(`There is already a ${voucherType} rule with this Min and Max amount.`);

  const name = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 80) : null);
  // Per rule: the WhatsApp number that sends, the message text (empty = standard), reminder hours.
  const senderSessionId = typeof input.senderSessionId === 'string' && input.senderSessionId.trim() ? input.senderSessionId.trim() : null;
  const template = typeof input.messageTemplate === 'string' ? input.messageTemplate.trim() : '';
  const problem = templateProblem(template);
  if (problem) throw new RuleError(`Message text: ${problem}`);
  const reminderHours = input.reminderHours === undefined || input.reminderHours === '' || input.reminderHours === null ? 0 : Number(input.reminderHours);
  if (!Number.isFinite(reminderHours) || reminderHours < 0 || reminderHours > 168) {
    throw new RuleError('Reminder must be 0 (off) to 168 hours.');
  }
  return {
    voucherType,
    minAmount: Math.round(minAmount * 100) / 100,
    amountLimit: Math.round(amountLimit * 100) / 100,
    checkerType: checker?.type ?? null,
    checkerValue: checker?.value ?? null,
    checkerName: checker ? name(input.checkerName) : null,
    approverType: approver.type,
    approverValue: approver.value,
    approverName: name(input.approverName),
    senderSessionId,
    messageTemplate: template || null,
    reminderHours,
    active: input.active !== false,
  };
}

// The amount range each rule covers: its own Min - Max.
export function withRanges(rules) {
  return rules.map((r) => ({ ...r, rangeFrom: r.minAmount ?? 0 }));
}
