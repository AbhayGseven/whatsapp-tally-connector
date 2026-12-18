// Outstanding Reminders: reading Tally's XML, overdue days, who qualifies, the message.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseBills, parseCreditPeriod, parseDebtors, debtorsRequest, billsRequest, amountOf, partyVouchersRequest, parseVoucherDetails, debtorGroupsRequest } from '../../electron/services/outstanding/tallyBills.js';
import { evaluate, renderMessage, phoneOf, overdueDays, groupTree, groupFilterOf } from '../../electron/services/outstanding/rules.js';

const D = (y, m, d) => Date.UTC(y, m - 1, d);
const TODAY = D(2026, 6, 30);

test('debtor ledgers: name, mobile, Dr balance (negative), bill-wise; header counts ignored', () => {
  // The real shape TallyPrime answered with (header counts like <LEDGER>49</LEDGER>).
  const xml = `<ENVELOPE><HEADER><VERSION>1</VERSION><STATUS>1</STATUS></HEADER><BODY><DESC><CMPINFO><LEDGER>49</LEDGER></CMPINFO></DESC>
  <DATA><COLLECTION ISMSTDEPTYPE="Yes" MSTDEPTYPE="8">
    <LEDGER NAME="ABC Traders" RESERVEDNAME=""><PARENT TYPE="String">Sundry Debtors</PARENT><LEDGERMOBILE TYPE="String">98765 43210</LEDGERMOBILE>
      <ISBILLWISEON TYPE="Logical">Yes</ISBILLWISEON><CLOSINGBALANCE TYPE="Amount">-20500.00</CLOSINGBALANCE>
      <LANGUAGENAME.LIST><NAME.LIST TYPE="String"><NAME>ABC Traders</NAME></NAME.LIST></LANGUAGENAME.LIST></LEDGER>
    <LEDGER NAME="Rent &amp; Co" RESERVEDNAME=""><PARENT TYPE="String">Local Debtors</PARENT><ISBILLWISEON TYPE="Logical">No</ISBILLWISEON>
      <CLOSINGBALANCE TYPE="Amount"></CLOSINGBALANCE></LEDGER>
  </COLLECTION></DATA></BODY></ENVELOPE>`;
  const ledgers = parseDebtors(xml);
  assert.deepEqual(ledgers, [
    { name: 'ABC Traders', group: 'Sundry Debtors', mobile: '98765 43210', closingBalance: -20500, billWise: true, creditDays: 0 },
    { name: 'Rent & Co', group: 'Local Debtors', mobile: null, closingBalance: 0, billWise: false, creditDays: 0 },
  ]);
});

test('requests: only collections, company and ledger escaped, debtors via Sundry Debtors group', () => {
  const d = debtorsRequest('A & B');
  assert.match(d, /<TYPE>Collection<\/TYPE>/);
  assert.match(d, /<SVCURRENTCOMPANY>A &amp; B<\/SVCURRENTCOMPANY>/);
  assert.match(d, /\$\$IsBelongsTo:\$\$GroupSundryDebtors/);
  assert.doesNotMatch(d, /<TYPE>Data<\/TYPE>|<REPORT/, 'never a Tally report');
  const b = billsRequest('Test', 'M/s "Shree" & Sons');
  assert.match(b, /<TYPE>Bills<\/TYPE><CHILDOF>M\/s &quot;Shree&quot; &amp; Sons<\/CHILDOF>/);
});

test('bills: date, credit period in days or as a due date, pending amount', () => {
  const xml = `<ENVELOPE><BODY><DATA><COLLECTION>
    <BILL NAME="Inv 101"><PARENT>ABC Traders</PARENT><BILLDATE>20260401</BILLDATE><CLOSINGBALANCE>-12000.00</CLOSINGBALANCE>
      <BILLCREDITPERIOD JD="46143" P="30 Days">30 Days</BILLCREDITPERIOD></BILL>
    <BILL NAME="Inv 115"><PARENT>ABC Traders</PARENT><BILLDATE>20260410</BILLDATE><CLOSINGBALANCE>-8,500.00</CLOSINGBALANCE>
      <BILLCREDITPERIOD>15-May-2026</BILLCREDITPERIOD></BILL>
    <BILL NAME="Adv 1"><PARENT>ABC Traders</PARENT><BILLDATE>20260601</BILLDATE><CLOSINGBALANCE>500.00</CLOSINGBALANCE></BILL>
  </COLLECTION></DATA></BODY></ENVELOPE>`;
  const bills = parseBills(xml);
  assert.equal(bills.length, 3);
  assert.deepEqual(bills[0], { ref: 'Inv 101', party: 'ABC Traders', billDate: D(2026, 4, 1), dueDate: D(2026, 5, 1), closingBalance: -12000 });
  assert.equal(bills[1].dueDate, D(2026, 5, 15));
  assert.equal(bills[1].closingBalance, -8500);
  assert.equal(bills[2].dueDate, D(2026, 6, 1), 'no credit period: due on the bill date');
  assert.deepEqual(parseCreditPeriod('45'), { days: 45 });
  assert.deepEqual(parseCreditPeriod('20260520'), { dueDate: D(2026, 5, 20) });
  assert.equal(parseCreditPeriod(''), null);
  assert.equal(amountOf('-1,23,456.50'), -123456.5);
});

const customer = (over = {}) => ({
  ledger: 'ABC Traders',
  mobile: '98765 43210',
  total: 20500,
  bills: [
    { ref: 'Inv 101', billDate: D(2026, 4, 1), dueDate: D(2026, 5, 1), amount: 12000 }, // 60 days overdue
    { ref: 'Inv 115', billDate: D(2026, 4, 10), dueDate: D(2026, 6, 20), amount: 8500 }, // 10 days overdue
  ],
  ...over,
});

test('qualifies by overdue amount (bills overdue at least N days) and mobile', () => {
  const e = evaluate(customer(), { minAmount: 5000, minOverdueDays: 30 }, TODAY);
  assert.equal(e.qualifies, true);
  assert.equal(e.overdueAmount, 12000, 'only the bill 30+ days overdue counts');
  assert.equal(e.maxOverdueDays, 60);
  assert.equal(e.phone, '919876543210');

  assert.equal(evaluate(customer(), { minAmount: 15000, minOverdueDays: 30 }, TODAY).reason, 'Overdue ₹12,000.00 is below ₹15,000.00');
  assert.equal(evaluate(customer(), { minAmount: 0, minOverdueDays: 90 }, TODAY).reason, 'No bill 90+ days overdue');
  // Max: overdue must be between min and max (0 = no max).
  assert.equal(evaluate(customer(), { minAmount: 5000, maxAmount: 10000, minOverdueDays: 30 }, TODAY).reason, 'Overdue ₹12,000.00 is above ₹10,000.00');
  assert.equal(evaluate(customer(), { minAmount: 5000, maxAmount: 12000, minOverdueDays: 30 }, TODAY).qualifies, true, 'exactly the max is inside');
  assert.equal(evaluate(customer(), { minAmount: 0, maxAmount: 0, minOverdueDays: 30 }, TODAY).qualifies, true, 'max 0 = no limit');
  assert.equal(evaluate(customer(), { minAmount: 15000, minOverdueDays: 0 }, TODAY).overdueAmount, 20500);
  assert.equal(evaluate(customer({ mobile: null }), { minAmount: 0, minOverdueDays: 0 }, TODAY).reason, 'No mobile number in ledger');
  assert.equal(evaluate(customer({ mobile: '12' }), { minAmount: 0, minOverdueDays: 0 }, TODAY).reason, 'Mobile number in ledger is not valid');
  // Not due yet
  const fresh = customer({ bills: [{ ref: 'Inv 200', billDate: D(2026, 6, 25), dueDate: D(2026, 7, 25), amount: 20500 }] });
  assert.equal(evaluate(fresh, { minAmount: 0, minOverdueDays: 0 }, TODAY).reason, 'No bill due yet');
  // Bill-wise off: one undated balance - only when days = 0
  const onAccount = customer({ bills: [{ ref: 'On account', billDate: null, dueDate: null, amount: 20500 }] });
  assert.equal(evaluate(onAccount, { minAmount: 0, minOverdueDays: 0 }, TODAY).qualifies, true);
  assert.equal(evaluate(onAccount, { minAmount: 0, minOverdueDays: 1 }, TODAY).qualifies, false);
});

test('bill-wise: an advance / On Account is NOT taken off the bills (only Agst Ref in Tally does that)', () => {
  // Bills 12,000 + 8,500 overdue, advance 9,500 not against any bill -> balance 11,000.
  const c = customer({ total: 11000, bills: [...customer().bills, { ref: 'Advance', billDate: D(2026, 6, 1), dueDate: D(2026, 6, 1), amount: -9500 }] });
  const e = evaluate(c, { mode: 'billwise', minAmount: 0, minOverdueDays: 0 }, TODAY);
  assert.equal(e.overdueAmount, 20500, 'the overdue bills as in Tally');
  assert.deepEqual(e.overdueBills.map((b) => b.ref), ['Inv 101', 'Inv 115']);
  // Min - Max on that amount, both ends included.
  assert.equal(evaluate(c, { mode: 'billwise', minAmount: 20500, maxAmount: 20500, minOverdueDays: 0 }, TODAY).qualifies, true, 'equal to Min and Max');
  assert.equal(evaluate(c, { mode: 'billwise', minAmount: 20500.01, minOverdueDays: 0 }, TODAY).reason, 'Overdue ₹20,500.00 is below ₹20,500.01');
  assert.equal(evaluate(c, { mode: 'billwise', maxAmount: 20499.99, minOverdueDays: 0 }, TODAY).reason, 'Overdue ₹20,500.00 is above ₹20,499.99');
  // Ledger-wise: the pending entries are parts of the balance, never more than it.
  assert.equal(evaluate(c, { mode: 'ledger', minAmount: 0, minOverdueDays: 0 }, TODAY).overdueAmount, 11000);
});

test('message: bill-wise lists the overdue bills; total only does not', () => {
  const e = evaluate(customer(), { minAmount: 0, minOverdueDays: 0 }, TODAY);
  const billwise = renderMessage(null, { party: 'ABC Traders', company: 'Test Pvt Ltd', mode: 'billwise', evaluation: e });
  assert.equal(
    billwise,
    'Dear ABC Traders,\n\nThis is a payment reminder from *Test Pvt Ltd*.\n\n' +
      '• Inv 101 | 1-Apr-2026 | 60 days overdue | ₹12,000.00\n' +
      '• Inv 115 | 10-Apr-2026 | 10 days overdue | ₹8,500.00\n\n' +
      '*Total due: ₹20,500.00*\n\nKindly arrange the payment at the earliest.\nPlease ignore if already paid.',
  );
  const total = renderMessage(null, { party: 'ABC Traders', company: 'Test Pvt Ltd', mode: 'total', evaluation: e });
  assert.equal(
    total,
    'Dear ABC Traders,\n\nThis is a payment reminder from *Test Pvt Ltd*.\n\n*Total due: ₹20,500.00*\n\nKindly arrange the payment at the earliest.\nPlease ignore if already paid.',
    'one blank line where the bills would be',
  );
  const custom = renderMessage('{party}: {amount} of {total}, {count} bill(s), {days} days. {unknown}', {
    party: 'X', company: 'C', mode: 'total', evaluation: e,
  });
  assert.equal(custom, 'X: ₹20,500.00 of ₹20,500.00, 2 bill(s), 60 days. {unknown}');
});

// Shape of TallyPrime's answer for ABC Traders' Sales #1 (trimmed; entries come as ALL...LIST and plain ...LIST).
const PARTY_VOUCHERS = `<ENVELOPE><HEADER><VERSION>1</VERSION></HEADER><BODY><DESC><CMPINFO><VOUCHER>8</VOUCHER></CMPINFO></DESC><DATA><COLLECTION>
  <VOUCHER REMOTEID="g-1" VCHTYPE="Sales" OBJVIEW="Invoice Voucher View">
    <DATE TYPE="Date">20260401</DATE><NARRATION TYPE="String">Diwali order</NARRATION><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>
    <PARTYLEDGERNAME TYPE="String">ABC Traders</PARTYLEDGERNAME><VOUCHERNUMBER>1</VOUCHERNUMBER><ISOPTIONAL>No</ISOPTIONAL>
    <AMOUNT TYPE="Amount">-1000.00</AMOUNT>
    <ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>Powder</STOCKITEMNAME><RATE>100.00/Pcs</RATE><AMOUNT>1000.00</AMOUNT>
      <ACTUALQTY> 10 Pcs</ACTUALQTY><BILLEDQTY> 10 Pcs</BILLEDQTY>
      <BATCHALLOCATIONS.LIST><GODOWNNAME>Main Location</GODOWNNAME><AMOUNT>1000.00</AMOUNT></BATCHALLOCATIONS.LIST></ALLINVENTORYENTRIES.LIST>
    <LEDGERENTRIES.LIST><LEDGERNAME>ABC Traders</LEDGERNAME><AMOUNT>-1000.00</AMOUNT>
      <BILLALLOCATIONS.LIST><NAME>1</NAME><BILLCREDITPERIOD/><BILLTYPE>New Ref</BILLTYPE><AMOUNT>-1000.00</AMOUNT></BILLALLOCATIONS.LIST></LEDGERENTRIES.LIST>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>ABC Traders</LEDGERNAME><AMOUNT>-1000.00</AMOUNT>
      <BILLALLOCATIONS.LIST><NAME>1</NAME><BILLCREDITPERIOD/><BILLTYPE>New Ref</BILLTYPE><AMOUNT>-1000.00</AMOUNT></BILLALLOCATIONS.LIST></ALLLEDGERENTRIES.LIST>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>Sales Account</LEDGERNAME><AMOUNT>1000.00</AMOUNT></ALLLEDGERENTRIES.LIST>
  </VOUCHER>
  <VOUCHER REMOTEID="g-2" VCHTYPE="Receipt"><DATE>20260501</DATE><VOUCHERTYPENAME>Receipt</VOUCHERTYPENAME><VOUCHERNUMBER>4</VOUCHERNUMBER>
    <ISOPTIONAL>No</ISOPTIONAL><AMOUNT>300.00</AMOUNT>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>ABC Traders</LEDGERNAME><AMOUNT>300.00</AMOUNT>
      <BILLALLOCATIONS.LIST><NAME>1</NAME><BILLTYPE>Agst Ref</BILLTYPE><AMOUNT>300.00</AMOUNT></BILLALLOCATIONS.LIST></ALLLEDGERENTRIES.LIST>
  </VOUCHER>
  <VOUCHER REMOTEID="g-3" VCHTYPE="Sales"><DATE>20260601</DATE><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME><VOUCHERNUMBER>9</VOUCHERNUMBER>
    <ISOPTIONAL>Yes</ISOPTIONAL><AMOUNT>-5000.00</AMOUNT>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>ABC Traders</LEDGERNAME><AMOUNT>-5000.00</AMOUNT>
      <BILLALLOCATIONS.LIST><NAME>9</NAME><BILLTYPE>New Ref</BILLTYPE><AMOUNT>-5000.00</AMOUNT></BILLALLOCATIONS.LIST></ALLLEDGERENTRIES.LIST>
  </VOUCHER>
</COLLECTION></DATA></BODY></ENVELOPE>`;

test('voucher details: the bill (New Ref) is matched to the voucher that created it, with its items', () => {
  const details = parseVoucherDetails(PARTY_VOUCHERS, 'ABC Traders');
  assert.deepEqual([...details.keys()], ['1'], 'the Receipt (Agst Ref) and the Optional voucher are not bills');
  assert.deepEqual(details.get('1'), {
    masterId: null, // not in this sample; Tally sends it when asked (MASTERID)
    voucherType: 'Sales',
    voucherNo: '1',
    date: D(2026, 4, 1),
    amount: 1000,
    narration: 'Diwali order',
    items: [{ item: 'Powder', quantity: '10 Pcs', rate: '100.00/Pcs', amount: 1000 }],
  });
  const req = partyVouchersRequest('Test', 'ABC "Traders"');
  assert.match(req, /\$PartyLedgerName = "ABC Traders"/, 'quotes removed from the TDL string');
  assert.match(req, /<SVFROMDATE TYPE="Date">19000101<\/SVFROMDATE><SVTODATE TYPE="Date">20991231<\/SVTODATE>/, 'all dates');
  assert.doesNotMatch(req, /<REPORT|<TYPE>Data<\/TYPE>/);
});

test('bill-wise message with voucher details (and a part-paid bill)', () => {
  const voucher = parseVoucherDetails(PARTY_VOUCHERS, 'ABC Traders').get('1');
  const c = { ledger: 'ABC Traders', mobile: '9876543210', total: 700, bills: [{ ref: '1', billDate: D(2026, 4, 1), dueDate: D(2026, 4, 1), amount: 700 }] };
  const e = evaluate(c, { minAmount: 0, minOverdueDays: 0 }, D(2026, 12, 2));
  const withVoucher = { ...e, overdueBills: e.overdueBills.map((b) => ({ ...b, voucher })) };
  assert.equal(
    renderMessage(null, { party: 'ABC Traders', company: 'Test', mode: 'billwise', evaluation: withVoucher }),
    'Dear ABC Traders,\n\nThis is a payment reminder from *Test*.\n\n' +
      '*Sales #1* | 1-Apr-2026\n' +
      'Overdue: 245 days\n' +
      'Powder: 10 Pcs x ₹100.00/Pcs = ₹1,000.00\n' +
      // The voucher's narration "Diwali order" is never sent.
      'Bill amount: ₹1,000.00 | Pending: ₹700.00\n\n' +
      '*Total due: ₹700.00*\n\nKindly arrange the payment at the earliest.\nPlease ignore if already paid.',
  );
});

test('several bills with voucher details: a blank line between bills', () => {
  const v = (no, amount) => ({ voucherType: 'Sales', voucherNo: no, date: D(2026, 4, 1), amount, narration: null, items: [] });
  const c = {
    ledger: 'ABC', mobile: '9876543210', total: 300,
    bills: [
      { ref: '1', billDate: D(2026, 4, 1), dueDate: D(2026, 4, 1), amount: 100, voucher: v('1', 100) },
      { ref: '2', billDate: D(2026, 4, 1), dueDate: D(2026, 4, 1), amount: 200, voucher: v('2', 200) },
    ],
  };
  const e = evaluate(c, { minAmount: 0, minOverdueDays: 0 }, D(2026, 4, 11));
  const text = renderMessage('{bills}', { party: 'ABC', company: 'T', mode: 'billwise', evaluation: e });
  assert.equal(text, '*Sales #1* | 1-Apr-2026\nOverdue: 10 days\nAmount: ₹100.00\n\n*Sales #2* | 1-Apr-2026\nOverdue: 10 days\nAmount: ₹200.00');
});

test('phone from the ledger field: first valid number', () => {
  assert.equal(phoneOf('98765 43210, 91234 56789'), '919876543210');
  assert.equal(phoneOf('+91-98765-43210'), '919876543210');
  assert.equal(phoneOf(''), null);
  assert.equal(overdueDays(D(2026, 6, 30), TODAY), 0);
  assert.equal(overdueDays(null, TODAY), null);
});

test('bills overdue by at least: counted from the day AFTER the due date (0 = after due date, 10 = 10 days after)', () => {
  const DAY = 86_400_000;
  const due = D(2026, 6, 27);
  const cust = { ledger: 'Ramesh', mobile: '9876543210', total: 1000, bills: [{ ref: 'INV-1', billDate: D(2026, 6, 20), dueDate: due, amount: 1000 }] };
  const on = (date, minOverdueDays) => evaluate(cust, { minAmount: 0, minOverdueDays }, date).qualifies;
  assert.equal(on(due, 0), false, 'due today: not yet');
  assert.equal(on(due + DAY, 0), true, 'the day after the due date');
  assert.equal(on(due + 9 * DAY, 10), false, '9 days after: not yet');
  assert.equal(on(due + 10 * DAY, 10), true, '10 days after the due date');
});

// ---------------------------------------------------------------- ledger-wise (FIFO)
test('ledger-wise FIFO: the balance is made of the newest debits; due = entry date + credit period', async () => {
  const { fifoBills } = await import('../../electron/services/outstanding/rules.js');
  // Opening 2,000 + Sales 10,000 (10-Sep) - Receipt 12,000 + Sales 8,000 (1-Nov) + Sales 5,000 (20-Nov) - CN 2,000 = 11,000 Dr
  const debits = [
    { masterId: 1, voucherType: 'Sales', voucherNo: '1', date: D(2026, 9, 10), amount: 10000 },
    { masterId: 2, voucherType: 'Sales', voucherNo: '2', date: D(2026, 11, 1), amount: 8000 },
    { masterId: 3, voucherType: 'Sales', voucherNo: '3', date: D(2026, 11, 20), amount: 5000 },
  ];
  const bills = fifoBills(debits, 11000, 15);
  assert.deepEqual(bills.map((b) => [b.ref, b.amount, b.dueDate]), [
    ['Sales #2', 6000, D(2026, 11, 16)],
    ['Sales #3', 5000, D(2026, 12, 5)],
  ]);
  // On 8-Dec, overdue by at least 10 days: only Sales #2 (22 days).
  const e = evaluate({ ledger: 'Ramesh', mobile: '9876543210', total: 11000, bills }, { minAmount: 0, minOverdueDays: 10 }, D(2026, 12, 8));
  assert.equal(e.overdueAmount, 6000);
  assert.equal(e.maxOverdueDays, 22);
  // Not covered by the debits found (e.g. an opening balance): the oldest entry; dated from
  // the books beginning when that is known, else without a date.
  const more = fifoBills(debits, 25000, 0);
  assert.deepEqual(more[0], { ref: 'Opening / earlier balance', billDate: null, dueDate: null, amount: 2000 });
  assert.equal(fifoBills(debits, 25000, 0, D(2026, 4, 1))[0].dueDate, D(2026, 4, 1));
  assert.equal(more.reduce((s, b) => s + b.amount, 0), 25000);
});

test('ledger-wise: the customer debits are read from its vouchers (receipts, optional and cancelled left out)', async () => {
  const { parseLedgerDebits, ledgerEntriesRequest } = await import('../../electron/services/outstanding/tallyBills.js');
  const req = ledgerEntriesRequest('Test', 'Ramesh & Co');
  assert.match(req, /\$PartyLedgerName = "Ramesh &amp; Co"/);
  assert.match(req, /<SVFROMDATE TYPE="Date">19000101/);
  const v = (type, no, date, amount, extra = '') => `<VOUCHER VCHTYPE="${type}"><DATE>${date}</DATE><VOUCHERTYPENAME>${type}</VOUCHERTYPENAME><VOUCHERNUMBER>${no}</VOUCHERNUMBER><MASTERID>${no}</MASTERID>${extra}
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>Ramesh &amp; Co</LEDGERNAME><AMOUNT>${amount}</AMOUNT><BILLALLOCATIONS.LIST><AMOUNT>-1</AMOUNT></BILLALLOCATIONS.LIST></ALLLEDGERENTRIES.LIST>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>Sales</LEDGERNAME><AMOUNT>${-amount}</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER>`;
  const xml = `<ENVELOPE><BODY><DATA><COLLECTION>
    ${v('Sales', 11, '20261101', -8000)}
    ${v('Receipt', 12, '20261105', 3000)}
    ${v('Sales', 13, '20261110', -500, '<ISOPTIONAL>Yes</ISOPTIONAL>')}
    ${v('Sales', 14, '20261111', -700, '<ISCANCELLED>Yes</ISCANCELLED>')}
    ${v('Debit Note', 15, '20261120', -1250.5)}
  </COLLECTION></DATA></BODY></ENVELOPE>`;
  assert.deepEqual(parseLedgerDebits(xml, 'Ramesh & Co'), [
    { masterId: 11, voucherType: 'Sales', voucherNo: '11', date: D(2026, 11, 1), amount: 8000 },
    { masterId: 15, voucherType: 'Debit Note', voucherNo: '15', date: D(2026, 11, 20), amount: 1250.5 },
  ]);
});

test('ledger-wise message: balance as per books and only the overdue pending entries (part-paid: only what is due)', async () => {
  const { fifoBills } = await import('../../electron/services/outstanding/rules.js');
  const bills = fifoBills([{ masterId: 2, voucherType: 'Sales', voucherNo: '2', date: D(2026, 11, 1), amount: 8000 }], 6000, 15);
  const e = evaluate({ ledger: 'Ramesh', mobile: '9876543210', total: 6000, bills }, { minAmount: 0, minOverdueDays: 0 }, D(2026, 12, 8));
  const text = renderMessage(null, { party: 'Ramesh', company: 'ABC', mode: 'ledger', evaluation: e });
  assert.match(text, /Balance as per our books: ₹6,000\.00 Dr/);
  assert.match(text, /• Sales #2 \| 1-Nov-2026 \| 22 days overdue \| ₹6,000\.00 \(of ₹8,000\.00\)/);
  assert.match(text, /Total due: ₹6,000\.00/);
});

test('ledger-wise (Tally standard): orders / notes are not in the books; opening balance dated from the books (For Test case)', async () => {
  const { parseLedgerDebits, isNonAccounting, parseBooksFrom, companyBooksRequest } = await import('../../electron/services/outstanding/tallyBills.js');
  const { fifoBills } = await import('../../electron/services/outstanding/rules.js');
  const types = [
    { name: 'Sales', parent: 'Sales' },
    { name: 'Sales Order', parent: 'Sales Order' },
    { name: 'SO Retail', parent: 'Sales Order' },
    { name: 'Delivery Note', parent: 'Delivery Note' },
    { name: 'GST Sales', parent: 'Sales' },
  ];
  assert.equal(isNonAccounting('SO Retail', types), true, 'a type under Sales Order');
  assert.equal(isNonAccounting('GST Sales', types), false);
  assert.equal(isNonAccounting('Purchase Order', []), true, 'without the list: the name decides');
  assert.equal(isNonAccounting('Sales', []), false);
  const v = (type, no, date, amount) => `<VOUCHER VCHTYPE="${type}"><DATE>${date}</DATE><VOUCHERTYPENAME>${type}</VOUCHERTYPENAME><VOUCHERNUMBER>${no}</VOUCHERNUMBER><MASTERID>${no}</MASTERID>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>For Test</LEDGERNAME><AMOUNT>${amount}</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER>`;
  const xml = `<ENVELOPE><BODY><DATA><COLLECTION>
    ${v('Sales', 62, '20260501', -5000)}
    ${v('Sales Order', 57, '20261205', -700)}
    ${v('Sales Order', 63, '20261208', -2800)}
    ${v('Delivery Note', 70, '20261208', -900)}
  </COLLECTION></DATA></BODY></ENVELOPE>`;
  const debits = parseLedgerDebits(xml, 'For Test', types);
  assert.deepEqual(debits.map((d) => d.voucherType), ['Sales'], 'only the accounting voucher');
  // Books from 1-Apr-2026
  assert.match(companyBooksRequest('Test'), /<TYPE>Company<\/TYPE><FETCH>NAME, BOOKSFROM/);
  const booksFrom = parseBooksFrom('<ENVELOPE><DATA><COLLECTION><COMPANY NAME="Other"><BOOKSFROM>20250401</BOOKSFROM></COMPANY><COMPANY NAME="Test"><BOOKSFROM>20260401</BOOKSFROM></COMPANY></COLLECTION></DATA></ENVELOPE>', 'Test');
  assert.equal(booksFrom, D(2026, 4, 1));
  // Balance 6,200 Dr: Sales #62 5,000 + 1,200 earlier (opening) balance.
  const bills = fifoBills(debits, 6200, 0, booksFrom);
  assert.deepEqual(bills.map((b) => [b.ref, b.amount, b.dueDate]), [
    ['Opening / earlier balance', 1200, D(2026, 4, 1)],
    ['Sales #62', 5000, D(2026, 5, 1)],
  ]);
  // 9-Dec, overdue by at least 30 days: both count -> 6,200 (orders never asked for).
  const e = evaluate({ ledger: 'For Test', mobile: '9651292995', total: 6200, bills }, { mode: 'ledger', minAmount: 0, minOverdueDays: 30 }, D(2026, 12, 9));
  assert.equal(e.qualifies, true);
  assert.equal(e.overdueAmount, 6200);
  assert.equal(e.maxOverdueDays, 252);
  const text = renderMessage('', { party: 'For Test', company: 'Test', mode: 'ledger', evaluation: e });
  assert.match(text, /Opening \/ earlier balance \| 1-Apr-2026 \| 252 days overdue \| ₹1,200.00/);
  assert.doesNotMatch(text, /Sales Order/);
});

test('groups: tree order with depth; a ticked group includes all its sub-groups', () => {
  const groups = [
    { name: 'Sundry Debtors', parent: 'Current Assets' },
    { name: 'Retail', parent: 'Sundry Debtors' },
    { name: 'Dealers', parent: 'Sundry Debtors' },
    { name: 'North Dealers', parent: 'Dealers' },
  ];
  assert.deepEqual(groupTree(groups, ['Walk-in']).map((g) => [g.name, g.depth]), [
    ['Sundry Debtors', 0], ['Dealers', 1], ['North Dealers', 2], ['Retail', 1], ['Walk-in', 0],
  ]);
  assert.equal(groupFilterOf(null, groups), null, 'nothing ticked = all groups');
  assert.equal(groupFilterOf([], groups), null);
  assert.deepEqual([...groupFilterOf(['Dealers'], groups)].sort(), ['Dealers', 'North Dealers']);
  const settings = { minOverdueDays: 0, minAmount: 0, groupFilter: groupFilterOf(['Dealers'], groups) };
  const today = Date.UTC(2026, 5, 30);
  const bill = [{ ref: 'A', billDate: null, dueDate: Date.UTC(2026, 0, 1), amount: 100 }];
  assert.equal(evaluate({ ledger: 'X', group: 'North Dealers', mobile: '9876543210', total: 100, bills: bill }, settings, today).qualifies, true);
  assert.equal(evaluate({ ledger: 'Y', group: 'Retail', mobile: '9876543210', total: 100, bills: bill }, settings, today).reason, 'Group not selected');
});

test('the debtor groups request uses the TDL functions $$IsBelongsTo and $$GroupSundryDebtors', () => {
  const xml = debtorGroupsRequest('Test');
  assert.ok(xml.includes('>$$IsBelongsTo:$$GroupSundryDebtors<'), xml);
  assert.ok(debtorsRequest('Test').includes('>$$IsBelongsTo:$$GroupSundryDebtors<'));
});

test('current financial year: 1 April to 31 March, moves on by itself', async () => {
  const { currentFinancialYear } = await import('../../electron/services/outstanding/rules.js');
  assert.deepEqual(currentFinancialYear(new Date(2026, 11, 18)), { from: '20260401', to: '20270331' });
  assert.deepEqual(currentFinancialYear(new Date(2027, 2, 31)), { from: '20260401', to: '20270331' }, '31 March: still the old year');
  assert.deepEqual(currentFinancialYear(new Date(2027, 3, 1)), { from: '20270401', to: '20280331' }, '1 April: the new year');
  assert.deepEqual(currentFinancialYear(new Date(2028, 3, 1)), { from: '20280401', to: '20290331' });
});

test('ledger-wise with the financial year: a balance from before the year is the opening balance dated 1 April', async () => {
  const { createOutstandingSource } = await import('../../electron/services/outstanding/tallyBills.js');
  const seen = [];
  const client = {
    postXml: async (_config, body) => {
      const id = body.match(/<ID>([^<]+)<\/ID>/)?.[1] ?? 'types';
      seen.push({ id, from: body.match(/<SVFROMDATE[^>]*>(\d{8})</)?.[1] ?? null });
      if (id === 'WATCDebtors') return '<ENVELOPE><DATA><LEDGER NAME="Old Party"><PARENT>Sundry Debtors</PARENT><CLOSINGBALANCE>-15000</CLOSINGBALANCE></LEDGER></DATA></ENVELOPE>';
      if (id === 'WATCCompanyBooks') return '<ENVELOPE><DATA><COMPANY NAME="Test"><BOOKSFROM>20020401</BOOKSFROM></COMPANY></DATA></ENVELOPE>';
      if (id === 'WATCLedgerEntries') {
        // this year: one sale of 5,000; the other 10,000 is from earlier years
        return '<ENVELOPE><DATA><VOUCHER VCHTYPE="Sales"><DATE>20260510</DATE><MASTERID>7</MASTERID><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME><VOUCHERNUMBER>9</VOUCHERNUMBER><ALLLEDGERENTRIES.LIST><LEDGERNAME>Old Party</LEDGERNAME><AMOUNT>-5000</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER></DATA></ENVELOPE>';
      }
      return '<ENVELOPE><DATA></DATA></ENVELOPE>';
    },
  };
  const [c] = await createOutstandingSource(client).fetch({}, 'Test', { ledgerWise: true, range: { from: '20260401', to: '20270331' } });
  assert.deepEqual(c.bills.map((b) => [b.ref, b.amount]), [['Opening / earlier balance', 10000], ['Sales #9', 5000]]);
  assert.equal(c.bills[0].billDate, Date.UTC(2026, 3, 1), 'dated 1-Apr-2026 (not 2002)');
  assert.ok(seen.filter((r) => r.id === 'WATCLedgerEntries').every((r) => r.from === '20260401'));
});
