// Reports with AI - reading from Tally (read-only; nothing is ever written to Tally).
//
//   Profit & Loss / Balance Sheet: TallyPrime's own standard reports "Profit and Loss" and
//     "Balance Sheet" exported as XML for the period (the same figures Tally shows). The
//     amounts keep Tally's sign (negative = Dr).
//   Stock level: TDL collection of stock items (closing quantity / value on a date) and, per
//     item, its batches (godown-wise closing quantity).
//   Sales bills: TDL collection of the period's vouchers (only Sales types are listed); one
//     bill: vouchers whose number contains the typed number, the PDF is Tally's own "Printed
//     Invoice" (createTallyPdf, as in Voucher Approval).
// Tally's "Voucher" report is never requested.
import { TallyError, attr, childText, tallyErrorIn } from '../tallyApi.js';
import { amountOf } from '../outstanding/tallyBills.js';
import { parseStockSummary, parseTallyLines, tallyLookRequest } from '../tallyLook.js';

const escapeXml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);
const escapeHtml = escapeXml;
const formulaText = (text) => escapeXml(String(text).replace(/"/g, ''));

function check(xml) {
  const text = String(xml ?? '');
  const error = tallyErrorIn(text);
  if (error) throw new TallyError(`Tally: ${error}`);
  return text;
}
function dataPart(xml) {
  const match = String(xml ?? '').match(/<DATA>([\s\S]*)<\/DATA>/i);
  return match ? match[1] : String(xml ?? '');
}
const yes = (text) => /^yes$/i.test(String(text ?? '').trim());
const dates = (from, to) => `<SVFROMDATE TYPE="Date">${from}</SVFROMDATE><SVTODATE TYPE="Date">${to}</SVTODATE>`;

function collection(company, id, body, variables = '') {
  return `<ENVELOPE>
  <HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>${id}</ID></HEADER>
  <BODY><DESC>
    <STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT><SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>${variables}</STATICVARIABLES>
    <TDL><TDLMESSAGE>${body}</TDLMESSAGE></TDL>
  </DESC></BODY>
</ENVELOPE>`;
}

// ---------------------------------------------------------------- Profit & Loss / Balance Sheet

// TallyPrime's standard report as XML (the figures exactly as Tally shows them).
export function reportRequest(company, report, from, to) {
  const id = { pl: 'Profit and Loss', bs: 'Balance Sheet' }[report];
  if (!id) throw new TallyError(`Unknown report: ${report}`);
  return `<ENVELOPE>
  <HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Data</TYPE><ID>${id}</ID></HEADER>
  <BODY><DESC>
    <STATICVARIABLES>
      <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
      <SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>
      ${dates(from, to)}
      <EXPLODEFLAG>No</EXPLODEFLAG>
    </STATICVARIABLES>
  </DESC></BODY>
</ENVELOPE>`;
}

// The report's lines: [{ name, amount }] in Tally's order (amount: Tally's sign, negative =
// Dr). Each <DSPDISPNAME> is followed by its amount (BSMAINAMT, else PLSUBAMT / BSSUBAMT).
export function parseReportLines(xml) {
  const text = check(xml);
  const lines = [];
  const names = [...text.matchAll(/<DSPDISPNAME>([\s\S]*?)<\/DSPDISPNAME>/gi)];
  names.forEach((m, i) => {
    const name = childText(`<X>${m[1]}</X>`, 'X');
    if (!name) return;
    const end = i + 1 < names.length ? names[i + 1].index : text.length;
    const part = text.slice(m.index + m[0].length, end);
    const main = childText(part, 'BSMAINAMT');
    const sub = childText(part, 'PLSUBAMT') || childText(part, 'BSSUBAMT');
    const raw = main || sub;
    if (!raw) return;
    lines.push({ name, amount: Math.round(amountOf(raw) * 100) / 100 });
  });
  if (!lines.length) throw new TallyError('Tally sent the report without any figures (is the company open in Tally?).');
  return lines;
}

const RESULT_LINE = /^(?:nett?|net)\s+(?:profit|loss)/i;
const GROSS_LINE = /^gross\s+(?:profit|loss)/i;

// Profit & Loss from the report's lines. Tally's own "Nett Profit / Loss" line is used when it
// is there; else the sum of the lines (Cr positive = profit).
export function summarisePl(lines) {
  const groups = lines.filter((l) => !RESULT_LINE.test(l.name) && !GROSS_LINE.test(l.name));
  const tallyNet = lines.find((l) => RESULT_LINE.test(l.name));
  const sum = groups.reduce((s, l) => s + l.amount, 0);
  const net = tallyNet ? (/loss/i.test(tallyNet.name) ? -Math.abs(tallyNet.amount) : Math.abs(tallyNet.amount)) : Math.round(sum * 100) / 100;
  const grossLine = lines.find((l) => GROSS_LINE.test(l.name));
  const gross = grossLine ? (/loss/i.test(grossLine.name) ? -Math.abs(grossLine.amount) : Math.abs(grossLine.amount)) : null;
  return { groups, net, gross };
}

// Balance Sheet: Liabilities (Cr) and Assets (Dr).
export function summariseBs(lines) {
  const liabilities = lines.filter((l) => l.amount > 0);
  const assets = lines.filter((l) => l.amount < 0);
  const total = (list) => Math.round(list.reduce((s, l) => s + Math.abs(l.amount), 0) * 100) / 100;
  return { liabilities, assets, totalLiabilities: total(liabilities), totalAssets: total(assets) };
}

// ---------------------------------------------------------------- stock

export function stockItemsRequest(company, from, to) {
  return collection(
    company,
    'WATCRaStock',
    `<COLLECTION NAME="WATCRaStock" ISMODIFY="No"><TYPE>StockItem</TYPE>
      <FETCH>NAME, PARENT, BASEUNITS, CLOSINGBALANCE, CLOSINGVALUE, CLOSINGRATE, STKINQTY, STKOUTQTY</FETCH></COLLECTION>`,
    dates(from, to),
  );
}

// "120 Nos" -> { qty: 120, unit: 'Nos' }; "-5.50 Kgs" -> { qty: -5.5, unit: 'Kgs' }.
export function quantityOf(text) {
  const t = String(text ?? '').trim();
  const m = t.match(/^(-?[\d,]*\.?\d+)\s*(.*)$/);
  if (!m) return { qty: 0, unit: '' };
  return { qty: Number(m[1].replace(/,/g, '')) || 0, unit: m[2].trim() };
}

// Tally marks its own names with a control character ("&#4; Primary"): shown without it.
const cleanName = (text) => String(text ?? '').replace(/[\u0000-\u001F]/g, '').trim();

// The unit without Tally's mark; Tally's "Not Applicable" (no unit) as none.
const unitOf = (text) => {
  const unit = cleanName(text);
  return /^not applicable$/i.test(unit) ? '' : unit;
};

// A period's inward / outward quantity (always positive); null when Tally sent none.
const movementOf = (text) => (String(text ?? '').trim() ? Math.abs(quantityOf(text).qty) : null);

// -> [{ name, group, qty, unit, value, inward, outward }] (value: always positive; inward /
// outward: the period's quantities when Tally sends them, else null).
export function parseStockItems(xml) {
  const out = [];
  for (const match of dataPart(check(xml)).matchAll(/(<STOCKITEM\b[^>]*>)([\s\S]*?)<\/STOCKITEM>/gi)) {
    const name = attr(match[1], 'NAME') || childText(match[2], 'NAME');
    if (!name) continue;
    const { qty, unit } = quantityOf(childText(match[2], 'CLOSINGBALANCE'));
    out.push({
      name,
      group: cleanName(childText(match[2], 'PARENT')),
      qty,
      unit: unitOf(unit || childText(match[2], 'BASEUNITS')),
      value: Math.abs(amountOf(childText(match[2], 'CLOSINGVALUE'))),
      inward: movementOf(childText(match[2], 'STKINQTY')),
      outward: movementOf(childText(match[2], 'STKOUTQTY')),
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
}

// One item's batches: the godown-wise closing quantity.
export function godownRequest(company, item, from, to) {
  return collection(
    company,
    'WATCRaGodowns',
    `<COLLECTION NAME="WATCRaGodowns" ISMODIFY="No"><TYPE>Batch</TYPE><CHILDOF>${escapeXml(item)}</CHILDOF><BELONGSTO>Yes</BELONGSTO>
      <FETCH>NAME, GODOWNNAME, CLOSINGBALANCE</FETCH></COLLECTION>`,
    dates(from, to),
  );
}

// -> [{ godown, qty }] in Tally's order (batches of one godown added up; godowns with 0 left out).
export function parseGodowns(xml) {
  const byGodown = new Map();
  for (const match of dataPart(check(xml)).matchAll(/(<BATCH\b[^>]*>)([\s\S]*?)<\/BATCH>/gi)) {
    const godown = childText(match[2], 'GODOWNNAME') || 'Main Location';
    const { qty } = quantityOf(childText(match[2], 'CLOSINGBALANCE'));
    byGodown.set(godown, (byGodown.get(godown) ?? 0) + qty);
  }
  return [...byGodown.entries()]
    .map(([godown, qty]) => ({ godown, qty: Math.round(qty * 1000) / 1000 }))
    .filter((g) => Math.abs(g.qty) > 0.0005);
}

// ---------------------------------------------------------------- bill by number

export function billRequest(company, number) {
  return collection(
    company,
    'WATCRaBill',
    `<COLLECTION NAME="WATCRaBill" ISMODIFY="No"><TYPE>Voucher</TYPE>
      <FETCH>DATE, MASTERID, VOUCHERTYPENAME, VOUCHERNUMBER, PARTYLEDGERNAME, AMOUNT, ISOPTIONAL, ISCANCELLED, ISDELETED</FETCH>
      <FILTER>WATCRaBillNo</FILTER></COLLECTION>
    <SYSTEM TYPE="Formulae" NAME="WATCRaBillNo">$VoucherNumber Contains "${formulaText(number)}"</SYSTEM>`,
    dates('19000101', '20991231'),
  );
}

// The vouchers of a period (the bill-wise list; only Sales types are kept by the service).
export function periodBillsRequest(company, from, to) {
  return collection(
    company,
    'WATCRaBills',
    `<COLLECTION NAME="WATCRaBills" ISMODIFY="No"><TYPE>Voucher</TYPE>
      <FETCH>DATE, MASTERID, VOUCHERTYPENAME, VOUCHERNUMBER, PARTYLEDGERNAME, AMOUNT, ISOPTIONAL, ISCANCELLED, ISDELETED</FETCH></COLLECTION>`,
    dates(from, to),
  );
}

// -> [{ masterId, voucherType, voucherNo, date, party, amount, optional, cancelled }]
export function parseBills(xml) {
  const out = [];
  for (const match of dataPart(check(xml)).matchAll(/(<VOUCHER\b[^>]*>)([\s\S]*?)<\/VOUCHER>/gi)) {
    const [, openTag, body] = match;
    const top = body.replace(/<([A-Z0-9_.]+\.LIST)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
    if (yes(childText(top, 'ISDELETED'))) continue;
    out.push({
      masterId: Number(childText(top, 'MASTERID')) || null,
      voucherType: childText(top, 'VOUCHERTYPENAME') || attr(openTag, 'VCHTYPE') || '',
      voucherNo: childText(top, 'VOUCHERNUMBER') || '',
      date: childText(top, 'DATE').trim(),
      party: childText(top, 'PARTYLEDGERNAME') || '',
      amount: Math.abs(amountOf(childText(top, 'AMOUNT'))),
      optional: yes(childText(top, 'ISOPTIONAL')),
      cancelled: yes(childText(top, 'ISCANCELLED')),
    });
  }
  return out;
}

// The bill with this number: the exact number first, else a number that ends with it
// ("245" finds "INV/245"); several (other years) -> the newest. null = none.
export function pickBill(bills, number) {
  const n = String(number ?? '').trim().toLowerCase();
  const newest = (list) => [...list].sort((a, b) => (b.date === a.date ? (b.masterId ?? 0) - (a.masterId ?? 0) : b.date.localeCompare(a.date)))[0] ?? null;
  const exact = bills.filter((b) => b.voucherNo.trim().toLowerCase() === n);
  if (exact.length) return newest(exact);
  const tail = bills.filter((b) => new RegExp(`(^|[^0-9a-z])0*${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i').test(b.voucherNo.trim()));
  return newest(tail);
}

// ---------------------------------------------------------------- texts / PDFs

const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function showDate(ymd) {
  const m = String(ymd ?? '').match(/^(\d{4})(\d{2})(\d{2})$/);
  return m ? `${Number(m[3])}-${MONTH[Number(m[2]) - 1]}-${m[1]}` : '';
}
const num = (v) => Number(Math.abs(v) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const money = (v) => `₹${num(v)}`;
export const qtyText = (qty, unit) => `${Number(qty).toLocaleString('en-IN', { maximumFractionDigits: 3 })}${unit ? ` ${unit}` : ''}`;

const STYLE = `@page { size: A4; margin: 12mm; }
body { font-family: Arial, Helvetica, sans-serif; font-size: 11px; color: #111; margin: 0; }
h1 { font-size: 16px; margin: 0; text-align: center; }
h2 { font-size: 13px; margin: 6px 0 2px; text-align: center; }
p.sub { text-align: center; margin: 0 0 10px; color: #444; }
table { width: 100%; border-collapse: collapse; margin-bottom: 10px; }
th, td { border-bottom: 1px solid #ddd; padding: 4px 5px; text-align: left; vertical-align: top; }
th { background: #f2f2f2; border-bottom: 1px solid #999; }
td.n, th.n { text-align: right; white-space: nowrap; }
tr.total td { font-weight: bold; border-top: 1px solid #999; }
p.note { color: #666; margin-top: 10px; }`;
const page = (company, title, sub, body) =>
  `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${STYLE}</style></head><body>
<h1>${escapeHtml(company)}</h1>
<h2>${escapeHtml(title)}</h2>
<p class="sub">${escapeHtml(sub)}</p>
${body}
</body></html>`;

export function plHtml({ companyName, from, to, pl }) {
  const rows = pl.groups.map((l) => `<tr><td>${escapeHtml(l.name)}</td><td class="n">${l.amount < 0 ? num(l.amount) : ''}</td><td class="n">${l.amount > 0 ? num(l.amount) : ''}</td></tr>`).join('\n');
  const result = `<tr class="total"><td>${pl.net >= 0 ? 'Net profit' : 'Net loss'}</td><td class="n"></td><td class="n">${num(pl.net)}</td></tr>`;
  const gross = pl.gross === null ? '' : `<tr><td>${pl.gross >= 0 ? 'Gross profit' : 'Gross loss'}</td><td class="n"></td><td class="n">${num(pl.gross)}</td></tr>`;
  return page(
    companyName,
    'Profit & Loss A/c',
    `${showDate(from)} to ${showDate(to)}`,
    `<table><thead><tr><th>Particulars</th><th class="n">Expenses (Dr)</th><th class="n">Income (Cr)</th></tr></thead><tbody>${rows}${gross}${result}</tbody></table>`,
  );
}

export function bsHtml({ companyName, asOn, bs }) {
  const side = (title, list, total) =>
    `<table><thead><tr><th>${title}</th><th class="n">Amount</th></tr></thead><tbody>${list
      .map((l) => `<tr><td>${escapeHtml(l.name)}</td><td class="n">${num(l.amount)}</td></tr>`)
      .join('\n')}<tr class="total"><td>Total</td><td class="n">${num(total)}</td></tr></tbody></table>`;
  return page(companyName, 'Balance Sheet', `as at ${showDate(asOn)}`, side('Liabilities', bs.liabilities, bs.totalLiabilities) + side('Assets', bs.assets, bs.totalAssets));
}

// items: [{ name, group, opening, inward, outward, qty (closing), unit, value, godowns: [{ godown, qty }] | null }]
// Like Tally's Stock Summary: opening, inward, outward, closing of the period (+ godown-wise closing).
export function stockHtml({ companyName, from, to, items, showValue, title = 'Stock level' }) {
  const moves = items.some((i) => i.inward !== null && i.inward !== undefined);
  const q = (v, unit) => (v === null || v === undefined ? '' : escapeHtml(qtyText(v, unit)));
  const rows = items
    .map((i) => {
      const gd = i.godowns?.length ? i.godowns.map((g) => `${escapeHtml(g.godown)}: ${escapeHtml(qtyText(g.qty, i.unit))}`).join('<br>') : '';
      return `<tr><td>${escapeHtml(i.name)}</td><td>${escapeHtml(i.group)}</td><td class="n">${q(i.opening, i.unit)}</td>${
        moves ? `<td class="n">${q(i.inward, i.unit)}</td><td class="n">${q(i.outward, i.unit)}</td>` : ''
      }<td class="n">${q(i.qty, i.unit)}</td><td>${gd}</td>${showValue ? `<td class="n">${num(i.value)}</td>` : ''}</tr>`;
    })
    .join('\n');
  const total = items.reduce((s, i) => s + i.value, 0);
  const cols = 5 + (moves ? 2 : 0);
  return page(
    companyName,
    title,
    `${showDate(from)} to ${showDate(to)}`,
    `<table><thead><tr><th>Item</th><th>Group</th><th class="n">Opening</th>${moves ? '<th class="n">Inward</th><th class="n">Outward</th>' : ''}<th class="n">Closing</th><th>Godown-wise (closing)</th>${
      showValue ? '<th class="n">Value</th>' : ''
    }</tr></thead><tbody>${rows}${
      showValue ? `<tr class="total"><td>Total (${items.length} items)</td>${'<td></td>'.repeat(cols - 1)}<td class="n">${num(total)}</td></tr>` : ''
    }</tbody></table>`,
  );
}

// The sales bills of a period as one A4 list (oldest first) with the total.
export function billListHtml({ companyName, from, to, bills }) {
  const rows = [...bills].sort((a, b) => (a.date === b.date ? (a.masterId ?? 0) - (b.masterId ?? 0) : a.date.localeCompare(b.date)));
  const total = rows.reduce((sum, b) => sum + b.amount, 0);
  const line = (b, i) => `<tr><td>${i + 1}</td><td>${showDate(b.date)}</td><td>${escapeHtml(b.voucherNo)}</td><td>${escapeHtml(b.party)}</td><td>${escapeHtml(b.voucherType)}</td><td class="n">${num(b.amount)}</td></tr>`;
  return page(
    companyName,
    'Sales bills (bill-wise)',
    `${showDate(from)} to ${showDate(to)}`,
    `<table><thead><tr><th>#</th><th>Date</th><th>Bill no.</th><th>Party</th><th>Type</th><th class="n">Amount</th></tr></thead><tbody>${rows.map(line).join('\n')}<tr class="total"><td></td><td></td><td></td><td>Total (${rows.length} bills)</td><td></td><td class="n">${num(total)}</td></tr></tbody></table>`,
  );
}

// ---------------------------------------------------------------- what the service calls

export function createReportsSource(client) {
  return {
    async report(config, company, report, from, to) {
      return parseReportLines(await client.postXml(config, reportRequest(company, report, from, to)));
    },
    // For the PDF: Tally's report with its sub-groups / ledgers (Balance Sheet, P&L).
    async tallyLines(config, company, report, from, to) {
      return parseTallyLines(await client.postXml(config, tallyLookRequest(company, report, from, to)), report);
    },
    // For the PDF: Tally's Stock Summary (opening / inwards / outwards / closing).
    async stockSummary(config, company, from, to) {
      return parseStockSummary(await client.postXml(config, tallyLookRequest(company, 'stock', from, to)));
    },
    async stockItems(config, company, from, to) {
      return parseStockItems(await client.postXml(config, stockItemsRequest(company, from, to)));
    },
    async godowns(config, company, item, from, to) {
      return parseGodowns(await client.postXml(config, godownRequest(company, item, from, to)));
    },
    async periodBills(config, company, from, to) {
      return parseBills(await client.postXml(config, periodBillsRequest(company, from, to)));
    },
    async bills(config, company, number) {
      return parseBills(await client.postXml(config, billRequest(company, number)));
    },
  };
}
