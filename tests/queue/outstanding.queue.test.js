// Outstanding Reminders through the REAL action queue: each run (Tally sync) and each
// customer's reminder is a queued job; reminders wait while the WhatsApp number is
// disconnected, keep to the speed limit, and are checked again just before sending.
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { openTempDb, addCompany } from '../helpers/tempDb.js';
import { insertAccount, getDb } from '../../electron/services/database.js';
import { TallyError } from '../../electron/services/tallyApi.js';
import { OutstandingReminderService } from '../../electron/services/outstanding/index.js';
import * as store from '../../electron/services/outstanding/store.js';
import * as qstore from '../../electron/services/queue/store.js';
import { ActionQueue } from '../../electron/services/queue/index.js';

const HOUR = 3_600_000;
let clock = new Date(2026, 5, 30, 11, 0, 0).getTime(); // 30-Jun-2026 11:00 local
const advance = (ms) => (clock += ms);

// ---------------------------------------------------------------- fake Tally
const tally = { up: true, open: ['Test'], ledgers: [], bills: new Map(), requests: [] };
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
function setCustomer(name, { mobile = null, billWise = true, bills = [] }) {
  tally.ledgers = tally.ledgers.filter((l) => l.name !== name);
  const total = bills.reduce((s, b) => s + b.amount, 0);
  tally.ledgers.push({ name, mobile, billWise, closing: -total });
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
    tally.requests.push({ company, id: body.match(/<ID>([^<]+)<\/ID>/)[1] });
    if (!tally.open.includes(company)) throw new Error(`Tally would block: ${company} is not open`);
    if (body.includes('<ID>WATCDebtorGroups</ID>')) {
      return '<ENVELOPE><BODY><DATA><COLLECTION><GROUP NAME="Sundry Debtors"><PARENT>Current Assets</PARENT></GROUP><GROUP NAME="Retail"><PARENT>Sundry Debtors</PARENT></GROUP></COLLECTION></DATA></BODY></ENVELOPE>';
    }
    if (body.includes('<ID>WATCDebtors</ID>')) {
      const xml = tally.ledgers
        .map((l) => `<LEDGER NAME="${esc(l.name)}"><PARENT>Sundry Debtors</PARENT>${l.mobile ? `<LEDGERMOBILE>${l.mobile}</LEDGERMOBILE>` : ''}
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

const queue = new ActionQueue();
const svc = new OutstandingReminderService();
async function drain(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) await queue.tick();
}

before(() => {
  openTempDb();
  addCompany('c1', 'Test');
  insertAccount({ id: 'acc1', label: 'Office', companyId: 'c1' });
  queue.init({
    now: () => clock,
    start: false,
    whatsappReady: (id) => (whatsapp.getSocket(id) ? null : 'Waiting for WhatsApp: the number is not connected.'),
    tallyReady: () => (tally.up ? null : 'Waiting for Tally: it is not connected.'),
  });
  svc.init({ tallyClient, getTallyConfig: () => ({ host: 'localhost', port: 9000 }), whatsapp, now: () => clock, sendGapMs: 0, queue, start: false });
});

beforeEach(() => {
  advance(61_000); // a new minute: the speed limit starts fresh
  getDb().exec('DELETE FROM action_queue; DELETE FROM or_reminders;');
  qstore.saveSettings({ ...qstore.DEFAULT_SETTINGS });
  tally.up = true;
  tally.open = ['Test'];
  tally.ledgers = [];
  tally.bills = new Map();
  connected = true;
  sent.length = 0;
  setCustomer('ABC Traders', { mobile: '98765 43210', bills: [{ ref: 'Inv 101', date: '20260401', credit: '30 Days', amount: 12000 }] });
  setCustomer('XYZ Ltd', { mobile: '9811111111', bills: [{ ref: 'S-9', date: '20260520', amount: 3000 }] });
  setCustomer('PQR Stores', { mobile: '9833333333', bills: [{ ref: 'S-3', date: '20260301', amount: 4000 }] });
  svc.saveSettings('c1', { enabled: true, testMode: false, minAmount: 0, minOverdueDays: 0, mode: 'total', senderSessionId: 'acc1', sendIntervalHours: 24 });
});

test('a run queues one reminder per due customer; the queue sends them', async () => {
  const r = await svc.runCycle('c1');
  assert.equal(r.queued, 3);
  assert.equal(sent.length, 0, 'queued, not sent directly');
  await drain();
  assert.equal(sent.length, 3);
  assert.equal(store.listReminders('c1', {}).filter((x) => x.status === 'SENT').length, 3);
  // The next run within 24 h queues nothing.
  assert.equal((await svc.runCycle('c1')).queued, 0);
});

test('WhatsApp disconnected: reminders wait, no second job per customer, and go once connected', async () => {
  connected = false;
  await svc.runCycle('c1');
  await drain();
  assert.equal(sent.length, 0);
  assert.equal(queue.list({ status: 'waiting' }).length, 3);
  await svc.runCycle('c1'); // another run: same 3 jobs, newest data
  assert.equal(queue.list({ status: 'pending' }).length, 3);
  connected = true;
  advance(61_000);
  await drain();
  assert.equal(sent.length, 3);
});

test('speed limit: 2 messages a minute -> 2 now, the 3rd a minute later', async () => {
  queue.saveSettings({ whatsappPerMinute: 2 });
  await svc.runCycle('c1');
  await drain();
  assert.equal(sent.length, 2);
  assert.match(queue.list({ status: 'waiting' })[0].waitReason, /Speed limit/);
  advance(61_000);
  await drain();
  assert.equal(sent.length, 3);
});

test('a reminder that waited is checked again: paid meanwhile -> not sent', async () => {
  connected = false;
  await svc.runCycle('c1');
  setCustomer('XYZ Ltd', { mobile: '9811111111', bills: [] }); // paid
  await svc.runCycle('c1'); // fresh data replaces the waiting job's data
  connected = true;
  advance(61_000);
  await drain();
  assert.equal(sent.length, 2);
  assert.ok(!sent.some((s) => s.jid.startsWith('919811111111')), 'XYZ paid: no reminder');
});

test('Tally down: the run waits in the queue (nothing read, nothing lost) and runs when Tally is back', async () => {
  tally.up = false;
  const job = queue.enqueue({ kind: 'or.cycle', companyId: 'c1', feature: 'outstanding', title: 'Read outstanding', payload: { companyId: 'c1' }, dedupeKey: 'or.cycle:c1' });
  await drain();
  assert.equal(queue.get(job.id).status, 'pending');
  assert.match(queue.get(job.id).waitReason, /Tally/);
  tally.up = true;
  advance(61_000);
  await drain();
  assert.equal(queue.get(job.id).status, 'done');
  assert.equal(sent.length, 3);
});

test('laptop off 2 days, remind every 1 day: ONE reminder per customer after start (not 2), the next one a day later', async () => {
  // Only ABC is due (the others paid), remind once a day.
  setCustomer('XYZ Ltd', { mobile: '9811111111', bills: [] });
  setCustomer('PQR Stores', { mobile: '9833333333', bills: [] });
  svc.saveSettings('c1', { sendIntervalHours: 24 });
  clock = new Date(2026, 5, 26, 11, 0, 0).getTime(); // Friday 11:00
  await svc.runCycle('c1');
  await drain();
  const toAbc = () => sent.filter((s) => s.jid.startsWith('919876543210')).length;
  assert.equal(toAbc(), 1, 'Friday reminder');

  // Laptop off Saturday + Sunday; switched on Monday 10:00.
  clock = new Date(2026, 5, 29, 10, 0, 0).getTime();
  await svc.runCycle('c1');
  await svc.runCycle('c1'); // runs again (e.g. every 5 min) before it was sent
  await drain();
  await svc.runCycle('c1');
  await drain();
  assert.equal(toAbc(), 2, 'exactly ONE reminder on Monday (not one per missed day)');

  // Later on Monday: nothing more.
  clock += 5 * 3_600_000;
  await svc.runCycle('c1');
  await drain();
  assert.equal(toAbc(), 2, 'not again the same day');

  // Tuesday 10:01: the next one.
  clock = new Date(2026, 5, 30, 10, 1, 0).getTime();
  await svc.runCycle('c1');
  await drain();
  assert.equal(toAbc(), 3, 'the next reminder one day later');
});

test('"Sync now" job (send: false) only reads Tally through the queue - nothing is queued or sent; a timed run joins it', async () => {
  tally.requests = [];
  const job = queue.enqueue({ kind: 'or.cycle', companyId: 'c1', feature: 'outstanding', title: 'Sync now', payload: { companyId: 'c1', send: false }, dedupeKey: 'or.cycle:c1' });
  // A timed run while it waits: the same job, not a second one.
  const again = queue.enqueue({ kind: 'or.cycle', companyId: 'c1', feature: 'outstanding', title: 'Read outstanding', payload: { companyId: 'c1' }, dedupeKey: 'or.cycle:c1' });
  assert.equal(again.id, job.id);
  await drain();
  assert.equal(queue.get(job.id).status, 'done');
  assert.ok(tally.requests.some((r) => r.id === 'WATCDebtors'), 'Tally was read');
  assert.equal(queue.list({ status: 'pending', companyId: 'c1', feature: 'outstanding' }).filter((j) => j.kind === 'or.send').length, 0, 'no reminder queued');
  assert.equal(sent.length, 0);
  assert.ok(svc.preview('c1').syncState.lastSyncAt, 'the list is updated');
});

test('groups only through the queue: one Tally job that reads only the groups (company OFF too) - no sync, nothing queued or sent', async () => {
  svc.saveSettings('c1', { enabled: false });
  tally.requests = [];
  const job = queue.enqueue({ kind: 'or.groups', companyId: 'c1', feature: 'outstanding', title: 'Read customer groups', payload: { companyId: 'c1' }, dedupeKey: 'or.groups:c1' });
  await drain();
  assert.equal(queue.get(job.id).status, 'done');
  assert.deepEqual(tally.requests.map((r) => r.id), ['WATCDebtorGroups'], 'only the groups');
  assert.ok(svc.getSettings('c1').groups.some((g) => g.name === 'Retail'));
  assert.equal(queue.list({ status: 'pending', companyId: 'c1', feature: 'outstanding' }).length, 0, 'nothing else queued');
  assert.equal(sent.length, 0);
});
