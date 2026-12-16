// Accounting vouchers (Payment, Receipt, Contra, Journal, and Credit / Debit Notes
// without items) printed in Tally's standard voucher layout.
//
// Tally's "Printed Invoice" report (used for Sales, Orders ...) forces the invoice layout
// ("Order No.", "Buyer", "Description of Goods") on every voucher, which is wrong for a
// Payment. Tally's own voucher report blocked Tally over HTTP, so it is never asked for.
// Instead the voucher is read from Tally over the XML API (read-only collections) and laid
// out the way Tally prints it with Alt+P:
//
//                 Company name / address
//                   Payment Voucher
//   No. : 28                                   Dated : 5-Dec-26
//   Particulars                                          Amount
//   Account :  Rent                                   12,000.00
//   Through :  Cash
//   On Account of :  narration
//   Amount (in words) :  INR Twelve Thousand Only     ₹ 12,000.00
//   Receiver's Signature                     Authorised Signatory
import { attr, childText, tallyErrorIn, TallyError } from '../tallyApi.js';
import { dateVars, voucherSource } from './tallyVouchers.js';

const escapeXml = (text) =>
  String(text ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);
const escapeHtml = escapeXml;

const ALL_DATES = '<SVFROMDATE TYPE="Date">19000101</SVFROMDATE><SVTODATE TYPE="Date">20991231</SVTODATE>';

function collection(company, id, body, formulas = '', vars = '') {
  return `<ENVELOPE>
  <HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>${id}</ID></HEADER>
  <BODY><DESC>
    <STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT><SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>${vars}</STATICVARIABLES>
    <TDL><TDLMESSAGE>${body}${formulas}</TDLMESSAGE></TDL>
  </DESC></BODY>
</ENVELOPE>`;
}

// One voucher by its MasterID, with its ledger lines (and items, only to see if it has any).
// voucherType: read only that type's vouchers (Child Of), not the whole company's.
// range: { from, to } YYYYMMDD (the current financial year); null = all dates.
export function voucherForPrintRequest(company, masterId, voucherType = null, range = null) {
  const id = Math.floor(Number(masterId));
  if (!Number.isFinite(id) || id <= 0) throw new TallyError('The voucher has no MasterID in Tally.');
  return collection(
    company,
    'WATCPrintVoucher',
    `<COLLECTION NAME="WATCPrintVoucher" ISMODIFY="No">${voucherSource(voucherType)}
      <FETCH>DATE, MASTERID, VOUCHERTYPENAME, VOUCHERNUMBER, NARRATION, ALLLEDGERENTRIES, LEDGERENTRIES, ALLINVENTORYENTRIES, INVENTORYENTRIES</FETCH>
      <FILTER>WATCPrintThis</FILTER></COLLECTION>`,
    `<SYSTEM TYPE="Formulae" NAME="WATCPrintThis">$MasterID = ${id}</SYSTEM>`,
    range ? dateVars(range) : ALL_DATES,
  );
}

// The company's name and address for the print header.
export function companyForPrintRequest(company) {
  return collection(
    company,
    'WATCPrintCompany',
    `<COLLECTION NAME="WATCPrintCompany" ISMODIFY="No"><TYPE>Company</TYPE><FETCH>NAME, ADDRESS, STATENAME, PINCODE</FETCH>
      <FILTER>WATCPrintCmp</FILTER></COLLECTION>`,
    `<SYSTEM TYPE="Formulae" NAME="WATCPrintCmp">$Name = "${escapeXml(String(company).replace(/"/g, ''))}"</SYSTEM>`,
  );
}

const dataPart = (xml) => xml.match(/<DATA>([\s\S]*)<\/DATA>/i)?.[1] ?? xml;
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
const amountOf = (text) => {
  const n = Number.parseFloat(String(text ?? '').replace(/[^\d.-]/g, ''));
  return Number.isFinite(n) ? n : 0;
};
const dayOf = (text) => {
  const m = String(text ?? '').trim().match(/^(\d{4})(\d{2})(\d{2})$/);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : null;
};

// -> { voucherType, voucherNo, date, narration, hasItems, entries: [{ ledger, amount, debit, bills: [{ type, name, amount, debit }] }] }
// Tally exports a debit as a negative amount.
export function parseVoucherForPrint(xml) {
  const error = tallyErrorIn(xml);
  if (error) throw new TallyError(`Tally: ${error}`);
  const match = dataPart(xml).match(/(<VOUCHER\b[^>]*>)([\s\S]*?)<\/VOUCHER>/i);
  if (!match) return null;
  const [, openTag, body] = match;
  const top = ownFields(body);
  const all = listBlocks(body, 'ALLLEDGERENTRIES');
  const entries = (all.length ? all : listBlocks(body, 'LEDGERENTRIES'))
    .map((block) => {
      const own = ownFields(block);
      const amount = amountOf(childText(own, 'AMOUNT'));
      return {
        ledger: childText(own, 'LEDGERNAME'),
        amount: Math.abs(amount),
        debit: amount < 0,
        bills: listBlocks(block, 'BILLALLOCATIONS')
          .map((b) => {
            const bOwn = ownFields(b);
            const a = amountOf(childText(bOwn, 'AMOUNT'));
            return { type: childText(bOwn, 'BILLTYPE'), name: childText(bOwn, 'NAME'), amount: Math.abs(a), debit: a < 0 };
          })
          .filter((b) => b.name || b.type),
      };
    })
    .filter((e) => e.ledger && e.amount > 0.0049);
  const items = listBlocks(body, 'ALLINVENTORYENTRIES').length || listBlocks(body, 'INVENTORYENTRIES').length;
  return {
    voucherType: childText(top, 'VOUCHERTYPENAME') || attr(openTag, 'VCHTYPE') || '',
    voucherNo: childText(top, 'VOUCHERNUMBER') || '',
    date: dayOf(childText(top, 'DATE')),
    narration: childText(top, 'NARRATION') || '',
    hasItems: items > 0,
    entries,
  };
}

// -> { name, address: [lines] } or null
export function parseCompanyForPrint(xml) {
  const match = dataPart(String(xml ?? '')).match(/(<COMPANY\b[^>]*>)([\s\S]*?)<\/COMPANY>/i);
  if (!match) return null;
  const body = match[2];
  const address = [...body.matchAll(/<ADDRESS(?:\s[^>]*)?>([\s\S]*?)<\/ADDRESS>/gi)].map((m) => m[1].trim()).filter(Boolean);
  const state = childText(body, 'STATENAME');
  const pin = childText(body, 'PINCODE');
  if (state || pin) address.push([state, pin].filter(Boolean).join(' - '));
  return { name: attr(match[1], 'NAME') || childText(body, 'NAME'), address };
}

// Base types printed as a voucher (not as an invoice).
const VOUCHER_BASES = ['payment', 'receipt', 'contra', 'journal'];
const NOTE_BASES = ['credit note', 'debit note'];

// The voucher type's base (Tally's predefined parent): "Bank Payment" -> "Payment".
export function baseTypeOf(voucherType, types = []) {
  const byName = new Map(types.map((t) => [String(t.name).trim().toLowerCase(), String(t.parent ?? t.name).trim()]));
  let name = String(voucherType ?? '').trim();
  for (let i = 0; i < 10; i += 1) {
    const parent = byName.get(name.toLowerCase());
    if (!parent || parent.toLowerCase() === name.toLowerCase()) break;
    name = parent;
  }
  return name;
}

// True when Tally's standard print for this voucher is the voucher layout, not an invoice.
export function isAccountingPrint(voucher, base) {
  const b = String(base ?? '').trim().toLowerCase();
  if (VOUCHER_BASES.includes(b)) return true;
  return NOTE_BASES.includes(b) && !voucher.hasItems; // a note in voucher (accounting) mode
}

// ---------------------------------------------------------------- amount in words (Indian)

const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
function upTo99(n) {
  return n < 20 ? ONES[n] : `${TENS[Math.floor(n / 10)]}${n % 10 ? ` ${ONES[n % 10]}` : ''}`;
}
function upTo999(n) {
  const h = Math.floor(n / 100);
  const r = n % 100;
  return [h ? `${ONES[h]} Hundred` : '', r ? upTo99(r) : ''].filter(Boolean).join(' ');
}
function indianWords(n) {
  if (n === 0) return 'Zero';
  const parts = [];
  const crore = Math.floor(n / 10_000_000);
  const lakh = Math.floor((n % 10_000_000) / 100_000);
  const thousand = Math.floor((n % 100_000) / 1000);
  const rest = n % 1000;
  if (crore) parts.push(`${indianWords(crore)} Crore`);
  if (lakh) parts.push(`${upTo99(lakh)} Lakh`);
  if (thousand) parts.push(`${upTo99(thousand)} Thousand`);
  if (rest) parts.push(upTo999(rest));
  return parts.join(' ');
}
// 12000 -> "INR Twelve Thousand Only"; 1250.5 -> "INR One Thousand Two Hundred Fifty and Fifty paise Only"
export function amountInWords(amount) {
  const paiseTotal = Math.round(Math.abs(Number(amount) || 0) * 100);
  const rupees = Math.floor(paiseTotal / 100);
  const paise = paiseTotal % 100;
  return `INR ${indianWords(rupees)}${paise ? ` and ${upTo99(paise)} paise` : ''} Only`;
}

// ---------------------------------------------------------------- layout

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const tallyDate = (ms) => {
  if (ms === null || ms === undefined) return '';
  const d = new Date(ms);
  return `${d.getUTCDate()}-${MONTHS[d.getUTCMonth()]}-${String(d.getUTCFullYear()).slice(-2)}`;
};
const num = (n) => Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function titleOf(base) {
  const b = String(base).toLowerCase();
  if (b === 'credit note') return 'Credit Note';
  if (b === 'debit note') return 'Debit Note';
  return `${b.charAt(0).toUpperCase()}${b.slice(1)} Voucher`;
}

// Bill-wise lines under a ledger, as Tally prints them: "Agst Ref  INV-1   12,000.00 Dr"
function billRows(entry) {
  return entry.bills
    .map(
      (b) =>
        `<tr><td class="bill">${escapeHtml(b.type || '')} <span class="ref">${escapeHtml(b.name || '')}</span></td><td class="amt bill">${num(b.amount)} ${b.debit ? 'Dr' : 'Cr'}</td><td></td></tr>`,
    )
    .join('');
}

// The voucher's HTML (about 1100 px wide, like Tally's own print; PRINT_SCALE fits it on A4).
export function voucherPrintHtml({ company, base, voucher }) {
  const b = String(base).toLowerCase();
  const debits = voucher.entries.filter((e) => e.debit);
  const credits = voucher.entries.filter((e) => !e.debit);
  const total = debits.reduce((s, e) => s + e.amount, 0) || credits.reduce((s, e) => s + e.amount, 0);
  const head = `
    <div class="cmp">${escapeHtml(company?.name ?? '')}</div>
    ${(company?.address ?? []).map((l) => `<div class="addr">${escapeHtml(l)}</div>`).join('')}
    <div class="title">${titleOf(base)}</div>
    <table class="meta"><tr>
      <td>No. : <b>${escapeHtml(voucher.voucherNo)}</b></td>
      <td class="right">Dated : <b>${escapeHtml(tallyDate(voucher.date))}</b></td>
    </tr></table>`;

  let rows;
  let columns;
  if (b === 'payment' || b === 'receipt' || b === 'contra') {
    // Payment / Contra: Account = the debit side, Through = cash / bank (credit side).
    // Receipt: Account = the party (credit side), Through = cash / bank (debit side).
    const account = b === 'receipt' ? credits : debits;
    const through = b === 'receipt' ? debits : credits;
    columns = '<th class="left">Particulars</th><th class="amt">Amount</th><th></th>';
    rows = `
      <tr><td class="label">Account :</td><td></td><td></td></tr>
      ${account.map((e) => `<tr><td class="ledger">${escapeHtml(e.ledger)}</td><td class="amt"><b>${num(e.amount)}</b></td><td></td></tr>${billRows(e)}`).join('')}
      <tr><td class="label gap">Through :</td><td></td><td></td></tr>
      ${through.map((e) => `<tr><td class="ledger">${escapeHtml(e.ledger)}</td><td></td><td></td></tr>`).join('')}`;
  } else {
    // Journal / note in voucher mode: each ledger with its Debit or Credit amount.
    columns = '<th class="left">Particulars</th><th class="amt">Debit</th><th class="amt">Credit</th>';
    rows = [...debits, ...credits]
      .map(
        (e) =>
          `<tr><td class="ledger">${escapeHtml(e.ledger)}</td><td class="amt">${e.debit ? `<b>${num(e.amount)}</b>` : ''}</td><td class="amt">${e.debit ? '' : `<b>${num(e.amount)}</b>`}</td></tr>${billRows(e)}`,
      )
      .join('');
  }

  const totals =
    b === 'payment' || b === 'receipt' || b === 'contra'
      ? `<tr class="total"><td></td><td class="amt">₹ ${num(total)}</td><td></td></tr>`
      : `<tr class="total"><td></td><td class="amt">₹ ${num(debits.reduce((s, e) => s + e.amount, 0))}</td><td class="amt">₹ ${num(credits.reduce((s, e) => s + e.amount, 0))}</td></tr>`;

  const signs =
    b === 'payment'
      ? '<td>Receiver\'s Signature :</td><td class="right">Authorised Signatory</td>'
      : '<td></td><td class="right">Authorised Signatory</td>';

  return `<HTML><HEAD><meta charset="utf-8"><style>@page { size: A4; margin: 10mm; } body { margin: 0; }</style></HEAD><BODY BGCOLOR="#ffffff">
<style>
  .vp { width: 1100px; font-family: Arial, Helvetica, sans-serif; font-size: 19px; color: #000; }
  .vp .cmp { text-align: center; font-size: 26px; font-weight: bold; }
  .vp .addr { text-align: center; font-size: 18px; }
  .vp .title { text-align: center; font-size: 22px; font-weight: bold; margin: 14px 0 10px; }
  .vp table { width: 100%; border-collapse: collapse; }
  .vp .meta td { padding: 6px 0; }
  .vp .right { text-align: right; }
  .vp .lines th { border-top: 1px solid #000; border-bottom: 1px solid #000; padding: 8px 6px; font-weight: normal; }
  .vp .lines td { padding: 4px 6px; vertical-align: top; }
  .vp .left { text-align: left; }
  .vp .amt { text-align: right; width: 220px; white-space: nowrap; }
  .vp .label { font-style: italic; padding-top: 10px; }
  .vp .gap { padding-top: 18px; }
  .vp .ledger { padding-left: 40px; font-weight: bold; }
  .vp .bill { padding-left: 80px; font-style: italic; font-size: 17px; }
  .vp .bill.amt { padding-left: 0; }
  .vp .ref { padding-left: 16px; }
  .vp .space td { height: 260px; }
  .vp .total td { border-top: 1px solid #000; border-bottom: 1px solid #000; padding: 8px 6px; font-weight: bold; }
  .vp .words { margin-top: 18px; }
  .vp .signs { margin-top: 70px; }
</style>
<div class="vp">
  ${head}
  <table class="lines">
    <tr>${columns}</tr>
    ${rows}
    ${voucher.narration ? `<tr><td class="label gap">On Account of :</td><td></td><td></td></tr><tr><td class="ledger" style="font-weight:normal">${escapeHtml(voucher.narration)}</td><td></td><td></td></tr>` : ''}
    <tr class="space"><td></td><td></td><td></td></tr>
    ${totals}
  </table>
  <div class="words"><i>Amount (in words) :</i><br><b>${escapeHtml(amountInWords(total))}</b></div>
  <table class="signs"><tr>${signs}</tr></table>
</div>
</BODY></HTML>`;
}
