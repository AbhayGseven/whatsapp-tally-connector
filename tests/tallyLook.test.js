// PDFs laid out like TallyPrime's reports, from XML shaped like TallyPrime's own export.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  balanceSheetHtml,
  ledgerVouchersHtml,
  parseStockSummary,
  parseTallyLines,
  profitLossHtml,
  splitBalanceSheet,
  stockSummaryHtml,
  tallyAmount,
  tallyLookRequest,
  voucherRegisterHtml,
} from '../electron/services/tallyLook.js';
import { buildStatement, parsePartyVouchers } from '../electron/services/customerRequests/tallyRequests.js';

const bsLine = (name, sub, main) => ` <BSNAME>\n  <DSPACCNAME>\n   <DSPDISPNAME>${name}</DSPDISPNAME>\n</DSPACCNAME>\n</BSNAME>\n <BSAMT>\n  <BSSUBAMT>${sub}</BSSUBAMT>\n  <BSMAINAMT>${main}</BSMAINAMT>\n</BSAMT>\n`;
// As TallyPrime sends it: liabilities negative, assets positive, sub-lines in BSSUBAMT.
const BS = `<ENVELOPE>\n${[
  bsLine('Capital Account', '', '-352000.00'),
  bsLine('Partner A', '-352000.00', ''),
  bsLine('Loans (Liability)', '', ''),
  bsLine('Current Liabilities', '', ''),
  bsLine('Sundry Creditors', '', ''),
  bsLine('Profit &amp; Loss A/c', '', '-227800.00'),
  bsLine('Current Assets', '', '579800.00'),
  bsLine('Closing Stock', '', ''),
  bsLine('Sundry Debtors', '-160200.00', ''),
  bsLine('Cash-in-Hand', '740000.00', ''),
].join('')}</ENVELOPE>`;

const plMain = (name, main) => ` <DSPACCNAME>\n  <DSPDISPNAME>${name}</DSPDISPNAME>\n</DSPACCNAME>\n <PLAMT>\n  <PLSUBAMT></PLSUBAMT>\n  <BSMAINAMT>${main}</BSMAINAMT>\n</PLAMT>\n`;
const PL = `<ENVELOPE>\n${[
  plMain('Sales Accounts', '98200.00'),
  bsLine('Sales Account', '98200.00', ''),
  bsLine('Walk-in customer', '', ''),
  plMain('Cost of Sales :', ''),
  plMain('Opening Stock', ''),
  plMain('Indirect Expenses', '-326000.00'),
  bsLine('Food', '-12000.00', ''),
  bsLine('Office', '-314000.00', ''),
].join('')}</ENVELOPE>`;

const stockLine = (name, { op = ['', '', ''], inw = ['', '', ''], out = ['', '', ''], cl = ['', '', ''] } = {}) =>
  ` <DSPACCNAME>\n  <DSPDISPNAME>${name}</DSPDISPNAME>\n</DSPACCNAME>\n <DSPSTKINFO>\n  <DSPSTKOP><DSPOPQTY>${op[0]}</DSPOPQTY><DSPOPRATE>${op[1]}</DSPOPRATE><DSPOPAMTA>${op[2]}</DSPOPAMTA></DSPSTKOP>\n  <DSPSTKIN><DSPINQTY>${inw[0]}</DSPINQTY><DSPINRATE>${inw[1]}</DSPINRATE><DSPDRAMTA>${inw[2]}</DSPDRAMTA></DSPSTKIN>\n  <DSPSTKOUT><DSPOUTQTY>${out[0]}</DSPOUTQTY><DSPOUTRATE>${out[1]}</DSPOUTRATE><DSPNETTCRAMTA>${out[2]}</DSPNETTCRAMTA></DSPSTKOUT>\n  <DSPSTKCL><DSPCLQTY>${cl[0]}</DSPCLQTY><DSPCLRATE>${cl[1]}</DSPCLRATE><DSPCLAMTA>${cl[2]}</DSPCLAMTA></DSPSTKCL>\n</DSPSTKINFO>\n`;
const STOCK = `<ENVELOPE>\n${[
  stockLine('Service'),
  stockLine('Cement OPC', { op: ['100 Bags', '300.00', '-30000.00'], inw: ['50 Bags', '300.00', '-15000.00'], out: ['30 Bags', '350.00', '10500.00'], cl: ['120 Bags', '300.00', '-36000.00'] }),
  stockLine('Powder', { out: ['82 Pcs', '100.00', '8200.00'], cl: ['-82 Pcs', '', ''] }),
].join('')}</ENVELOPE>`;

test('requests: Tally\'s standard reports, detailed, read-only; never the Voucher report', () => {
  const bs = tallyLookRequest('A & B', 'bs', '20260401', '20261215');
  assert.match(bs, /<TYPE>Data<\/TYPE><ID>Balance Sheet<\/ID>/);
  assert.match(bs, /<SVCURRENTCOMPANY>A &amp; B<\/SVCURRENTCOMPANY>/);
  assert.match(bs, /<SVFROMDATE TYPE="Date">20260401<\/SVFROMDATE><SVTODATE TYPE="Date">20261215<\/SVTODATE>/);
  assert.match(bs, /<EXPLODEFLAG>Yes<\/EXPLODEFLAG>/);
  assert.match(tallyLookRequest('A', 'pl', '1', '2'), /<ID>Profit and Loss<\/ID>/);
  assert.match(tallyLookRequest('A', 'stock', '1', '2'), /<ID>Stock Summary<\/ID>[\s\S]*<DSPSHOWOPENING>Yes[\s\S]*<DSPSHOWINWARDS>Yes[\s\S]*<DSPSHOWOUTWARDS>Yes[\s\S]*<DSPSHOWCLOSING>Yes/);
  assert.throws(() => tallyLookRequest('A', 'voucher', '1', '2'), /Unknown report/);
  assert.doesNotMatch(tallyLookRequest('A', 'bs', '1', '2'), /TDL|IMPORT|<TALLYREQUEST>Import/);
});

test('Balance Sheet: liabilities up to Profit & Loss A/c, assets after it; sub-lines italic; Tally\'s totals', () => {
  const lines = parseTallyLines(BS, 'bs');
  assert.deepEqual(
    lines.map((l) => `${l.level}:${l.name}`),
    ['main:Capital Account', 'sub:Partner A', 'main:Loans (Liability)', 'main:Current Liabilities', 'main:Profit & Loss A/c', 'main:Current Assets', 'sub:Sundry Debtors', 'sub:Cash-in-Hand'],
    'empty primary groups shown, empty sub-lines (Sundry Creditors, Closing Stock) left out',
  );
  const bs = splitBalanceSheet(lines);
  assert.deepEqual(bs.liabilities.map((g) => [g.name, g.amount]), [['Capital Account', 352000], ['Loans (Liability)', null], ['Current Liabilities', null], ['Profit & Loss A/c', 227800]]);
  assert.deepEqual(bs.assets.map((g) => [g.name, g.amount]), [['Current Assets', 579800]]);
  assert.deepEqual(bs.assets[0].subs.map((s) => s.amount), [-160200, 740000]);
  assert.equal(bs.totalLiabilities, 579800);
  assert.equal(bs.totalAssets, 579800);

  const html = balanceSheetHtml({ companyName: 'Test', asOn: '20261215', lines });
  assert.match(html, /<div class="co">Test<\/div><div class="title">Balance Sheet<\/div><div class="sub">as at 15-Dec-26<\/div>/);
  assert.match(html, /<th class="l">Liabilities<\/th>[\s\S]*<th class="l side">Assets<\/th>/);
  // first row: Capital Account (left) next to Current Assets (right)
  assert.match(html, /<tr><td class="l gm">Capital Account<\/td><td class="n subamt"><\/td><td class="n">3,52,000\.00<\/td><td class="l side gm">Current Assets<\/td><td class="n subamt"><\/td><td class="n">5,79,800\.00<\/td><\/tr>/);
  assert.match(html, /<td class="l gs">Partner A<\/td><td class="n subamt">3,52,000\.00<\/td>/);
  assert.match(html, /<td class="l side gs">Sundry Debtors<\/td><td class="n subamt">\(-\)1,60,200\.00<\/td>/);
  assert.match(html, /Total<\/td><td><\/td><td class="n">5,79,800\.00<\/td><td class="l side">Total<\/td><td><\/td><td class="n">5,79,800\.00/);
});

test('Profit & Loss: Tally\'s lines in Tally\'s order with sub-lines, then Nett Profit / Loss', () => {
  const lines = parseTallyLines(PL, 'pl');
  assert.deepEqual(
    lines.map((l) => `${l.level}:${l.name}`),
    ['main:Sales Accounts', 'sub:Sales Account', 'main:Cost of Sales :', 'main:Opening Stock', 'main:Indirect Expenses', 'sub:Food', 'sub:Office'],
  );
  const html = profitLossHtml({ companyName: 'Test', from: '20260401', to: '20261215', lines });
  assert.match(html, /Profit &amp; Loss A\/c<\/div><div class="sub">1-Apr-26 to 15-Dec-26/);
  assert.match(html, /<tr class="main"><td class="name l">Indirect Expenses<\/td><td><\/td><td class="n">3,26,000\.00<\/td><\/tr>/);
  assert.match(html, /<tr class="sub"><td class="name l">Office<\/td><td class="n">3,14,000\.00<\/td>/);
  assert.match(html, /Nett Loss<\/td><td><\/td><td class="n">2,27,800\.00/);
  assert.throws(() => parseTallyLines('<ENVELOPE></ENVELOPE>', 'pl'), /without any lines/);
  assert.throws(() => parseTallyLines('<RESPONSE><LINEERROR>Could not find Report</LINEERROR></RESPONSE>', 'pl'), /Could not find Report/);
});

test('Stock Summary: opening / inwards / outwards / closing with quantity, rate, value; quantities only without value', () => {
  const rows = parseStockSummary(STOCK);
  assert.deepEqual(rows.map((r) => r.name), ['Cement OPC', 'Powder'], 'a line with nothing is left out');
  assert.deepEqual(rows[0].opening, { qty: { qty: 100, unit: 'Bags' }, rate: 300, value: 30000 });
  assert.deepEqual(rows[1].closing, { qty: { qty: -82, unit: 'Pcs' }, rate: null, value: null });

  const html = stockSummaryHtml({ companyName: 'Test', from: '20260401', to: '20261215', rows });
  assert.match(html, /Opening Balance<\/th>[\s\S]*Inwards<\/th>[\s\S]*Outwards<\/th>[\s\S]*Closing Balance<\/th>/);
  assert.match(html, /<td class="name l">Cement OPC<\/td><td class="n">100 Bags<\/td><td class="n">300\.00<\/td><td class="n">30,000\.00<\/td><td class="n">50 Bags<\/td>/);
  assert.match(html, /<td class="n">\(-\)82 Pcs<\/td>/);
  assert.match(html, /Grand Total<\/td><td><\/td><td><\/td><td class="n">30,000\.00<\/td><td><\/td><td><\/td><td class="n">15,000\.00<\/td><td><\/td><td><\/td><td class="n">18,700\.00<\/td><td><\/td><td><\/td><td class="n">36,000\.00/);
  assert.match(html, /size: A4 landscape/);

  const qtyOnly = stockSummaryHtml({ companyName: 'Test', from: '20260401', to: '20261215', rows, showValue: false });
  assert.doesNotMatch(qtyOnly, /Rate|Value|30,000|Grand Total/);
  assert.match(qtyOnly, /<td class="name l">Cement OPC<\/td><td class="n">100 Bags<\/td><td class="n">50 Bags<\/td><td class="n">30 Bags<\/td><td class="n">120 Bags<\/td>/);
});

test('Ledger Vouchers: To / By the other ledger, opening, current total, closing - like Tally', () => {
  const pv = (id, type, no, date, net, other) =>
    `<VOUCHER VCHTYPE="${type}"><DATE>${date}</DATE><MASTERID>${id}</MASTERID><VOUCHERTYPENAME>${type}</VOUCHERTYPENAME><VOUCHERNUMBER>${no}</VOUCHERNUMBER><PARTYLEDGERNAME>Sharma Traders</PARTYLEDGERNAME><AMOUNT>${net}</AMOUNT>
     <ALLLEDGERENTRIES.LIST><LEDGERNAME>Sharma Traders</LEDGERNAME><AMOUNT>${net}</AMOUNT></ALLLEDGERENTRIES.LIST>
     <ALLLEDGERENTRIES.LIST><LEDGERNAME>${other}</LEDGERNAME><AMOUNT>${-net}</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER>`;
  const xml = `<ENVELOPE><DATA><COLLECTION>${pv(1, 'Sales', '45', '20260505', -1000, 'Sales Account')}${pv(2, 'Receipt', '7', '20260601', 800, 'Cash')}</COLLECTION></DATA></ENVELOPE>`;
  const vouchers = parsePartyVouchers(xml, 'Sharma Traders');
  assert.deepEqual(vouchers.map((v) => v.particulars), ['Sales Account', 'Cash']);
  const statement = buildStatement({ opening: -100, vouchers, from: '20260401', to: '20261215' });
  const html = ledgerVouchersHtml({ companyName: 'Test', ledger: 'Sharma Traders', statement, tallyClosing: -300 });
  assert.match(html, /<div class="title">Ledger: Sharma Traders<\/div><div class="sub">Ledger Account<\/div><div class="sub">1-Apr-26 to 15-Dec-26/);
  assert.match(html, /<b>Opening Balance<\/b><\/td><td><\/td><td><\/td><td class="n"><b>100\.00<\/b><\/td><td class="n"><b><\/b>/);
  assert.match(html, /<td class="l">5-May-26<\/td><td class="l">To<\/td><td class="name l">Sales Account<\/td><td class="l">Sales<\/td><td class="l">45<\/td><td class="n">1,000\.00<\/td><td class="n"><\/td>/);
  assert.match(html, /<td class="l">By<\/td><td class="name l">Cash<\/td><td class="l">Receipt<\/td><td class="l">7<\/td><td class="n"><\/td><td class="n">800\.00<\/td>/);
  assert.match(html, /Current Total :<\/b>[\s\S]*1,000\.00[\s\S]*800\.00/);
  assert.match(html, /Closing Balance :<\/b><\/td><td><\/td><td><\/td><td class="n"><b>300\.00<\/b>/);
  assert.doesNotMatch(html, /could not be listed/, 'matches Tally\'s closing');
});

test('Voucher Register: date, particulars, type, number, debit / credit, total', () => {
  const html = voucherRegisterHtml({
    companyName: 'Test',
    title: 'Sales Register',
    from: '20261201',
    to: '20261215',
    rows: [
      { date: '20261208', particulars: 'ABC & Co', voucherType: 'GST Sales', voucherNo: 'INV/245', debit: 2800, credit: 0 },
      { date: '20261209', particulars: 'XYZ', voucherType: 'Sales', voucherNo: '1245', debit: 100, credit: 0 },
    ],
  });
  assert.match(html, /<div class="title">Sales Register<\/div><div class="sub">1-Dec-26 to 15-Dec-26/);
  assert.match(html, /<td class="l">8-Dec-26<\/td><td class="name l">ABC &amp; Co<\/td><td class="l">GST Sales<\/td><td class="l">INV\/245<\/td><td class="n">2,800\.00<\/td><td class="n"><\/td>/);
  assert.match(html, /Total \(2\)<\/td><td><\/td><td><\/td><td class="n">2,900\.00<\/td>/);
  assert.equal(tallyAmount(-5), '(-)5.00');
  assert.equal(tallyAmount(0), '');
  assert.equal(tallyAmount(0, { zero: true }), '0.00');
});
