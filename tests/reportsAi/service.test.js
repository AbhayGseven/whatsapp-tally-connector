// Reports with AI through the REAL router, action queue and database.
// Fake Tally (reports, stock, bills), fake WhatsApp, fake PDF makers, fake AI.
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
import { ReportsAiService, HOURLY_LIMIT } from '../../electron/services/reportsAi/index.js';
import * as store from '../../electron/services/reportsAi/store.js';
import { findParty, matchItems, menuChoice, periodRange } from '../../electron/services/reportsAi/parse.js';
import { parseGodowns, parseReportLines, pickBill, summariseBs, summarisePl } from '../../electron/services/reportsAi/tallyReports.js';
import { readAiAnswer } from '../../electron/services/reportsAi/ai.js';

const OWNER = '919000000001';
const SALES = '919000000002';
const STRANGER = '919000000009';

// ---------------------------------------------------------------- fake Tally
const tally = { up: true, requests: [] };
const PL = `<ENVELOPE>
  <DSPACCNAME><DSPDISPNAME>Sales Accounts</DSPDISPNAME></DSPACCNAME><PLAMT><PLSUBAMT></PLSUBAMT><BSMAINAMT>50000.00</BSMAINAMT></PLAMT>
  <DSPACCNAME><DSPDISPNAME>Purchase Accounts</DSPDISPNAME></DSPACCNAME><PLAMT><PLSUBAMT></PLSUBAMT><BSMAINAMT>-30000.00</BSMAINAMT></PLAMT>
  <DSPACCNAME><DSPDISPNAME>Indirect Expenses</DSPDISPNAME></DSPACCNAME><PLAMT><PLSUBAMT></PLSUBAMT><BSMAINAMT>-5000.00</BSMAINAMT></PLAMT>
</ENVELOPE>`;
const BS = `<ENVELOPE>
  <BSNAME><DSPACCNAME><DSPDISPNAME>Capital Account</DSPDISPNAME></DSPACCNAME></BSNAME><BSAMT><BSSUBAMT></BSSUBAMT><BSMAINAMT>100000.00</BSMAINAMT></BSAMT>
  <BSNAME><DSPACCNAME><DSPDISPNAME>Current Liabilities</DSPDISPNAME></DSPACCNAME></BSNAME><BSAMT><BSSUBAMT></BSSUBAMT><BSMAINAMT>20000.00</BSMAINAMT></BSAMT>
  <BSNAME><DSPACCNAME><DSPDISPNAME>Fixed Assets</DSPDISPNAME></DSPACCNAME></BSNAME><BSAMT><BSSUBAMT></BSSUBAMT><BSMAINAMT>-80000.00</BSMAINAMT></BSAMT>
  <BSNAME><DSPACCNAME><DSPDISPNAME>Current Assets</DSPDISPNAME></DSPACCNAME></BSNAME><BSAMT><BSSUBAMT></BSSUBAMT><BSMAINAMT>-40000.00</BSMAINAMT></BSAMT>
</ENVELOPE>`;
const STOCK = `<ENVELOPE><DATA><COLLECTION>
  <STOCKITEM NAME="Cement OPC"><PARENT>Cement</PARENT><BASEUNITS>Bags</BASEUNITS><CLOSINGBALANCE> 120 Bags</CLOSINGBALANCE><CLOSINGVALUE>-36000.00</CLOSINGVALUE><STKINQTY> 50 Bags</STKINQTY><STKOUTQTY> 30 Bags</STKOUTQTY></STOCKITEM>
  <STOCKITEM NAME="Cement PPC"><PARENT>Cement</PARENT><BASEUNITS>Bags</BASEUNITS><CLOSINGBALANCE></CLOSINGBALANCE><CLOSINGVALUE></CLOSINGVALUE></STOCKITEM>
  <STOCKITEM NAME="Steel Rod 8mm"><PARENT>&#4; Primary</PARENT><BASEUNITS>Kgs</BASEUNITS><CLOSINGBALANCE> 50 Kgs</CLOSINGBALANCE><CLOSINGVALUE>-3000.00</CLOSINGVALUE></STOCKITEM>
</COLLECTION></DATA></ENVELOPE>`;
// The closing of the day before the period = its opening.
const OPENING_STOCK = `<ENVELOPE><DATA><COLLECTION>
  <STOCKITEM NAME="Cement OPC"><PARENT>Cement</PARENT><BASEUNITS>Bags</BASEUNITS><CLOSINGBALANCE> 100 Bags</CLOSINGBALANCE><CLOSINGVALUE>-30000.00</CLOSINGVALUE></STOCKITEM>
</COLLECTION></DATA></ENVELOPE>`;
const GODOWNS = {
  'Cement OPC': `<ENVELOPE><DATA><COLLECTION>
    <BATCH NAME="Primary Batch"><GODOWNNAME>Main Location</GODOWNNAME><CLOSINGBALANCE> 100 Bags</CLOSINGBALANCE></BATCH>
    <BATCH NAME="Primary Batch"><GODOWNNAME>Godown 2</GODOWNNAME><CLOSINGBALANCE> 20 Bags</CLOSINGBALANCE></BATCH>
  </COLLECTION></DATA></ENVELOPE>`,
};
const BILLS = `<ENVELOPE><DATA><COLLECTION>
  <VOUCHER VCHTYPE="Purchase"><DATE>20261201</DATE><MASTERID>301</MASTERID><VOUCHERTYPENAME>Purchase</VOUCHERTYPENAME><VOUCHERNUMBER>245</VOUCHERNUMBER><PARTYLEDGERNAME>Supplier</PARTYLEDGERNAME><AMOUNT>9000.00</AMOUNT></VOUCHER>
  <VOUCHER VCHTYPE="GST Sales"><DATE>20261208</DATE><MASTERID>302</MASTERID><VOUCHERTYPENAME>GST Sales</VOUCHERTYPENAME><VOUCHERNUMBER>INV/245</VOUCHERNUMBER><PARTYLEDGERNAME>ABC Traders</PARTYLEDGERNAME><AMOUNT>-2800.00</AMOUNT></VOUCHER>
  <VOUCHER VCHTYPE="Sales"><DATE>20261209</DATE><MASTERID>303</MASTERID><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME><VOUCHERNUMBER>1245</VOUCHERNUMBER><PARTYLEDGERNAME>XYZ</PARTYLEDGERNAME><AMOUNT>-100.00</AMOUNT></VOUCHER>
</COLLECTION></DATA></ENVELOPE>`;
const TYPES = `<ENVELOPE><DATA><COLLECTION>
  <VOUCHERTYPE NAME="Sales"><PARENT>Sales</PARENT></VOUCHERTYPE><VOUCHERTYPE NAME="GST Sales"><PARENT>Sales</PARENT></VOUCHERTYPE>
  <VOUCHERTYPE NAME="Purchase"><PARENT>Purchase</PARENT></VOUCHERTYPE>
</COLLECTION></DATA></ENVELOPE>`;
// Party ledgers for option 5 (Customer ledger).
const PARTIES = `<ENVELOPE><DATA><COLLECTION>
  <LEDGER NAME="Sharma Traders"><PARENT>Sundry Debtors</PARENT></LEDGER>
  <LEDGER NAME="Verma &amp; Sons"><PARENT>Sundry Debtors</PARENT></LEDGER>
  <LEDGER NAME="Verma Steel"><PARENT>Sundry Creditors</PARENT></LEDGER>
</COLLECTION></DATA></ENVELOPE>`;
const pv = (id, type, no, date, net) =>
  `<VOUCHER VCHTYPE="${type}"><DATE>${date}</DATE><MASTERID>${id}</MASTERID><VOUCHERTYPENAME>${type}</VOUCHERTYPENAME><VOUCHERNUMBER>${no}</VOUCHERNUMBER><PARTYLEDGERNAME>Sharma Traders</PARTYLEDGERNAME><AMOUNT>${net}</AMOUNT>
   <ALLLEDGERENTRIES.LIST><LEDGERNAME>Sharma Traders</LEDGERNAME><AMOUNT>${net}</AMOUNT></ALLLEDGERENTRIES.LIST>
   <ALLLEDGERENTRIES.LIST><LEDGERNAME>Sales</LEDGERNAME><AMOUNT>${-net}</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER>`;
const SHARMA_VOUCHERS = `<ENVELOPE><DATA><COLLECTION>
  ${pv(101, 'Sales', '40', '20241210', -500)}
  ${pv(102, 'Sales', '45', '20260505', -1000)}
  ${pv(103, 'Receipt', '7', '20260601', 800)}
  ${pv(104, 'Sales', '46', '20261205', -1800)}
</COLLECTION></DATA></ENVELOPE>`;
// Tally's report with sub-lines (for the Tally-style PDF) fails when a test says so.
const look = { fail: false, html: null, htmlHang: false };
const tallyClient = {
  postXml: async (_config, body) => {
    if (!tally.up) throw new Error('connect ECONNREFUSED 127.0.0.1:9000');
    tally.requests.push(body);
    // Tally's original report page (HTML): only when a test gives one
    if (body.includes('$$SysName:HTML') && body.includes('<TYPE>Data</TYPE>') && !body.includes('WATCVaPrint')) {
      if (look.htmlHang) return new Promise(() => {});
      return look.html ?? '<RESPONSE><LINEERROR>No HTML in this test</LINEERROR></RESPONSE>';
    }
    if (body.includes('<EXPLODEFLAG>Yes</EXPLODEFLAG>') && look.fail) return '<RESPONSE><LINEERROR>Could not find Report</LINEERROR></RESPONSE>';
    if (body.includes('<ID>Profit and Loss</ID>')) return PL;
    if (body.includes('<ID>Balance Sheet</ID>')) return BS;
    if (body.includes('WATCRaStock')) {
      const [, from, to] = body.match(/<SVFROMDATE[^>]*>(\d+)<\/SVFROMDATE><SVTODATE[^>]*>(\d+)</);
      return from === to ? OPENING_STOCK : STOCK;
    }
    if (body.includes('WATCRaGodowns')) {
      const item = body.match(/<CHILDOF>([^<]*)<\/CHILDOF>/)[1];
      return GODOWNS[item] ?? '<ENVELOPE><DATA><COLLECTION></COLLECTION></DATA></ENVELOPE>';
    }
    if (body.includes('WATCRaBills')) return BILLS; // the period's vouchers
    if (body.includes('WATCRaBill')) return BILLS; // number contains
    if (body.includes('WATCVoucherTypes')) return TYPES;
    // Customer ledger (option 5): the party ledgers, one party's vouchers and its balances
    if (body.includes('WATCCrParties')) return PARTIES;
    if (body.includes('WATCCrVouchers')) return body.includes('Sharma Traders') ? SHARMA_VOUCHERS : '<ENVELOPE><DATA><COLLECTION></COLLECTION></DATA></ENVELOPE>';
    if (body.includes('WATCCrLedger')) return '<ENVELOPE><DATA><COLLECTION><LEDGER NAME="Sharma Traders"><OPENINGBALANCE>-100.00</OPENINGBALANCE><CLOSINGBALANCE>-2600.00</CLOSINGBALANCE></LEDGER></COLLECTION></DATA></ENVELOPE>';
    throw new Error(`unexpected request: ${body.slice(0, 200)}`);
  },
};
const pdfs = [];
const renderPdf = async (html, file) => {
  pdfs.push(html);
  fs.writeFileSync(file, 'PDF');
  return file;
};
const printed = [];
const tallyPdf = {
  export: async (_config, _company, voucher, dest) => {
    printed.push(voucher.masterId);
    fs.writeFileSync(dest, 'TALLY PRINT');
    return dest;
  },
};
const ai = {
  keySaved: false,
  answers: [],
  calls: [],
  get: async () => ({ apiKey: { saved: ai.keySaved } }),
  chatJson: async (_companyId, messages) => {
    ai.calls.push(messages.at(-1).content);
    const next = ai.answers.shift();
    if (next instanceof Error) throw next;
    return { text: JSON.stringify(next ?? { report: null, reason: 'chat' }) };
  },
};

// ---------------------------------------------------------------- fake WhatsApp
let seq = 0;
const sent = [];
const socket = {
  sendMessage: async (jid, content) => {
    sent.push({ jid, text: content.text ?? content.caption ?? '', document: Boolean(content.document), fileName: content.fileName ?? null });
    return { key: { id: `OUT${++seq}` } };
  },
};
const whatsapp = new EventEmitter();
whatsapp.getSocket = (id) => (id === 'acc1' ? socket : null);

const router = new MessageRouter();
const passedOn = [];
const queue = new ActionQueue();
const svc = new ReportsAiService();
let clock = Date.UTC(2026, 11, 10, 6, 0, 0);
const advance = (ms) => (clock += ms);

async function send(text, { from = OWNER, group = null, name = 'Naman' } = {}) {
  const key = group ? { remoteJid: group, participant: `${from}@s.whatsapp.net`, fromMe: false, id: `IN${++seq}` } : { remoteJid: `${from}@s.whatsapp.net`, fromMe: false, id: `IN${++seq}` };
  await router.dispatch({ accountId: 'acc1', socket, upsert: { type: 'notify', messages: [{ key, message: { conversation: text }, pushName: name, messageTimestamp: Math.floor(clock / 1000) }] } });
}
async function drain() {
  advance(1_000);
  for (let i = 0; i < 6; i += 1) await queue.tick();
}
const to = (n) => sent.filter((s) => s.jid === `${n}@s.whatsapp.net`);
const last = (n) => to(n).at(-1);
const lastRequest = () => store.listRequests('c1', { limit: 1 }).rows[0];

before(() => {
  openTempDb();
  addCompany('c1', 'Test Co');
  insertAccount({ id: 'acc1', label: 'Office', companyId: 'c1' });
  updateAccount('acc1', { phoneNumber: '917079538203' });
  queue.init({ whatsappReady: (id) => (id === 'acc1' ? null : 'Waiting for WhatsApp: not connected.'), tallyReady: () => null, now: () => clock, start: false });
  svc.init({ tallyClient, getTallyConfig: () => ({ host: 'localhost', port: 9000 }), whatsapp, router, queue, renderPdf, tallyPdf, ai, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'wtc-rai-')), now: () => clock });
  router.register('after', (msg) => (passedOn.push(msg.text), true));
});

beforeEach(() => {
  getDb().exec("DELETE FROM rai_requests; DELETE FROM rai_users; DELETE FROM rai_settings; DELETE FROM action_queue; DELETE FROM sqlite_sequence WHERE name = 'rai_requests'");
  Object.assign(tally, { up: true, requests: [] });
  Object.assign(ai, { keySaved: false, answers: [], calls: [] });
  sent.length = 0;
  passedOn.length = 0;
  pdfs.length = 0;
  printed.length = 0;
  svc.saveSettings('c1', { enabled: true });
  svc.saveUser('c1', { name: 'Naman', number: '9000000001', role: 'owner', reports: ['pl', 'bs', 'stock', 'bill'], showValue: true });
  svc.saveUser('c1', { name: 'Ramesh', number: '+91 90000 00002', role: 'sales', reports: ['stock', 'bill'], showValue: false });
  advance(3_600_000);
});

// ---------------------------------------------------------------- the menu

test('only the numbers in the list are answered; anyone else and groups are passed on', async () => {
  await send('hi', { from: STRANGER });
  await send('1', { from: OWNER, group: '120363000000000001@g.us' });
  await drain();
  assert.deepEqual(passedOn, ['hi', '1']);
  assert.equal(sent.length, 0);

  svc.saveSettings('c1', { enabled: false });
  await send('hi');
  await drain();
  assert.deepEqual(passedOn, ['hi', '1', 'hi'], 'off: passed on');
});

test('anything else gets the menu: the owner sees all 4 reports, a salesperson only theirs', async () => {
  await send('hello');
  await drain();
  const menu = last(OWNER).text;
  assert.match(menu, /^Hello \*Naman\* 👋\n\*Test Co\* – Reports\n\nReply with a number:\n\n\*1\* – Profit & Loss _\(last 12 months\)_\n\*2\* – Balance Sheet _\(as on today\)_/);
  assert.match(menu, /\*3\* – Stock level _\(last 12 months\)_\n\*4\* – Sales bills _\(last 12 months\)_/);
  assert.match(menu, /💡 \*Examples\*\n• \*1 3\*[\s\S]*• \*3 cement\*[\s\S]*• \*4 245\*/);
  assert.match(menu, /_Reply \*1\*, \*2\*, \*3\* or \*4\*\._$/);

  await send('hello', { from: SALES, name: 'Ramesh' });
  await drain();
  const salesMenu = last(SALES).text;
  assert.doesNotMatch(salesMenu, /Profit|Balance Sheet|\*1 3\*/);
  assert.match(salesMenu, /\*3\* – Stock level[\s\S]*\*4\* – Sales bills[\s\S]*_Reply \*3\* or \*4\*\._$/);
  assert.equal(store.listRequests('c1').total, 0, 'a menu is not a request');
});

// ---------------------------------------------------------------- 1 Profit & Loss

test('the PDF is laid out like Tally\'s own report (from Tally\'s report); Tally cannot give it -> the simple PDF', async () => {
  try {
    await send('1');
    await drain();
    assert.ok(last(OWNER).document);
    assert.match(pdfs.at(-1), /<div class="title">Profit &amp; Loss A\/c<\/div>[\s\S]*Sales Accounts[\s\S]*Nett Profit<\/td><td><\/td><td class="n">15,000\.00/);
    assert.ok(tally.requests.some((b) => b.includes('<ID>Profit and Loss</ID>') && b.includes('<EXPLODEFLAG>Yes</EXPLODEFLAG>')));
    assert.ok(!tally.requests.some((b) => /<ID>Voucher<\/ID>/.test(b)), 'never the Voucher report');
    // Tally answers with an error -> the app's simple PDF, the person still gets the report
    look.fail = true;
    await send('1');
    await drain();
    assert.ok(last(OWNER).document);
    assert.doesNotMatch(pdfs.at(-1), /Nett Profit/);
    assert.match(pdfs.at(-1), /Profit &amp; Loss A\/c|Profit & Loss/);
  } finally {
    look.fail = false;
  }
});

test('1 -> Profit & Loss of the default 12 months, Tally\'s own report, text + PDF; "1 3" -> 3 months', async () => {
  await send('1');
  await drain();
  const r = last(OWNER);
  assert.ok(r.document);
  assert.match(r.text, /^📊 \*Profit & Loss\* – Test Co\n11-Dec-2025 to 10-Dec-2026\n\nSales Accounts: ₹50,000\.00 Cr\nPurchase Accounts: ₹30,000\.00 Dr\nIndirect Expenses: ₹5,000\.00 Dr/);
  assert.match(r.text, /\*Net profit: ₹15,000\.00\*/);
  const req = tally.requests.find((b) => b.includes('<ID>Profit and Loss</ID>'));
  assert.match(req, /<SVFROMDATE TYPE="Date">20251211<\/SVFROMDATE><SVTODATE TYPE="Date">20261210<\/SVTODATE>/);
  assert.ok(!tally.requests.some((b) => /<ID>Voucher<\/ID>/.test(b)), 'never the Voucher report');
  assert.deepEqual(lastRequest().detail, { kind: 'pl', by: 'menu', months: 12, default: true });
  assert.equal(lastRequest().status, 'sent');

  svc.saveSettings('c1', { plMonths: 6 });
  await send('1 3');
  await drain();
  assert.match(last(OWNER).text, /11-Sep-2026 to 10-Dec-2026/);
  await send('p&l 1 saal');
  await drain();
  assert.match(last(OWNER).text, /11-Dec-2025 to 10-Dec-2026/);
  await send('1');
  await drain();
  assert.match(last(OWNER).text, /11-Jun-2026 to 10-Dec-2026/, 'the default set on the screen');
});

// ---------------------------------------------------------------- 2 Balance Sheet

test('2 -> Balance Sheet as on today (liabilities / assets with totals)', async () => {
  await send('balance sheet');
  await drain();
  const t = last(OWNER).text;
  assert.match(t, /^📘 \*Balance Sheet\* – Test Co\nas at 10-Dec-2026/);
  assert.match(t, /\*Liabilities\*\nCapital Account: ₹1,00,000\.00\nCurrent Liabilities: ₹20,000\.00\nTotal: ₹1,20,000\.00/);
  assert.match(t, /\*Assets\*\nFixed Assets: ₹80,000\.00\nCurrent Assets: ₹40,000\.00\nTotal: ₹1,20,000\.00/);
  assert.match(tally.requests.find((b) => b.includes('<ID>Balance Sheet</ID>')), /<SVFROMDATE TYPE="Date">20260401<\/SVFROMDATE><SVTODATE TYPE="Date">20261210<\/SVTODATE>/);
});

// ---------------------------------------------------------------- 3 Stock

test('3 -> every item: opening and closing of the default period, godown-wise; value only for people allowed to see it', async () => {
  await send('3');
  await drain();
  const t = last(OWNER).text;
  assert.match(t, /^📦 \*Stock level\* – Test Co\n11-Dec-2025 to 10-Dec-2026: 2 item\(s\)\n\n• Cement OPC – 120 Bags \(opening 100 Bags\)\n• Steel Rod 8mm – 50 Kgs \(opening 0 Kgs\)/);
  assert.match(t, /Closing value: ₹39,000\.00/);
  assert.ok(tally.requests.some((b) => b.includes('WATCRaStock') && b.includes('<SVFROMDATE TYPE="Date">20251210</SVFROMDATE><SVTODATE TYPE="Date">20251210</SVTODATE>')), 'the opening = the closing of the day before');
  assert.match(pdfs.at(-1), /Opening<\/th><th class="n">Inward<\/th><th class="n">Outward<\/th><th class="n">Closing/);
  assert.match(pdfs.at(-1), /100 Bags<\/td><td class="n">50 Bags<\/td><td class="n">30 Bags<\/td><td class="n">120 Bags/);
  assert.ok(last(OWNER).document);
  assert.match(pdfs.at(-1), /Main Location: 100 Bags<br>Godown 2: 20 Bags/);
  assert.match(pdfs.at(-1), /<td>Steel Rod 8mm<\/td><td>Primary<\/td>/, 'Tally\'s mark before Primary is left out');
  assert.doesNotMatch(pdfs.at(-1), /\u0004/);
  assert.match(pdfs.at(-1), /Value/);

  await send('3', { from: SALES, name: 'Ramesh' });
  await drain();
  assert.doesNotMatch(last(SALES).text, /₹/, 'a salesperson does not see the value');
  assert.doesNotMatch(pdfs.at(-1), /Value/);
});

test('3 cement / "stock steel" -> only the matching items, godown-wise, as text', async () => {
  await send('3 cement', { from: SALES, name: 'Ramesh' });
  await drain();
  assert.equal(
    last(SALES).text,
    '📦 *Stock level* – 11-Dec-2025 to 10-Dec-2026\n\n*Cement OPC*: 120 Bags\n   Opening 100 Bags · In 50 Bags · Out 30 Bags\n   • Main Location: 100 Bags\n   • Godown 2: 20 Bags\n*Cement PPC*: 0 Bags\n   Opening 0 Bags',
  );
  assert.equal(last(SALES).document, false);

  await send('stock steel');
  await drain();
  assert.equal(last(OWNER).text, '📦 *Stock level* – 11-Dec-2025 to 10-Dec-2026\n\n*Steel Rod 8mm*: 50 Kgs · ₹3,000.00\n   Opening 0 Kgs');
  await send('3 marble');
  await drain();
  assert.match(last(OWNER).text, /No stock item matches \*marble\*/);
});

test('3 3 months / "stock cement 6 mahine" / the stock default period set on the screen', async () => {
  const stockFrom = () => tally.requests.filter((b) => b.includes('WATCRaStock')).at(-2).match(/<SVFROMDATE[^>]*>(\d+)</)[1];
  await send('3 3 months');
  await drain();
  assert.match(last(OWNER).text, /^📦 \*Stock level\* – Test Co\n11-Sep-2026 to 10-Dec-2026/);
  assert.equal(stockFrom(), '20260911');
  assert.deepEqual(lastRequest().detail, { kind: 'stock', by: 'menu', months: 3 });

  await send('stock cement 6 mahine', { from: SALES, name: 'Ramesh' });
  await drain();
  assert.match(last(SALES).text, /^📦 \*Stock level\* – 11-Jun-2026 to 10-Dec-2026\n\n\*Cement OPC\*/);

  svc.saveSettings('c1', { stockMonths: 1 });
  await send('3');
  await drain();
  assert.match(last(OWNER).text, /11-Nov-2026 to 10-Dec-2026/);
  assert.deepEqual(lastRequest().detail, { kind: 'stock', by: 'menu', months: 1, default: true });
  assert.match(svc.getConfig('c1').menuPreview, /\*3\* – Stock level _\(last 1 month\)_/);
});

// ---------------------------------------------------------------- 4 Bill

test('4 245 -> the sales bill (not a purchase) as Tally\'s own print; unknown number', async () => {
  await send('4 245', { from: SALES, name: 'Ramesh' });
  await drain();
  const r = last(SALES);
  assert.ok(r.document);
  assert.match(r.text, /^🧾 \*Sales bill INV\/245\* – 8-Dec-2026\nParty: ABC Traders\nAmount: ₹2,800\.00/);
  assert.deepEqual(printed, [302]);

  await send('4', { from: SALES, name: 'Ramesh' });
  await drain();
  assert.match(last(SALES).text, /^🧾 \*Sales bills\* – Test Co/, '"4" alone: the bill-wise list');

  await send('bill 999');
  await drain();
  assert.match(last(OWNER).text, /No sales bill with number \*999\* was found/);
});

test('4 / "bills 3 months" -> the bill-wise list of the period (sales only, newest first) + PDF; same permission as one bill', async () => {
  await send('4', { from: SALES, name: 'Ramesh' });
  await drain();
  const r = last(SALES);
  assert.ok(r.document);
  assert.equal(
    r.text,
    '🧾 *Sales bills* – Test Co\n11-Dec-2025 to 10-Dec-2026: 2 bill(s)\n\n• 1245 – 9-Dec-2026 – XYZ – ₹100.00\n• INV/245 – 8-Dec-2026 – ABC Traders – ₹2,800.00\n\n*Total: ₹2,900.00*\nFor one bill\'s print send *4* and its number, for example *4 245*.',
  );
  assert.match(pdfs.at(-1), /Sales Register[\s\S]*INV\/245[\s\S]*Total \(2\)/);
  assert.doesNotMatch(pdfs.at(-1), /Supplier/, 'a purchase is not a sales bill');
  assert.deepEqual(lastRequest().detail, { kind: 'bill', by: 'menu', months: 12, default: true });
  assert.match(tally.requests.find((b) => b.includes('WATCRaBills')), /<SVFROMDATE TYPE="Date">20251211<\/SVFROMDATE><SVTODATE TYPE="Date">20261210<\/SVTODATE>/);

  await send('bills 3 months');
  await drain();
  assert.match(last(OWNER).text, /11-Sep-2026 to 10-Dec-2026: 2 bill\(s\)/);
  svc.saveSettings('c1', { billMonths: 1 });
  await send('4');
  await drain();
  assert.match(last(OWNER).text, /11-Nov-2026 to 10-Dec-2026/, 'the default set on the screen');

  ai.keySaved = true;
  ai.answers.push({ report: 'bill', billNo: null, period: 'this_month' });
  await send('is mahine ke saare bill bhejo');
  await drain();
  assert.match(last(OWNER).text, /1-Dec-2026 to 10-Dec-2026: 2 bill\(s\)/);
});

// ---------------------------------------------------------------- rules

test('a report not ticked for the person: "not available for you" + their own options', async () => {
  await send('1', { from: SALES, name: 'Ramesh' });
  await drain();
  assert.match(last(SALES).text, /^Sorry, \*Profit & Loss\* is not available for you\. 🙏\nPlease reply with:\n\n\*3\* – Stock level/);
  assert.equal(lastRequest().status, 'denied');
  assert.ok(!tally.requests.some((b) => b.includes('Profit and Loss')), 'Tally is not asked');
});

test('not understood ("1 xyz", AI off) -> "not understood" + the menu; old messages get no menu', async () => {
  await send('1 xyz abc');
  await drain();
  assert.match(last(OWNER).text, /^Sorry, we did not understand your reply\. 🙏/);
  const n = sent.length;
  const old = clock - 2 * 3_600_000;
  await router.dispatch({ accountId: 'acc1', socket, upsert: { type: 'notify', messages: [{ key: { remoteJid: `${OWNER}@s.whatsapp.net`, fromMe: false, id: 'OLD1' }, message: { conversation: 'hi' }, messageTimestamp: Math.floor(old / 1000) }] } });
  await drain();
  assert.equal(sent.length, n);
});

test('AI: own words -> the preset report; another report -> "not available" + menu; the number decides', async () => {
  ai.keySaved = true;
  ai.answers.push({ report: 'pl', period: 'fy', reason: 'profit this year' });
  await send('is saal ka profit kitna hua');
  await drain();
  assert.match(last(OWNER).text, /1-Apr-2026 to 10-Dec-2026/);
  assert.deepEqual(lastRequest().detail, { kind: 'pl', fy: true, by: 'ai', reason: 'profit this year' });

  ai.answers.push({ report: 'stock', item: 'cement opc' });
  await send('cement opc ka stock kitna hai godown me');
  await drain();
  assert.match(last(OWNER).text, /\*Cement OPC\*: 120 Bags/);

  ai.answers.push({ report: null, other: 'sales register' });
  await send('sales register bhejo');
  await drain();
  assert.match(last(OWNER).text, /^Sorry, \*sales register\* is not available on WhatsApp\. 🙏\nPlease choose an option from the menu only:/);

  ai.answers.push({ report: 'stock' });
  await send('1 kuch bhi bhejo yaar');
  await drain();
  assert.match(last(OWNER).text, /^Sorry, we did not understand your reply/, '"1 ..." read as stock: not understood');
  assert.equal(ai.calls.length, 4);

  await send('good morning');
  await drain();
  assert.equal(ai.calls.length, 4, 'no hint word: not given to the AI');
});

test('hourly limit per person; Tally closed -> waits', async () => {
  for (let i = 0; i < HOURLY_LIMIT; i += 1) {
    await send('2');
    await drain();
  }
  assert.match(last(OWNER).text, /Balance Sheet/);
  await send('2');
  for (let i = 0; i < 5; i += 1) {
    advance(60_000); // replies go out at WhatsApp's speed limit
    await drain();
  }
  assert.equal(lastRequest().status, 'denied');
  assert.match(last(OWNER).text, /You have asked 20 times in the last hour/);

  advance(2 * 3_600_000);
  tally.up = false;
  const before = sent.length;
  await send('2');
  await drain();
  assert.equal(sent.length, before, 'waits for Tally');
  tally.up = true;
  advance(5 * 60_000);
  await drain();
  await drain();
  assert.match(last(OWNER).text, /Balance Sheet/);
});

// ---------------------------------------------------------------- screen

test('the list of people: checks (number, duplicate, own number, a report ticked), edit, remove', () => {
  assert.throws(() => svc.saveUser('c1', { name: 'X', number: '123', role: 'sales', reports: ['stock'] }), /valid WhatsApp number/);
  assert.throws(() => svc.saveUser('c1', { name: 'X', number: '9000000001', role: 'sales', reports: ['stock'] }), /already in the list \(Naman\)/);
  assert.throws(() => svc.saveUser('c1', { name: 'X', number: '7079538203', role: 'sales', reports: ['stock'] }), /company's own WhatsApp number/);
  assert.throws(() => svc.saveUser('c1', { name: 'X', number: '9000000003', role: 'sales', reports: [] }), /at least one report/);
  assert.throws(() => svc.saveSettings('c1', { plMonths: 0 }), /1 to 120 months/);
  assert.throws(() => svc.saveSettings('c1', { billMonths: 121 }), /Sales bills – default period/);
  const config = svc.getConfig('c1');
  assert.deepEqual(config.users.map((u) => [u.name, u.number, u.role, u.reports.join(',')]), [
    ['Naman', OWNER, 'owner', 'pl,bs,stock,bill'],
    ['Ramesh', SALES, 'sales', 'stock,bill'],
  ]);
  assert.match(config.menuPreview, /^Hello \*Naman\* 👋/);
  const ramesh = config.users[1];
  svc.saveUser('c1', { ...ramesh, reports: ['stock'] });
  assert.deepEqual(store.userByNumber('c1', SALES).reports, ['stock']);
  svc.deleteUser('c1', ramesh.id);
  assert.equal(store.userByNumber('c1', SALES), null);
});

// ---------------------------------------------------------------- parts

test('menuChoice: numbers, periods, items, bill numbers and names', () => {
  assert.deepEqual(menuChoice('1'), { option: 1 });
  assert.deepEqual(menuChoice('1 3'), { option: 1, months: 3 });
  assert.deepEqual(menuChoice('1 last 6 months'), { option: 1, months: 6 });
  assert.deepEqual(menuChoice('1 of 1 saal only'), { option: 1, months: 12 });
  assert.deepEqual(menuChoice('2'), { option: 2 });
  assert.deepEqual(menuChoice('2 balance sheet'), { option: 2 });
  assert.deepEqual(menuChoice('3'), { option: 3 });
  assert.deepEqual(menuChoice('3 cement opc'), { option: 3, item: 'cement opc' });
  assert.deepEqual(menuChoice('3 cement ka stock'), { option: 3, item: 'cement' });
  assert.deepEqual(menuChoice('3 3 months'), { option: 3, months: 3 });
  assert.deepEqual(menuChoice('3 cement 6 mahine'), { option: 3, item: 'cement', months: 6 });
  assert.deepEqual(menuChoice('stock 1 saal'), { option: 3, months: 12, byName: true });
  assert.deepEqual(menuChoice('4 245'), { option: 4, billNo: '245' });
  assert.deepEqual(menuChoice('4 bill no. A/245'), { option: 4, billNo: 'a/245' });
  assert.deepEqual(menuChoice('4'), { option: 4 });
  assert.deepEqual(menuChoice('4 3 months'), { option: 4, months: 3 });
  assert.deepEqual(menuChoice('4 last 1 saal'), { option: 4, months: 12 });
  assert.deepEqual(menuChoice('bills'), { option: 4, byName: true });
  assert.deepEqual(menuChoice('sales bills 3 months'), { option: 4, months: 3, byName: true });
  assert.deepEqual(menuChoice('invoice no 12'), { option: 4, billNo: '12', byName: true });
  assert.deepEqual(menuChoice('P&L'), { option: 1, byName: true });
  assert.deepEqual(menuChoice('profit and loss 6 months'), { option: 1, months: 6, byName: true });
  assert.deepEqual(menuChoice('Balance Sheet'), { option: 2, byName: true });
  assert.deepEqual(menuChoice('stock'), { option: 3, byName: true });
  assert.deepEqual(menuChoice('stock steel rod'), { option: 3, item: 'steel rod', byName: true });
  assert.deepEqual(menuChoice('bill 245'), { option: 4, billNo: '245', byName: true });
  assert.equal(menuChoice('13'), null);
  assert.equal(menuChoice('hello'), null);
  assert.equal(menuChoice('bill galat hai'), null);
  assert.deepEqual(menuChoice('1 xyz'), { invalid: true, lead: 1 });
  assert.deepEqual(menuChoice('2 kal'), { invalid: true, lead: 2 });
});

test('parts: periods, item matching, bill picking, report lines, AI answers', () => {
  const now = Date.UTC(2026, 11, 10);
  assert.deepEqual(periodRange({ months: 12 }, now), { from: '20251211', to: '20261210' });
  assert.deepEqual(periodRange({ fy: true }, now), { from: '20260401', to: '20261210' });
  assert.deepEqual(periodRange({ months: 0 }, now), { from: '20261201', to: '20261210' });
  assert.deepEqual(matchItems(['Cement OPC', 'Cement PPC', 'White Cement'], 'cement'), ['Cement OPC', 'Cement PPC']);
  assert.deepEqual(matchItems(['Cement OPC', 'White Cement'], 'white cem'), ['White Cement']);
  assert.deepEqual(matchItems(['Cement OPC', 'Cement PPC'], 'cement opc'), ['Cement OPC']);
  const bills = [{ voucherNo: 'INV/245', date: '20261208', masterId: 1 }, { voucherNo: '1245', date: '20261209', masterId: 2 }, { voucherNo: '245', date: '20250101', masterId: 3 }];
  assert.equal(pickBill(bills, '245').masterId, 3, 'the exact number first');
  assert.equal(pickBill(bills.slice(0, 2), '245').masterId, 1, '"245" finds INV/245, not 1245');
  assert.equal(pickBill(bills, '999'), null);
  const pl = summarisePl(parseReportLines(PL));
  assert.equal(pl.net, 15000);
  const withNett = summarisePl([{ name: 'Sales Accounts', amount: 100 }, { name: 'Nett Loss', amount: 40 }]);
  assert.equal(withNett.net, -40, "Tally's own result line is used");
  assert.deepEqual(summariseBs(parseReportLines(BS)).totalAssets, 120000);
  assert.deepEqual(parseGodowns(GODOWNS['Cement OPC']), [{ godown: 'Main Location', qty: 100 }, { godown: 'Godown 2', qty: 20 }]);
  assert.throws(() => parseReportLines('<ENVELOPE></ENVELOPE>'), /without any figures/);
  assert.deepEqual(readAiAnswer(JSON.stringify({ report: 'pl', period: 'months', months: 3 }), now).request, { kind: 'pl', months: 3 });
  assert.deepEqual(readAiAnswer(JSON.stringify({ report: 'bill', billNo: 'A/12' }), now).request, { kind: 'bill', billNo: 'A/12' });
  assert.deepEqual(readAiAnswer(JSON.stringify({ report: 'bill', billNo: null, period: 'months', months: 2 }), now).request, { kind: 'bill', months: 2 });
  assert.equal(readAiAnswer(JSON.stringify({ report: 'bill', billNo: 'abc' }), now).request, null);
  assert.deepEqual(readAiAnswer(JSON.stringify({ report: 'bs', asOn: '2026-03-31' }), now).request, { kind: 'bs', asOn: '20260331' });
  assert.deepEqual(readAiAnswer(JSON.stringify({ report: null, other: 'GST report' }), now), { request: null, other: 'GST report', reason: '' });
  assert.throws(() => readAiAnswer('nope', now));
});

// ---------------------------------------------------------------- 5 Customer ledger

// The period text for the test clock (the clock moves on from test to test).
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dmy = (v) => `${Number(v.slice(6, 8))}-${MON[Number(v.slice(4, 6)) - 1]}-${v.slice(0, 4)}`;
const periodText = (months) => {
  const r = periodRange({ months }, clock);
  return `${dmy(r.from)} to ${dmy(r.to)}`;
};

test('5 Customer ledger: on the menu only when ticked; "5 sharma" -> the statement of the default 12 months, text + PDF', async () => {
  await send('hello');
  await drain();
  assert.doesNotMatch(last(OWNER).text, /Customer ledger/, 'not ticked: not on the menu');

  svc.saveUser('c1', { name: 'Naman', number: '9000000001', role: 'owner', reports: ['pl', 'bs', 'stock', 'bill', 'ledger'], showValue: true, id: store.userByNumber('c1', OWNER).id });
  await send('hello');
  await drain();
  const menu = last(OWNER).text;
  assert.match(menu, /\*5\* – Customer ledger _\(last 12 months\)_[\s\S]*• \*5 sharma\* – ledger of Sharma/);
  assert.match(menu, /_Reply \*1\*, \*2\*, \*3\*, \*4\* or \*5\*\._$/);

  await send('5 sharma');
  await drain();
  const r = last(OWNER);
  assert.ok(r.document, 'PDF sent');
  assert.equal(r.fileName, `Ledger Sharma Traders ${periodRange({}, clock).to}.pdf`);
  // opening on 11-Dec-2025 = Tally opening -100 + bill of 2024 (-500) = 600 Dr; then 1000 Dr, 800 Cr, 1800 Dr
  assert.equal(
    r.text,
    `📒 *Ledger – Sharma Traders*\n${periodText(12)}\n\nOpening balance: ₹600.00 Dr\nDebit: ₹2,800.00 · Credit: ₹800.00 (3 entries)\n*Closing balance: ₹2,600.00 Dr*\n\nThe full statement is in the PDF.`,
  );
  assert.deepEqual(lastRequest().detail, { kind: 'ledger', by: 'menu', party: 'sharma', months: 12, default: true });
  assert.match(pdfs.at(-1), /Sharma Traders/);

  svc.saveSettings('c1', { ledgerMonths: 3 });
  await send('ledger sharma traders');
  await drain();
  assert.ok(last(OWNER).text.startsWith(`📒 *Ledger – Sharma Traders*\n${periodText(3)}\n`));
  await send('5 sharma 1 month');
  await drain();
  assert.ok(last(OWNER).text.includes(`${periodText(1)}\n\nOpening balance: ₹800.00 Dr\nDebit: ₹1,800.00 · Credit: ₹0.00 (1 entries)`));
});

test('5 Customer ledger: no name -> asked for it; several parties match -> asked which; unknown -> said; not ticked -> denied', async () => {
  svc.saveUser('c1', { name: 'Naman', number: '9000000001', role: 'owner', reports: ['ledger'], showValue: true, id: store.userByNumber('c1', OWNER).id });
  await send('5');
  await drain();
  assert.match(last(OWNER).text, /^📒 \*Customer ledger\*\nPlease send \*5\* and the customer's name, for example \*5 Sharma\*\./);
  await send('5 verma');
  await drain();
  assert.equal(last(OWNER).text, '📒 2 parties match *verma*:\n• Verma & Sons\n• Verma Steel\n\nPlease send *5* with the full name, for example *5 Verma & Sons*.');
  assert.equal(last(OWNER).document, false);
  await send('5 kapoor');
  await drain();
  assert.match(last(OWNER).text, /^📒 No customer or party matches \*kapoor\* in Tally\./);

  await send('5 sharma', { from: SALES, name: 'Ramesh' });
  await drain();
  assert.match(last(SALES).text, /^Sorry, \*Customer ledger\* is not available for you\./);
});

test('5 Customer ledger: own words read by the AI ("sharma ka khata 2 mahine ka")', async () => {
  svc.saveUser('c1', { name: 'Naman', number: '9000000001', role: 'owner', reports: ['ledger'], showValue: true, id: store.userByNumber('c1', OWNER).id });
  ai.keySaved = true;
  ai.answers.push({ report: 'ledger', party: 'sharma', period: 'months', months: 2 });
  await send('sharma ka khata 2 mahine ka bhejo');
  await drain();
  assert.equal(ai.calls.length, 1);
  assert.ok(last(OWNER).text.startsWith(`📒 *Ledger – Sharma Traders*\n${periodText(2)}\n`));
  assert.deepEqual(lastRequest().detail, { kind: 'ledger', months: 2, party: 'sharma', by: 'ai' });
});

test('menu and AI reading of option 5; its default period is checked', () => {
  assert.deepEqual(menuChoice('5'), { option: 5 });
  assert.deepEqual(menuChoice('5 sharma traders'), { option: 5, party: 'sharma traders' });
  assert.deepEqual(menuChoice('5 sharma 3 months'), { option: 5, party: 'sharma', months: 3 });
  assert.deepEqual(menuChoice('ledger gupta'), { option: 5, party: 'gupta', byName: true });
  assert.deepEqual(menuChoice('customer ledger of gupta 1 saal'), { option: 5, party: 'of gupta', months: 12, byName: true });
  assert.deepEqual(menuChoice('5 with ABC Traders'), { option: 5, party: 'with abc traders' });
  assert.deepEqual(menuChoice('khata sharma'), { option: 5, party: 'sharma', byName: true });
  const now = Date.UTC(2026, 11, 10);
  assert.deepEqual(readAiAnswer(JSON.stringify({ report: 'ledger', party: 'Gupta', period: 'default' }), now).request, { kind: 'ledger', party: 'Gupta' });
  assert.deepEqual(readAiAnswer(JSON.stringify({ report: 'ledger', party: null, period: 'this_month' }), now).request, { kind: 'ledger', months: 0 });
  assert.equal(svc.getConfig('c1').settings.ledgerMonths, 12);
  assert.throws(() => svc.saveSettings('c1', { ledgerMonths: 0 }), /Customer ledger – default period/);
});

test('5 Customer ledger: the party name is found inside the message ("5 with ABC Traders", "5 for test")', async () => {
  const parties = ['ABC Traders', 'For Test', 'Sharma Traders', 'Sharma Electricals', 'Kapoor & Sons'];
  assert.deepEqual(findParty(parties, 'with abc traders'), ['ABC Traders']);
  assert.deepEqual(findParty(parties, 'of with customer name for test'), ['For Test'], 'a name that starts with a common word');
  assert.deepEqual(findParty(parties, 'for test'), ['For Test']);
  assert.deepEqual(findParty(parties, 'sharma ka ledger bhejo'), ['Sharma Traders', 'Sharma Electricals'], 'several: the person is asked');
  assert.deepEqual(findParty(parties, 'sharma traders ka'), ['Sharma Traders']);
  assert.deepEqual(findParty(parties, 'kapoor'), ['Kapoor & Sons']);
  assert.deepEqual(findParty(parties, 'with the customer'), [], 'only words around a name: nothing');
  assert.deepEqual(findParty(parties, 'gupta'), []);

  svc.saveUser('c1', { name: 'Naman', number: '9000000001', role: 'owner', reports: ['ledger'], showValue: true, id: store.userByNumber('c1', OWNER).id });
  await send('5 with Sharma Traders');
  await drain();
  assert.match(last(OWNER).text, /^📒 \*Ledger – Sharma Traders\*\n/);
  assert.ok(last(OWNER).document);
});

// ---------------------------------------------------------------- activity log

test('activity log: the message, the AI, the report and the answer are listed; full texts per row; clear', async () => {
  svc.clearActivity('c1');
  ai.keySaved = true;
  svc.saveSettings('c1', { useAi: true });
  ai.answers.push({ report: 'pl', period: 'fy' });
  await send('is saal ka profit kitna hua');
  await drain();
  assert.ok(last(OWNER).document, 'the report itself is sent as before');
  const rows = svc.activityLog('c1');
  const find = (source, title) => rows.find((r) => r.source === source && r.title.startsWith(title));
  assert.ok(find('whatsapp', 'Message received'), 'message received');
  const aiRow = find('ai', 'AI read the message');
  assert.ok(aiRow && aiRow.status === 'ok' && /Profit & Loss/.test(aiRow.detail));
  const req = rows.find((r) => r.source === 'request' && /report ready/.test(r.title));
  assert.equal(req.status, 'ok');
  assert.ok(find('whatsapp', 'Sent: answer Naman'), 'answer sent');
  const full = svc.activityEntry(aiRow.ref);
  assert.match(full.request, /is saal ka profit kitna hua/);
  assert.match(full.response, /"report":"pl"/);
  assert.deepEqual(svc.activityLog('c2'), [], 'another company: nothing');
  svc.clearActivity('c1');
  assert.equal(svc.activityLog('c1').filter((r) => r.source !== 'tally').length, 0);
  svc.saveSettings('c1', { useAi: false });
});

// ---------------------------------------------------------------- Tally's original report page

test("PDF: Tally's original report page (HTML) when Tally gives it; else the Tally-style layout", async () => {
  try {
    look.html = '<HTML><HEAD><TITLE>x</TITLE></HEAD><BODY><TABLE bgcolor="#2a67b1"><TR><TD>Profit &amp; Loss A/c</TD></TR></TABLE><TABLE><TR><TD>Sales Accounts</TD><TD>50,000.00</TD></TR><TR><TD>Nett Loss</TD></TR></TABLE></BODY></HTML>';
    await send('1');
    await drain();
    assert.ok(last(OWNER).document, 'sent');
    const html = pdfs.at(-1);
    assert.match(html, /Sales Accounts<\/TD><TD>50,000\.00/, "Tally's own page");
    assert.doesNotMatch(html, /#2a67b1/, "Tally's blue title bar removed");
    assert.match(html, /@page \{ size: A4/);
    const asked = tally.requests.find((b) => b.includes('$$SysName:HTML'));
    assert.match(asked, /<ID>Profit and Loss<\/ID>[\s\S]*<EXPLODEFLAG>Yes<\/EXPLODEFLAG>/);
    assert.ok(svc.activityLog('c1').some((r) => /Tally's original report/.test(r.title)));

    // not the report (or an error) -> the app's Tally-style layout, the report still goes
    look.html = '<HTML><BODY>Company not found</BODY></HTML>';
    await send('1');
    await drain();
    assert.match(pdfs.at(-1), /<div class="title">Profit &amp; Loss A\/c<\/div>/);
    assert.ok(svc.activityLog('c1').some((r) => /Tally's page not used/.test(r.title)));
  } finally {
    look.html = null;
  }
});

test("PDF: stock - Tally's page only for all items and only for people who may see the value", async () => {
  try {
    look.html = '<HTML><BODY><TABLE><TR><TD>Stock Summary</TD></TR><TR><TD>Cement OPC</TD><TD>120 Bags</TD><TD>36,000.00</TD></TR></TABLE></BODY></HTML>';
    await send('3', { from: SALES, name: 'Ramesh' }); // no value for a salesperson
    await drain();
    assert.ok(!tally.requests.some((b) => b.includes('$$SysName:HTML')), 'not asked: it shows values');
    await send('3'); // the owner, all items
    await drain();
    assert.match(pdfs.at(-1), /Stock Summary[\s\S]*36,000\.00/);
  } finally {
    look.html = null;
  }
});
