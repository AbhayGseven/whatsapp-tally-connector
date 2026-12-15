// AI Assistant - Stock Summary like TallyPrime's (pure parts: no Tally, no PDF maker).
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildStockSummary, dayBefore, parseStockMoves, stockMovesRequest, stockSummaryHtml } from '../../electron/services/assistant/stockSummary.js';

const TYPES = [
  { name: 'Sales', parent: 'Sales' },
  { name: 'Purchase', parent: 'Purchase' },
  { name: 'Sales Order', parent: 'Sales Order' },
  { name: 'GST Sales', parent: 'Sales' },
];
const line = (item, positive, qty, amount) =>
  `<ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>${item}</STOCKITEMNAME><ISDEEMEDPOSITIVE>${positive ? 'Yes' : 'No'}</ISDEEMEDPOSITIVE><AMOUNT>${amount}</AMOUNT><ACTUALQTY> ${qty} Pcs</ACTUALQTY>` +
  `<BATCHALLOCATIONS.LIST><AMOUNT>999999</AMOUNT><ACTUALQTY> 999 Pcs</ACTUALQTY></BATCHALLOCATIONS.LIST></ALLINVENTORYENTRIES.LIST>`;
const voucher = (type, lines, extra = '') => `<VOUCHER VCHTYPE="${type}"><VOUCHERTYPENAME>${type}</VOUCHERTYPENAME>${extra}${lines}</VOUCHER>`;
const XML = `<ENVELOPE><BODY><DATA><COLLECTION>
${voucher('Purchase', line('Tally silver', true, 10, '-80000.00'))}
${voucher('GST Sales', line('Tally silver', false, 4, '60000.00') + line('Powder', false, 2, '500.00'))}
${voucher('Sales', line('Tally silver', false, 1, '15000.00'), '<ISOPTIONAL>Yes</ISOPTIONAL>')}
${voucher('Sales', line('Tally silver', false, 1, '15000.00'), '<ISCANCELLED>Yes</ISCANCELLED>')}
${voucher('Sales Order', line('Tally silver', false, 3, '45000.00'))}
</COLLECTION></DATA></BODY></ENVELOPE>`;

test('stock lines: in / out with quantity and value; optional, cancelled and orders left out; batch lines not counted', () => {
  assert.deepEqual(parseStockMoves(XML, TYPES), [
    { item: 'Tally silver', inward: true, qty: 10, value: 80000 },
    { item: 'Tally silver', inward: false, qty: 4, value: 60000 },
    { item: 'Powder', inward: false, qty: 2, value: 500 },
  ]);
  assert.match(stockMovesRequest('Test', '20260401', '20261215'), /<SVFROMDATE TYPE="Date">20260401<\/SVFROMDATE><SVTODATE TYPE="Date">20261215<\/SVTODATE>/);
  assert.equal(dayBefore('20260401'), '20260331');
  assert.equal(dayBefore('20260101'), '20251231');
});

test('Stock Summary: opening / inwards / outwards / closing with quantity, rate and value, by group, grand total', () => {
  const closing = [
    { name: 'Tally silver', group: 'Software', unit: 'Pcs', qty: 8, value: 64000, inward: 10, outward: 4 },
    { name: 'Powder', group: 'Primary', unit: 'Pcs', qty: -2, value: 0, inward: null, outward: 2 },
    { name: 'battery', group: 'Primary', unit: 'Pcs', qty: 0, value: 0, inward: null, outward: null },
  ];
  const opening = [{ name: 'Tally silver', group: 'Software', unit: 'Pcs', qty: 2, value: 16000 }];
  const s = buildStockSummary({ closing, opening, moves: parseStockMoves(XML, TYPES) });
  const silver = s.rows.find((r) => r.name === 'Tally silver');
  assert.deepEqual(silver.opening, { qty: 2, rate: 8000, value: 16000 });
  assert.deepEqual(silver.inward, { qty: 10, rate: 8000, value: 80000 });
  assert.deepEqual(silver.outward, { qty: 4, rate: 15000, value: 60000 });
  assert.deepEqual(silver.closing, { qty: 8, rate: 8000, value: 64000 });
  assert.equal(s.rows.find((r) => r.name === 'Powder').opening.qty, 0, 'no opening in Tally: closing - in + out');
  assert.deepEqual(s.groups.map((g) => g.name), ['', 'Software'], 'Primary items first, then the groups');
  assert.deepEqual(s.groups[1].totals, { opening: 16000, inward: 80000, outward: 60000, closing: 64000 });
  assert.deepEqual(s.total, { opening: 16000, inward: 80000, outward: 60500, closing: 64000 });

  const html = stockSummaryHtml({ companyName: 'Test', from: '20251216', to: '20261215', summary: s });
  assert.match(html, /<h2>Stock Summary<\/h2>/);
  assert.match(html, /Opening Balance<\/th><th class="part" colspan="3">Inwards<\/th><th class="part" colspan="3">Outwards<\/th><th class="part" colspan="3">Closing Balance/);
  assert.match(html, /<tr class="group"><td class="first">Software<\/td>/);
  assert.match(html, /Grand Total/);
  assert.match(html, /80,000\.00/);
});

test('Stock Summary: vouchers not readable -> quantities only, values of in / out empty, said in the PDF', () => {
  const s = buildStockSummary({ closing: [{ name: 'Powder', group: 'Primary', unit: 'Pcs', qty: -82, value: 0, inward: 0, outward: 82 }], opening: [], moves: null });
  assert.deepEqual(s.rows[0].outward, { qty: 82, rate: null, value: null });
  assert.equal(s.total.inward, null);
  assert.match(stockSummaryHtml({ companyName: 'Test', from: '20251216', to: '20261215', summary: s }), /values could not be read from Tally/);
});
