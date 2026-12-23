// Customer Requests through the REAL router, action queue and database.
// Fake Tally (party ledgers, vouchers), fake WhatsApp, fake PDF makers.
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { openTempDb, addCompany } from '../helpers/tempDb.js';
import { insertAccount, updateAccount, getDb } from '../../electron/services/database.js';
import { MessageRouter } from '../../electron/services/messageRouter.js';
import { ActionQueue } from '../../electron/services/queue/index.js';
import { CustomerRequestsService, HOURLY_LIMIT } from '../../electron/services/customerRequests/index.js';
import * as store from '../../electron/services/customerRequests/store.js';
import * as vaiStore from '../../electron/services/voucherAi/store.js';
import { contactsIn, menuChoice, statementPeriod } from '../../electron/services/customerRequests/parse.js';
import { buildStatement, findDocument } from '../../electron/services/customerRequests/tallyRequests.js';
import { readAiAnswer } from '../../electron/services/customerRequests/ai.js';

const RAMESH = '919000000001'; // Sharma Traders
const SURESH = '919000000002'; // Sharma Traders (second number)
const STRANGER = '919000000009';
const GUPTA = '919000000007'; // Gupta Hardware
const SHARED = '919000000005'; // in two ledgers
const GROUP = '120363000000000001@g.us'; // Gupta Hardware's group
const OTHER_GROUP = '120363000000000002@g.us'; // linked on the screen
const VAI_GROUP = '120363000000000003@g.us'; // a Voucher with AI sender

// ---------------------------------------------------------------- fake Tally
const tally = { up: true, requests: [], parties: '' };
const PARTIES = `<ENVELOPE><DATA><COLLECTION>
  <LEDGER NAME="Sharma Traders"><PARENT>Sundry Debtors</PARENT><LEDGERMOBILE>9000000001, 90000 00002</LEDGERMOBILE><LEDGERPHONE>011-2345</LEDGERPHONE></LEDGER>
  <LEDGER NAME="Gupta Hardware"><PARENT>Sundry Debtors</PARENT><LEDGERMOBILE>9000000007</LEDGERMOBILE><LEDGERPHONE>${GROUP}</LEDGERPHONE></LEDGER>
  <LEDGER NAME="Verma &amp; Sons"><PARENT>Sundry Debtors</PARENT><LEDGERMOBILE>9000000005</LEDGERMOBILE></LEDGER>
  <LEDGER NAME="Verma Steel"><PARENT>Sundry Creditors</PARENT><LEDGERMOBILE>+91 90000 00005</LEDGERMOBILE></LEDGER>
  <LEDGER NAME="Own"><PARENT>Sundry Debtors</PARENT><LEDGERMOBILE>7079538203</LEDGERMOBILE></LEDGER>
</COLLECTION></DATA></ENVELOPE>`;
const v = (id, type, no, date, party, net, extra = '') =>
  `<VOUCHER VCHTYPE="${type}"><DATE>${date}</DATE><MASTERID>${id}</MASTERID><VOUCHERTYPENAME>${type}</VOUCHERTYPENAME><VOUCHERNUMBER>${no}</VOUCHERNUMBER><PARTYLEDGERNAME>${party}</PARTYLEDGERNAME><AMOUNT>${net}</AMOUNT>${extra}
   <ALLLEDGERENTRIES.LIST><LEDGERNAME>${party}</LEDGERNAME><AMOUNT>${net}</AMOUNT></ALLLEDGERENTRIES.LIST>
   <ALLLEDGERENTRIES.LIST><LEDGERNAME>Sales</LEDGERNAME><AMOUNT>${-net}</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER>`;
const SHARMA_VOUCHERS = `<ENVELOPE><DATA><COLLECTION>
  ${v(101, 'Sales', '40', '20260310', 'Sharma Traders', -500)}
  ${v(102, 'GST Sales', '45', '20260505', 'Sharma Traders', -1000)}
  ${v(103, 'Receipt', '7', '20260601', 'Sharma Traders', 800)}
  ${v(104, 'Sales', '46', '20260702', 'Sharma Traders', -2000)}
  ${v(105, 'Sales', '47', '20260801', 'Sharma Traders', -999, '<ISOPTIONAL>Yes</ISOPTIONAL>')}
  ${v(106, 'Sales', '48', '20260805', 'Sharma Traders', -111, '<ISCANCELLED>Yes</ISCANCELLED>')}
  ${v(107, 'Sales Order', 'SO-12', '20260710', 'Sharma Traders', -3000)}
</COLLECTION></DATA></ENVELOPE>`;
const tallyClient = {
  postXml: async (_config, body) => {
    if (!tally.up) throw new Error('connect ECONNREFUSED 127.0.0.1:9000');
    tally.requests.push(body);
    // Tally's own Ledger Vouchers page (HTML): only when a test gives one
    if (body.includes('<ID>Ledger Vouchers</ID>')) {
      const page = typeof tally.ledgerHtml === 'function' ? tally.ledgerHtml(body) : tally.ledgerHtml;
      return page ?? '<RESPONSE><LINEERROR>No HTML in this test</LINEERROR></RESPONSE>';
    }
    if (body.includes('WATCCrParties')) return tally.parties;
    if (body.includes('WATCCrVouchers')) return body.includes('Sharma Traders') ? SHARMA_VOUCHERS : '<ENVELOPE><DATA><COLLECTION></COLLECTION></DATA></ENVELOPE>';
    if (body.includes('WATCCrLedger')) return '<ENVELOPE><DATA><COLLECTION><LEDGER NAME="Sharma Traders"><OPENINGBALANCE>-100.00</OPENINGBALANCE><CLOSINGBALANCE>-2800.00</CLOSINGBALANCE></LEDGER></COLLECTION></DATA></ENVELOPE>';
    if (body.includes('WATCVoucherTypes')) {
      return `<ENVELOPE><DATA><COLLECTION>
        <VOUCHERTYPE NAME="Sales"><PARENT>Sales</PARENT></VOUCHERTYPE><VOUCHERTYPE NAME="GST Sales"><PARENT>Sales</PARENT></VOUCHERTYPE>
        <VOUCHERTYPE NAME="Receipt"><PARENT>Receipt</PARENT></VOUCHERTYPE><VOUCHERTYPE NAME="Sales Order"><PARENT>Sales Order</PARENT></VOUCHERTYPE>
      </COLLECTION></DATA></ENVELOPE>`;
    }
    throw new Error(`unexpected request: ${body.slice(0, 200)}`);
  },
};
// Fake OpenAI (companySettingsService): no key unless a test saves one.
const ai = {
  keySaved: false,
  answers: [],
  calls: [],
  get: async () => ({ apiKey: { saved: ai.keySaved } }),
  chatJson: async (_companyId, messages) => {
    ai.calls.push(messages.at(-1).content);
    const next = ai.answers.shift();
    if (next instanceof Error) throw next;
    return { text: JSON.stringify(next ?? { request: false, reason: 'chat' }) };
  },
};
const statements = [];
const renderPdf = async (html, file) => {
  statements.push(html);
  fs.writeFileSync(file, 'PDF statement');
  return file;
};

// ---------------------------------------------------------------- fake WhatsApp
let seq = 0;
const sent = [];
const socket = {
  sendMessage: async (jid, content) => {
    sent.push({ jid, text: content.text ?? content.caption ?? '', document: Boolean(content.document), fileName: content.fileName ?? null });
    return { key: { id: `OUT${++seq}` } };
  },
  groupFetchAllParticipating: async () => ({
    [GROUP]: { id: GROUP, subject: 'Gupta Hardware Team' },
    [OTHER_GROUP]: { id: OTHER_GROUP, subject: 'Sharma Traders – Office' },
    [VAI_GROUP]: { id: VAI_GROUP, subject: 'Orders (Voucher with AI)' },
  }),
};
const whatsapp = new EventEmitter();
whatsapp.getSocket = (id) => (id === 'acc1' ? socket : null);

const router = new MessageRouter();
const passedOn = [];
const queue = new ActionQueue();
const svc = new CustomerRequestsService();
let clock = Date.UTC(2026, 11, 10, 6, 0, 0);
const advance = (ms) => (clock += ms);

async function send(text, { from = RAMESH, group = null, name = 'Ramesh' } = {}) {
  const key = group ? { remoteJid: group, participant: `${from}@s.whatsapp.net`, fromMe: false, id: `IN${++seq}` } : { remoteJid: `${from}@s.whatsapp.net`, fromMe: false, id: `IN${++seq}` };
  await router.dispatch({ accountId: 'acc1', socket, upsert: { type: 'notify', messages: [{ key, message: { conversation: text }, pushName: name, messageTimestamp: Math.floor(clock / 1000) }] } });
}
async function drain() {
  advance(1_000);
  for (let i = 0; i < 6; i += 1) await queue.tick();
}
const to = (n) => sent.filter((s) => s.jid === `${n}@s.whatsapp.net`);
const lastRequest = () => store.listRequests('c1', { limit: 1 }).rows[0];

before(() => {
  openTempDb();
  addCompany('c1', 'Test');
  insertAccount({ id: 'acc1', label: 'Office', companyId: 'c1' });
  updateAccount('acc1', { phoneNumber: '917079538203' });
  queue.init({ whatsappReady: (id) => (id === 'acc1' ? null : 'Waiting for WhatsApp: not connected.'), tallyReady: () => null, now: () => clock, start: false });
  svc.init({ tallyClient, getTallyConfig: () => ({ host: 'localhost', port: 9000 }), whatsapp, router, queue, renderPdf, ai, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'wtc-cr-')), now: () => clock, start: false });
  router.register('after', (msg) => (passedOn.push(msg.text), true));
});

beforeEach(async () => {
  getDb().exec("DELETE FROM cr_requests; DELETE FROM cr_contacts; DELETE FROM cr_settings; DELETE FROM cr_group_links; DELETE FROM cr_parties; DELETE FROM vai_senders; DELETE FROM action_queue; DELETE FROM sqlite_sequence WHERE name = 'cr_requests'");
  Object.assign(tally, { up: true, requests: [], parties: PARTIES });
  sent.length = 0;
  passedOn.length = 0;
  statements.length = 0;
  Object.assign(ai, { keySaved: false, answers: [], calls: [] });
  svc.saveSettings('c1', { enabled: true }); // turning it on reads the numbers from Tally
  await drain();
  advance(3_600_000);
});

// ---------------------------------------------------------------- sync

test('turning it on syncs every number / group written in party ledgers (several per ledger); conflicts and the own number are marked', () => {
  const config = svc.getConfig('c1');
  const sharma = config.contacts.find((c) => c.ledger === 'Sharma Traders');
  assert.deepEqual(sharma.numbers.map((n) => n.target), [RAMESH, SURESH], 'two numbers in one field; the short landline is not a WhatsApp number');
  assert.deepEqual(config.contacts.find((c) => c.ledger === 'Gupta Hardware').groups.map((g) => g.target), [GROUP]);
  assert.ok(config.contacts.find((c) => c.ledger === 'Verma & Sons').numbers[0].conflict, 'a number in two ledgers');
  assert.equal(config.counts.conflicts, 1);
  assert.ok(!config.contacts.some((c) => c.ledger === 'Own'), "the company's own WhatsApp number is never a customer");
  assert.ok(config.settings.lastSyncAt > 0);
  assert.ok(tally.requests.some((r) => r.includes('$$IsBelongsTo:$$GroupSundryDebtors OR $$IsBelongsTo:$$GroupSundryCreditors')));
});

// ---------------------------------------------------------------- the menu

const MENU = /Please reply with an option number:\n\n\*1\* – Ledger statement\n      _last 12 months_\n\*2\* – Sales invoice \(bill\)\n      _last 12 months_\n\n📅 \*Another period:\* add the months after the number\.\nExample: \*1 3\* → ledger statement of the last 3 months\n\n_Reply \*1\* or \*2\*\._$/;

test('anything a registered customer writes gets the menu - every time; until an option is chosen nothing else happens', async () => {
  await send('hello sir');
  await drain();
  assert.match(to(RAMESH).at(-1).text, /^Hello \*Sharma Traders\* 👋\nWelcome to \*Test\*\.\n\n/);
  assert.match(to(RAMESH).at(-1).text, MENU);
  assert.deepEqual(passedOn, [], 'answered here, not passed on');

  await send('ok');
  await drain();
  assert.equal(to(RAMESH).length, 2, 'a new message: the menu again');
  assert.match(to(RAMESH).at(-1).text, MENU);
  assert.equal(store.listRequests('c1').total, 0, 'a menu is not a request; nothing else is sent');

  await send('1');
  await drain();
  assert.match(to(RAMESH).at(-1).text, /^📒 Ledger statement/, 'an option: the report');
  assert.equal(to(RAMESH).length, 3);
});

test('option 1: the ledger statement for the default 12 months - text summary and PDF', async () => {
  await send('1');
  await drain();
  const answer = to(RAMESH).at(-1);
  assert.ok(answer.document);
  assert.equal(
    answer.text,
    '📒 Ledger statement – Sharma Traders\n10-Dec-2025 to 10-Dec-2026\nOpening balance: ₹100.00 Dr\nDebit: ₹3,500.00 · Credit: ₹800.00 (4 entries)\nClosing balance: ₹2,800.00 Dr\nThe full statement is in the PDF.',
  );
  const html = statements.at(-1);
  assert.match(html, /GST Sales/);
  assert.match(html, /Ledger: Sharma Traders[\s\S]*Ledger Account[\s\S]*Opening Balance[\s\S]*Current Total :[\s\S]*Closing Balance :/, 'laid out like Tally\'s Ledger Vouchers');
  assert.doesNotMatch(html, /SO-12|>47<|>48</, 'orders / optional / cancelled left out');
  assert.doesNotMatch(html, /could not be listed/, "matches Tally's own closing balance");
  const r = lastRequest();
  assert.equal(r.code, 'CR-000001');
  assert.equal(r.status, 'sent');
  assert.deepEqual(r.detail, { kind: 'ledger', by: 'menu', months: 12, default: true });
});

test('option 2: the sales invoices of the default 12 months - list on WhatsApp and PDF (optional / cancelled / orders left out)', async () => {
  await send('2', { from: SURESH, name: 'Suresh' });
  await drain();
  const answer = to(SURESH).at(-1);
  assert.ok(answer.document);
  assert.equal(
    answer.text,
    '🧾 Sales invoices – Sharma Traders\n10-Dec-2025 to 10-Dec-2026: 3 bills\n• 46 – 2-Jul-2026 – ₹2,000.00\n• 45 – 5-May-2026 – ₹1,000.00\n• 40 – 10-Mar-2026 – ₹500.00\nTotal: ₹3,500.00',
  );
  const html = statements.at(-1);
  assert.match(html, /Sales Invoices<\/div><div class="sub">Sharma Traders/);
  assert.match(html, /Vch Type<\/th><th class="l">Vch No\.<\/th><th class="n">Debit Amount/, 'laid out like Tally\'s Voucher Register');
  assert.match(html, /40[\s\S]*45[\s\S]*46/, 'oldest first in the PDF');
  assert.doesNotMatch(html, />47<|>48<|SO-12/);
});

test('an option by its name works too, without AI, any time ("ledger statement of 3 month", "bill"; in a group as well)', async () => {
  await send('ledger statement of 3 month');
  await drain();
  assert.match(to(RAMESH).at(-1).text, /^📒 Ledger statement – Sharma Traders\n10-Sep-2026 to 10-Dec-2026/);
  assert.deepEqual(lastRequest().detail, { kind: 'ledger', months: 3, by: 'menu' });
  await send('Bill');
  await drain();
  assert.match(to(RAMESH).at(-1).text, /^🧾 Sales invoices – Sharma Traders\n10-Dec-2025 to 10-Dec-2026: 3 bills/);
  assert.equal(ai.calls.length, 0);

  svc.saveSettings('c1', { groupsEnabled: true });
  await send('ledger status', { group: GROUP, from: GUPTA, name: 'Gupta' });
  await drain();
  assert.match(sent.filter((x) => x.jid === GROUP).at(-1).text, /^👤 Gupta\n📒 Ledger statement – Gupta Hardware/, 'no menu needed first');
});

test('months after the option: that period (any length); a wrong answer: "only these options"', async () => {
  await send('2 6 months');
  await drain();
  assert.match(to(RAMESH).at(-1).text, /10-Jun-2026 to 10-Dec-2026: 1 bill\n• 46 – 2-Jul-2026 – ₹2,000\.00\nTotal: ₹2,000\.00/);

  await send('1 - 3 mahine');
  await drain();
  assert.match(to(RAMESH).at(-1).text, /10-Sep-2026 to 10-Dec-2026\nOpening balance: ₹2,800\.00 Dr\nDebit: ₹0\.00 · Credit: ₹0\.00 \(0 entries\)\nClosing balance: ₹2,800\.00 Dr/);
  assert.deepEqual(lastRequest().detail, { kind: 'ledger', months: 3, by: 'menu' });

  await send('1 40 months');
  await drain();
  assert.match(to(RAMESH).at(-1).text, /📒 Ledger statement – Sharma Traders\n10-Aug-2023 to 10-Dec-2026/, 'no longest period');
  assert.equal(lastRequest().status, 'sent');

  await send('2 bag cement');
  await drain();
  assert.match(to(RAMESH).at(-1).text, /^Sorry, we did not understand your reply\. 🙏\nPlease choose an option from the menu only:\n\n\*1\* – Ledger statement/);
  const count = to(RAMESH).length;
  await send('1 abc');
  await send('hello');
  await drain();
  assert.equal(to(RAMESH).length, count + 2, 'every message is answered');
  assert.match(to(RAMESH).at(-2).text, /^Sorry, we did not understand your reply\./);
  assert.match(to(RAMESH).at(-1).text, MENU);

  advance(5 * 60_000);
  await send('2 1 month');
  await drain();
  assert.match(to(RAMESH).at(-1).text, /10-Nov-2026 to 10-Dec-2026: no bills in this period\./, 'an option always works');
});

test('the default period of each option is set on the screen', async () => {
  let config = svc.getConfig('c1');
  assert.equal(config.settings.ledgerMonths, 12);
  assert.equal(config.settings.invoiceMonths, 12);
  assert.match(config.menuPreview, MENU);

  config = svc.saveSettings('c1', { invoiceMonths: 6 });
  assert.match(config.menuPreview, /\*2\* – Sales invoice \(bill\)\n      _last 6 months_\n\n📅/);
  assert.throws(() => svc.saveSettings('c1', { ledgerMonths: 0 }), /Ledger statement – default period: enter 1 to 120 months/);
  assert.throws(() => svc.saveSettings('c1', { invoiceMonths: 121 }), /Sales invoice – default period: enter 1 to 120 months/);
  assert.throws(() => svc.saveSettings('c1', { ledgerMonths: 2.5 }), /enter 1 to 120 months/);

  await send('2');
  await drain();
  assert.match(to(RAMESH).at(-1).text, /10-Jun-2026 to 10-Dec-2026: 1 bill/);
});

test('an option that is off: not in the menu, and refused', async () => {
  svc.saveSettings('c1', { allowInvoice: false });
  await send('hi');
  await drain();
  assert.match(to(RAMESH).at(-1).text, /Please reply with an option number:\n\n\*1\* – Ledger statement\n      _last 12 months_\n\n📅[\s\S]*_Reply \*1\*\._$/);
  await send('2');
  await drain();
  assert.match(to(RAMESH).at(-1).text, /^Sorry, this option is not available\. 🙏\nPlease reply with:\n\n\*1\* – Ledger statement\n      _last 12 months_$/);
  assert.equal(lastRequest().status, 'denied');
  assert.equal(statements.length, 0);

  svc.saveSettings('c1', { enabled: false });
  await send('1');
  await drain();
  assert.deepEqual(passedOn, ['1'], 'OFF: nothing is read');
});

test('ledger statement: a difference to Tally\'s closing balance is written in the PDF', async () => {
  const original = tallyClient.postXml;
  tallyClient.postXml = async (c, body) =>
    body.includes('WATCCrLedger')
      ? '<ENVELOPE><DATA><COLLECTION><LEDGER NAME="Sharma Traders"><OPENINGBALANCE>-100.00</OPENINGBALANCE><CLOSINGBALANCE>-3300.00</CLOSINGBALANCE></LEDGER></COLLECTION></DATA></ENVELOPE>'
      : original(c, body);
  try {
    await send('1');
    await drain();
    assert.match(statements.at(-1), /could not be listed here\. Balance as per Tally: 3,300\.00 Dr/);
  } finally {
    tallyClient.postXml = original;
  }
});

// ---------------------------------------------------------------- AI

test('AI: the customer\'s own words ("mera kitna baaki hai, 6 mahine ka hisaab bhejo") -> the report directly, without the menu', async () => {
  ai.keySaved = true;
  ai.answers.push({ request: true, kind: 'ledger', period: 'months', months: 6, reason: 'ledger 6 months' });
  await send('mera kitna baaki hai, 6 mahine ka hisaab bhejo');
  await drain();
  assert.deepEqual(ai.calls, ['mera kitna baaki hai, 6 mahine ka hisaab bhejo']);
  assert.match(to(RAMESH).at(-1).text, /📒 Ledger statement – Sharma Traders\n10-Jun-2026 to 10-Dec-2026/);
  assert.deepEqual(lastRequest().detail, { kind: 'ledger', months: 6, by: 'ai', reason: 'ledger 6 months' });
});

test('AI: a reply that starts with 1 / 2 but was not understood is read by the AI; the number decides', async () => {
  ai.keySaved = true;
  ai.answers.push({ request: true, kind: 'ledger', period: 'months', months: 4 });
  await send('1 wala bhejo 4 mahine purana tak');
  await drain();
  assert.deepEqual(ai.calls, ['1 wala bhejo 4 mahine purana tak']);
  assert.match(to(RAMESH).at(-1).text, /📒 Ledger statement – Sharma Traders\n10-Aug-2026 to 10-Dec-2026/);

  // "1 ..." read as bills: the number says ledger -> not understood + the menu, no data.
  const made = store.listRequests('c1').total;
  ai.answers.push({ request: true, kind: 'invoice', period: 'default' });
  await send('1 mujhe bill de do yaar');
  await drain();
  assert.match(to(RAMESH).at(-1).text, /^Sorry, we did not understand your reply\./);
  assert.equal(store.listRequests('c1').total, made);

  // AI says not a request: not understood + the menu.
  await send('1 kal baat karte hai');
  await drain();
  assert.match(to(RAMESH).at(-1).text, /^Sorry, we did not understand your reply\./);

  // AI off: as before, not understood without asking the AI.
  ai.keySaved = false;
  const calls = ai.calls.length;
  await send('1 kal baat karte hai');
  await drain();
  assert.equal(ai.calls.length, calls);
  assert.match(to(RAMESH).at(-1).text, /^Sorry, we did not understand your reply\./);
});

test('AI: own dates ("march se july ke bill") -> the bills of that range; "all" -> from the beginning', async () => {
  ai.keySaved = true;
  ai.answers.push({ request: true, kind: 'invoice', period: 'range', from: '2026-03-01', to: '2026-07-31' });
  await send('march se july ke bill bhejna');
  await drain();
  assert.match(to(RAMESH).at(-1).text, /🧾 Sales invoices – Sharma Traders\n1-Mar-2026 to 31-Jul-2026: 3 bills/);
  assert.deepEqual(lastRequest().detail, { kind: 'invoice', from: '20260301', to: '20260731', by: 'ai' });

  ai.answers.push({ request: true, kind: 'ledger', period: 'all' });
  await send('poora khata bhejo');
  await drain();
  assert.match(to(RAMESH).at(-1).text, /📒 Ledger statement – Sharma Traders\nthe beginning to 10-Dec-2026/);
});

test('AI: not understood / OpenAI not reachable / AI off / no hint -> the menu; a report that is not offered -> "not available" + the menu', async () => {
  ai.keySaved = true;
  ai.answers.push({ request: false, reason: 'payment information' });
  await send('payment kar diya hai');
  await drain();
  assert.equal(ai.calls.length, 1);
  assert.match(to(RAMESH).at(-1).text, MENU);
  assert.equal(store.listRequests('c1').total, 0);

  advance(31 * 60_000);
  ai.answers.push({ request: false, other: 'stock report', reason: 'asks stock' });
  await send('stock report bhejo');
  await drain();
  const notOffered = to(RAMESH).at(-1).text;
  assert.match(notOffered, /^Sorry, \*stock report\* is not available on WhatsApp\. 🙏\nPlease choose an option from the menu only:\n\n\*1\* – Ledger statement/);
  assert.doesNotMatch(notOffered, /Hello/);
  assert.equal(store.listRequests('c1').total, 0, 'no data, no request');

  // A sales order (the AI's kind) is "not available" too.
  advance(5 * 60_000);
  ai.answers.push({ request: true, kind: 'order', period: 'default' });
  await send('last order ki copy bhejo');
  await drain();
  assert.match(to(RAMESH).at(-1).text, /^Sorry, \*order\* is not available on WhatsApp\. 🙏\nPlease choose an option from the menu only:\n\n\*1\* – Ledger statement/, 'every time');
  advance(31 * 60_000);
  ai.answers.push({ request: true, kind: 'sales order', period: 'default' });
  await send('sales order bhejo');
  await drain();
  assert.match(to(RAMESH).at(-1).text, /^Sorry, \*sales order\* is not available on WhatsApp/);

  advance(31 * 60_000);
  ai.answers.push(new Error('Cannot reach OpenAI. Check the internet connection.'));
  await send('ledger ka hisaab kitna hua');
  await drain();
  assert.match(to(RAMESH).at(-1).text, MENU);

  advance(31 * 60_000);
  await send('good morning');
  await drain();
  assert.equal(ai.calls.length, 5, 'no hint word: not given to the AI');
  assert.match(to(RAMESH).at(-1).text, MENU);

  advance(31 * 60_000);
  svc.saveSettings('c1', { useAi: false });
  await send('hisaab kitna hua');
  await drain();
  assert.equal(ai.calls.length, 5, 'AI off: not called');
  assert.match(to(RAMESH).at(-1).text, MENU);

  // An unknown number is never given to the AI and gets nothing.
  svc.saveSettings('c1', { useAi: true });
  await send('mera ledger bhejo', { from: STRANGER });
  await drain();
  assert.equal(ai.calls.length, 5);
  assert.equal(to(STRANGER).length, 0);
});

test('readAiAnswer: checked strictly (dates, kinds); a future end date becomes today', () => {
  const now = Date.UTC(2026, 11, 10);
  assert.deepEqual(readAiAnswer('{"request":false}', now), { request: null, other: null, reason: '' });
  assert.equal(readAiAnswer('{"request":false,"other":"*Stock*\\nreport"}', now).other, 'Stock report', 'a safe one-line name');
  assert.deepEqual(readAiAnswer('{"request":true,"kind":"order","period":"default"}', now).request, null, 'sales orders are not offered');
  assert.deepEqual(readAiAnswer('{"request":true,"kind":"payment"}', now).request, null);
  assert.deepEqual(readAiAnswer('{"request":true,"kind":"ledger","period":"months","months":3}', now).request, { kind: 'ledger', months: 3 });
  assert.deepEqual(readAiAnswer('{"request":true,"kind":"invoice","period":"default"}', now).request, { kind: 'invoice' });
  assert.deepEqual(readAiAnswer('{"request":true,"kind":"ledger","period":"range","from":"2025-04-01","to":"2027-03-31"}', now).request, { kind: 'ledger', from: '20250401', to: '20261210' });
  assert.throws(() => readAiAnswer('{"request":true,"kind":"ledger","period":"range","from":"2026-02-30"}', now));
  assert.throws(() => readAiAnswer('not json', now));
  assert.deepEqual(statementPeriod({ from: '20250401', to: '20260331' }, now), { from: '20250401', to: '20260331' });
});

// ---------------------------------------------------------------- who is answered

test('a group written in a ledger: only with "Enable groups"; any message gets the menu, 1 / 2 any time; only the ledger\'s numbers', async () => {
  const inGroup = () => sent.filter((x) => x.jid === GROUP);
  await send('menu', { group: GROUP, from: GUPTA, name: 'Gupta' });
  await drain();
  assert.deepEqual(passedOn, ['menu'], 'groups off: passed on');
  assert.equal(sent.length, 0);

  svc.saveSettings('c1', { groupsEnabled: true });
  await send('hii', { group: GROUP, from: GUPTA, name: 'Gupta' });
  await drain();
  assert.deepEqual(passedOn, ['menu']);
  assert.match(inGroup().at(-1).text, /^👤 Gupta\nHello \*Gupta Hardware\* 👋\nWelcome to \*Test\*\.\n\nPlease reply with an option number:/);

  await send('1', { group: GROUP, from: GUPTA, name: 'Gupta' });
  await drain();
  assert.match(inGroup().at(-1).text, /^👤 Gupta\n📒 Ledger statement – Gupta Hardware/);
  assert.equal(lastRequest().ledger, 'Gupta Hardware');

  // Hours later, without a new menu, "1" still works.
  advance(3 * 60 * 60_000);
  await send('1', { group: GROUP, from: GUPTA, name: 'Gupta' });
  await drain();
  assert.match(inGroup().at(-1).text, /^👤 Gupta\n📒 Ledger statement – Gupta Hardware/);

  // A member whose number is not in Gupta Hardware: nothing of Gupta Hardware.
  const made = statements.length;
  await send('1', { group: GROUP, from: STRANGER, name: 'Amit' });
  await drain();
  assert.match(inGroup().at(-1).text, /^👤 Amit\nSorry, your number is not registered in this account \(Gupta Hardware\)/);
  assert.equal(statements.length, made);
  assert.equal(lastRequest().status, 'denied');
});

test('unknown numbers are passed on untouched (no menu)', async () => {
  await send('hello', { from: STRANGER });
  await send('1', { from: STRANGER });
  await drain();
  assert.deepEqual(passedOn, ['hello', '1']);
  assert.equal(sent.length, 0);
  assert.equal(store.listRequests('c1').total, 0);
});

test('a number written in two ledgers gets nothing (it could see another party\'s data)', async () => {
  await send('hello', { from: SHARED });
  await drain();
  assert.equal(to(SHARED).length, 0, 'no menu');
  await send('1', { from: SHARED });
  await drain();
  assert.match(to(SHARED).at(-1).text, /more than one account in our books/);
  assert.equal(statements.length, 0);
  assert.equal(lastRequest().status, 'denied');
});

test('Tally closed: the request waits in the queue and is answered when Tally is back', async () => {
  tally.up = false;
  await send('2');
  await drain();
  assert.equal(to(RAMESH).length, 0);
  assert.equal(lastRequest().status, 'queued');
  tally.up = true;
  advance(10 * 60_000);
  await drain();
  assert.match(to(RAMESH).at(-1).text, /🧾 Sales invoices – Sharma Traders/);
  assert.equal(lastRequest().status, 'sent');
});

test(`at most ${HOURLY_LIMIT} requests per chat in one hour`, async () => {
  for (let i = 0; i <= HOURLY_LIMIT; i += 1) {
    await send('2');
    await drain();
  }
  assert.equal(statements.length, HOURLY_LIMIT);
  assert.equal(lastRequest().status, 'denied');
  for (let i = 0; i < 5; i += 1) {
    advance(60_000); // replies go out at WhatsApp's speed limit
    await drain();
  }
  assert.match(to(RAMESH).at(-1).text, /Please try again later/);
});

test('a group linked to a ledger on the screen (no ID typed in Tally) is answered with that ledger\'s data', async () => {
  const groups = await svc.listGroups('c1');
  assert.deepEqual(groups.map((g) => g.name), ['Gupta Hardware Team', 'Orders (Voucher with AI)', 'Sharma Traders – Office']);
  assert.ok(svc.getConfig('c1').parties.includes('Sharma Traders'), 'party ledgers are synced to choose from');

  const config = svc.linkGroup('c1', { groupId: OTHER_GROUP, groupName: 'Sharma Traders – Office', ledger: 'Sharma Traders' });
  assert.deepEqual(config.links.map((l) => [l.groupName, l.ledger]), [['Sharma Traders – Office', 'Sharma Traders']]);
  assert.ok(config.contacts.find((c) => c.ledger === 'Sharma Traders').groups.some((g) => g.linked && g.target === OTHER_GROUP));
  assert.equal((await svc.listGroups('c1')).find((g) => g.id === OTHER_GROUP).ledger, 'Sharma Traders');

  assert.equal(config.links[0].members, 'ledger', 'default: only the ledger\'s numbers');
  svc.saveSettings('c1', { groupsEnabled: true });
  const inGroup = () => sent.filter((x) => x.jid === OTHER_GROUP);
  await send('menu', { group: OTHER_GROUP, from: RAMESH, name: 'Ramesh' });
  await drain();
  assert.match(inGroup().at(-1).text, /Hello \*Sharma Traders\*/);

  // Default: a member not written in Sharma Traders gets nothing; Ramesh (written in it) does.
  await send('2', { group: OTHER_GROUP, from: STRANGER, name: 'Munim' });
  await drain();
  assert.equal(statements.length, 0);
  assert.match(inGroup().at(-1).text, /your number is not registered in this account \(Sharma Traders\)/);
  await send('2', { group: OTHER_GROUP, from: RAMESH, name: 'Ramesh' });
  await drain();
  assert.match(inGroup().at(-1).text, /^👤 Ramesh\n🧾 Sales invoices – Sharma Traders/);

  // "Any member": the munim may ask too ...
  svc.setGroupMembers('c1', OTHER_GROUP, 'all');
  await send('2', { group: OTHER_GROUP, from: STRANGER, name: 'Munim' });
  await drain();
  assert.match(inGroup().at(-1).text, /^👤 Munim\n🧾 Sales invoices – Sharma Traders/);
  // ... but a number of ANOTHER customer never gets Sharma Traders' data.
  await send('1', { group: OTHER_GROUP, from: GUPTA, name: 'Gupta' });
  await drain();
  assert.match(inGroup().at(-1).text, /registered with another account/);
  assert.match(lastRequest().result, /belongs to another ledger \(Gupta Hardware\)/);
  assert.throws(() => svc.setGroupMembers('c1', OTHER_GROUP, 'everyone'), /Choose who/);

  // Unlinked: not answered any more.
  svc.unlinkGroup('c1', OTHER_GROUP);
  await send('menu', { group: OTHER_GROUP, from: STRANGER, name: 'Munim' });
  await drain();
  assert.deepEqual(passedOn, ['menu']);
});

test('linking: only a party ledger from Tally, never a Voucher with AI / Master with AI group; linked in two places = not answered', async () => {
  assert.throws(() => svc.linkGroup('c1', { groupId: OTHER_GROUP, ledger: 'Cash' }), /not a party ledger/);
  vaiStore.saveSender('c1', null, { kind: 'group', target: VAI_GROUP, name: 'Orders', accountId: 'acc1', enabled: true, voucherType: 'Sales', voucherBase: 'Sales', prompt: null, history: 4, confirm: true, createAs: 'optional' });
  assert.equal((await svc.listGroups('c1')).find((g) => g.id === VAI_GROUP).usedBy, 'Voucher with AI');
  assert.throws(() => svc.linkGroup('c1', { groupId: VAI_GROUP, ledger: 'Sharma Traders' }), /Voucher with AI sender/);

  // GROUP is written in Gupta Hardware in Tally; linking it to Sharma Traders too = two ledgers.
  svc.linkGroup('c1', { groupId: GROUP, ledger: 'Sharma Traders' });
  assert.ok(svc.getConfig('c1').counts.conflicts >= 1);
  svc.saveSettings('c1', { groupsEnabled: true });
  await send('menu', { group: GROUP, from: GUPTA });
  await drain();
  assert.equal(sent.filter((x) => x.jid === GROUP).length, 0, 'no menu');
  assert.equal(statements.length, 0);
});

test('linking works with ledgers synced by an older version (only their numbers known), typed in small letters', () => {
  getDb().exec('DELETE FROM cr_parties');
  assert.ok(svc.getConfig('c1').parties.includes('Sharma Traders'), 'ledgers known from their numbers are offered');
  const config = svc.linkGroup('c1', { groupId: OTHER_GROUP, ledger: 'sharma traders' });
  assert.equal(config.links[0].ledger, 'Sharma Traders', "Tally's exact name is saved");
});

test('auto sync: every 6 hours by default; the time can be changed or turned off (only Sync now)', async () => {
  const syncs = () => tally.requests.filter((r) => r.includes('WATCCrParties')).length;
  const config = svc.getConfig('c1');
  assert.equal(config.settings.syncHours, 6, 'default');
  assert.deepEqual(config.syncOptions, [0, 1, 3, 6, 12, 24]);
  const before = syncs();
  advance(2 * 3_600_000); // 3 hours after the last sync (beforeEach waited 1 hour)
  svc.syncDue();
  await drain();
  assert.equal(syncs(), before, 'not yet due');
  svc.saveSettings('c1', { syncHours: 1 }); // already due: synced at once
  await drain();
  assert.equal(syncs(), before + 1);
  assert.ok(svc.getConfig('c1').nextSyncAt > clock);

  svc.saveSettings('c1', { syncHours: 0 });
  assert.equal(svc.getConfig('c1').nextSyncAt, null);
  advance(48 * 3_600_000);
  svc.syncDue();
  await drain();
  assert.equal(syncs(), before + 1, 'off: no automatic sync');
  await svc.syncNow('c1');
  await drain();
  assert.equal(syncs(), before + 2, 'Sync now still works');
  assert.throws(() => svc.saveSettings('c1', { syncHours: 5 }), /Auto sync: choose 1 \/ 3 \/ 6 \/ 12 \/ 24 hours, or Off/);
});

// ---------------------------------------------------------------- pieces

test('menuChoice: an option, with or without months; anything else', () => {
  assert.deepEqual(menuChoice('1'), { option: 1, months: null });
  assert.deepEqual(menuChoice('2.'), { option: 2, months: null });
  assert.deepEqual(menuChoice('*1*'), { option: 1, months: null });
  assert.deepEqual(menuChoice('1 3 months'), { option: 1, months: 3 });
  assert.deepEqual(menuChoice('2 - 3 mahine'), { option: 2, months: 3 });
  assert.deepEqual(menuChoice('1) 6'), { option: 1, months: 6 });
  assert.deepEqual(menuChoice('2 12m'), { option: 2, months: 12 });
  assert.equal(menuChoice('12'), null, 'not 1 + 2 months');
  assert.equal(menuChoice('13'), null);
  assert.equal(menuChoice('hello'), null);
  assert.deepEqual(menuChoice('1 0'), { invalid: true });
  assert.deepEqual(menuChoice('2 bag cement'), { invalid: true });
  assert.deepEqual(menuChoice('1 bill'), { invalid: true }, 'number and name do not match');
  assert.deepEqual(menuChoice('1 of 3 month only'), { option: 1, months: 3 });
  assert.deepEqual(menuChoice('1 last 6 month'), { option: 1, months: 6 });
  assert.deepEqual(menuChoice('1 of 6 month'), { option: 1, months: 6 });
  assert.deepEqual(menuChoice('2 for 1 saal'), { option: 2, months: 12 });
  assert.deepEqual(menuChoice('1 pichhle 2 years ka'), { option: 1, months: 24 });
  assert.deepEqual(menuChoice('1 and statement chaiye 6 month ka'), { option: 1, months: 6, byName: true });
  assert.deepEqual(menuChoice('1 bill bhejo 3 month'), { invalid: true });
  // An option by its name (no AI needed).
  assert.deepEqual(menuChoice('Ledger Statement'), { option: 1, months: null, byName: true });
  assert.deepEqual(menuChoice('ledger status'), { option: 1, months: null, byName: true });
  assert.deepEqual(menuChoice('mera ledger bhejo'), { option: 1, months: null, byName: true });
  assert.deepEqual(menuChoice('ledger statement of 3 month'), { option: 1, months: 3, byName: true });
  assert.deepEqual(menuChoice('1 ledger statement'), { option: 1, months: null, byName: true });
  assert.deepEqual(menuChoice('Sales Invoice (bill)'), { option: 2, months: null, byName: true });
  assert.deepEqual(menuChoice('bills last 6 months'), { option: 2, months: 6, byName: true });
  assert.equal(menuChoice('bill 45'), null, 'a bill number is not a period');
  assert.equal(menuChoice('ledger galat hai'), null);
  assert.equal(menuChoice('why send this ledger'), null);
  assert.equal(menuChoice('stock report'), null);
});

test('contactsIn: several numbers, group IDs (with or without @g.us)', () => {
  assert.deepEqual(contactsIn('98765 43210, 91234-56789 / +91 99999 88888').map((c) => c.target), ['919876543210', '919123456789', '919999988888']);
  assert.deepEqual(contactsIn('9876543210 9123456789').map((c) => c.target), ['919876543210', '919123456789']);
  assert.deepEqual(contactsIn('120363012345678901'), [{ kind: 'group', target: '120363012345678901@g.us' }]);
  assert.deepEqual(contactsIn(`9876543210, ${GROUP}`), [
    { kind: 'group', target: GROUP },
    { kind: 'number', target: '919876543210' },
  ]);
});

test('statementPeriod and buildStatement', () => {
  assert.deepEqual(statementPeriod({}, Date.UTC(2027, 1, 5)), { from: '20260401', to: '20270205' });
  assert.deepEqual(statementPeriod({ months: 0 }, Date.UTC(2026, 11, 10)), { from: '20261201', to: '20261210' });
  const s = buildStatement({
    opening: -100,
    vouchers: [
      { masterId: 1, voucherType: 'Sales', voucherNo: '1', date: '20260301', net: -50 },
      { masterId: 2, voucherType: 'Sales', voucherNo: '2', date: '20260501', net: -200 },
      { masterId: 3, voucherType: 'Receipt', voucherNo: '3', date: '20260601', net: 300 },
    ],
    from: '20260401',
    to: '20261231',
  });
  assert.equal(s.opening, -150);
  assert.deepEqual(s.rows.map((r) => r.balance), [-350, -50]);
  assert.equal(s.closing, -50);
});

test('findDocument: exact number, or the only one ending in it', () => {
  const docs = [{ voucherNo: 'INV/46' }, { voucherNo: 'INV/45' }, { voucherNo: '145' }, { voucherNo: 'B/46' }];
  assert.equal(findDocument(docs, 'inv/45').voucherNo, 'INV/45');
  assert.equal(findDocument(docs, '45').voucherNo, 'INV/45', '145 is not 45');
  assert.equal(findDocument(docs, '46'), null, 'INV/46 and B/46: not guessed');
  assert.equal(findDocument(docs, '').voucherNo, 'INV/46');
});

// ---------------------------------------------------------------- activity log

test('activity log: sync, message, report, answer and the shared number are listed; full texts per row; clear', async () => {
  const synced = svc.activityLog('c1').find((r) => r.source === 'sync');
  assert.ok(synced && synced.status === 'ok' && /Synced:/.test(synced.detail), 'the sync is in the log');
  svc.clearActivity('c1');

  await send('1');
  await drain();
  assert.ok(to(RAMESH).at(-1).document, 'the statement itself is sent as before');
  const rows = svc.activityLog('c1');
  const find = (source, title) => rows.find((r) => r.source === source && r.title.startsWith(title));
  const got = find('whatsapp', 'Message received');
  assert.match(got.detail, /Sharma Traders: "1" → option 1/);
  const req = rows.find((r) => r.source === 'request' && /report ready/.test(r.title));
  assert.equal(req.status, 'ok');
  assert.match(svc.activityEntry(req.ref).request, /"kind": "ledger"/);
  assert.ok(find('whatsapp', 'Sent: answer Sharma Traders'), 'answer sent');

  await send('2', { from: SHARED, name: 'Shared' });
  await drain();
  assert.ok(svc.activityLog('c1').some((r) => r.source === 'request' && /not sent/.test(r.title) && /2 ledgers/.test(r.detail)), 'a number in two ledgers: not sent, with the reason');

  assert.deepEqual(svc.activityLog('c2'), [], 'another company: nothing');
  svc.clearActivity('c1');
  assert.equal(svc.activityLog('c1').filter((r) => r.source !== 'tally').length, 0);
});

// ---------------------------------------------------------------- Tally's original Ledger Vouchers page

// Tally's date as its pages show it: 20261201 -> "1-Dec-26".
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const tallyDay = (ymd) => `${Number(ymd.slice(6, 8))}-${MON[Number(ymd.slice(4, 6)) - 1]}-${ymd.slice(2, 4)}`;
const askedDates = (body) => ({ from: body.match(/<SVFROMDATE[^>]*>(\d{8})</)[1], to: body.match(/<SVTODATE[^>]*>(\d{8})</)[1] });
// Sharma Traders' Ledger Vouchers page showing the given period (default: the one asked for).
const sharmaPage = (period) => (body) => {
  const { from, to } = period ? period(askedDates(body)) : askedDates(body);
  return `<HTML><HEAD></HEAD><BODY><TABLE bgcolor="#2a67b1"><TR><TD>Ledger Vouchers</TD></TR></TABLE><TABLE><TR><TD>Ledger: Sharma Traders</TD><TD>${tallyDay(from)} to ${tallyDay(to)}</TD></TR><TR><TD>Opening Balance</TD><TD>100.00</TD></TR></TABLE></BODY></HTML>`;
};

test("ledger statement PDF: Tally's own Ledger Vouchers page - only when it shows THIS customer's ledger; else the app's layout", async () => {
  try {
    tally.ledgerHtml = sharmaPage();
    await send('1');
    await drain();
    assert.ok(to(RAMESH).at(-1).document, 'sent');
    assert.match(statements.at(-1), /Ledger: Sharma Traders[\s\S]*100\.00/, "Tally's own page");
    assert.doesNotMatch(statements.at(-1), /#2a67b1/);
    assert.ok(svc.activityLog('c1').some((r) => /Tally's original report/.test(r.title)), 'made from Tally\'s page');
    const asked = tally.requests.find((b) => b.includes('<ID>Ledger Vouchers</ID>'));
    assert.match(asked, /<LEDGERNAME>Sharma Traders<\/LEDGERNAME>/);
    assert.match(asked, /\$\$SysName:HTML/);

    // a page of ANOTHER ledger is never sent: the app's layout instead
    tally.ledgerHtml = '<HTML><BODY><TABLE><TR><TD>Ledger: Gupta Hardware</TD><TD>Opening 500.00</TD></TR></TABLE></BODY></HTML>';
    await send('1');
    await drain();
    assert.doesNotMatch(statements.at(-1), /Gupta Hardware/);
    assert.match(statements.at(-1), /Sharma Traders/);
    assert.ok(svc.activityLog('c1').some((r) => /Tally's page not used/.test(r.title) && /does not show "Sharma Traders"/.test(r.detail)));
  } finally {
    tally.ledgerHtml = null;
  }
});

test("ledger statement PDF: Tally's page of ANOTHER period (Tally ignored the dates) is never sent - the app's layout of the period asked for instead", async () => {
  try {
    // Tally gives its own current month instead of the dates it was sent
    tally.ledgerHtml = sharmaPage(({ to }) => ({ from: `${to.slice(0, 6)}01`, to }));
    await send('1');
    await drain();
    assert.ok(to(RAMESH).at(-1).document, 'the statement still goes');
    assert.doesNotMatch(statements.at(-1), /Opening Balance<\/TD><TD>100\.00/, "not Tally's page");
    assert.match(statements.at(-1), /Ledger: Sharma Traders[\s\S]*Ledger Account/, "the app's layout");
    assert.ok(svc.activityLog('c1').some((r) => /Tally's page not used/.test(r.title) && /not the period asked for/.test(r.detail)));

    // a page that shows no period at all: not used either
    tally.ledgerHtml = '<HTML><BODY><TABLE><TR><TD>Ledger: Sharma Traders</TD></TR><TR><TD>Opening Balance</TD><TD>100.00</TD></TR></TABLE></BODY></HTML>';
    await send('1');
    await drain();
    assert.ok(svc.activityLog('c1').some((r) => /Tally's page not used/.test(r.title) && /does not show its period/.test(r.detail)));

    // the right period, Tally's long year form ("1-Apr-2026"): Tally's page is used
    tally.ledgerHtml = (body) => sharmaPage()(body).replace(/(\d{1,2}-[A-Z][a-z]{2}-)(\d{2})\b/g, '$120$2');
    const before = svc.activityLog('c1').filter((r) => /Tally's original report/.test(r.title)).length;
    await send('1');
    await drain();
    assert.equal(svc.activityLog('c1').filter((r) => /Tally's original report/.test(r.title)).length, before + 1);
  } finally {
    tally.ledgerHtml = null;
  }
});
