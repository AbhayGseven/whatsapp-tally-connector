// Feature 2 - Outstanding Reminders: who gets a reminder, and its text.
import { normalizePhone } from '../voucherApproval/rules.js';

const DAY = 86_400_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MAX_BILL_LINES = 25;

export const money = (n) =>
  `₹${Number(n ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export const showDate = (ms) => {
  if (ms === null || ms === undefined) return '';
  const d = new Date(ms);
  return `${d.getUTCDate()}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
};

// The current Indian financial year (1 April - 31 March) on the day asked, as YYYYMMDD -
// the same year Voucher Approval reads. It moves on by itself on 1 April (2027-28, 2028-29 ...).
export function currentFinancialYear(now = new Date()) {
  const d = new Date(now);
  const start = d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1;
  return { from: `${start}0401`, to: `${start + 1}0331` };
}

// Today as UTC midnight of the local calendar date (bill dates are calendar dates).
export function todayUtc(now = Date.now()) {
  const d = new Date(now);
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
}

// Days past the due date (0 = due today, negative = not due yet, null = unknown).
export const overdueDays = (dueDate, today) => (dueDate === null || dueDate === undefined ? null : Math.round((today - dueDate) / DAY));

// The first usable number in the ledger's mobile field ("98765 43210, 99..." -> 919876543210).
export function phoneOf(raw) {
  if (!raw) return null;
  for (const part of String(raw).split(/[,;/]|\s{2,}/)) {
    const phone = normalizePhone(part);
    if (phone) return phone;
  }
  return normalizePhone(raw);
}

// Ledger-wise (Tally's standard for a running account): the closing balance is made of
// the NEWEST debits - payments settle the oldest first (FIFO). Walks the debits from the
// newest back until the balance is covered; each part becomes a "bill" (pending entry)
// with due date = entry date + the ledger's credit period. A balance not covered by the
// debits found (an opening balance, or entries before the books) is the OLDEST entry,
// dated `openingDate` (the books beginning date), so it is overdue like any old bill.
export function fifoBills(debits, total, creditDays = 0, openingDate = null) {
  const sorted = [...debits].sort((a, b) => (b.date ?? -Infinity) - (a.date ?? -Infinity) || (b.masterId ?? 0) - (a.masterId ?? 0));
  const bills = [];
  let left = Math.round(Number(total) * 100) / 100;
  for (const d of sorted) {
    if (left <= 0.005) break;
    const part = Math.min(d.amount, left);
    left = Math.round((left - part) * 100) / 100;
    const name = d.voucherType && d.voucherNo ? `${d.voucherType} #${d.voucherNo}` : d.voucherType || 'Entry';
    bills.push({
      ref: name,
      billDate: d.date ?? null,
      dueDate: d.date === null || d.date === undefined ? null : d.date + (Number(creditDays) || 0) * DAY,
      amount: Math.round(part * 100) / 100,
      entryAmount: d.amount,
      masterId: d.masterId ?? null,
    });
  }
  if (left > 0.005) bills.push({ ref: 'Opening / earlier balance', billDate: openingDate ?? null, dueDate: openingDate ?? null, amount: left });
  return bills.reverse(); // oldest first
}

// One customer from Tally -> what the screens and the sender need.
// Overdue bills = bills at least `minOverdueDays` past due (a bill without a
// date counts only when minOverdueDays is 0).
// ---------------------------------------------------------------- Tally groups

// The debtor groups as a tree, in display order: [{ name, parent, depth }]. groups: from
// Tally ([{ name, parent }]); names: more group names (e.g. customers' groups) not in it.
// A group whose parent is not in the list is a top group (e.g. Sundry Debtors itself).
export function groupTree(groups = [], names = []) {
  const byName = new Map();
  for (const g of groups) if (g?.name && !byName.has(g.name)) byName.set(g.name, { name: g.name, parent: g.parent ?? null });
  for (const n of names) if (n && !byName.has(n)) byName.set(n, { name: n, parent: null });
  for (const g of byName.values()) if (g.parent && !byName.has(g.parent)) g.parent = null;
  const children = new Map();
  for (const g of byName.values()) children.set(g.parent, [...(children.get(g.parent) ?? []), g]);
  const out = [];
  const walk = (parent, depth, seen) => {
    for (const g of (children.get(parent) ?? []).sort((a, b) => a.name.localeCompare(b.name))) {
      if (seen.has(g.name)) continue; // a loop in the data: never forever
      seen.add(g.name);
      out.push({ name: g.name, parent: g.parent, depth });
      walk(g.name, depth + 1, seen);
    }
  };
  walk(null, 0, new Set());
  return out;
}

// The chosen groups with all their sub-groups (a Set), or null = all groups.
export function groupFilterOf(selected, groups = []) {
  if (!Array.isArray(selected) || selected.length === 0) return null;
  const children = new Map();
  for (const g of groups) if (g?.parent) children.set(g.parent, [...(children.get(g.parent) ?? []), g.name]);
  const set = new Set();
  const add = (name) => {
    if (set.has(name)) return;
    set.add(name);
    for (const c of children.get(name) ?? []) add(c);
  };
  for (const name of selected) add(name);
  return set;
}

export function evaluate(customer, settings, today) {
  const bills = customer.bills.map((b) => ({ ...b, overdueDays: overdueDays(b.dueDate, today) }));
  const minDays = settings.minOverdueDays ?? 0;
  // A bill is overdue only after its due date has passed: 0 = from the day after the due
  // date (due today is not overdue yet), 10 = from 10 days after the due date.
  const fromDays = Math.max(minDays, 1);
  const overdue = bills.filter((b) => b.amount > 0 && (b.overdueDays === null ? minDays === 0 : b.overdueDays >= fromDays));
  const overdueSum = Math.round(overdue.reduce((s, b) => s + b.amount, 0) * 100) / 100;
  // Bill-wise: exactly the overdue bills as in Tally. An advance / On Account payment is not
  // taken off a bill unless it was made against that bill (Agst Ref) in Tally.
  // Ledger-wise (FIFO): the pending entries are parts of the balance, never more than it.
  const overdueAmount = settings.mode === 'billwise' ? overdueSum : Math.min(customer.total, overdueSum);
  const days = bills.filter((b) => b.amount > 0 && b.overdueDays !== null).map((b) => b.overdueDays);
  const phone = phoneOf(customer.mobile);
  let reason = null;
  if (customer.total <= 0.005) reason = 'Nothing outstanding';
  // settings.groupFilter: Set of the chosen groups and their sub-groups (null = all groups).
  else if (settings.groupFilter && !settings.groupFilter.has(customer.group ?? '')) reason = 'Group not selected';
  else if (overdue.length === 0) reason = minDays > 0 ? `No bill ${minDays}+ days overdue` : 'No bill due yet';
  else if (overdueAmount + 0.005 < (settings.minAmount ?? 0)) reason = `Overdue ${money(overdueAmount)} is below ${money(settings.minAmount)}`;
  else if ((settings.maxAmount ?? 0) > 0 && overdueAmount - 0.005 > settings.maxAmount) reason = `Overdue ${money(overdueAmount)} is above ${money(settings.maxAmount)}`;
  else if (!phone) reason = customer.mobile ? 'Mobile number in ledger is not valid' : 'No mobile number in ledger';
  return {
    ledger: customer.ledger,
    group: customer.group ?? null,
    mobileRaw: customer.mobile ?? null,
    phone,
    total: customer.total,
    overdueAmount: overdueAmount > 0 ? overdueAmount : 0,
    maxOverdueDays: days.length ? Math.max(...days) : null,
    bills,
    overdueBills: overdue,
    qualifies: reason === null,
    reason,
  };
}

// WhatsApp shows *text* in bold. Blank lines keep the parts apart on a phone.
export const DEFAULT_TEMPLATE =
  'Dear {party},\n\nThis is a payment reminder from *{company}*.\n\n{bills}\n\n*Total due: {amount}*\n\nKindly arrange the payment at the earliest.\nPlease ignore if already paid.';

const MAX_ITEM_LINES = 10;
const overdueLabel = (days) => (days === null || days === undefined ? null : days > 0 ? `${days} days overdue` : 'due today');

// One bill without voucher details: "• Inv 101 | 1-Apr-2026 | 60 days overdue | ₹12,000.00"
function shortLine(b) {
  const parts = [b.ref];
  if (b.billDate !== null && b.billDate !== undefined) parts.push(showDate(b.billDate));
  if (overdueLabel(b.overdueDays)) parts.push(overdueLabel(b.overdueDays));
  parts.push(money(b.amount));
  return `• ${parts.join(' | ')}`;
}

// One bill with the voucher it came from, as its own block:
//   *Sales #1* | 1-Apr-2026
//   Overdue: 245 days
//   Powder: 10 Pcs x ₹100.00/Pcs = ₹1,000.00
//   Bill amount: ₹1,000.00 | Pending: ₹700.00
function detailedLines(b) {
  const v = b.voucher;
  const name = v.voucherType && v.voucherNo ? `${v.voucherType} #${v.voucherNo}` : v.voucherType || `Bill ${b.ref}`;
  const date = v.date ?? b.billDate;
  const lines = [`*${name}*${date !== null && date !== undefined ? ` | ${showDate(date)}` : ''}`];
  if (v.voucherNo && String(v.voucherNo) !== String(b.ref)) lines.push(`Bill ref: ${b.ref}`);
  if (b.overdueDays !== null && b.overdueDays !== undefined) lines.push(b.overdueDays > 0 ? `Overdue: ${b.overdueDays} days` : 'Due today');
  for (const i of v.items.slice(0, MAX_ITEM_LINES)) {
    const qty = i.quantity ? `${i.quantity.trim()}` : '';
    const rate = i.rate ? ` x ₹${i.rate.trim()}` : '';
    lines.push(`${i.item}${qty ? `: ${qty}${rate}` : ''} = ${money(i.amount)}`);
  }
  if (v.items.length > MAX_ITEM_LINES) lines.push(`…and ${v.items.length - MAX_ITEM_LINES} more item(s)`);
  // The voucher's Narration is never sent: it is often internal (who created it, remarks).
  lines.push(Math.abs(v.amount - b.amount) > 0.005 && v.amount > 0 ? `Bill amount: ${money(v.amount)} | Pending: ${money(b.amount)}` : `Amount: ${money(b.amount)}`);
  return lines.join('\n');
}

// Bills with voucher details: one block each, a blank line between blocks.
// Bills without details: a compact bullet list.
function billLines(bills) {
  const sorted = [...bills].sort((a, b) => (b.overdueDays ?? -1e9) - (a.overdueDays ?? -1e9));
  const shown = sorted.slice(0, MAX_BILL_LINES);
  const blocks = shown.filter((b) => b.voucher).map(detailedLines);
  const short = shown.filter((b) => !b.voucher).map(shortLine);
  if (short.length) blocks.push(short.join('\n'));
  if (sorted.length > MAX_BILL_LINES) blocks.push(`…and ${sorted.length - MAX_BILL_LINES} more bill(s)`);
  return blocks.join('\n\n');
}

// Ledger-wise: the balance as in Tally and the overdue pending entries (FIFO).
function ledgerLines(evaluation) {
  const lines = [`Balance as per our books: ${money(evaluation.total)} Dr`];
  const sorted = [...evaluation.overdueBills].sort((a, b) => (b.overdueDays ?? -1e9) - (a.overdueDays ?? -1e9));
  if (sorted.length) {
    lines.push('Pending entries:');
    for (const b of sorted.slice(0, MAX_BILL_LINES)) {
      const part = b.entryAmount && Math.abs(b.entryAmount - b.amount) > 0.005 ? ` (of ${money(b.entryAmount)})` : '';
      lines.push(`${shortLine(b)}${part}`);
    }
    if (sorted.length > MAX_BILL_LINES) lines.push(`…and ${sorted.length - MAX_BILL_LINES} more entr(ies)`);
  }
  return lines.join('\n');
}

// The reminder text. mode 'billwise' lists the overdue bills; 'ledger' the ledger
// balance and its overdue pending entries (FIFO).
// Placeholders: {party} {company} {amount} {total} {days} {count} {bills}
export function renderMessage(template, { party, company, mode, evaluation }) {
  const values = {
    party,
    company,
    amount: money(evaluation.overdueAmount),
    total: money(evaluation.total),
    days: evaluation.maxOverdueDays ?? '',
    count: evaluation.overdueBills.length,
    bills: mode === 'billwise' ? billLines(evaluation.overdueBills) : mode === 'ledger' ? ledgerLines(evaluation) : '',
  };
  return String(template || DEFAULT_TEMPLATE)
    .split('\n')
    // A line holding only {bills} disappears in "total only".
    .filter((line) => !(line.trim() === '{bills}' && !values.bills))
    .map((line) => line.replace(/\{(\w+)\}/g, (all, key) => (key in values ? String(values[key]) : all)))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n') // never more than one blank line (e.g. where {bills} was left out)
    .trim();
}
