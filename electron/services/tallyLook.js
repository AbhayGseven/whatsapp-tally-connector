// PDFs that look like TallyPrime's own reports (used by Reports with AI and Customer Requests).
//
// The figures come from Tally (read-only): Balance Sheet, Profit and Loss and Stock Summary are
// Tally's own reports exported as XML - the same lines, order and amounts Tally shows - and
// laid out here the way Tally prints them. The ledger and the bill list are made from the
// vouchers the features already read, laid out like Tally's "Ledger Vouchers" and "Voucher
// Register". No TDL is added to Tally and nothing is written to it.
import { TallyError, childText, decodeXml, tallyErrorIn } from './tallyApi.js';

const escapeXml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);
const esc = escapeXml;

// ---------------------------------------------------------------- requests

// A standard Tally report as XML. detailed: sub-groups / ledgers under each group (Tally's
// "Detailed" view, Alt+F5). Stock Summary: with opening, inwards, outwards and closing.
export function tallyLookRequest(company, kind, from, to) {
  const id = { bs: 'Balance Sheet', pl: 'Profit and Loss', stock: 'Stock Summary' }[kind];
  if (!id) throw new TallyError(`Unknown report: ${kind}`);
  const stockColumns =
    kind === 'stock'
      ? '<DSPSHOWOPENING>Yes</DSPSHOWOPENING><DSPSHOWINWARDS>Yes</DSPSHOWINWARDS><DSPSHOWOUTWARDS>Yes</DSPSHOWOUTWARDS><DSPSHOWCLOSING>Yes</DSPSHOWCLOSING>'
      : '';
  return `<ENVELOPE>
  <HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Data</TYPE><ID>${id}</ID></HEADER>
  <BODY><DESC>
    <STATICVARIABLES>
      <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
      <SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>
      <SVFROMDATE TYPE="Date">${from}</SVFROMDATE><SVTODATE TYPE="Date">${to}</SVTODATE>
      <EXPLODEFLAG>Yes</EXPLODEFLAG>${stockColumns}
    </STATICVARIABLES>
  </DESC></BODY>
</ENVELOPE>`;
}

// ---------------------------------------------------------------- reading Tally's report XML

function check(xml) {
  const text = String(xml ?? '');
  const error = tallyErrorIn(text);
  if (error) throw new TallyError(`Tally: ${error}`);
  return text;
}
const amount = (text) => {
  const t = String(text ?? '').trim();
  if (!t) return null;
  const n = Number(t.replace(/,/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
};

// Each line of a Tally report in order: { name, wrapped (inside <BSNAME> etc. = a sub-line in
// the P&L / stock), part (the XML up to the next line: its amounts) }.
function reportLines(xml) {
  const text = check(xml);
  const found = [...text.matchAll(/<DSPACCNAME>([\s\S]*?)<\/DSPACCNAME>/gi)];
  return found
    .map((m, i) => {
      const before = text.slice(i ? found[i - 1].index + found[i - 1][0].length : 0, m.index);
      const wrapped = /<(?!ENVELOPE\b)[A-Z0-9_]+>\s*$/i.test(before);
      const end = i + 1 < found.length ? found[i + 1].index : text.length;
      return { name: decodeXml(childText(m[1], 'DSPDISPNAME')).trim(), wrapped, part: text.slice(m.index + m[0].length, end) };
    })
    .filter((l) => l.name);
}

// Tally's primary groups: shown in the Balance Sheet even without a balance (as Tally does).
const PRIMARY = new Set(
  ['Capital Account', 'Loans (Liability)', 'Current Liabilities', 'Fixed Assets', 'Investments', 'Current Assets', 'Branch / Divisions', 'Suspense A/c', 'Misc. Expenses (ASSET)', 'Profit & Loss A/c'].map((n) =>
    n.toLowerCase(),
  ),
);

// Balance Sheet / P&L -> [{ name, level: 'main' | 'sub', amount: number | null }] (Tally's sign:
// in the Balance Sheet liabilities are negative, assets positive; in the P&L income positive,
// expenses negative). Sub-lines without an amount are left out (Tally hides them too).
export function parseTallyLines(xml, kind) {
  const out = [];
  for (const l of reportLines(xml)) {
    const main = amount(childText(l.part, 'BSMAINAMT'));
    const sub = amount(childText(l.part, 'BSSUBAMT') || childText(l.part, 'PLSUBAMT'));
    let level;
    if (main !== null) level = 'main';
    else if (sub !== null) level = 'sub';
    else if (kind === 'pl') level = l.wrapped ? null : 'main';
    else level = PRIMARY.has(l.name.toLowerCase()) ? 'main' : null;
    if (!level) continue;
    out.push({ name: l.name, level, amount: level === 'main' ? main : sub });
  }
  if (!out.length) throw new TallyError('Tally sent the report without any lines.');
  return out;
}

// "120 Bags" / "-82 Pcs" -> { qty, unit }; '' -> null.
function qtyOf(text) {
  const t = String(text ?? '').trim();
  if (!t) return null;
  const m = t.match(/^(-?[\d,]*\.?\d+)\s*(.*)$/);
  return m ? { qty: Number(m[1].replace(/,/g, '')) || 0, unit: m[2].trim() } : null;
}
const COLS = {
  opening: ['DSPOPQTY', 'DSPOPRATE', 'DSPOPAMTA'],
  inward: ['DSPINQTY', 'DSPINRATE', 'DSPDRAMTA'],
  outward: ['DSPOUTQTY', 'DSPOUTRATE', 'DSPNETTCRAMTA'],
  closing: ['DSPCLQTY', 'DSPCLRATE', 'DSPCLAMTA'],
};

// Stock Summary -> [{ name, level, opening, inward, outward, closing }], each part
// { qty: { qty, unit } | null, rate, value } (rate / value always positive or null). Lines with
// nothing at all are left out.
export function parseStockSummary(xml) {
  const out = [];
  for (const l of reportLines(xml)) {
    const row = { name: l.name, level: l.wrapped ? 'sub' : 'main' };
    let any = false;
    for (const [key, [q, r, v]] of Object.entries(COLS)) {
      const value = amount(childText(l.part, v));
      const rate = amount(childText(l.part, r));
      row[key] = { qty: qtyOf(childText(l.part, q)), rate: rate === null ? null : Math.abs(rate), value: value === null ? null : Math.abs(value) };
      if (row[key].qty || value !== null) any = true;
    }
    if (any) out.push(row);
  }
  return out;
}

// ---------------------------------------------------------------- the look

const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// Tally's date: 1-Apr-26.
export function tallyDay(ymd) {
  const m = String(ymd ?? '').match(/^(\d{4})(\d{2})(\d{2})$/);
  return m ? `${Number(m[3])}-${MONTH[Number(m[2]) - 1]}-${m[1].slice(2)}` : '';
}
// Tally's amounts: 5,79,800.00; a negative one as (-)5,79,800.00; null / 0 as blank.
export function tallyAmount(v, { zero = false } = {}) {
  if (v === null || v === undefined || (!zero && Math.abs(v) < 0.005)) return '';
  const text = Math.abs(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return v < 0 ? `(-)${text}` : text;
}
const tallyQty = (q) => {
  if (!q) return '';
  const text = Math.abs(q.qty).toLocaleString('en-IN', { maximumFractionDigits: 3 });
  return `${q.qty < 0 ? '(-)' : ''}${text}${q.unit ? ` ${esc(q.unit)}` : ''}`;
};

const STYLE = `@page { size: A4; margin: 10mm; }
* { box-sizing: border-box; }
body { font-family: Arial, Helvetica, sans-serif; font-size: 10px; color: #000; margin: 0; }
.head { text-align: center; margin-bottom: 8px; }
.head .co { font-size: 13px; font-weight: bold; }
.head .title { font-size: 11px; font-weight: bold; margin-top: 6px; }
.head .sub { font-size: 10px; margin-top: 2px; }
table.t { width: 100%; border-collapse: collapse; }
table.t th { font-weight: bold; padding: 3px 4px; border-top: 1px solid #000; border-bottom: 1px solid #000; vertical-align: bottom; }
table.t td { padding: 2px 4px; vertical-align: top; }
table.t .n { text-align: right; white-space: nowrap; }
table.t th.l, table.t td.l { text-align: left; }
table.t .side { border-left: 1px solid #000; }
tr.main td.name { font-weight: bold; }
tr.sub td.name { padding-left: 16px; font-style: italic; }
tr.sub td.n { font-style: italic; }
td.subamt { font-style: italic; }
td.gm { font-weight: bold; }
td.gs { padding-left: 16px; font-style: italic; }
tr.total td { font-weight: bold; border-top: 1px solid #000; border-bottom: 1px solid #000; }
tr.line td { border-top: 1px solid #000; }
p.note { margin-top: 10px; font-size: 9px; }`;

const head = (company, title, sub, extra = '') =>
  `<div class="head"><div class="co">${esc(company)}</div><div class="title">${esc(title)}</div>${extra}${sub ? `<div class="sub">${esc(sub)}</div>` : ''}</div>`;
const pageOf = (body) => `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${STYLE}</style></head><body>${body}</body></html>`;
const period = (from, to) => `${from === '19000101' ? 'Beginning' : tallyDay(from)} to ${tallyDay(to)}`;

// ---------------------------------------------------------------- Balance Sheet

// Liabilities are Tally's lines up to "Profit & Loss A/c", assets the rest (Tally's own order).
// Without that line: by the sign of each group (Tally: negative = liability).
export function splitBalanceSheet(lines) {
  const groups = [];
  for (const l of lines) {
    if (l.level === 'main' || !groups.length) groups.push({ ...l, subs: [] });
    else groups.at(-1).subs.push(l);
  }
  const plAt = groups.findIndex((g) => /^profit\s*&\s*loss/i.test(g.name));
  const liabilities = [];
  const assets = [];
  groups.forEach((g, i) => {
    const isDiff = /^diff/i.test(g.name);
    let liability;
    if (plAt >= 0 && !isDiff) liability = i <= plAt;
    else liability = (g.amount ?? 0) < 0 || (g.amount === null && i <= plAt);
    (liability ? liabilities : assets).push(g);
  });
  // Shown the way Tally shows them: liabilities as credit (positive), assets as debit (positive).
  const show = (list, sign) => list.map((g) => ({ ...g, amount: g.amount === null ? null : g.amount * sign, subs: g.subs.map((s) => ({ ...s, amount: s.amount * sign })) }));
  const total = (list) => Math.round(list.reduce((s, g) => s + (g.amount ?? 0), 0) * 100) / 100;
  const l = show(liabilities, -1);
  const a = show(assets, 1);
  return { liabilities: l, assets: a, totalLiabilities: total(l), totalAssets: total(a) };
}

const flat = (groups) => groups.flatMap((g) => [{ ...g, level: 'main' }, ...g.subs.map((s) => ({ ...s, level: 'sub' }))]);

export function balanceSheetHtml({ companyName, asOn, lines }) {
  const bs = splitBalanceSheet(lines);
  const left = flat(bs.liabilities);
  const right = flat(bs.assets);
  // One side's three cells: name, sub-amount (italic), group amount.
  const cells = (r, side = '') =>
    r
      ? `<td class="l${side} ${r.level === 'sub' ? 'gs' : 'gm'}">${esc(r.name)}</td><td class="n subamt">${r.level === 'sub' ? tallyAmount(r.amount) : ''}</td><td class="n">${r.level === 'main' ? tallyAmount(r.amount) : ''}</td>`
      : `<td class="l${side}"></td><td></td><td></td>`;
  const rows = [];
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) rows.push(`<tr>${cells(left[i])}${cells(right[i], ' side')}</tr>`);
  const on = esc(tallyDay(asOn));
  return pageOf(`${head(companyName, 'Balance Sheet', `as at ${tallyDay(asOn)}`)}
<table class="t">
<colgroup><col style="width:30%"><col style="width:10%"><col style="width:10%"><col style="width:30%"><col style="width:10%"><col style="width:10%"></colgroup>
<thead><tr><th class="l">Liabilities</th><th></th><th class="n">as at ${on}</th><th class="l side">Assets</th><th></th><th class="n">as at ${on}</th></tr></thead>
<tbody>
${rows.join('\n')}
<tr class="total"><td class="l">Total</td><td></td><td class="n">${tallyAmount(bs.totalLiabilities, { zero: true })}</td><td class="l side">Total</td><td></td><td class="n">${tallyAmount(bs.totalAssets, { zero: true })}</td></tr>
</tbody></table>`);
}

// ---------------------------------------------------------------- Profit & Loss

// Tally's lines in Tally's order (Sales Accounts, Cost of Sales, ... Indirect Expenses) with its
// sub-lines, then Nett Profit / Loss (Tally's own line when it sends one, else the groups added
// up: income positive, expenses negative).
export function profitLossHtml({ companyName, from, to, lines }) {
  const net = lines.find((l) => l.level === 'main' && /^nett?\s+(profit|loss)/i.test(l.name));
  const counted = lines.filter((l) => l.level === 'main' && !/^(gross|nett?)\s+(profit|loss)/i.test(l.name));
  const result = net ? (/loss/i.test(net.name) ? -Math.abs(net.amount ?? 0) : Math.abs(net.amount ?? 0)) : Math.round(counted.reduce((s, l) => s + (l.amount ?? 0), 0) * 100) / 100;
  const rows = lines
    .filter((l) => l !== net)
    .map((l) =>
      l.level === 'sub'
        ? `<tr class="sub"><td class="name l">${esc(l.name)}</td><td class="n">${tallyAmount(Math.abs(l.amount))}</td><td></td></tr>`
        : `<tr class="main"><td class="name l">${esc(l.name)}</td><td></td><td class="n">${l.amount === null ? '' : tallyAmount(Math.abs(l.amount))}</td></tr>`,
    )
    .join('\n');
  const body = `${head(companyName, 'Profit & Loss A/c', period(from, to))}
<table class="t">
<colgroup><col style="width:60%"><col style="width:20%"><col style="width:20%"></colgroup>
<thead><tr><th class="l">Particulars</th><th></th><th class="n">${esc(period(from, to))}</th></tr></thead>
<tbody>
${rows}
<tr class="total"><td class="l">${result >= 0 ? 'Nett Profit' : 'Nett Loss'}</td><td></td><td class="n">${tallyAmount(Math.abs(result), { zero: true })}</td></tr>
</tbody></table>`;
  return pageOf(body);
}

// ---------------------------------------------------------------- Stock Summary

// Like Tally's Stock Summary (Detailed): Opening / Inwards / Outwards / Closing Balance, each
// Quantity, Rate, Value (showValue false: quantities only), Grand Total of the values.
export function stockSummaryHtml({ companyName, from, to, rows, showValue = true }) {
  const parts = ['opening', 'inward', 'outward', 'closing'];
  const label = { opening: 'Opening Balance', inward: 'Inwards', outward: 'Outwards', closing: 'Closing Balance' };
  const per = showValue ? 3 : 1;
  const cell = (p) => `<td class="n">${tallyQty(p.qty)}</td>${showValue ? `<td class="n">${tallyAmount(p.rate)}</td><td class="n">${tallyAmount(p.value)}</td>` : ''}`;
  const lines = rows.map((r) => `<tr class="${r.level === 'sub' ? 'sub' : 'item'}"><td class="name l">${esc(r.name)}</td>${parts.map((k) => cell(r[k])).join('')}</tr>`).join('\n');
  const top = rows.filter((r) => r.level === 'main');
  const sum = (k) => Math.round(top.reduce((s, r) => s + (r[k].value ?? 0), 0) * 100) / 100;
  const total = showValue
    ? `<tr class="total"><td class="l">Grand Total</td>${parts.map((k) => `<td></td><td></td><td class="n">${tallyAmount(sum(k))}</td>`).join('')}</tr>`
    : '';
  const sub = showValue ? '<th class="n">Quantity</th><th class="n">Rate</th><th class="n">Value</th>' : '<th class="n">Quantity</th>';
  const body = `${head(companyName, 'Stock Summary', period(from, to))}
<table class="t">
<thead><tr><th class="l" rowspan="2">Particulars</th>${parts.map((k) => `<th colspan="${per}" style="text-align:center">${label[k]}</th>`).join('')}</tr>
<tr>${parts.map(() => sub).join('')}</tr></thead>
<tbody>
${lines}
${total}
</tbody></table>`;
  return pageOf(body).replace('@page { size: A4; margin: 10mm; }', `@page { size: A4 ${showValue ? 'landscape' : 'portrait'}; margin: 10mm; }`);
}

// ---------------------------------------------------------------- Voucher Register (bill list)

// rows: [{ date, particulars, voucherType, voucherNo, debit, credit }] (oldest first).
export function voucherRegisterHtml({ companyName, title, sub = '', from, to, rows }) {
  const debit = rows.reduce((s, r) => s + (r.debit || 0), 0);
  const credit = rows.reduce((s, r) => s + (r.credit || 0), 0);
  const line = (r) =>
    `<tr><td class="l">${tallyDay(r.date)}</td><td class="name l">${esc(r.particulars)}</td><td class="l">${esc(r.voucherType)}</td><td class="l">${esc(r.voucherNo)}</td><td class="n">${tallyAmount(r.debit)}</td><td class="n">${tallyAmount(r.credit)}</td></tr>`;
  const body = `${head(companyName, title, period(from, to), sub ? `<div class="sub">${esc(sub)}</div>` : '')}
<table class="t">
<colgroup><col style="width:11%"><col style="width:39%"><col style="width:14%"><col style="width:10%"><col style="width:13%"><col style="width:13%"></colgroup>
<thead><tr><th class="l">Date</th><th class="l">Particulars</th><th class="l">Vch Type</th><th class="l">Vch No.</th><th class="n">Debit Amount</th><th class="n">Credit Amount</th></tr></thead>
<tbody>
${rows.map(line).join('\n')}
<tr class="total"><td></td><td class="l">Total (${rows.length})</td><td></td><td></td><td class="n">${tallyAmount(debit)}</td><td class="n">${tallyAmount(credit)}</td></tr>
</tbody></table>`;
  return pageOf(body);
}

// ---------------------------------------------------------------- Ledger Vouchers

// statement: buildStatement() of Customer Requests (Tally's sign: negative = Dr); rows may carry
// `particulars` (the other ledger of the voucher). Like Tally's Ledger Vouchers: To (Dr) / By
// (Cr), Opening Balance, Current Total, Closing Balance.
export function ledgerVouchersHtml({ companyName, ledger, statement: s, tallyClosing = null }) {
  const dc = (v) => ({ debit: v < 0 ? -v : 0, credit: v > 0 ? v : 0 });
  const open = dc(s.opening);
  const close = dc(s.closing);
  const line = (r) =>
    `<tr><td class="l">${tallyDay(r.date)}</td><td class="l">${r.debit ? 'To' : 'By'}</td><td class="name l">${esc(r.particulars || ledger)}</td><td class="l">${esc(r.voucherType)}</td><td class="l">${esc(r.voucherNo)}</td><td class="n">${tallyAmount(r.debit)}</td><td class="n">${tallyAmount(r.credit)}</td></tr>`;
  const total = (label, d, c, cls = 'line') => `<tr class="${cls}"><td></td><td></td><td class="l"><b>${label}</b></td><td></td><td></td><td class="n"><b>${tallyAmount(d)}</b></td><td class="n"><b>${tallyAmount(c)}</b></td></tr>`;
  const mismatch = tallyClosing !== null && s.allDates !== undefined && Math.abs(tallyClosing - s.allDates) >= 0.5;
  const body = `${head(companyName, `Ledger: ${ledger}`, period(s.from, s.to), '<div class="sub">Ledger Account</div>')}
<table class="t">
<colgroup><col style="width:10%"><col style="width:4%"><col style="width:38%"><col style="width:12%"><col style="width:10%"><col style="width:13%"><col style="width:13%"></colgroup>
<thead><tr><th class="l">Date</th><th colspan="2" class="l">Particulars</th><th class="l">Vch Type</th><th class="l">Vch No.</th><th class="n">Debit</th><th class="n">Credit</th></tr></thead>
<tbody>
${s.from === '19000101' ? '' : `<tr><td class="l">${tallyDay(s.from)}</td><td></td><td class="name l"><b>Opening Balance</b></td><td></td><td></td><td class="n"><b>${tallyAmount(open.debit)}</b></td><td class="n"><b>${tallyAmount(open.credit)}</b></td></tr>`}
${s.rows.map(line).join('\n')}
${total('Current Total :', s.debit, s.credit)}
${total('Closing Balance :', close.debit, close.credit, 'total')}
</tbody></table>
${mismatch ? `<p class="note"><b>Note:</b> some entries of this account (for example journals) could not be listed here. Balance as per Tally: ${esc(tallyAmount(Math.abs(tallyClosing), { zero: true }))} ${tallyClosing < 0 ? 'Dr' : 'Cr'}.</p>` : ''}`;
  return pageOf(body);
}
