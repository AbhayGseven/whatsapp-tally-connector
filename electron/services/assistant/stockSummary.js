// AI Assistant - Stock Summary laid out like TallyPrime's own "Stock Summary":
// per item Opening / Inwards / Outwards / Closing, each with Quantity, Rate and Value, the items
// under their stock group (with the group's totals) and a grand total.
//
// Read from Tally (read-only):
//   closing   the stock items as on the last day (the Reports with AI request, unchanged)
//   opening   the same request as on the day before the period: its closing is the opening
//   moves     the period's vouchers with their stock lines (quantity and amount of every item
//             in and out). Optional, cancelled and deleted vouchers and orders (Sales / Purchase
//             Order) are left out, as Tally does for stock. If Tally cannot give them, the
//             quantities in / out of the item list are used and the in / out values stay empty.
import { attr, childText, tallyErrorIn, TallyError } from '../tallyApi.js';
import { amountOf } from '../outstanding/tallyBills.js';
import { quantityOf, showDate } from '../reportsAi/tallyReports.js';
import { baseTypeOf } from '../voucherApproval/voucherPrint.js';

const escapeXml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);
const yes = (text) => /^\s*yes\s*$/i.test(String(text ?? ''));
const NO_STOCK_TYPES = new Set(['sales order', 'purchase order']);

// 'YYYYMMDD' -> the day before, 'YYYYMMDD'.
export function dayBefore(ymd) {
  const d = new Date(Date.UTC(Number(ymd.slice(0, 4)), Number(ymd.slice(4, 6)) - 1, Number(ymd.slice(6, 8))) - 86_400_000);
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
}

export function stockMovesRequest(company, from, to) {
  return `<ENVELOPE>
  <HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>WATCAsStockMoves</ID></HEADER>
  <BODY><DESC>
    <STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT><SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY><SVFROMDATE TYPE="Date">${from}</SVFROMDATE><SVTODATE TYPE="Date">${to}</SVTODATE></STATICVARIABLES>
    <TDL><TDLMESSAGE><COLLECTION NAME="WATCAsStockMoves" ISMODIFY="No"><TYPE>Voucher</TYPE>
      <FETCH>DATE, VOUCHERTYPENAME, ISOPTIONAL, ISCANCELLED, ISDELETED, ALLINVENTORYENTRIES, INVENTORYENTRIES, INVENTORYENTRIESIN, INVENTORYENTRIESOUT</FETCH></COLLECTION></TDLMESSAGE></TDL>
  </DESC></BODY>
</ENVELOPE>`;
}

const withoutLists = (text) => {
  let out = text;
  let before;
  do {
    before = out;
    out = out.replace(/<([A-Z0-9_.]+\.LIST)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  } while (out !== before);
  return out;
};

// Every stock line of a voucher list: [{ item, inward, qty, value }] (qty and value >= 0).
// types: Tally's voucher types, so that a renamed "Sales Order" type is known as an order.
export function parseStockMoves(xml, types = []) {
  const text = String(xml ?? '');
  const error = tallyErrorIn(text);
  if (error) throw new TallyError(`Tally: ${error}`);
  const out = [];
  for (const match of text.matchAll(/(<VOUCHER\b[^>]*>)([\s\S]*?)<\/VOUCHER>/gi)) {
    const [, openTag, body] = match;
    const top = withoutLists(body);
    if (yes(childText(top, 'ISOPTIONAL')) || yes(childText(top, 'ISCANCELLED')) || yes(childText(top, 'ISDELETED'))) continue;
    const type = childText(top, 'VOUCHERTYPENAME') || attr(openTag, 'VCHTYPE') || '';
    if (NO_STOCK_TYPES.has(String(baseTypeOf(type, types) || type).toLowerCase())) continue;
    const lists = (name) => [...body.matchAll(new RegExp(`<${name}\\.LIST\\b[^>]*>([\\s\\S]*?)<\\/${name}\\.LIST>`, 'gi'))].map((m) => withoutLists(m[1]));
    const all = lists('ALLINVENTORYENTRIES');
    const lines = [
      ...(all.length ? all : lists('INVENTORYENTRIES')).map((l) => ({ l, inward: yes(childText(l, 'ISDEEMEDPOSITIVE')) })),
      ...lists('INVENTORYENTRIESIN').map((l) => ({ l, inward: true })),
      ...lists('INVENTORYENTRIESOUT').map((l) => ({ l, inward: false })),
    ];
    for (const { l, inward } of lines) {
      const item = childText(l, 'STOCKITEMNAME').trim();
      if (!item) continue;
      const qty = Math.abs(quantityOf(childText(l, 'ACTUALQTY') || childText(l, 'BILLEDQTY')).qty);
      const value = Math.abs(amountOf(childText(l, 'AMOUNT')));
      out.push({ item, inward, qty, value });
    }
  }
  return out;
}

const round = (n, d = 3) => Math.round(n * 10 ** d) / 10 ** d;
const rateOf = (qty, value) => (qty && value !== null ? Math.abs(value / qty) : null);
// Tally's item list gives the closing value without its sign: negative stock -> negative value.
const signed = (qty, value) => (qty < 0 ? -Math.abs(value ?? 0) : Math.abs(value ?? 0));

// closing / opening: item lists (parseStockItems); moves: parseStockMoves or null (not readable).
// -> { rows: [{ name, group, unit, opening, inward, outward, closing }], groups, total }
//    every part is { qty, rate, value } (value null = not known).
export function buildStockSummary({ closing, opening, moves }) {
  const openBy = new Map(opening.map((i) => [i.name.toLowerCase(), i]));
  const moveBy = new Map();
  for (const m of moves ?? []) {
    const k = m.item.toLowerCase();
    const cur = moveBy.get(k) ?? { inQty: 0, inValue: 0, outQty: 0, outValue: 0 };
    if (m.inward) {
      cur.inQty += m.qty;
      cur.inValue += m.value;
    } else {
      cur.outQty += m.qty;
      cur.outValue += m.value;
    }
    moveBy.set(k, cur);
  }
  const part = (qty, value) => ({ qty: round(qty), rate: rateOf(qty, value), value: value === null ? null : round(value, 2) });
  const rows = closing.map((c) => {
    const k = c.name.toLowerCase();
    const o = openBy.get(k);
    const m = moveBy.get(k);
    // Quantities in / out: Tally's own item totals when it gives them, else the voucher lines.
    const inQty = c.inward ?? m?.inQty ?? 0;
    const outQty = c.outward ?? m?.outQty ?? 0;
    const openQty = o ? o.qty : round(c.qty - inQty + outQty);
    return {
      name: c.name,
      group: c.group && c.group.toLowerCase() !== 'primary' ? c.group : '',
      unit: c.unit,
      opening: part(openQty, o ? signed(o.qty, o.value) : null),
      inward: part(inQty, moves ? (m?.inValue ?? 0) : null),
      outward: part(outQty, moves ? (m?.outValue ?? 0) : null),
      closing: part(c.qty, signed(c.qty, c.value)),
    };
  });
  const sum = (list, key) => {
    const known = list.filter((r) => r[key].value !== null);
    return known.length ? round(known.reduce((s, r) => s + r[key].value, 0), 2) : null;
  };
  const totals = (list) => ({ opening: sum(list, 'opening'), inward: sum(list, 'inward'), outward: sum(list, 'outward'), closing: sum(list, 'closing') });
  const names = [...new Set(rows.map((r) => r.group))].sort((a, b) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b, undefined, { sensitivity: 'base' })));
  const groups = names.map((name) => {
    const items = rows.filter((r) => r.group === name).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
    return { name, items, totals: totals(items) };
  });
  return { rows, groups, total: totals(rows), valuesIn: moves !== null };
}

const escapeHtml = escapeXml;
const money = (v) => (v === null || v === undefined ? '' : `${v < 0 ? '-' : ''}${Math.abs(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const qty = (v, unit) => (v ? `${Number(v).toLocaleString('en-IN', { maximumFractionDigits: 3 })}${unit ? ` ${unit}` : ''}` : '');
const rate = (v) => (v ? Math.abs(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '');

const STYLE = `@page { size: A4; margin: 10mm 8mm; }
body { font-family: Arial, Helvetica, sans-serif; font-size: 8.5px; color: #111; margin: 0; }
h1 { font-size: 14px; margin: 0; text-align: center; }
h2 { font-size: 11.5px; margin: 4px 0 2px; text-align: center; }
p.sub { text-align: center; margin: 0 0 8px; color: #444; }
table { width: 100%; border-collapse: collapse; }
th, td { padding: 3px 3px; border-bottom: 1px solid #e2e2e2; text-align: right; white-space: nowrap; }
th { background: #f2f2f2; font-weight: bold; }
th.part { text-align: center; border-left: 1px solid #ccc; border-bottom: 1px solid #ccc; }
td.first, th.first { text-align: left; white-space: normal; }
td.b, th.b { border-left: 1px solid #ddd; }
tr.group td { font-weight: bold; background: #fafafa; }
tr.item td.first { padding-left: 12px; }
tr.total td { font-weight: bold; border-top: 1.5px solid #555; border-bottom: 1.5px solid #555; }
p.note { color: #666; margin-top: 8px; }`;

// The PDF: Tally's Stock Summary columns, items under their stock group.
export function stockSummaryHtml({ companyName, from, to, summary }) {
  const cells = (p, unit, { qtyShown = true } = {}) =>
    `<td class="b">${qtyShown ? escapeHtml(qty(p.qty, unit)) : ''}</td><td>${qtyShown ? rate(p.rate) : ''}</td><td>${money(p.value)}</td>`;
  const totalCells = (t) => ['opening', 'inward', 'outward', 'closing'].map((k) => `<td class="b"></td><td></td><td>${money(t[k])}</td>`).join('');
  const lines = [];
  for (const g of summary.groups) {
    if (g.name) lines.push(`<tr class="group"><td class="first">${escapeHtml(g.name)}</td>${totalCells(g.totals)}</tr>`);
    for (const r of g.items) {
      lines.push(
        `<tr class="${g.name ? 'item' : ''}"><td class="first">${escapeHtml(r.name)}</td>${cells(r.opening, r.unit)}${cells(r.inward, r.unit)}${cells(r.outward, r.unit)}${cells(r.closing, r.unit)}</tr>`,
      );
    }
  }
  const head = `<tr><th class="first" rowspan="2">Particulars</th><th class="part" colspan="3">Opening Balance</th><th class="part" colspan="3">Inwards</th><th class="part" colspan="3">Outwards</th><th class="part" colspan="3">Closing Balance</th></tr>
<tr>${'<th class="b">Quantity</th><th>Rate</th><th>Value</th>'.repeat(4)}</tr>`;
  const note = summary.valuesIn ? '' : '<p class="note">Inwards / Outwards values could not be read from Tally: only the quantities are shown.</p>';
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${STYLE}</style></head><body>
<h1>${escapeHtml(companyName)}</h1>
<h2>Stock Summary</h2>
<p class="sub">${escapeHtml(showDate(from))} to ${escapeHtml(showDate(to))}</p>
<table><thead>${head}</thead><tbody>
${lines.join('\n')}
<tr class="total"><td class="first">Grand Total</td>${totalCells(summary.total)}</tr>
</tbody></table>
${note}
</body></html>`;
}
