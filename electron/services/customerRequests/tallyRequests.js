// Customer Requests - reading from Tally (read-only). Only TDL collections are requested,
// never a Tally report (an unknown report can open a dialog in Tally and block it); the
// ledger statement is made by the app from the vouchers, the bill / order PDF is Tally's
// own "Printed Invoice" (createTallyPdf, as in Voucher Approval).
import { TallyError, attr, childText, parseVoucherTypes, tallyErrorIn, voucherTypesRequest } from '../tallyApi.js';
import { baseTypeOf } from '../voucherApproval/voucherPrint.js';
import { amountOf, isNonAccounting } from '../outstanding/tallyBills.js';
import { contactsIn } from './parse.js';

const escapeXml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);
const escapeHtml = escapeXml;
const formulaText = (name) => escapeXml(String(name).replace(/"/g, ''));

function envelope(company, id, collection, extraVariables = '') {
  return `<ENVELOPE>
  <HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>${id}</ID></HEADER>
  <BODY><DESC>
    <STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT><SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>${extraVariables}</STATICVARIABLES>
    <TDL><TDLMESSAGE>${collection}</TDLMESSAGE></TDL>
  </DESC></BODY>
</ENVELOPE>`;
}
const ALL_DATES = '<SVFROMDATE TYPE="Date">19000101</SVFROMDATE><SVTODATE TYPE="Date">20991231</SVTODATE>';

function dataPart(xml) {
  const match = String(xml ?? '').match(/<DATA>([\s\S]*)<\/DATA>/i);
  return match ? match[1] : String(xml ?? '');
}
function check(xml) {
  const error = tallyErrorIn(String(xml ?? ''));
  if (error) throw new TallyError(`Tally: ${error}`);
  return xml;
}
// A block's own fields, without nested <X.LIST> blocks (they repeat AMOUNT etc.).
function ownFields(body) {
  let text = body;
  let previous;
  do {
    previous = text;
    text = text.replace(/<([A-Z0-9_.]+\.LIST)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  } while (text !== previous);
  return text;
}
const listBlocks = (body, name) => [...body.matchAll(new RegExp(`<${name}\\.LIST\\b[^>]*>([\\s\\S]*?)<\\/${name}\\.LIST>`, 'gi'))].map((m) => m[1]);
const yes = (text) => /^yes$/i.test(String(text ?? '').trim());

// ---------------------------------------------------------------- party ledgers + their numbers

// Every ledger under Sundry Debtors or Sundry Creditors, with its mobile / phone fields.
export function partiesRequest(company) {
  return envelope(
    company,
    'WATCCrParties',
    `<COLLECTION NAME="WATCCrParties" ISMODIFY="No"><TYPE>Ledger</TYPE>
      <FETCH>NAME, PARENT, LEDGERMOBILE, LEDGERPHONE</FETCH>
      <FILTER>WATCCrIsParty</FILTER></COLLECTION>
    <SYSTEM TYPE="Formulae" NAME="WATCCrIsParty">$$IsBelongsTo:$$GroupSundryDebtors OR $$IsBelongsTo:$$GroupSundryCreditors</SYSTEM>`,
  );
}

// -> [{ ledger, kind, target }] (one row per number / group written in a ledger)
export function parsePartyContacts(xml) {
  const rows = [];
  for (const match of dataPart(check(xml)).matchAll(/(<LEDGER\b[^>]*>)([\s\S]*?)<\/LEDGER>/gi)) {
    const [, openTag, body] = match;
    const name = attr(openTag, 'NAME') || childText(body, 'NAME');
    if (!name) continue;
    const text = [childText(body, 'LEDGERMOBILE'), childText(body, 'LEDGERPHONE')].filter(Boolean).join(' , ');
    for (const c of contactsIn(text)) rows.push({ ledger: name, ...c });
  }
  return rows;
}

export function parsePartyNames(xml) {
  const names = new Set();
  for (const match of dataPart(check(xml)).matchAll(/(<LEDGER\b[^>]*>)([\s\S]*?)<\/LEDGER>/gi)) {
    const name = attr(match[1], 'NAME') || childText(match[2], 'NAME');
    if (name) names.add(name);
  }
  return [...names];
}

// ---------------------------------------------------------------- one party's vouchers

// The party's vouchers (all dates), with their ledger lines (no items).
export function partyVouchersRequest(company, ledger) {
  return envelope(
    company,
    'WATCCrVouchers',
    `<COLLECTION NAME="WATCCrVouchers" ISMODIFY="No"><TYPE>Voucher</TYPE>
      <FETCH>DATE, MASTERID, VOUCHERTYPENAME, VOUCHERNUMBER, PARTYLEDGERNAME, AMOUNT, ISOPTIONAL, ISCANCELLED, ISDELETED, ALLLEDGERENTRIES, LEDGERENTRIES</FETCH>
      <FILTER>WATCCrThisParty</FILTER></COLLECTION>
    <SYSTEM TYPE="Formulae" NAME="WATCCrThisParty">$PartyLedgerName = "${formulaText(ledger)}"</SYSTEM>`,
    ALL_DATES,
  );
}

// -> [{ masterId, voucherType, voucherNo, date: 'YYYYMMDD', partyLedger, amount, net, optional, cancelled }]
//    net: the voucher's amount on THIS ledger (Tally's sign: negative = debit).
export function parsePartyVouchers(xml, ledger) {
  const target = String(ledger).trim().toLowerCase();
  const out = [];
  for (const match of dataPart(check(xml)).matchAll(/(<VOUCHER\b[^>]*>)([\s\S]*?)<\/VOUCHER>/gi)) {
    const [, openTag, body] = match;
    const top = ownFields(body);
    if (yes(childText(top, 'ISDELETED'))) continue;
    const ledgerEntries = listBlocks(body, 'ALLLEDGERENTRIES');
    const entries = ledgerEntries.length ? ledgerEntries : listBlocks(body, 'LEDGERENTRIES');
    let net = 0;
    const others = [];
    for (const entry of entries) {
      const own = ownFields(entry);
      const name = childText(own, 'LEDGERNAME').trim();
      const value = amountOf(childText(own, 'AMOUNT'));
      if (name.toLowerCase() === target) net += value;
      else if (name && value) others.push({ name, value });
    }
    // Tally's "Particulars" in the ledger: the other side of the voucher (its first ledger on
    // the opposite side).
    const particulars = (others.find((o) => Math.sign(o.value) === -Math.sign(net)) ?? others[0])?.name ?? '';
    out.push({
      masterId: Number(childText(top, 'MASTERID')) || null,
      voucherType: childText(top, 'VOUCHERTYPENAME') || attr(openTag, 'VCHTYPE') || '',
      voucherNo: childText(top, 'VOUCHERNUMBER') || '',
      date: childText(top, 'DATE').trim(),
      partyLedger: childText(top, 'PARTYLEDGERNAME'),
      amount: Math.abs(amountOf(childText(top, 'AMOUNT'))),
      net: Math.round(net * 100) / 100,
      particulars,
      optional: yes(childText(top, 'ISOPTIONAL')),
      cancelled: yes(childText(top, 'ISCANCELLED')),
    });
  }
  return out;
}

// The ledger's opening balance and its closing balance over all dates (Tally's sign:
// negative = debit). The closing is only used to check the statement made by the app.
export function ledgerRequest(company, ledger) {
  return envelope(
    company,
    'WATCCrLedger',
    `<COLLECTION NAME="WATCCrLedger" ISMODIFY="No"><TYPE>Ledger</TYPE>
      <FETCH>NAME, PARENT, OPENINGBALANCE, CLOSINGBALANCE</FETCH>
      <FILTER>WATCCrThisLedger</FILTER></COLLECTION>
    <SYSTEM TYPE="Formulae" NAME="WATCCrThisLedger">$Name = "${formulaText(ledger)}"</SYSTEM>`,
    ALL_DATES,
  );
}

export function parseLedger(xml, ledger) {
  const want = String(ledger).trim().toLowerCase();
  for (const match of dataPart(check(xml)).matchAll(/(<LEDGER\b[^>]*>)([\s\S]*?)<\/LEDGER>/gi)) {
    const name = attr(match[1], 'NAME') || childText(match[2], 'NAME');
    if (name.trim().toLowerCase() !== want) continue;
    const closing = childText(match[2], 'CLOSINGBALANCE');
    return { name, group: childText(match[2], 'PARENT') || null, opening: amountOf(childText(match[2], 'OPENINGBALANCE')), closing: closing ? amountOf(closing) : null };
  }
  return null;
}

// ---------------------------------------------------------------- bills / orders

const BASE = { invoice: 'sales', order: 'sales order' };

// The party's bills (kind 'invoice') or sales orders (kind 'order'), newest first.
// Optional and cancelled vouchers are not sent.
export function documentsOf(vouchers, kind, types = []) {
  const want = BASE[kind];
  return vouchers
    .filter((v) => !v.optional && !v.cancelled && v.masterId && baseTypeOf(v.voucherType, types).toLowerCase() === want)
    .sort((a, b) => (b.date === a.date ? b.masterId - a.masterId : b.date.localeCompare(a.date)));
}

// "45" finds "45", "A/45" is found as "a/45"; "45" also finds "INV/45" when only one ends so.
export function findDocument(docs, number) {
  const n = String(number ?? '').trim().toLowerCase();
  if (!n) return docs[0] ?? null;
  const exact = docs.filter((d) => d.voucherNo.trim().toLowerCase() === n);
  if (exact.length) return exact[0];
  const tail = docs.filter((d) => {
    const no = d.voucherNo.trim().toLowerCase();
    return /^\d+$/.test(n) && new RegExp(`(^|[^0-9])0*${n}$`).test(no);
  });
  return tail.length === 1 ? tail[0] : null;
}

// ---------------------------------------------------------------- ledger statement

// From the opening balance and the party's vouchers (accounting vouchers only, no optional
// / cancelled): opening on `from`, one row per voucher in the period, closing.
// Amounts keep Tally's sign (negative = debit = the customer owes us).
export function buildStatement({ opening = 0, vouchers, from, to, types = [] }) {
  let balance = opening;
  const rows = [];
  const counted = vouchers
    .filter((v) => !v.optional && !v.cancelled && v.net !== 0 && !isNonAccounting(v.voucherType, types))
    .sort((a, b) => (a.date === b.date ? (a.masterId ?? 0) - (b.masterId ?? 0) : a.date.localeCompare(b.date)));
  for (const v of counted) {
    if (v.date && v.date < from) balance += v.net;
  }
  const openingOnFrom = Math.round(balance * 100) / 100;
  let debit = 0;
  let credit = 0;
  for (const v of counted) {
    if (!v.date || v.date < from || v.date > to) continue;
    balance += v.net;
    if (v.net < 0) debit += -v.net;
    else credit += v.net;
    rows.push({
      date: v.date,
      voucherType: v.voucherType,
      voucherNo: v.voucherNo,
      particulars: v.particulars ?? '',
      debit: v.net < 0 ? -v.net : 0,
      credit: v.net > 0 ? v.net : 0,
      balance: Math.round(balance * 100) / 100,
    });
  }
  // Every counted voucher (also after `to`): compared with Tally's own closing balance.
  const allDates = Math.round((opening + counted.reduce((sum, v) => sum + v.net, 0)) * 100) / 100;
  return { from, to, opening: openingOnFrom, rows, allDates, debit: Math.round(debit * 100) / 100, credit: Math.round(credit * 100) / 100, closing: Math.round(balance * 100) / 100 };
}

const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function showDate(ymd) {
  const m = String(ymd ?? '').match(/^(\d{4})(\d{2})(\d{2})$/);
  return m ? `${Number(m[3])}-${MONTH[Number(m[2]) - 1]}-${m[1]}` : '';
}
const num = (v) => Number(Math.abs(v) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const money = (v) => `₹${num(v)}`;
// Tally's sign: negative = Dr.
export const drCr = (v) => (Math.abs(v) < 0.005 ? '₹0.00' : `${money(v)} ${v < 0 ? 'Dr' : 'Cr'}`);

// The statement as a simple A4 page (rendered to PDF by the app).
export function statementHtml({ companyName, ledger, statement, tallyClosing = null }) {
  const s = statement;
  const from = s.from === '19000101' ? 'beginning' : showDate(s.from);
  const line = (r) =>
    `<tr><td>${showDate(r.date)}</td><td>${escapeHtml(r.voucherType)}</td><td>${escapeHtml(r.voucherNo)}</td><td class="n">${r.debit ? num(r.debit) : ''}</td><td class="n">${r.credit ? num(r.credit) : ''}</td><td class="n">${escapeHtml(drCr(r.balance))}</td></tr>`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
@page { size: A4; margin: 12mm; }
body { font-family: Arial, Helvetica, sans-serif; font-size: 11px; color: #111; margin: 0; }
h1 { font-size: 16px; margin: 0; text-align: center; }
h2 { font-size: 13px; margin: 6px 0 2px; text-align: center; }
p.sub { text-align: center; margin: 0 0 10px; color: #444; }
table { width: 100%; border-collapse: collapse; }
th, td { border-bottom: 1px solid #ddd; padding: 4px 5px; text-align: left; }
th { background: #f2f2f2; border-bottom: 1px solid #999; }
td.n, th.n { text-align: right; white-space: nowrap; }
tr.total td { font-weight: bold; border-top: 1px solid #999; }
p.note { color: #666; margin-top: 10px; }
</style></head><body>
<h1>${escapeHtml(companyName)}</h1>
<h2>Ledger statement: ${escapeHtml(ledger)}</h2>
<p class="sub">${escapeHtml(from)} to ${escapeHtml(showDate(s.to))}</p>
<table>
<thead><tr><th>Date</th><th>Particulars</th><th>Vch No.</th><th class="n">Debit</th><th class="n">Credit</th><th class="n">Balance</th></tr></thead>
<tbody>
<tr><td>${s.from === '19000101' ? '' : showDate(s.from)}</td><td>Opening balance</td><td></td><td class="n"></td><td class="n"></td><td class="n">${escapeHtml(drCr(s.opening))}</td></tr>
${s.rows.map(line).join('\n')}
<tr class="total"><td></td><td>Total</td><td></td><td class="n">${num(s.debit)}</td><td class="n">${num(s.credit)}</td><td class="n"></td></tr>
<tr class="total"><td></td><td>Closing balance</td><td></td><td class="n"></td><td class="n"></td><td class="n">${escapeHtml(drCr(s.closing))}</td></tr>
</tbody></table>
<p class="note">Made from the books in Tally. Optional and cancelled vouchers and orders are not included.</p>
${tallyClosing !== null && Math.abs(tallyClosing - s.allDates) >= 0.5 ? `<p class="note"><b>Note:</b> some entries of this account (for example journals) could not be listed here. Balance as per Tally: ${escapeHtml(drCr(tallyClosing))}.</p>` : ''}
</body></html>`;
}

// The bills / sales orders of a period as one A4 list (oldest first), with the total.
export function documentListHtml({ companyName, ledger, title, docs, from, to }) {
  const fromText = from === '19000101' ? 'beginning' : showDate(from);
  const rows = [...docs].sort((a, b) => (a.date === b.date ? (a.masterId ?? 0) - (b.masterId ?? 0) : a.date.localeCompare(b.date)));
  const total = rows.reduce((sum, d) => sum + Math.abs(d.amount || 0), 0);
  const line = (d, i) => `<tr><td>${i + 1}</td><td>${showDate(d.date)}</td><td>${escapeHtml(d.voucherType)}</td><td>${escapeHtml(d.voucherNo)}</td><td class="n">${num(d.amount)}</td></tr>`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
@page { size: A4; margin: 12mm; }
body { font-family: Arial, Helvetica, sans-serif; font-size: 11px; color: #111; margin: 0; }
h1 { font-size: 16px; margin: 0; text-align: center; }
h2 { font-size: 13px; margin: 6px 0 2px; text-align: center; }
p.sub { text-align: center; margin: 0 0 10px; color: #444; }
table { width: 100%; border-collapse: collapse; }
th, td { border-bottom: 1px solid #ddd; padding: 4px 5px; text-align: left; }
th { background: #f2f2f2; border-bottom: 1px solid #999; }
td.n, th.n { text-align: right; white-space: nowrap; }
tr.total td { font-weight: bold; border-top: 1px solid #999; }
p.note { color: #666; margin-top: 10px; }
</style></head><body>
<h1>${escapeHtml(companyName)}</h1>
<h2>${escapeHtml(title)}: ${escapeHtml(ledger)}</h2>
<p class="sub">${escapeHtml(fromText)} to ${escapeHtml(showDate(to))}</p>
<table>
<thead><tr><th>#</th><th>Date</th><th>Voucher type</th><th>No.</th><th class="n">Amount</th></tr></thead>
<tbody>
${rows.map(line).join('\n')}
<tr class="total"><td></td><td></td><td>Total (${rows.length})</td><td></td><td class="n">${num(total)}</td></tr>
</tbody></table>
<p class="note">Made from the books in Tally. Optional and cancelled vouchers are not included.</p>
</body></html>`;
}

// ---------------------------------------------------------------- what the service calls

export function createCustomerRequestsSource(client) {
  return {
    // -> { rows: [{ ledger, kind, target }], parties: [every party ledger's name] }
    async contacts(config, company) {
      const xml = await client.postXml(config, partiesRequest(company));
      return { rows: parsePartyContacts(xml), parties: parsePartyNames(xml) };
    },
    async vouchers(config, company, ledger) {
      return parsePartyVouchers(await client.postXml(config, partyVouchersRequest(company, ledger)), ledger);
    },
    async ledger(config, company, ledger) {
      return parseLedger(await client.postXml(config, ledgerRequest(company, ledger)), ledger);
    },
    async voucherTypes(config, company) {
      return parseVoucherTypes(await client.postXml(config, voucherTypesRequest(company)));
    },
  };
}
