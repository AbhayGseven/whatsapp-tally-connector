// AI Assistant - outstanding report (receivable or payable), party-wise or bill-wise, with a
// PDF. Its own code: it only CALLS the read helpers of Outstanding Reminders (the Tally
// requests and parsers); that feature's settings, data and screens are not used or changed.
//
// How the bills of a party are worked out (`method`):
//   auto   - bill-wise ledgers: Tally's own bills; other ledgers: ledger-wise (FIFO)
//   bill   - Tally's own bills only (a ledger without bill-wise = one "On account" line)
//   ledger - ledger-wise for every party: the balance split into its newest entries (FIFO)
// Payables use Tally's bills only (ledger-wise needs credit entries, which are not read).
import { parseVoucherTypes, voucherTypesRequest } from '../tallyApi.js';
import {
  billsRequest,
  companyBooksRequest,
  debtorsRequest,
  ledgerEntriesRequest,
  parseBills,
  parseBooksFrom,
  parseDebtors,
  parseLedgerDebits,
} from '../outstanding/tallyBills.js';
import { fifoBills } from '../outstanding/rules.js';
import { escapeXml } from '../voucherAi/tallyVoucher.js';

const DAY = 86_400_000;
const DETAIL_MAX = 150; // parties read bill by bill in one report
const LIST_MAX = 25;
const BILLS_MAX = 40;
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dateText = (ms) => {
  if (ms === null || ms === undefined) return '';
  const d = new Date(ms);
  return `${String(d.getUTCDate()).padStart(2, '0')}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
};
const money = (n) => `₹${Number(Math.abs(n) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const num = (n) => Number(Math.abs(n) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Sundry Creditors (suppliers): the same request as the debtors one, other group.
export function creditorsRequest(company) {
  return debtorsRequest(company).replaceAll('WATCDebtors', 'WATCCreditors').replace('$GroupSundryDebtors', () => '$GroupSundryCreditors').replaceAll('WATCIsDebtor', 'WATCIsCreditor');
}

export const AGE_BUCKETS = Object.freeze([
  { key: 'notDue', label: 'Not due yet' },
  { key: 'd30', label: '1-30 days' },
  { key: 'd60', label: '31-60 days' },
  { key: 'd90', label: '61-90 days' },
  { key: 'd90plus', label: 'Over 90 days' },
  { key: 'noDate', label: 'No date' },
]);
export function ageKey(overdue) {
  if (overdue === null) return 'noDate';
  if (overdue <= 0) return 'notDue';
  if (overdue <= 30) return 'd30';
  if (overdue <= 60) return 'd60';
  if (overdue <= 90) return 'd90';
  return 'd90plus';
}
const todayMs = (now) => {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
};
const overdueOf = (dueDate, today) => (dueDate === null || dueDate === undefined ? null : Math.round((today - dueDate) / DAY));

// -> { side, method, parties: [{ name, total, billWise, bills: [{ ref, billDate, dueDate, overdue, amount }] }], total, ages, cut }
export async function fetchOutstanding(client, config, company, { side = 'receivable', method = 'auto', party = null, detail = true, now = Date.now(), match = null } = {}) {
  const payable = side === 'payable';
  const sign = payable ? 1 : -1; // receivable: owes us = debit = negative in Tally
  const ledgers = parseDebtors(await client.postXml(config, payable ? creditorsRequest(company) : debtorsRequest(company)))
    .map((l) => ({ ...l, total: round2(sign * l.closingBalance) }))
    .filter((l) => l.total > 0.005);
  let list = ledgers;
  if (party) {
    const names = new Set(match ? match(ledgers.map((l) => l.name), party) : ledgers.filter((l) => l.name.toLowerCase().includes(String(party).toLowerCase())).map((l) => l.name));
    list = ledgers.filter((l) => names.has(l.name));
  }
  list.sort((a, b) => b.total - a.total);
  const today = todayMs(now);
  const useMethod = payable && method === 'ledger' ? 'bill' : method;
  let cut = 0;
  const read = detail ? list.slice(0, DETAIL_MAX) : [];
  if (detail && list.length > DETAIL_MAX) cut = list.length - DETAIL_MAX;

  // Ledger-wise needs the voucher types (to leave out orders) and the books beginning, once.
  let types = [];
  let booksFrom = null;
  if (detail && !payable && useMethod !== 'bill' && read.some((l) => useMethod === 'ledger' || !l.billWise)) {
    try {
      types = parseVoucherTypes(await client.postXml(config, voucherTypesRequest(company)));
    } catch {
      types = [];
    }
    try {
      booksFrom = parseBooksFrom(await client.postXml(config, companyBooksRequest(company)), company);
    } catch {
      booksFrom = null;
    }
  }

  const parties = [];
  for (const l of list) {
    let bills = [];
    if (read.includes(l)) {
      if (!payable && (useMethod === 'ledger' || (useMethod === 'auto' && !l.billWise))) {
        const debits = parseLedgerDebits(await client.postXml(config, ledgerEntriesRequest(company, l.name)), l.name, types);
        const oldest = debits.reduce((min, d) => (d.date !== null && (min === null || d.date < min) ? d.date : min), null);
        const opening = booksFrom !== null && (oldest === null || dayOfText(booksFrom) <= oldest) ? dayOfText(booksFrom) : oldest;
        bills = fifoBills(debits, l.total, l.creditDays, opening).map((b) => ({ ref: b.ref, billDate: b.billDate, dueDate: b.dueDate, amount: b.amount }));
      } else if (l.billWise) {
        bills = parseBills(await client.postXml(config, billsRequest(company, l.name)))
          .filter((b) => Math.abs(b.closingBalance) > 0.005)
          .map((b) => ({ ref: b.ref, billDate: b.billDate, dueDate: b.dueDate, amount: round2(sign * b.closingBalance) }));
      }
      if (!bills.length) bills = [{ ref: 'On account', billDate: null, dueDate: null, amount: l.total }];
      bills = bills.map((b) => ({ ...b, overdue: overdueOf(b.dueDate, today) })).sort((a, b) => (a.billDate ?? 0) - (b.billDate ?? 0));
    }
    parties.push({ name: l.name, total: l.total, billWise: l.billWise, bills });
  }
  const ages = Object.fromEntries(AGE_BUCKETS.map((b) => [b.key, 0]));
  for (const p of parties) for (const b of p.bills) ages[ageKey(b.overdue)] = round2(ages[ageKey(b.overdue)] + b.amount);
  return { side, method: useMethod, parties, total: round2(list.reduce((s, l) => s + l.total, 0)), ages, cut, today };
}

// books beginning 'YYYYMMDD' -> ms
function dayOfText(text) {
  const m = String(text ?? '').match(/^(\d{4})(\d{2})(\d{2})$/);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : null;
}

// Only the bills at least `minDays` past due (parties without such bills drop out).
export function onlyOverdue(report, minDays) {
  const parties = report.parties
    .map((p) => {
      const bills = p.bills.filter((b) => b.overdue !== null && b.overdue >= minDays);
      return { ...p, bills, total: round2(bills.reduce((s, b) => s + b.amount, 0)) };
    })
    .filter((p) => p.bills.length);
  const ages = Object.fromEntries(AGE_BUCKETS.map((b) => [b.key, 0]));
  for (const p of parties) for (const b of p.bills) ages[ageKey(b.overdue)] = round2(ages[ageKey(b.overdue)] + b.amount);
  return { ...report, parties, total: round2(parties.reduce((s, p) => s + p.total, 0)), ages };
}

// What the AI reads (short).
export function outstandingContent(report, { detail, minDays }) {
  const word = report.side === 'payable' ? 'suppliers we owe' : 'customers who owe us';
  const out = {
    report: `${report.side === 'payable' ? 'Payable' : 'Receivable'} outstanding as on ${dateText(report.today)}${minDays ? `, only bills overdue ${minDays}+ days` : ''}`,
    method: detail ? { auto: 'bill-wise where Tally keeps bills, else ledger-wise (FIFO)', bill: 'bill-wise (Tally bills)', ledger: 'ledger-wise (FIFO)' }[report.method] : 'party totals',
    parties: `${report.parties.length} ${word}`,
    total: money(report.total),
  };
  if (detail) out.ageing = AGE_BUCKETS.filter((b) => report.ages[b.key] > 0.005).map((b) => `${b.label}: ${money(report.ages[b.key])}`);
  if (report.parties.length === 1 && detail) {
    const p = report.parties[0];
    out.party = p.name;
    out.bills = p.bills.slice(0, BILLS_MAX).map((b) => `${b.ref} | ${dateText(b.billDate) || 'no date'} | due ${dateText(b.dueDate) || '-'} | ${b.overdue === null ? '' : b.overdue > 0 ? `${b.overdue} days overdue | ` : 'not due | '}${money(b.amount)}`);
    if (p.bills.length > BILLS_MAX) out.moreBills = p.bills.length - BILLS_MAX;
  } else {
    out.list = report.parties.slice(0, LIST_MAX).map((p) => {
      const oldest = detail ? Math.max(...p.bills.map((b) => b.overdue ?? -Infinity)) : -Infinity;
      return `${p.name}: ${money(p.total)}${detail ? ` (${p.bills.length} bill${p.bills.length === 1 ? '' : 's'}${oldest > 0 ? `, oldest ${oldest} days overdue` : ''})` : ''}`;
    });
    if (report.parties.length > LIST_MAX) out.more = report.parties.length - LIST_MAX;
  }
  if (report.cut) out.note = `Bills read for the biggest ${DETAIL_MAX} parties; ${report.cut} smaller parties are in the total only.`;
  out.pdf = 'attached';
  return out;
}

// The PDF.
export function outstandingHtml(report, { companyName, detail, minDays }) {
  const e = (t) => escapeXml(String(t ?? ''));
  const title = `${report.side === 'payable' ? 'Payable' : 'Receivable'} outstanding${detail ? ' (bill-wise)' : ''}`;
  const sub = `As on ${dateText(report.today)}${minDays ? ` · bills overdue ${minDays}+ days` : ''}${detail ? ` · ${{ auto: 'Tally bills / ledger-wise (FIFO)', bill: 'Tally bills', ledger: 'ledger-wise (FIFO)' }[report.method]}` : ''}`;
  const ageing = detail
    ? `<table class="age"><tr>${AGE_BUCKETS.map((b) => `<th>${b.label}</th>`).join('')}<th>Total</th></tr><tr>${AGE_BUCKETS.map((b) => `<td class="n">${num(report.ages[b.key])}</td>`).join('')}<td class="n"><b>${num(report.total)}</b></td></tr></table>`
    : '';
  let body;
  if (detail) {
    body = report.parties
      .map(
        (p) => `<h3>${e(p.name)} <span>${num(p.total)}</span></h3>
<table><thead><tr><th>Bill / entry</th><th>Date</th><th>Due date</th><th class="n">Overdue days</th><th class="n">Amount</th></tr></thead><tbody>${p.bills
          .map((b) => `<tr${b.overdue > 90 ? ' class="late"' : ''}><td>${e(b.ref)}</td><td>${dateText(b.billDate)}</td><td>${dateText(b.dueDate)}</td><td class="n">${b.overdue === null ? '' : b.overdue > 0 ? b.overdue : '–'}</td><td class="n">${num(b.amount)}</td></tr>`)
          .join('')}</tbody></table>`,
      )
      .join('\n');
  } else {
    body = `<table><thead><tr><th>#</th><th>Party</th><th class="n">Amount</th></tr></thead><tbody>${report.parties
      .map((p, i) => `<tr><td>${i + 1}</td><td>${e(p.name)}</td><td class="n">${num(p.total)}</td></tr>`)
      .join('')}<tr class="total"><td></td><td>Total (${report.parties.length} parties)</td><td class="n">${num(report.total)}</td></tr></tbody></table>`;
  }
  const note = report.cut ? `<p class="note">Bills shown for the biggest ${DETAIL_MAX} parties; ${report.cut} smaller parties are in the total only.</p>` : '';
  return `<!doctype html><html><head><meta charset="utf-8"><style>
body{font-family:'Segoe UI',Arial,sans-serif;font-size:11px;color:#1d2724;margin:24px}
h1{font-size:16px;margin:0}h2{font-size:13px;margin:2px 0 4px;font-weight:600}.sub{color:#64716d;margin:0 0 12px}
h3{font-size:12px;margin:14px 0 4px;display:flex;justify-content:space-between;border-bottom:1px solid #1d2724;padding-bottom:2px}
table{width:100%;border-collapse:collapse;margin-bottom:6px}th,td{padding:4px 6px;border-bottom:1px solid #e4e9e7;text-align:left}
th{background:#f5f7f6;font-size:10px;text-transform:uppercase;color:#64716d}.n{text-align:right}
tr.total td{font-weight:700;border-top:2px solid #1d2724}tr.late td{color:#b3261e}
table.age{margin:0 0 12px}table.age td{font-size:12px}.note{color:#9a5a00}
</style></head><body><h1>${e(companyName)}</h1><h2>${e(title)}</h2><p class="sub">${e(sub)}</p>${ageing}${body}${note}</body></html>`;
}
