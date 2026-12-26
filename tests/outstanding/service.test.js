// Outstanding Reminders end to end: fake Tally (XML like TallyPrime's) and
// fake WhatsApp; real database, rules, store and service.
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { openTempDb, addCompany } from '../helpers/tempDb.js';
import { insertAccount, updateAccount } from '../../electron/services/database.js';
import { TallyError } from '../../electron/services/tallyApi.js';
import { OutstandingReminderService, runEveryMs } from '../../electron/services/outstanding/index.js';
import * as store from '../../electron/services/outstanding/store.js';

const HOUR = 3_600_000;
let clock = new Date(2026, 5, 30, 11, 0, 0).getTime(); // 30-Jun-2026 11:00 local
const advance = (ms) => (clock += ms);

// ---------------------------------------------------------------- fake Tally
const tally = { up: true, open: ['Test'], ledgers: [], bills: new Map(), requests: [], groups: [] };
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
function setCustomer(name, { mobile = null, billWise = true, bills = [], group = 'Sundry Debtors' }) {
  tally.ledgers = tally.ledgers.filter((l) => l.name !== name);
  const total = bills.reduce((s, b) => s + b.amount, 0);
  tally.ledgers.push({ name, mobile, billWise, closing: -total, group });
  tally.bills.set(name, bills);
}
const tallyClient = {
  listOpenCompanies: async () => {
    if (!tally.up) throw new TallyError('Cannot reach Tally at http://localhost:9000.');
    return tally.open.map((name) => ({ name, guid: name === 'Test' ? 'guid-c1' : `guid-${name}` }));
  },
  postXml: async (_config, body) => {
    if (!tally.up) throw new TallyError('Cannot reach Tally at http://localhost:9000.');
    const company = body.match(/<SVCURRENTCOMPANY>([^<]*)<\/SVCURRENTCOMPANY>/)[1];
    tally.requests.push({
      company,
      id: body.match(/<ID>([^<]+)<\/ID>/)[1],
      from: body.match(/<SVFROMDATE[^>]*>(\d{8})</)?.[1] ?? null,
      to: body.match(/<SVTODATE[^>]*>(\d{8})</)?.[1] ?? null,
    });
    if (!tally.open.includes(company)) {
      tally.closedHits = (tally.closedHits ?? 0) + 1;
      throw new Error(`Tally would block: ${company} is not open`);
    }
    // closeAfterBills: the company is closed in Tally after this many one-customer bill requests.
    if (body.includes('<ID>WATCLedgerBills</ID>') && tally.closeAfterBills && tally.requests.filter((r) => r.id === 'WATCLedgerBills').length >= tally.closeAfterBills) {
      queueMicrotask(() => (tally.open = []));
    }
    if (body.includes('<ID>WATCDebtorGroups</ID>')) {
      const xml = tally.groups.map((g) => `<GROUP NAME="${esc(g.name)}"><PARENT>${esc(g.parent)}</PARENT></GROUP>`).join('');
      return `<ENVELOPE><BODY><DATA><COLLECTION>${xml}</COLLECTION></DATA></BODY></ENVELOPE>`;
    }
    // Group-wise: the customers (Dr balance only) / the pending bills of one group and its sub-groups.
    const inGroup = (group, target) => {
      for (let g = group, n = 0; g && n < 20; g = tally.groups.find((x) => x.name === g)?.parent, n += 1) if (g === target) return true;
      return false;
    };
    if (body.includes('<ID>WATCGroupDebtors</ID>')) {
      if (tally.groupBroken) throw new TallyError('Tally: unknown collection.');
      const group = body.match(/<CHILDOF>"([^"<]*)"<\/CHILDOF>/)[1].replace(/&amp;/g, '&');
      const xml = tally.ledgers
        .filter((l) => inGroup(l.group, group) && l.closing < 0)
        .map((l) => `<LEDGER NAME="${esc(l.name)}"><PARENT>${esc(l.group)}</PARENT>${l.mobile ? `<LEDGERMOBILE>${l.mobile}</LEDGERMOBILE>` : ''}
          <ISBILLWISEON>${l.billWise ? 'Yes' : 'No'}</ISBILLWISEON><CLOSINGBALANCE>${l.closing.toFixed(2)}</CLOSINGBALANCE></LEDGER>`)
        .join('');
      return `<ENVELOPE><BODY><DATA><COLLECTION>${xml}</COLLECTION></DATA></BODY></ENVELOPE>`;
    }
    // "All groups": every customer's pending bills in one request (allBillsBroken: an old Tally).
    if (body.includes('<ID>WATCAllBills</ID>')) {
      if (tally.allBillsBroken) throw new TallyError('Tally: unknown function.');
      if (tally.allBillsTimeout) throw new TallyError('Tally did not answer at http://localhost:9000 within 120 s.');
      const xml = tally.ledgers
        .filter((l) => l.billWise)
        .flatMap((l) => (tally.bills.get(l.name) ?? []).map((b) => `<BILL NAME="${esc(b.ref)}"><PARENT>${esc(l.name)}</PARENT><BILLDATE>${b.date}</BILLDATE>
          <CLOSINGBALANCE>${(-b.amount).toFixed(2)}</CLOSINGBALANCE>${b.credit ? `<BILLCREDITPERIOD>${b.credit}</BILLCREDITPERIOD>` : ''}</BILL>`))
        .join('');
      return `<ENVELOPE><BODY><DATA><COLLECTION>${xml}</COLLECTION></DATA></BODY></ENVELOPE>`;
    }
    if (body.includes('<ID>WATCGroupBills</ID>')) {
      if (tally.groupBillsBroken) throw new TallyError('Tally: unknown function.');
      const group = body.match(/\$\$IsLedOfGrp:\$Parent:"([^"]*)"/)[1].replace(/&amp;/g, '&');
      const xml = tally.ledgers
        .filter((l) => l.billWise && inGroup(l.group, group))
        .flatMap((l) => (tally.bills.get(l.name) ?? []).map((b) => `<BILL NAME="${esc(b.ref)}"><PARENT>${esc(l.name)}</PARENT><BILLDATE>${b.date}</BILLDATE>
          <CLOSINGBALANCE>${(-b.amount).toFixed(2)}</CLOSINGBALANCE>${b.credit ? `<BILLCREDITPERIOD>${b.credit}</BILLCREDITPERIOD>` : ''}</BILL>`))
        .join('');
      return `<ENVELOPE><BODY><DATA><COLLECTION>${xml}</COLLECTION></DATA></BODY></ENVELOPE>`;
    }
    if (body.includes('<ID>WATCDebtors</ID>')) {
      const xml = tally.ledgers
        .map((l) => `<LEDGER NAME="${esc(l.name)}"><PARENT>${esc(l.group)}</PARENT>${l.mobile ? `<LEDGERMOBILE>${l.mobile}</LEDGERMOBILE>` : ''}
          <ISBILLWISEON>${l.billWise ? 'Yes' : 'No'}</ISBILLWISEON><CLOSINGBALANCE>${l.closing ? l.closing.toFixed(2) : ''}</CLOSINGBALANCE></LEDGER>`)
        .join('');
      return `<ENVELOPE><BODY><DESC><CMPINFO><LEDGER>9</LEDGER></CMPINFO></DESC><DATA><COLLECTION>${xml}</COLLECTION></DATA></BODY></ENVELOPE>`;
    }
    if (body.includes('<ID>WATCLedgerBills</ID>')) {
      const ledger = body.match(/<CHILDOF>([^<]*)<\/CHILDOF>/)[1].replace(/&amp;/g, '&');
      const xml = (tally.bills.get(ledger) ?? [])
        .map((b) => `<BILL NAME="${esc(b.ref)}"><PARENT>${esc(ledger)}</PARENT><BILLDATE>${b.date}</BILLDATE>
          <CLOSINGBALANCE>${(-b.amount).toFixed(2)}</CLOSINGBALANCE>${b.credit ? `<BILLCREDITPERIOD>${b.credit}</BILLCREDITPERIOD>` : ''}</BILL>`)
        .join('');
      return `<ENVELOPE><BODY><DATA><COLLECTION>${xml}</COLLECTION></DATA></BODY></ENVELOPE>`;
    }
    // Ledger-wise, many customers: the vouchers of every customer for one month (debtorEntriesBroken: an old Tally).
    if (body.includes('<ID>WATCDebtorEntries</ID>')) {
      if (tally.debtorEntriesBroken) throw new TallyError('Tally: unknown function.');
      const from = body.match(/<SVFROMDATE[^>]*>(\d{8})</)[1];
      const to = body.match(/<SVTODATE[^>]*>(\d{8})</)[1];
      const xml = tally.ledgers
        .flatMap((l) => (tally.bills.get(l.name) ?? []).filter((b) => b.date >= from && b.date <= to).map((b, i) => `<VOUCHER REMOTEID="${esc(l.name)}-${i}" VCHTYPE="Sales"><DATE>${b.date}</DATE><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>
          ${b.masterId ? `<MASTERID>${b.masterId}</MASTERID>` : ''}<PARTYLEDGERNAME>${esc(l.name)}</PARTYLEDGERNAME>
          <VOUCHERNUMBER>${esc(b.ref)}</VOUCHERNUMBER><ISOPTIONAL>No</ISOPTIONAL>
          <ALLLEDGERENTRIES.LIST><LEDGERNAME>${esc(l.name)}</LEDGERNAME><AMOUNT>-${b.amount.toFixed(2)}</AMOUNT></ALLLEDGERENTRIES.LIST>
          <ALLLEDGERENTRIES.LIST><LEDGERNAME>Sales</LEDGERNAME><AMOUNT>${b.amount.toFixed(2)}</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER>`))
        .join('');
      return `<ENVELOPE><BODY><DATA><COLLECTION>${xml}</COLLECTION></DATA></BODY></ENVELOPE>`;
    }
    if (body.includes('<ID>WATCPartyVouchers</ID>') || body.includes('<ID>WATCLedgerEntries</ID>')) {
      if (tally.vouchersBroken) throw new TallyError('Tally did not answer within 30 s.');
      const party = body.match(/\$PartyLedgerName = "([^"]*)"/)[1].replace(/&amp;/g, '&');
      const xml = (tally.bills.get(party) ?? [])
        .map((b, i) => `<VOUCHER REMOTEID="v${i}" VCHTYPE="Sales"><DATE>${b.date}</DATE><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME>
          ${b.masterId ? `<MASTERID>${b.masterId}</MASTERID>` : ''}
          <VOUCHERNUMBER>${esc(b.ref)}</VOUCHERNUMBER><ISOPTIONAL>No</ISOPTIONAL><AMOUNT>-${b.amount.toFixed(2)}</AMOUNT>
          <ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>Widget</STOCKITEMNAME><BILLEDQTY> 2 Nos</BILLEDQTY><RATE>${(b.amount / 2).toFixed(2)}/Nos</RATE>
            <AMOUNT>${b.amount.toFixed(2)}</AMOUNT></ALLINVENTORYENTRIES.LIST>
          <ALLLEDGERENTRIES.LIST><LEDGERNAME>${esc(party)}</LEDGERNAME><AMOUNT>-${b.amount.toFixed(2)}</AMOUNT>
            <BILLALLOCATIONS.LIST><NAME>${esc(b.ref)}</NAME><BILLTYPE>New Ref</BILLTYPE><AMOUNT>-${b.amount.toFixed(2)}</AMOUNT></BILLALLOCATIONS.LIST>
          </ALLLEDGERENTRIES.LIST></VOUCHER>`)
        .join('');
      return `<ENVELOPE><BODY><DATA><COLLECTION>${xml}</COLLECTION></DATA></BODY></ENVELOPE>`;
    }
    throw new Error('unexpected request');
  },
};

// ---------------------------------------------------------------- fake WhatsApp
const sent = [];
let connected = true;
const socket = {
  onWhatsApp: async (num) => [{ exists: num !== '919000000099', jid: `${num}@s.whatsapp.net` }],
  sendMessage: async (jid, content) => {
    sent.push({ jid, text: content.text, fileName: content.fileName, caption: content.caption, isPdf: content.mimetype === 'application/pdf' });
    return { key: { id: `OUT${sent.length}` } };
  },
};
const whatsapp = { getSocket: (id) => (id === 'acc1' && connected ? socket : null) };

let svc;
before(() => {
  openTempDb();
  addCompany('c1', 'Test');
  addCompany('c2', 'Closed Co');
  insertAccount({ id: 'acc1', label: 'Office', companyId: 'c1' });
  svc = new OutstandingReminderService();
  svc.init({ tallyClient, getTallyConfig: () => ({ host: 'localhost', port: 9000 }), whatsapp, now: () => clock, sendGapMs: 0, start: false });
});

const ABC = '919876543210';
const XYZ = '919811111111';
beforeEach(() => {
  tally.up = true;
  tally.open = ['Test'];
  tally.ledgers = [];
  tally.bills = new Map();
  tally.requests = [];
  tally.groupBroken = false;
  tally.groupBillsBroken = false;
  tally.allBillsBroken = false;
  tally.allBillsTimeout = false;
  tally.debtorEntriesBroken = false;
  tally.closeAfterBills = 0;
  tally.closedHits = 0;
  tally.groups = [];
  connected = true;
  setCustomer('ABC Traders', {
    mobile: '98765 43210',
    bills: [
      { ref: 'Inv 101', date: '20260401', credit: '30 Days', amount: 12000 }, // due 1-May: 60 days overdue
      { ref: 'Inv 115', date: '20260610', credit: '10 Days', amount: 8500 }, // due 20-Jun: 10 days overdue
    ],
  });
  setCustomer('XYZ Ltd', { mobile: '9811111111', bills: [{ ref: 'S-9', date: '20260520', amount: 3000 }] }); // 41 days
  setCustomer('No Phone & Co', { bills: [{ ref: 'S-1', date: '20260101', amount: 50000 }] });
  setCustomer('Paid Up', { mobile: '9822222222', bills: [] });
});

const save = (patch) => svc.saveSettings('c1', patch);

test('defaults: sync every 60 min (1 hour), send every 24 h (1 day), bill-wise, test mode on; settings are saved per company', () => {
  const s = svc.getSettings('c1');
  assert.equal(s.syncIntervalMin, 60);
  assert.equal(s.sendIntervalHours, 24);
  assert.equal(s.mode, 'billwise');
  assert.equal(s.testMode, true);
  assert.equal(s.enabled, false);

  save({ syncIntervalMin: 10, sendIntervalHours: 36, minAmount: 5000, minOverdueDays: 30, mode: 'ledger', senderSessionId: 'acc1', testNumber: '+91 90000 00001' });
  const again = svc.getSettings('c1');
  assert.equal(again.syncIntervalMin, 10);
  assert.equal(again.sendIntervalHours, 36);
  assert.equal(again.minAmount, 5000);
  assert.equal(again.minOverdueDays, 30);
  assert.equal(again.mode, 'ledger');
  assert.equal(save({ mode: 'total' }).mode, 'ledger', "the old 'total' is ledger-wise now");
  assert.throws(() => save({ mode: 'weekly' }), /bill-wise or ledger-wise/);
  assert.equal(again.testNumber, '919000000001');
  assert.equal(svc.getSettings('c2').syncIntervalMin, 60, 'the other company keeps its own settings');

  assert.throws(() => save({ syncIntervalMin: 0 }), /Sync interval/);
  assert.throws(() => save({ sendIntervalHours: 0.001 }), /from 1 minute/);
  assert.equal(save({ sendIntervalHours: 1 / 60 }).sendIntervalHours, 1 / 60, '1 minute is allowed');
  // The screen takes days (points allowed) and sends days x 24 h, rounded to whole minutes.
  assert.equal(save({ sendIntervalHours: Math.round(1.5 * 1440) / 60 }).sendIntervalHours, 36, '1.5 days = 36 h');
  assert.equal(save({ sendIntervalHours: Math.round(0.5 * 1440) / 60 }).sendIntervalHours, 12, '0.5 day = 12 h');
  save({ sendIntervalHours: 36 });
  assert.throws(() => save({ minAmount: -1 }), /0 or more/);
  assert.equal(svc.getSettings('c1').maxAmount, 0, 'default: no maximum');
  assert.equal(save({ minAmount: 1000, maxAmount: 50000 }).maxAmount, 50000);
  assert.throws(() => save({ minAmount: 60000 }), /maximum must be the minimum or more/);
  assert.throws(() => save({ maxAmount: -5 }), /0 or more/);
  save({ minAmount: 5000, maxAmount: 0 });
  
  assert.throws(() => save({ sendFromHour: 20, sendToHour: 9 }), /start must be before/);
  assert.throws(() => save({ testNumber: 'abc' }), /not a valid/);
  assert.throws(() => svc.saveSettings('c2', { enabled: true }), /No WhatsApp number is linked/);
  // Send reminders from: always the company's own number, a choice from the screen is ignored.
  assert.equal(svc.saveSettings('c1', { senderSessionId: 'acc-other' }).senderSessionId, 'acc1');
  assert.equal(svc.getSettings('c2').senderSessionId, null, 'a company without a number has no sender');
});

test('sync reads Tally, keeps customers who owe, and the preview shows who qualifies and why not', async () => {
  save({ enabled: false, minAmount: 5000, minOverdueDays: 30, mode: 'billwise', senderSessionId: 'acc1', testMode: true, testNumber: '9000000001' });
  const p = await svc.syncNow('c1');
  assert.equal(p.summary.customers, 3, 'Paid Up owes nothing');
  const row = (name) => p.rows.find((r) => r.ledger === name);
  assert.equal(row('ABC Traders').qualifies, true);
  assert.equal(row('ABC Traders').overdueAmount, 12000);
  assert.equal(row('ABC Traders').maxOverdueDays, 60);
  assert.equal(row('XYZ Ltd').reason, 'Overdue ₹3,000.00 is below ₹5,000.00');
  assert.equal(row('No Phone & Co').reason, 'No mobile number in ledger');
  assert.equal(p.summary.noMobile, 1);
  assert.equal(sent.length, 0, 'Sync now never sends');
});

test('test mode: reminders go to the test number, marked TEST; interval per customer; then real mode', async () => {
  save({ enabled: true, minAmount: 1000, minOverdueDays: 30, mode: 'billwise', senderSessionId: 'acc1', testMode: true, testNumber: '9000000001', sendIntervalHours: 24 });
  const before = sent.length;
  const r = await svc.runCycle('c1');
  assert.equal(r.sent, 2, 'ABC and XYZ (No Phone & Co has no mobile)');
  const mine = sent.slice(before);
  assert.ok(mine.every((m) => m.jid === '919000000001@s.whatsapp.net'), 'only to the test number');
  const abc = mine.find((m) => m.text.includes('ABC Traders'));
  assert.match(abc.text, /^\[TEST - would go to ABC Traders \(\+919876543210\)\]/);
  assert.match(abc.text, /\*Sales #Inv 101\* \| 1-Apr-2026\nOverdue: 60 days\nWidget: 2 Nos x ₹6000\.00\/Nos = ₹12,000\.00\nAmount: ₹12,000\.00/, 'with the voucher details');
  assert.doesNotMatch(abc.text, /Inv 115/, 'only bills 30+ days overdue are listed');

  // Next sync 5 minutes later: nothing again (24 h per customer).
  advance(5 * 60_000);
  assert.equal((await svc.runCycle('c1')).sent, 0);

  // Real mode: customers get their own reminder (test sends do not count for real ones).
  save({ testMode: false });
  const r2 = await svc.runCycle('c1');
  assert.equal(r2.sent, 2);
  const real = sent.slice(-2).map((m) => m.jid).sort();
  assert.deepEqual(real, [`${XYZ}@s.whatsapp.net`, `${ABC}@s.whatsapp.net`].sort());
  assert.doesNotMatch(sent.at(-1).text, /TEST/);

  // 23 h later: still nothing; 24 h after: again, while they still owe.
  advance(23 * HOUR);
  assert.equal((await svc.runCycle('c1')).sent, 0);
  advance(1 * HOUR + 60_000);
  tally.bills.set('XYZ Ltd', []); // XYZ paid in the meantime
  tally.ledgers.find((l) => l.name === 'XYZ Ltd').closing = 0;
  const r3 = await svc.runCycle('c1');
  assert.equal(r3.sent, 1, 'only ABC: XYZ paid');
  assert.equal(sent.at(-1).jid, `${ABC}@s.whatsapp.net`);

  const log = svc.listReminders('c1');
  assert.ok(log.length >= 5);
  assert.match(log[0].code, /^REM-\d{6}$/);
  assert.equal(log[0].ledger, 'ABC Traders');
  assert.equal(log[0].status, 'SENT');
  assert.equal(log[0].test, false);
  assert.equal(log[0].amount, 12000);
  assert.equal(log[0].bills[0].ref, 'Inv 101');
  assert.equal(svc.listReminders('c1', { status: 'TEST' }).every((x) => x.test), true);
  assert.equal(svc.listReminders('c1', { search: 'XYZ' }).every((x) => x.ledger === 'XYZ Ltd'), true);
});

test('sending interval of 120 h is respected', async () => {
  save({ enabled: true, testMode: false, minAmount: 0, minOverdueDays: 0, sendIntervalHours: 120, senderSessionId: 'acc1' });
  advance(200 * HOUR);
  const first = await svc.runCycle('c1');
  assert.ok(first.sent >= 1);
  advance(119 * HOUR);
  assert.equal((await svc.runCycle('c1')).sent, 0);
  advance(2 * HOUR);
  assert.ok((await svc.runCycle('c1')).sent >= 1);
});

test('run timer: sync interval, or the reminder interval when that is shorter (never under 1 min)', () => {
  const MIN = 60_000;
  assert.equal(runEveryMs({ syncIntervalMin: 5, sendIntervalHours: 1 / 60 }), 1 * MIN, 'reminder every 1 min -> run every 1 min');
  assert.equal(runEveryMs({ syncIntervalMin: 5, sendIntervalHours: 3 / 60 }), 3 * MIN);
  assert.equal(runEveryMs({ syncIntervalMin: 5, sendIntervalHours: 24 }), 5 * MIN, 'reminder every 24 h -> run every 5 min (sync)');
  assert.equal(runEveryMs({ syncIntervalMin: 1, sendIntervalHours: 1 / 60 }), 1 * MIN);
  assert.equal(runEveryMs({ syncIntervalMin: 10, sendIntervalHours: 0.001 }), 1 * MIN, 'never more than once a minute');
});

test('reminder every 1 minute: a reminder at each 1-minute run', async () => {
  save({ enabled: true, testMode: false, minAmount: 0, minOverdueDays: 0, sendIntervalHours: 1 / 60, senderSessionId: 'acc1', syncIntervalMin: 5 });
  advance(300 * HOUR);
  const d = new Date(clock);
  clock = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12, 0).getTime();
  const counts = [];
  for (let i = 0; i < 3; i += 1) {
    counts.push((await svc.runCycle('c1')).sent);
    advance(runEveryMs(svc.getSettings('c1')) + 1_000); // the next timer run (+ the time a run takes)
  }
  assert.ok(counts.every((n) => n >= 1), `a reminder every run: ${counts}`);
  save({ sendIntervalHours: 24 });
});

test('sending interval in minutes (e.g. 30 min)', async () => {
  save({ enabled: true, testMode: false, minAmount: 0, minOverdueDays: 0, sendIntervalHours: 30 / 60, senderSessionId: 'acc1' });
  advance(200 * HOUR);
  const d = new Date(clock);
  clock = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12, 0).getTime();
  assert.ok((await svc.runCycle('c1')).sent >= 1);
  advance(25 * 60_000);
  assert.equal((await svc.runCycle('c1')).sent, 0, '25 min later: not yet');
  advance(5 * 60_000);
  assert.ok((await svc.runCycle('c1')).sent >= 1, '30 min later: again');
  save({ sendIntervalHours: 24 });
});

test('nothing is sent outside sending hours, when WhatsApp is down, or when Tally/company is not available', async () => {
  save({ enabled: true, testMode: false, minAmount: 0, minOverdueDays: 0, sendIntervalHours: 24, senderSessionId: 'acc1', sendFromHour: 9, sendToHour: 21 });
  advance(48 * HOUR);
  const d = new Date(clock);
  clock = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 22, 30).getTime(); // 22:30
  assert.equal((await svc.runCycle('c1')).sent, 0);
  assert.match(store.getSyncState('c1').sendNote, /outside sending hours/);

  clock = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 10, 0).getTime(); // next day 10:00
  connected = false;
  assert.equal((await svc.runCycle('c1')).sent, 0);
  assert.match(store.getSyncState('c1').sendNote, /not connected/);
  connected = true;

  tally.up = false;
  const down = await svc.runCycle('c1');
  assert.equal(down.ok, false);
  assert.equal(down.sent, undefined, 'no sending from old data');
  assert.match(store.getSyncState('c1').lastError, /Cannot reach Tally/);
  tally.up = true;

  tally.open = ['Other Co'];
  tally.requests = [];
  const closed = await svc.runCycle('c1');
  assert.match(closed.error, /Test is not open in Tally/);
  assert.equal(tally.requests.length, 0, 'a closed company is never asked about');
  tally.open = ['Test'];

  assert.ok((await svc.runCycle('c1')).sent >= 1, 'all fine again: sends');
});

test("Don't remind, Send now (fresh from Tally, any time) and a number not on WhatsApp", async () => {
  save({ enabled: true, testMode: false, minAmount: 0, minOverdueDays: 0, sendIntervalHours: 24, senderSessionId: 'acc1', sendFromHour: 9, sendToHour: 21 });
  advance(72 * HOUR);
  svc.setSkip('c1', 'ABC Traders', true);
  const before = sent.length;
  await svc.runCycle('c1');
  assert.ok(!sent.slice(before).some((m) => m.jid.startsWith(ABC)), 'skipped customer gets nothing');
  assert.equal(svc.preview('c1').rows.find((r) => r.ledger === 'ABC Traders').skipped, true);
  svc.setSkip('c1', 'ABC Traders', false);

  // Send now ignores the interval (XYZ was just reminded) but reads Tally first.
  const n = sent.length;
  const r = await svc.sendNow('c1', 'XYZ Ltd');
  assert.equal(r.status, 'SENT');
  assert.equal(r.trigger, 'manual');
  assert.equal(sent.length, n + 1);
  tally.bills.set('XYZ Ltd', []);
  tally.ledgers.find((l) => l.name === 'XYZ Ltd').closing = 0;
  await assert.rejects(svc.sendNow('c1', 'XYZ Ltd'), /nothing outstanding in Tally now/);
  await assert.rejects(svc.sendNow('c1', 'No Phone & Co'), /no valid mobile/);

  setCustomer('Wrong Number', { mobile: '9000000099', bills: [{ ref: 'S-5', date: '20260101', amount: 700 }] });
  const failed = await svc.sendNow('c1', 'Wrong Number');
  assert.equal(failed.status, 'FAILED');
  assert.match(failed.error, /not on WhatsApp/);
  assert.equal(svc.listReminders('c1', { status: 'FAILED' })[0].ledger, 'Wrong Number');
});

test('voucher details unavailable: the reminder still goes, with the bill lines only', async () => {
  save({ enabled: true, testMode: false, minAmount: 0, minOverdueDays: 0, mode: 'billwise', sendIntervalHours: 24, senderSessionId: 'acc1' });
  tally.vouchersBroken = true;
  try {
    const r = await svc.sendNow('c1', 'ABC Traders');
    assert.equal(r.status, 'SENT');
    assert.match(sent.at(-1).text, /• Inv 101 \| 1-Apr-2026 \| \d+ days overdue \| ₹12,000\.00/);
  } finally {
    tally.vouchersBroken = false;
  }
});

test('bill-wise + "Attach bill PDF": ONE message - a PDF of the due bills with the reminder text as caption', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const printed = [];
  const tallyPdf = {
    exportMany: async (_config, company, vouchers, file) => {
      const results = vouchers.map((v) => (v.masterId === 666 ? { ok: false, error: 'Tally did not return the invoice print.' } : { ok: true }));
      const ok = vouchers.filter((_, i) => results[i].ok);
      printed.push({ company, masterIds: ok.map((v) => v.masterId) });
      if (!ok.length) return { file: null, results };
      fs.writeFileSync(file, '%PDF-fake');
      return { file, results };
    },
  };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'or-pdf-'));
  const svc2 = new OutstandingReminderService();
  svc2.init({ tallyClient, getTallyConfig: () => ({ host: 'localhost', port: 9000 }), whatsapp, now: () => clock, sendGapMs: 0, tallyPdf, dataDir, start: false });
  save({ enabled: true, testMode: false, minAmount: 0, minOverdueDays: 0, mode: 'billwise', sendIntervalHours: 24, senderSessionId: 'acc1' });
  assert.equal(svc.getSettings('c1').attachPdf, true, 'on by default');
  setCustomer('PDF Party', {
    mobile: '9833333333',
    bills: [
      { ref: 'Inv 201', date: '20260401', amount: 1000, masterId: 501 },
      { ref: 'Inv 202', date: '20260402', amount: 2000, masterId: 666 }, // Tally cannot print it
      { ref: 'Inv 203', date: '20260403', amount: 3000, masterId: 503 },
      { ref: 'Opening', date: '20260101', amount: 500 }, // no voucher MasterID
    ],
  });
  updateAccount('acc1', { phoneNumber: '+917000000001' });
  const before = sent.length;
  const r = await svc2.sendNow('c1', 'PDF Party');
  assert.equal(r.status, 'SENT');
  assert.deepEqual([r.senderSessionId, r.senderNumber], ['acc1', '917000000001'], 'the log keeps the sending number');
  assert.equal(svc.listReminders('c1', { search: '7000000001' })[0].id, r.id, 'searchable by the sending number');
  const out = sent.slice(before);
  assert.equal(out.length, 1, 'one single message');
  assert.equal(out[0].isPdf, true);
  assert.equal(out[0].fileName, 'Pending bills - PDF Party.pdf');
  assert.match(out[0].caption, /^Dear PDF Party,/, 'the reminder text is the caption');
  assert.match(out[0].caption, /Opening/, 'a bill without an invoice is still listed in the text');
  assert.deepEqual(printed, [{ company: 'Test', masterIds: [501, 503] }], 'only this customer\u2019s due bills, in one PDF');
  const byRef = Object.fromEntries(r.bills.map((b) => [b.ref, b]));
  assert.deepEqual([byRef['Inv 201'].pdf, byRef['Inv 202'].pdf, byRef['Inv 203'].pdf, byRef.Opening.pdf], ['sent', 'failed', 'sent', 'none']);
  assert.match(byRef['Inv 202'].pdfError, /invoice print/);
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'outstanding-pdf')), [], 'the PDF file is not kept');

  // No bill can be printed: the reminder goes as text.
  setCustomer('Only Opening', { mobile: '9844444444', bills: [{ ref: 'Opening', date: '20260101', amount: 900 }] });
  const b2 = sent.length;
  await svc2.sendNow('c1', 'Only Opening');
  assert.deepEqual(sent.slice(b2).map((m) => [Boolean(m.text), m.isPdf]), [[true, false]]);

  // Turned off: text only. Ledger-wise with PDF: the prints of its pending entries too.
  save({ attachPdf: false });
  advance(25 * HOUR);
  const b3 = sent.length;
  await svc2.sendNow('c1', 'PDF Party');
  assert.equal(sent.slice(b3).filter((m) => m.isPdf).length, 0);
  save({ attachPdf: true, mode: 'ledger' });
  const b4 = sent.length;
  await svc2.sendNow('c1', 'PDF Party');
  assert.equal(sent.slice(b4).filter((m) => m.isPdf).length, 1);
  save({ mode: 'billwise' });
});

test('Tally hangs on an invoice print (e.g. an "Error in TDL" box): PDFs pause 30 min, reminders go as text', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  let calls = 0;
  const tallyPdf = {
    exportMany: async (_config, _company, vouchers) => {
      calls += 1;
      return { file: null, results: vouchers.map(() => ({ ok: false, error: 'Tally did not answer at http://localhost:9000 within 120 s.' })) };
    },
  };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'or-hang-'));
  const svc2 = new OutstandingReminderService();
  svc2.init({ tallyClient, getTallyConfig: () => ({ host: 'localhost', port: 9000 }), whatsapp, now: () => clock, sendGapMs: 0, tallyPdf, dataDir, start: false });
  save({ enabled: true, testMode: false, minAmount: 0, minOverdueDays: 0, mode: 'billwise', attachPdf: true, sendIntervalHours: 24, senderSessionId: 'acc1' });
  setCustomer('Hang Party', { mobile: '9855555555', bills: [{ ref: 'Inv 301', date: '20260401', amount: 1000, masterId: 701 }] });
  const b1 = sent.length;
  const r1 = await svc2.sendNow('c1', 'Hang Party');
  assert.equal(r1.status, 'SENT', 'the reminder still goes');
  assert.deepEqual(sent.slice(b1).map((m) => m.isPdf), [false], 'as text');
  assert.equal(calls, 1);
  assert.ok(svc2.activityLog('c1').some((row) => row.title === 'Invoice PDF paused'), 'a note in the activity log');

  // Within 30 min: Tally is not asked for the print again.
  advance(25 * HOUR);
  const r2 = await svc2.sendNow('c1', 'Hang Party');
  assert.equal(calls, 2, 'a day later the pause is over: asked again');
  clock += 10 * 60_000;
  const r3 = await svc2.sendNow('c1', 'Hang Party');
  assert.equal(calls, 2, 'paused: not asked');
  assert.match(r3.bills[0].pdfError, /^PDF paused till /);
  assert.equal(r2.status, 'SENT');
});

test('ledger-wise + PDF: only the overdue pending entries (FIFO, after the rules) are printed - a paid entry never', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const printed = [];
  const tallyPdf = {
    exportMany: async (_config, company, vouchers, file) => {
      printed.push(vouchers.map((v) => v.masterId));
      fs.writeFileSync(file, '%PDF-fake');
      return { file, results: vouchers.map(() => ({ ok: true })) };
    },
  };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'or-ledger-'));
  const svc2 = new OutstandingReminderService();
  svc2.init({ tallyClient, getTallyConfig: () => ({ host: 'localhost', port: 9000 }), whatsapp, now: () => clock, sendGapMs: 0, tallyPdf, dataDir, start: false });
  save({ enabled: true, testMode: false, minAmount: 0, minOverdueDays: 0, mode: 'ledger', attachPdf: true, sendIntervalHours: 24, senderSessionId: 'acc1' });
  // Two sales: 701 (1,00,000, older) and 702 (50,000). Balance 1,00,000 -> FIFO: 702 fully
  // pending, 701 only 50,000 pending (part-paid).
  setCustomer('Ledger Party', {
    mobile: '9844444444',
    billWise: false,
    bills: [
      { ref: '701', date: '20260401', amount: 100000, masterId: 701 },
      { ref: '702', date: '20260501', amount: 50000, masterId: 702 },
    ],
  });
  tally.ledgers.find((l) => l.name === 'Ledger Party').closing = -100000;
  const before = sent.length;
  const r = await svc2.sendNow('c1', 'Ledger Party');
  assert.equal(r.status, 'SENT');
  assert.deepEqual(printed, [[701, 702]], 'the prints of the pending entries only');
  const out = sent.slice(before);
  assert.equal(out.length, 1);
  assert.equal(out[0].fileName, 'Pending bills - Ledger Party.pdf');
  assert.match(out[0].caption, /Balance as per our books: ₹1,00,000\.00 Dr/);
  assert.match(out[0].caption, /Sales #701 \| 1-Apr-2026 \| \d+ days overdue \| ₹50,000\.00 \(of ₹1,00,000\.00\)/, 'part-paid: only the 50,000 still due');
  // Fully paid: balance 50,000 -> only 702; 701 is not sent at all.
  tally.ledgers.find((l) => l.name === 'Ledger Party').closing = -50000;
  printed.length = 0;
  const r2 = await svc2.sendNow('c1', 'Ledger Party');
  assert.equal(r2.status, 'SENT');
  assert.deepEqual(printed, [[702]], 'a paid entry is never printed');
  assert.doesNotMatch(r2.message, /#701/);
  save({ mode: 'billwise' });
});

test('activity log: each sync (with time taken and counts), each reminder (steps timed) and a failed sync', async () => {
  svc.clearActivity('c1');
  save({ enabled: true, minAmount: 1000, minOverdueDays: 30, mode: 'billwise', senderSessionId: 'acc1', testMode: true, testNumber: '9000000001', sendIntervalHours: 24 });
  advance(25 * HOUR);
  await svc.runCycle('c1');

  const log = svc.activityLog('c1');
  const sync = log.find((r) => r.source === 'sync' && r.title === 'Scheduled sync');
  assert.ok(sync, 'the sync is logged');
  assert.equal(sync.status, 'ok');
  assert.ok(Number.isFinite(sync.ms), 'with the time it took');
  assert.match(sync.detail, /customer\(s\) with outstanding · 2 match the settings/);

  const sentRows = log.filter((r) => r.source === 'reminder' && r.ref.kind === 'event' && r.title.startsWith('Reminder sent (test)'));
  assert.equal(sentRows.length, 2, 'one row per reminder');
  assert.match(sentRows[0].detail, /REM-\d+ · .+ → \+919000000001/);
  assert.match(sentRows[0].detail, /WhatsApp \d/, 'time of each step');
  assert.ok(sentRows[0].hasBody);
  assert.match(svc.activityEntry(sentRows[0].ref).response, /^\[TEST - would go to/, 'the message sent');

  // Tally down: the failed sync is logged with the reason.
  tally.up = false;
  advance(HOUR);
  await svc.runCycle('c1', { send: false });
  const failed = svc.activityLog('c1').find((r) => r.source === 'sync' && r.title === 'Sync now');
  assert.equal(failed.status, 'error');
  assert.ok(failed.detail.length > 0);

  // App restarted (the live log is gone): the reminders still show, from the reminder log.
  svc.clearActivity('c1');
  const after = svc.activityLog('c1').filter((r) => r.source !== 'tally');
  assert.ok(after.length >= 2 && after.every((r) => r.ref.kind === 'reminder'), 'only the saved reminders are left');
  assert.match(after[0].title, /^Reminder sent \(test\)/);
  assert.match(after[0].detail, /REM-\d+ · .+ → \+919000000001/);
  assert.match(svc.activityEntry(after[0].ref).response, /^\[TEST - would go to/);
});


test('Tally groups: Tally is asked for the bills of the ticked groups only (with sub-groups); only they get reminders', async () => {
  tally.groups = [
    { name: 'Sundry Debtors', parent: 'Current Assets' },
    { name: 'Delhi Parties', parent: 'Sundry Debtors' },
    { name: 'Retail', parent: 'Sundry Debtors' },
    { name: 'North Delhi', parent: 'Delhi Parties' },
  ];
  setCustomer('ABC Traders', { mobile: '98765 43210', group: 'North Delhi', bills: [{ ref: 'Inv 101', date: '20260401', credit: '30 Days', amount: 12000 }] });
  setCustomer('XYZ Ltd', { mobile: '9811111111', group: 'Retail', bills: [{ ref: 'S-9', date: '20260520', amount: 3000 }] });
  save({ enabled: true, minAmount: 0, minOverdueDays: 0, mode: 'billwise', senderSessionId: 'acc1', testMode: false, sendIntervalHours: 24, ledgerGroups: ['Delhi Parties'] });
  advance(48 * HOUR);
  const before = sent.length;
  tally.requests = [];
  await svc.runCycle('c1');
  // Less work for Tally: the groups first (light), then Delhi Parties only: its customers in
  // ONE request and all their pending bills in ONE request (not one per customer).
  const ids = tally.requests.map((r) => r.id);
  assert.equal(ids[0], 'WATCDebtorGroups', 'groups are read first');
  assert.equal(ids.filter((id) => id === 'WATCDebtors').length, 0, 'not every debtor of the company');
  assert.equal(ids.filter((id) => id === 'WATCGroupDebtors').length, 1, 'the customers of Delhi Parties');
  assert.equal(ids.filter((id) => id === 'WATCGroupBills').length, 1, 'their bills in one request');
  assert.equal(ids.filter((id) => id === 'WATCLedgerBills').length, 0, 'no request per customer');
  assert.equal(ids.filter((id) => id === 'WATCPartyVouchers').length, 1, 'voucher details of ABC only');
  const to = sent.slice(before).map((m) => m.jid);
  assert.ok(to.includes(`${ABC}@s.whatsapp.net`), 'North Delhi is inside Delhi Parties');
  assert.ok(!to.includes(`${XYZ}@s.whatsapp.net`), 'Retail was not ticked');

  // The screen: the groups as a tree with how many owe, each customer's group and the reason.
  const groups = svc.getSettings('c1').groups;
  assert.deepEqual(groups.map((g) => `${'-'.repeat(g.depth)}${g.name}`), ['Sundry Debtors', '-Delhi Parties', '--North Delhi', '-Retail']);
  assert.equal(groups.find((g) => g.name === 'North Delhi').customers, 1);
  assert.equal(groups.find((g) => g.name === 'Retail').customers, 0, 'not read: no count');
  const rows = svc.preview('c1').rows;
  assert.equal(rows.find((r) => r.ledger === 'ABC Traders').group, 'North Delhi');
  assert.ok(!rows.some((r) => r.ledger === 'XYZ Ltd'), 'other groups are not read, so not listed');
  assert.match(svc.activityLog('c1').find((r) => r.source === 'sync').detail, /read group-wise from Tally \(1 group\(s\), bills in one request per group\)/);
  assert.equal(svc.preview('c1').rows.find((r) => r.ledger === 'ABC Traders').overdueAmount, 12000, 'the bill from the group request');

  // A sub-group ticked with its parent: the customer once.
  save({ ledgerGroups: ['Delhi Parties', 'North Delhi'] });
  await svc.runCycle('c1', { send: false });
  assert.equal(svc.preview('c1').rows.filter((r) => r.ledger === 'ABC Traders').length, 1);

  // The group requests not available in this Tally: the company-wide way, filtered here.
  tally.groupBroken = true;
  save({ ledgerGroups: ['Delhi Parties'] });
  tally.requests = [];
  await svc.runCycle('c1', { send: false });
  const ids2 = tally.requests.map((r) => r.id);
  assert.equal(ids2.filter((id) => id === 'WATCDebtors').length, 1);
  assert.equal(ids2.filter((id) => id === 'WATCLedgerBills').length, 1, 'bills of ABC only (Retail is not asked)');
  assert.ok(!svc.preview('c1').rows.some((r) => r.ledger === 'XYZ Ltd'));
  assert.match(svc.activityLog('c1').find((r) => r.source === 'sync').detail, /2 in other groups not read/);

  // Only the group bills request not available: customers group-wise, bills per customer.
  tally.groupBroken = false;
  tally.groupBillsBroken = true;
  tally.requests = [];
  await svc.runCycle('c1', { send: false });
  const ids3 = tally.requests.map((r) => r.id);
  assert.deepEqual([ids3.includes('WATCGroupDebtors'), ids3.filter((id) => id === 'WATCLedgerBills').length], [true, 1]);
  assert.equal(svc.preview('c1').rows.find((r) => r.ledger === 'ABC Traders').overdueAmount, 12000);
  tally.groupBillsBroken = false;

  // All groups again (empty list): the next sync reads everyone.
  save({ ledgerGroups: [] });
  assert.equal(svc.getSettings('c1').ledgerGroups, null);
  await svc.runCycle('c1', { send: false });
  assert.equal(svc.preview('c1').rows.find((r) => r.ledger === 'XYZ Ltd').group, 'Retail');
});

test('Tally groups list not available: the customers\' own groups are used, the sync goes on', async () => {
  tally.groups = null; // the fake Tally then fails this request
  setCustomer('ABC Traders', { mobile: '98765 43210', group: 'Delhi Parties', bills: [{ ref: 'Inv 101', date: '20260401', amount: 12000 }] });
  const r = await svc.runCycle('c1', { send: false });
  assert.equal(r.ok, true);
  assert.ok(svc.getSettings('c1').groups.some((g) => g.name === 'Delhi Parties'));
});

test('groups only (settings screen): the list comes from Tally before any sync, also when the company is OFF; nothing else is read, no reminder', async () => {
  save({ enabled: false });
  tally.groups = [
    { name: 'Sundry Debtors', parent: 'Current Assets' },
    { name: 'Wholesale', parent: 'Sundry Debtors' },
    { name: 'Mumbai Wholesale', parent: 'Wholesale' },
  ];
  tally.requests = [];
  const before = sent.length;
  const r = await svc.loadGroups('c1');
  assert.equal(r.error, null);
  assert.ok(['Sundry Debtors', 'Wholesale', 'Mumbai Wholesale'].every((n) => r.groups.some((g) => g.name === n)), 'the groups from Tally');
  assert.equal(r.groups.find((g) => g.name === 'Mumbai Wholesale').depth, 2, 'as a tree');
  assert.deepEqual(tally.requests.map((q) => q.id), ['WATCDebtorGroups'], 'only the groups: no customers, no bills');
  assert.equal(sent.length, before, 'no reminder');
  assert.equal(svc.getSettings('c1').enabled, false, 'the company stays OFF');
  assert.ok(svc.getSettings('c1').groups.some((g) => g.name === 'Mumbai Wholesale'), 'kept for the screen');

  // The company is not open in Tally: Tally is not asked; the groups read earlier + why.
  tally.open = [];
  tally.requests = [];
  const closed = await svc.loadGroups('c1');
  assert.match(closed.error, /Test is not open in Tally/);
  assert.deepEqual(tally.requests, [], 'a closed company is never asked');
  assert.ok(closed.groups.some((g) => g.name === 'Wholesale'), 'the groups read earlier');

  // Tally not running.
  tally.open = ['Test'];
  tally.up = false;
  const down = await svc.loadGroups('c1');
  assert.match(down.error, /Cannot reach Tally/);
  assert.ok(down.groups.length > 0);
});

test('All groups, bill-wise: the bills of every customer in ONE request (not one per customer); an old Tally -> one per customer as before', async () => {
  save({ enabled: false, minAmount: 0, minOverdueDays: 0, mode: 'billwise', ledgerGroups: [] });
  tally.requests = [];
  const r = await svc.runCycle('c1', { send: false });
  assert.equal(r.ok, true);
  const ids = tally.requests.map((q) => q.id);
  assert.equal(ids.filter((id) => id === 'WATCAllBills').length, 1, 'the bills in one request');
  assert.equal(ids.filter((id) => id === 'WATCLedgerBills').length, 0, 'no request per customer');
  const rows = svc.preview('c1').rows;
  const abc = rows.find((p) => p.ledger === 'ABC Traders');
  assert.equal(abc.total, 20500);
  assert.deepEqual(abc.bills.map((b) => b.ref).sort(), ['Inv 101', 'Inv 115'], 'the same bills as before');
  assert.match(svc.activityLog('c1').find((e) => e.source === 'sync').detail, /all groups: the bills in one request/);

  // A Tally that cannot answer it: one request per customer, the same result.
  tally.allBillsBroken = true;
  tally.requests = [];
  const again = await svc.runCycle('c1', { send: false });
  assert.equal(again.ok, true);
  assert.ok(tally.requests.filter((q) => q.id === 'WATCLedgerBills').length >= 2, 'per customer, as before');
  assert.deepEqual(svc.preview('c1').rows.find((p) => p.ledger === 'ABC Traders').bills.map((b) => b.ref).sort(), ['Inv 101', 'Inv 115']);
});

test('the company is closed in Tally during a long sync: checked every few requests, the sync stops at once, the last list stays', async () => {
  save({ enabled: false, minAmount: 0, minOverdueDays: 0, mode: 'billwise', ledgerGroups: [] });
  for (let i = 1; i <= 12; i += 1) setCustomer(`Party ${String(i).padStart(2, '0')}`, { mobile: '9800000000', bills: [{ ref: `B${i}`, date: '20260401', amount: 100 * i }] });
  tally.allBillsBroken = true; // an old Tally: one request per customer
  assert.equal((await svc.runCycle('c1', { send: false })).ok, true);
  const before = svc.preview('c1').rows.length;
  assert.ok(before >= 12);

  tally.requests = [];
  tally.closeAfterBills = 4; // closed right after the 4th customer's request
  const r = await svc.runCycle('c1', { send: false });
  assert.equal(r.ok, false);
  assert.match(r.error, /Test was closed in Tally during the sync: the sync stopped/);
  assert.equal(tally.closedHits, 0, 'no request named the closed company');
  assert.equal(tally.requests.filter((q) => q.id === 'WATCLedgerBills').length, 4, 'stopped at once (not all customers)');
  assert.equal(svc.preview('c1').rows.length, before, 'the last good list stays');
  assert.match(svc.preview('c1').syncState.lastError, /was closed in Tally/);
});

test('a big request Tally does not answer (time-out): the sync stops - NOT one request per customer; the last list stays', async () => {
  save({ enabled: false, minAmount: 0, minOverdueDays: 0, mode: 'billwise', ledgerGroups: [] });
  assert.equal((await svc.runCycle('c1', { send: false })).ok, true);
  const before = svc.preview('c1').rows.length;
  tally.allBillsTimeout = true;
  tally.requests = [];
  const r = await svc.runCycle('c1', { send: false });
  assert.equal(r.ok, false);
  assert.match(r.error, /did not answer/);
  assert.equal(tally.requests.filter((q) => q.id === 'WATCLedgerBills').length, 0, 'no request per customer after the time-out');
  assert.equal(svc.preview('c1').rows.length, before, 'the last good list stays');
});

test('ledger-wise, many customers: every customer\x27s entries month by month (12 requests for the year, not one per customer) - the same result', async () => {
  save({ enabled: false, minAmount: 0, minOverdueDays: 0, mode: 'ledger', ledgerGroups: [] });
  for (let i = 1; i <= 6; i += 1) setCustomer(`Ledger Party ${i}`, { mobile: '9800000000', bills: [{ ref: `L${i}a`, date: '20260410', amount: 100 * i }, { ref: `L${i}b`, date: '20260605', amount: 50 }] });
  tally.requests = [];
  assert.equal((await svc.runCycle('c1', { send: false })).ok, true);
  const ids = tally.requests.map((q) => q.id);
  assert.equal(ids.filter((id) => id === 'WATCDebtorEntries').length, 12, 'one request per month of the financial year');
  assert.equal(ids.filter((id) => id === 'WATCLedgerEntries').length, 0, 'no request per customer');
  const oneWay = svc.preview('c1').rows.map((r) => [r.ledger, r.total, r.bills.map((b) => `${b.billDate}:${b.amount}`).join('|')]).sort();
  assert.match(svc.activityLog('c1').find((e) => e.source === 'sync').detail, /ledger-wise: the entries of all customers month by month/);

  // An older Tally that cannot do it: one request per customer, and the SAME bills.
  tally.debtorEntriesBroken = true;
  tally.requests = [];
  assert.equal((await svc.runCycle('c1', { send: false })).ok, true);
  assert.ok(tally.requests.filter((q) => q.id === 'WATCLedgerEntries').length >= 6, 'per customer, as before');
  const oldWay = svc.preview('c1').rows.map((r) => [r.ledger, r.total, r.bills.map((b) => `${b.billDate}:${b.amount}`).join('|')]).sort();
  // (No Phone & Co: its only bill is from before the financial year - the fake one-customer request
  // does not look at the dates, real Tally does; so only the bills inside the year are compared.)
  const inYear = (rows) => rows.filter((r) => r[0] !== 'No Phone & Co');
  assert.deepEqual(inYear(oneWay), inYear(oldWay), 'both ways give the same bills');
  save({ mode: 'billwise' });
});

test('current financial year: every Tally request is for it (whatever period is open in Tally); 1 April moves it on by itself', async () => {
  save({ enabled: true, testMode: true, minAmount: 0, minOverdueDays: 0, mode: 'billwise', senderSessionId: 'acc1', testNumber: '+91 90000 00001' });
  setCustomer('Year Party', { mobile: '9866666666', bills: [{ ref: 'Inv 901', date: '20260401', amount: 1000 }] });
  tally.requests = [];
  await svc.syncNow('c1');
  const read = (id) => tally.requests.filter((r) => r.id === id);
  // clock: 30-Jun-2026 -> 2026-27
  for (const id of ['WATCDebtors', 'WATCAllBills']) {
    assert.ok(read(id).length > 0, id);
    assert.ok(read(id).every((r) => r.from === '20260401' && r.to === '20270331'), `${id} is for 1-Apr-2026 to 31-Mar-2027`);
  }
  const settings = svc.getSettings('c1');
  assert.deepEqual([settings.period.dateFrom, settings.period.dateTo], ['20260401', '20270331'], 'shown on the screen');
  assert.ok(svc.activityLog('c1').some((r) => r.source === 'sync' && /Period 1-Apr-2026 to 31-Mar-2027/.test(r.detail ?? '')), 'and in the activity log');

  // Ledger-wise: the entries of the year only.
  save({ mode: 'ledger' });
  tally.requests = [];
  await svc.syncNow('c1');
  assert.ok(read('WATCLedgerEntries').length > 0 && read('WATCLedgerEntries').every((r) => r.from === '20260401' && r.to === '20270331'));

  // 1 April 2027: the next year, by itself.
  const saved = clock;
  clock = new Date(2027, 3, 1, 10, 0, 0).getTime();
  tally.requests = [];
  await svc.syncNow('c1');
  assert.ok(read('WATCDebtors').every((r) => r.from === '20270401' && r.to === '20280331'), '2027-28');
  assert.equal(svc.getSettings('c1').period.dateFrom, '20270401');
  clock = saved;
  save({ mode: 'billwise' });
});

test('a removed company is turned off; its settings, parties and reminder log are kept', async () => {
  const { deleteCompany } = await import('../../electron/services/database.js');
  const count = svc.listReminders('c1').length;
  const parties = store.listParties('c1').length;
  deleteCompany('c1');
  svc.pruneCompanies();
  assert.equal(store.getSettings('c1').enabled, false);
  assert.equal(store.listParties('c1').length, parties);
  assert.equal(store.listReminders('c1').length, count);
});
