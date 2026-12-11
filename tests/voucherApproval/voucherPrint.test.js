import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  amountInWords,
  baseTypeOf,
  isAccountingPrint,
  parseCompanyForPrint,
  parseVoucherForPrint,
  voucherForPrintRequest,
  voucherPrintHtml,
} from '../../electron/services/voucherApproval/voucherPrint.js';
import { createTallyPdf } from '../../electron/services/voucherApproval/tallyPdf.js';

const PAYMENT_XML = `<ENVELOPE><BODY><DATA><COLLECTION>
  <VOUCHER VCHTYPE="Payment"><DATE>20261205</DATE><MASTERID>41</MASTERID><VOUCHERTYPENAME>Payment</VOUCHERTYPENAME><VOUCHERNUMBER>28</VOUCHERNUMBER>
    <NARRATION>Rent for December</NARRATION>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>Rent</LEDGERNAME><AMOUNT>-12000.00</AMOUNT></ALLLEDGERENTRIES.LIST>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>Cash</LEDGERNAME><AMOUNT>12000.00</AMOUNT></ALLLEDGERENTRIES.LIST>
  </VOUCHER></COLLECTION></DATA></BODY></ENVELOPE>`;

const TYPES = [
  { name: 'Payment', parent: 'Payment' },
  { name: 'Bank Payment', parent: 'Payment' },
  { name: 'Sales Order', parent: 'Sales Order' },
  { name: 'Credit Note', parent: 'Credit Note' },
];

test('voucher print: the voucher is read by MasterID over the XML API (all dates)', () => {
  const req = voucherForPrintRequest('Test', 41);
  assert.match(req, /<TYPE>Voucher<\/TYPE>/);
  assert.match(req, /\$MasterID = 41/);
  assert.match(req, /<SVFROMDATE TYPE="Date">19000101/);
  assert.throws(() => voucherForPrintRequest('Test', null), /no MasterID/);
  const v = parseVoucherForPrint(PAYMENT_XML);
  assert.deepEqual(
    { ...v, entries: v.entries.map((e) => [e.ledger, e.amount, e.debit]) },
    { voucherType: 'Payment', voucherNo: '28', date: Date.UTC(2026, 11, 5), narration: 'Rent for December', hasItems: false, entries: [['Rent', 12000, true], ['Cash', 12000, false]] },
  );
});

test('voucher print: which vouchers get the voucher layout (base type, custom types, notes without items)', () => {
  assert.equal(baseTypeOf('Bank Payment', TYPES), 'Payment');
  assert.equal(baseTypeOf('Unknown', TYPES), 'Unknown');
  assert.equal(isAccountingPrint({ hasItems: false }, 'Payment'), true);
  assert.equal(isAccountingPrint({ hasItems: false }, 'Receipt'), true);
  assert.equal(isAccountingPrint({ hasItems: false }, 'Contra'), true);
  assert.equal(isAccountingPrint({ hasItems: false }, 'Journal'), true);
  assert.equal(isAccountingPrint({ hasItems: false }, 'Credit Note'), true, 'a note without items');
  assert.equal(isAccountingPrint({ hasItems: true }, 'Credit Note'), false, 'a note with items is an invoice');
  assert.equal(isAccountingPrint({ hasItems: true }, 'Sales Order'), false);
  assert.equal(isAccountingPrint({ hasItems: false }, 'Sales'), false, 'Sales stays on Tally\'s invoice print');
});

test('amount in words, Indian system (lakh, crore, paise)', () => {
  assert.equal(amountInWords(12000), 'INR Twelve Thousand Only');
  assert.equal(amountInWords(1250.5), 'INR One Thousand Two Hundred Fifty and Fifty paise Only');
  assert.equal(amountInWords(2345678), 'INR Twenty Three Lakh Forty Five Thousand Six Hundred Seventy Eight Only');
  assert.equal(amountInWords(120000000), 'INR Twelve Crore Only');
  assert.equal(amountInWords(0), 'INR Zero Only');
});

test('Payment Voucher layout: Account / Through / On Account of / amount in words / Receiver\'s Signature', () => {
  const html = voucherPrintHtml({ company: { name: 'Test', address: ['MG Road', 'Delhi - 110001'] }, base: 'Payment', voucher: parseVoucherForPrint(PAYMENT_XML) });
  for (const text of ['Payment Voucher', 'No. : <b>28</b>', 'Dated : <b>5-Dec-26</b>', 'Account :', 'Rent', 'Through :', 'Cash', 'On Account of :', 'Rent for December', 'INR Twelve Thousand Only', '₹ 12,000.00', "Receiver's Signature", 'Authorised Signatory', 'MG Road']) {
    assert.ok(html.includes(text), `has ${text}`);
  }
  for (const wrong of ['Order No', 'Buyer', 'Consignee', 'Description of Goods', 'E. &amp; O.E']) assert.ok(!html.includes(wrong), `no ${wrong}`);
  // Receipt: Account = the party (credit side), Through = cash/bank; no receiver signature.
  const receipt = voucherPrintHtml({
    company: { name: 'Test' },
    base: 'Receipt',
    voucher: { voucherNo: '5', date: Date.UTC(2026, 11, 6), narration: '', entries: [{ ledger: 'Cash', amount: 500, debit: true, bills: [] }, { ledger: 'ABC Traders', amount: 500, debit: false, bills: [{ type: 'Agst Ref', name: 'INV-1', amount: 500, debit: false }] }] },
  });
  assert.ok(receipt.indexOf('ABC Traders') < receipt.indexOf('Through :') && receipt.indexOf('Through :') < receipt.indexOf('Cash'), 'party under Account, cash under Through');
  assert.ok(receipt.includes('Agst Ref') && receipt.includes('INV-1'), 'bill-wise line');
  assert.ok(!receipt.includes("Receiver's Signature"));
  // Journal: Debit and Credit columns.
  const journal = voucherPrintHtml({ company: { name: 'Test' }, base: 'Journal', voucher: { voucherNo: '9', date: null, narration: '', entries: [{ ledger: 'Rent', amount: 100, debit: true, bills: [] }, { ledger: 'XYZ', amount: 100, debit: false, bills: [] }] } });
  assert.ok(journal.includes('Journal Voucher') && journal.includes('>Debit<') && journal.includes('>Credit<'));
});

test('company header from Tally', () => {
  const c = parseCompanyForPrint('<ENVELOPE><BODY><DATA><COLLECTION><COMPANY NAME="Test"><ADDRESS.LIST><ADDRESS>MG Road</ADDRESS><ADDRESS>Delhi</ADDRESS></ADDRESS.LIST><STATENAME>Delhi</STATENAME><PINCODE>110001</PINCODE></COMPANY></COLLECTION></DATA></BODY></ENVELOPE>');
  assert.deepEqual(c, { name: 'Test', address: ['MG Road', 'Delhi', 'Delhi - 110001'] });
});

test('PDF: Payment -> voucher layout from XML (never "Printed Invoice"); Sales Order -> Tally\'s Printed Invoice', async () => {
  const asked = [];
  const SO_XML = PAYMENT_XML.replace(/Payment/g, 'Sales Order').replace('<ALLLEDGERENTRIES.LIST>', '<ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>Powder</STOCKITEMNAME></ALLINVENTORYENTRIES.LIST><ALLLEDGERENTRIES.LIST>');
  const client = {
    postXml: async (_config, body) => {
      const id = body.match(/<ID>([^<]+)<\/ID>/)[1];
      asked.push(id);
      if (id === 'WATCPrintVoucher') return body.includes('$MasterID = 41') ? PAYMENT_XML : SO_XML;
      if (id === 'WATCVoucherTypes') return `<ENVELOPE><BODY><DATA><COLLECTION>${TYPES.map((t) => `<VOUCHERTYPE NAME="${t.name}"><PARENT>${t.parent}</PARENT></VOUCHERTYPE>`).join('')}</COLLECTION></DATA></BODY></ENVELOPE>`;
      if (id === 'WATCPrintCompany') return '<ENVELOPE><BODY><DATA><COLLECTION><COMPANY NAME="Test"></COMPANY></COLLECTION></DATA></BODY></ENVELOPE>';
      if (id === 'WATCVaPrint') return '<HTML><HEAD></HEAD><BODY>Order No. 17 Amount Chargeable Authorised Signatory</BODY></HTML>';
      throw new Error(`unexpected ${id}`);
    },
  };
  const rendered = [];
  const pdf = createTallyPdf(client, async (html, file) => rendered.push({ html, file }));
  await pdf.export({}, 'Test', { masterId: 41 }, 'pay.pdf');
  assert.ok(rendered[0].html.includes('Payment Voucher'));
  assert.ok(!asked.includes('WATCVaPrint'), 'the invoice print is not asked for a Payment');
  asked.length = 0;
  await pdf.export({}, 'Test', { masterId: 40 }, 'so.pdf');
  assert.ok(rendered[1].html.includes('Order No. 17'));
  assert.deepEqual(asked, ['WATCPrintVoucher', 'WATCVaPrint'], 'types are cached; Sales Order uses the invoice print');
  // The voucher cannot be read: Tally's Printed Invoice as before.
  const broken = createTallyPdf({ postXml: async (_c, body) => (body.includes('WATCVaPrint') ? '<HTML><BODY>Invoice No Authorised Signatory</BODY></HTML>' : Promise.reject(new Error('x'))) }, async (html) => rendered.push({ html }));
  await broken.export({}, 'Test', { masterId: 41 }, 'x.pdf');
  assert.ok(rendered[2].html.includes('Invoice No'));
});
