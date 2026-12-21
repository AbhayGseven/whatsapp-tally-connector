// AI Assistant through the REAL router, action queue and database.
// Fake Tally, fake WhatsApp, fake PDF maker and a scripted fake AI (no AI company is called).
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
import { AssistantService, chatHistory, dateGuide, systemParts, systemPrompt } from '../../electron/services/assistant/index.js';
import * as store from '../../electron/services/assistant/store.js';
import { AiError } from '../../electron/services/assistant/providers.js';
import { cleanInput, findNames, toolsFor, ymdOf } from '../../electron/services/assistant/tools.js';

const OWNER = '919000000001';
const STAFF = '919000000002';
const STRANGER = '919000000009';
const SHARMA = '919811111111';

// ---------------------------------------------------------------- fake Tally
const tally = { up: true, requests: [], vouchers: [], alters: [], masters: [] };
const ok = (inner) => `<ENVELOPE><DATA><COLLECTION>${inner}</COLLECTION></DATA></ENVELOPE>`;
const PARTIES = ok(`
  <LEDGER NAME="Sharma Traders"><PARENT>Sundry Debtors</PARENT><LEDGERMOBILE>98111 11111</LEDGERMOBILE></LEDGER>
  <LEDGER NAME="Sharma Electricals"><PARENT>Sundry Debtors</PARENT></LEDGER>
  <LEDGER NAME="Gupta Store"><PARENT>Sundry Debtors</PARENT></LEDGER>`);
const PARTY_VOUCHERS = ok(`
  <VOUCHER VCHTYPE="Sales"><DATE>20260601</DATE><MASTERID>11</MASTERID><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME><VOUCHERNUMBER>201</VOUCHERNUMBER><PARTYLEDGERNAME>Sharma Traders</PARTYLEDGERNAME><AMOUNT>-40000.00</AMOUNT>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>Sharma Traders</LEDGERNAME><AMOUNT>-40000.00</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER>
  <VOUCHER VCHTYPE="Receipt"><DATE>20260701</DATE><MASTERID>12</MASTERID><VOUCHERTYPENAME>Receipt</VOUCHERTYPENAME><VOUCHERNUMBER>12</VOUCHERNUMBER><PARTYLEDGERNAME>Sharma Traders</PARTYLEDGERNAME><AMOUNT>30000.00</AMOUNT>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>Sharma Traders</LEDGERNAME><AMOUNT>30000.00</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER>`);
const LEDGER = ok('<LEDGER NAME="Sharma Traders"><PARENT>Sundry Debtors</PARENT><OPENINGBALANCE>-5000.00</OPENINGBALANCE><CLOSINGBALANCE>-15000.00</CLOSINGBALANCE></LEDGER>');
const DEBTORS = ok(`
  <LEDGER NAME="Sharma Traders"><PARENT>Sundry Debtors</PARENT><CLOSINGBALANCE>-15000.00</CLOSINGBALANCE><ISBILLWISEON>Yes</ISBILLWISEON></LEDGER>
  <LEDGER NAME="Gupta Store"><PARENT>Sundry Debtors</PARENT><CLOSINGBALANCE>-2500.00</CLOSINGBALANCE></LEDGER>
  <LEDGER NAME="Advance Party"><PARENT>Sundry Debtors</PARENT><CLOSINGBALANCE>1000.00</CLOSINGBALANCE></LEDGER>`);
const ITEMS = ok(`
  <STOCKITEM NAME="Cement OPC"><PARENT>Cement</PARENT><BASEUNITS>Bags</BASEUNITS><STANDARDPRICELIST.LIST><DATE>20260401</DATE><RATE>360.00/Bags</RATE></STANDARDPRICELIST.LIST></STOCKITEM>
  <STOCKITEM NAME="Steel Rod"><PARENT>Steel</PARENT><BASEUNITS>Kgs</BASEUNITS></STOCKITEM>`);
const LEDGERS = ok(`
  <LEDGER NAME="Sharma Traders"><PARENT>Sundry Debtors</PARENT><WATCISDEBTOR>Yes</WATCISDEBTOR></LEDGER>
  <LEDGER NAME="Gupta Store"><PARENT>Sundry Debtors</PARENT><WATCISDEBTOR>Yes</WATCISDEBTOR></LEDGER>
  <LEDGER NAME="Sales Account"><PARENT>Sales Accounts</PARENT><WATCISSALES>Yes</WATCISSALES></LEDGER>
  <LEDGER NAME="Cash"><PARENT>Cash-in-Hand</PARENT></LEDGER>`);
const SHARMA_BILLS = ok(`
  <BILL NAME="201"><PARENT>Sharma Traders</PARENT><BILLDATE>20260601</BILLDATE><BILLCREDITPERIOD>30 Days</BILLCREDITPERIOD><CLOSINGBALANCE>-10000.00</CLOSINGBALANCE></BILL>
  <BILL NAME="205"><PARENT>Sharma Traders</PARENT><BILLDATE>20261201</BILLDATE><BILLCREDITPERIOD>30 Days</BILLCREDITPERIOD><CLOSINGBALANCE>-5000.00</CLOSINGBALANCE></BILL>`);
const GUPTA_ENTRIES = ok(`
  <VOUCHER VCHTYPE="Sales"><DATE>20261020</DATE><MASTERID>31</MASTERID><VOUCHERTYPENAME>Sales</VOUCHERTYPENAME><VOUCHERNUMBER>250</VOUCHERNUMBER>
    <ALLLEDGERENTRIES.LIST><LEDGERNAME>Gupta Store</LEDGERNAME><AMOUNT>-2500.00</AMOUNT></ALLLEDGERENTRIES.LIST></VOUCHER>`);
const CREDITORS = ok('<LEDGER NAME="Steel Supplier"><PARENT>Sundry Creditors</PARENT><CLOSINGBALANCE>8000.00</CLOSINGBALANCE></LEDGER>');
const MAI = {
  WATCMaiLedgerDetail: ok('<LEDGER NAME="Gupta Store"><PARENT>Sundry Debtors</PARENT><LEDGERMOBILE>9811111111</LEDGERMOBILE><EMAIL>old@gupta.in</EMAIL></LEDGER>'),
  WATCMaiGroups: ok(`
    <GROUP NAME="Sundry Debtors"><PARENT>&#4; Primary</PARENT><WATCISDEBTOR>Yes</WATCISDEBTOR></GROUP>
    <GROUP NAME="Sundry Creditors"><PARENT>&#4; Primary</PARENT><WATCISCREDITOR>Yes</WATCISCREDITOR></GROUP>
    <GROUP NAME="Indirect Expenses"><PARENT>&#4; Primary</PARENT></GROUP>
    <GROUP NAME="Duties &amp; Taxes"><PARENT>Current Liabilities</PARENT></GROUP>`),
  WATCMaiItems: ok('<STOCKITEM NAME="Cement OPC"><PARENT>Cement</PARENT><BASEUNITS>Bags</BASEUNITS></STOCKITEM>'),
  WATCMaiStockGroups: ok('<STOCKGROUP NAME="Cement"><PARENT>&#4; Primary</PARENT></STOCKGROUP>'),
  WATCMaiUnits: ok('<UNIT NAME="Bags"></UNIT><UNIT NAME="Kgs"></UNIT><UNIT NAME="Nos"></UNIT>'),
  WATCMaiCompany: ok('<COMPANY NAME="Test Co"><BOOKSFROM>20260401</BOOKSFROM><STATENAME>Uttar Pradesh</STATENAME><ISGSTON>Yes</ISGSTON><ISBILLWISEON>Yes</ISBILLWISEON></COMPANY>'),
};
const TYPES = [
  { name: 'Sales', parent: 'Sales' },
  { name: 'Receipt', parent: 'Receipt' },
  { name: 'Stock Journal', parent: 'Stock Journal' },
];
const voucherXml = (v) =>
  `<VOUCHER VCHTYPE="${v.type}"><GUID>${v.guid}</GUID><MASTERID>${v.masterId}</MASTERID><ALTERID>${v.alterId}</ALTERID><DATE>${v.date}</DATE><VOUCHERTYPENAME>${v.type}</VOUCHERTYPENAME><VOUCHERNUMBER>${v.no}</VOUCHERNUMBER><PARTYLEDGERNAME>${v.party}</PARTYLEDGERNAME><REFERENCE>${v.code}</REFERENCE><ISOPTIONAL>${v.optional ? 'Yes' : 'No'}</ISOPTIONAL><AMOUNT>-${v.amount.toFixed(2)}</AMOUNT>${v.items
    .map((i) => `<ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>${i}</STOCKITEMNAME><AMOUNT>1</AMOUNT></ALLINVENTORYENTRIES.LIST>`)
    .join('')}</VOUCHER>`;
const amountIn = (body) => [...body.matchAll(/<ALLINVENTORYENTRIES\.LIST>[\s\S]*?<AMOUNT>(-?[\d.]+)<\/AMOUNT>/g)].reduce((s, m) => s + Math.abs(Number(m[1])), 0);
const itemsIn = (body) => [...body.matchAll(/<STOCKITEMNAME>([^<]*)<\/STOCKITEMNAME>/g)].map((m) => m[1]);

// Tally's own Balance Sheet / Stock Summary as TallyPrime sends them (liabilities negative).
const bsLine = (name, sub, main) => `<BSNAME><DSPACCNAME><DSPDISPNAME>${name}</DSPDISPNAME></DSPACCNAME></BSNAME><BSAMT><BSSUBAMT>${sub}</BSSUBAMT><BSMAINAMT>${main}</BSMAINAMT></BSAMT>`;
const TALLY_BS = `<ENVELOPE>${bsLine('Capital Account', '', '-352000.00')}${bsLine('Owner', '-352000.00', '')}${bsLine('Loans (Liability)', '', '')}${bsLine('Profit &amp; Loss A/c', '', '-227800.00')}${bsLine('Current Assets', '', '579800.00')}${bsLine('Sundry Debtors', '-160200.00', '')}${bsLine('Cash-in-Hand', '740000.00', '')}</ENVELOPE>`;
const TALLY_STOCK = `<ENVELOPE><DSPACCNAME><DSPDISPNAME>Powder</DSPDISPNAME></DSPACCNAME><DSPSTKINFO><DSPSTKOP><DSPOPQTY></DSPOPQTY><DSPOPRATE></DSPOPRATE><DSPOPAMTA></DSPOPAMTA></DSPSTKOP><DSPSTKIN><DSPINQTY></DSPINQTY><DSPINRATE></DSPINRATE><DSPDRAMTA></DSPDRAMTA></DSPSTKIN><DSPSTKOUT><DSPOUTQTY>82 Pcs</DSPOUTQTY><DSPOUTRATE>100.00</DSPOUTRATE><DSPNETTCRAMTA>8200.00</DSPNETTCRAMTA></DSPSTKOUT><DSPSTKCL><DSPCLQTY>-82 Pcs</DSPCLQTY><DSPCLRATE></DSPCLRATE><DSPCLAMTA></DSPCLAMTA></DSPSTKCL></DSPSTKINFO></ENVELOPE>`;

const tallyClient = {
  postXml: async (_config, body) => {
    if (!tally.up) throw new Error('connect ECONNREFUSED 127.0.0.1:9000');
    tally.requests.push(body);
    if (body.includes('<ID>Balance Sheet</ID>')) return TALLY_BS;
    if (body.includes('<ID>Stock Summary</ID>')) return TALLY_STOCK;
    if (body.includes('WATCCrParties')) return PARTIES;
    if (body.includes('WATCCrVouchers')) return PARTY_VOUCHERS;
    if (body.includes('WATCCrLedger')) return LEDGER;
    if (body.includes('WATCDebtors')) return DEBTORS;
    if (body.includes('WATCCreditors')) return CREDITORS;
    if (body.includes('WATCLedgerBills')) return body.includes('Sharma Traders') ? SHARMA_BILLS : ok('');
    if (body.includes('WATCLedgerEntries')) return body.includes('Gupta Store') ? GUPTA_ENTRIES : ok('');
    if (body.includes('WATCCompanyBooks')) return ok('<COMPANY NAME="Test Co"><BOOKSFROM>20260401</BOOKSFROM></COMPANY>');
    if (body.includes('WATCMaiLedgers')) return ok(['<LEDGER NAME="Gupta Store"><PARENT>Sundry Debtors</PARENT></LEDGER>', ...tally.masters.map((m) => `<LEDGER NAME="${m}"><PARENT>Sundry Debtors</PARENT></LEDGER>`)].join(''));
    for (const [id, xml] of Object.entries(MAI)) if (body.includes(`'${id}'`) || body.includes(`"${id}"`)) return xml;
    if (body.includes('WATCMai')) return ok('');
    if (body.includes('<ID>All Masters</ID>')) {
      if (body.includes('ACTION="Alter"')) return '<RESPONSE><CREATED>0</CREATED><ALTERED>1</ALTERED><ERRORS>0</ERRORS></RESPONSE>';
      tally.masters.push(body.match(/<LEDGER NAME="([^"]+)" ACTION="Create">/)?.[1] ?? 'other');
      return '<RESPONSE><CREATED>1</CREATED><ERRORS>0</ERRORS></RESPONSE>';
    }
    if (body.includes('WATCRaBill')) return ok('');
    if (body.includes('WATCVoucherTypes')) return ok(TYPES.map((t) => `<VOUCHERTYPE NAME="${t.name}"><PARENT>${t.parent}</PARENT></VOUCHERTYPE>`).join(''));
    if (body.includes('WATCVaiItems')) return ITEMS;
    if (body.includes('WATCVaiLedgers')) return LEDGERS;
    if (body.includes('WATCVaiByRef')) {
      const code = body.match(/\$Reference = "([^"]+)"/)[1];
      const v = tally.vouchers.find((x) => x.code === code);
      return ok(v ? voucherXml(v) : '');
    }
    if (body.includes('WATCVaFull')) {
      const guid = body.match(/\$GUID = "([^"]+)"/)[1];
      const v = tally.vouchers.find((x) => x.guid === guid);
      return ok(v ? voucherXml(v) : '');
    }
    if (body.includes('<TALLYREQUEST>Import</TALLYREQUEST>')) {
      if (body.includes('ACTION="Alter"')) {
        tally.alters.push(body);
        const id = Number(body.match(/TAGVALUE="(\d+)"/)[1]);
        const v = tally.vouchers.find((x) => x.masterId === id);
        Object.assign(v, { amount: amountIn(body), items: itemsIn(body), alterId: v.alterId + 1 });
        return '<RESPONSE><CREATED>0</CREATED><ALTERED>1</ALTERED><ERRORS>0</ERRORS></RESPONSE>';
      }
      const n = tally.vouchers.length + 1;
      tally.vouchers.push({
        code: body.match(/<REFERENCE>([^<]*)<\/REFERENCE>/)[1],
        guid: `guid-${n}`,
        masterId: 500 + n,
        alterId: 1,
        no: String(300 + n),
        type: body.match(/VCHTYPE="([^"]+)"/)[1],
        date: body.match(/<DATE>(\d{8})<\/DATE>/)[1],
        party: body.match(/<PARTYLEDGERNAME>([^<]*)<\/PARTYLEDGERNAME>/)?.[1] ?? '',
        optional: /<ISOPTIONAL>Yes<\/ISOPTIONAL>/.test(body),
        amount: amountIn(body),
        items: itemsIn(body),
      });
      return `<RESPONSE><CREATED>1</CREATED><ERRORS>0</ERRORS><LASTVCHID>${500 + n}</LASTVCHID></RESPONSE>`;
    }
    if (body.includes('WATCRaStock')) {
      return ok(
        '<STOCKITEM NAME="Powder"><PARENT>Primary</PARENT><BASEUNITS>Pcs</BASEUNITS><CLOSINGBALANCE>-82 Pcs</CLOSINGBALANCE></STOCKITEM>' +
          '<STOCKITEM NAME="tally gold"><PARENT>Primary</PARENT><BASEUNITS>Pcs</BASEUNITS></STOCKITEM>' +
          '<STOCKITEM NAME="battery"><PARENT>Service</PARENT><BASEUNITS>Pcs</BASEUNITS></STOCKITEM>',
      );
    }
    throw new Error(`unexpected request: ${body.slice(0, 200)}`);
  },
  listVoucherTypes: async () => TYPES,
};
const pdfs = [];
// Tally's print of a voucher (fake): written as a small file; fail: true -> Tally cannot print it.
const prints = { calls: [], fail: false };
const tallyPdf = {
  export: async (config, company, voucher, dest) => {
    prints.calls.push({ company, voucher, dest });
    if (prints.fail) throw new Error('Tally could not print');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, '%PDF-fake');
    return dest;
  },
};
const renderPdf = async (html, file) => {
  pdfs.push(html);
  fs.writeFileSync(file, 'PDF');
  return file;
};

// ---------------------------------------------------------------- scripted fake AI
// ai.script: what the AI answers, one entry per call: { calls: [{ name, input }] } or { text }.
const ai = { script: [], seen: [] };
function chatFactory(provider, { apiKey, model }) {
  const seen = { provider, apiKey, model, system: '', history: [], tools: [], results: [] };
  ai.seen.push(seen);
  let n = 0;
  return {
    start(system, history) {
      seen.system = typeof system === 'string' ? system : `${system.stable}\n\n${system.live}`;
      seen.parts = system;
      seen.history = history;
    },
    async next(tools) {
      seen.tools = tools.map((t) => t.name);
      const step = ai.script.shift() ?? { text: 'ok' };
      if (step instanceof Error) throw step;
      return { text: step.text ?? '', calls: (step.calls ?? []).map((c) => ({ id: `call${++n}`, ...c })), usage: { input: 100, output: 20 }, stop: step.calls ? 'tool_use' : 'end_turn' };
    },
    addToolResults(results) {
      seen.results.push(...results);
    },
  };
}

// ---------------------------------------------------------------- fake WhatsApp
let seq = 0;
const sent = [];
const presence = [];
const socket = {
  sendPresenceUpdate: async (state, jid) => presence.push({ state, jid }),
  sendMessage: async (jid, content) => {
    sent.push({ jid, text: content.text ?? content.caption ?? '', document: Boolean(content.document), fileName: content.fileName ?? null });
    return { key: { id: `OUT${++seq}` } };
  },
};
const whatsapp = new EventEmitter();
whatsapp.getSocket = (id) => (id === 'acc1' ? socket : null);

// A photo sent on WhatsApp (fake download): fail -> it cannot be downloaded.
const photo = { bytes: Buffer.from('JPEG-BILL-PHOTO'), fail: false };
const router = new MessageRouter({
  downloadMedia: async () => {
    if (photo.fail) throw new Error('download failed');
    return photo.bytes;
  },
});
const passedOn = [];
const queue = new ActionQueue();
const svc = new AssistantService();
let clock = Date.UTC(2026, 11, 14, 6, 0, 0);
const advance = (ms) => (clock += ms);

async function send(text, { from = OWNER, quoted = null } = {}) {
  const message = quoted ? { extendedTextMessage: { text, contextInfo: { stanzaId: quoted } } } : { conversation: text };
  await router.dispatch({ accountId: 'acc1', socket, upsert: { type: 'notify', messages: [{ key: { remoteJid: `${from}@s.whatsapp.net`, fromMe: false, id: `IN${++seq}` }, message, pushName: 'X', messageTimestamp: Math.floor(clock / 1000) }] } });
}
async function sendPhoto(caption = '', { from = OWNER } = {}) {
  const message = { imageMessage: { mimetype: 'image/jpeg', fileLength: photo.bytes.length, ...(caption ? { caption } : {}) } };
  await router.dispatch({ accountId: 'acc1', socket, upsert: { type: 'notify', messages: [{ key: { remoteJid: `${from}@s.whatsapp.net`, fromMe: false, id: `IN${++seq}` }, message, pushName: 'X', messageTimestamp: Math.floor(clock / 1000) }] } });
}
async function drain() {
  advance(1_000);
  for (let i = 0; i < 8; i += 1) await queue.tick();
}
const to = (n) => sent.filter((s) => s.jid === `${n}@s.whatsapp.net`);
const last = (n) => to(n).at(-1);
const imports = () => tally.requests.filter((b) => b.includes('<TALLYREQUEST>Import</TALLYREQUEST>'));

before(async () => {
  openTempDb();
  addCompany('c1', 'Test Co');
  insertAccount({ id: 'acc1', label: 'Office', companyId: 'c1' });
  updateAccount('acc1', { phoneNumber: '917079538203' });
  queue.init({ whatsappReady: (id) => (id === 'acc1' ? null : 'Waiting for WhatsApp: not connected.'), tallyReady: () => null, now: () => clock, start: false });
  svc.init({
    tallyClient,
    getTallyConfig: () => ({ host: 'localhost', port: 9000 }),
    whatsapp,
    router,
    queue,
    renderPdf,
    tallyPdf,
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'wtc-as-')),
    encrypt: async (t) => `enc:${t}`,
    decrypt: async (c) => c.replace(/^enc:/, ''),
    now: () => clock,
    chatFactory,
    testKey: async () => true,
    batchMs: 0,
  });
  // The other features come after it on the router: what they get is recorded.
  router.register('after', (msg) => (passedOn.push(msg.text), true));
});

beforeEach(async () => {
  getDb().exec(
    "DELETE FROM as_settings; DELETE FROM as_people; DELETE FROM as_messages; DELETE FROM as_pending; DELETE FROM as_log; DELETE FROM as_usage; DELETE FROM as_vouchers; DELETE FROM as_masters; DELETE FROM action_queue; DELETE FROM sqlite_sequence WHERE name IN ('as_pending', 'as_vouchers')",
  );
  Object.assign(tally, { up: true, requests: [], vouchers: [], alters: [], masters: [] });
  Object.assign(ai, { script: [], seen: [] });
  sent.length = 0;
  passedOn.length = 0;
  pdfs.length = 0;
  Object.assign(prints, { calls: [], fail: false });
  photo.fail = false;
  await svc.setApiKey('c1', 'claude', 'sk-ant-test-key-0123456789abcdef');
  await svc.saveSettings('c1', { enabled: true });
  svc.savePerson('c1', { name: 'Naman', number: '9000000001', role: 'owner', tools: [...store.ROLE_DEFAULTS.owner] });
  svc.savePerson('c1', { name: 'Ravi', number: '+91 90000 00002', role: 'staff', tools: [...store.ROLE_DEFAULTS.staff] });
  advance(3_600_000);
});

// ---------------------------------------------------------------- routing: the other features are not affected

test('OFF, or a number not in the list: every message goes on to the other features untouched', async () => {
  await send('hello', { from: STRANGER });
  await drain();
  assert.deepEqual(passedOn, ['hello']);
  assert.equal(ai.seen.length, 0);

  await svc.saveSettings('c1', { enabled: false });
  await send('Sharma ka ledger bhejo');
  await drain();
  assert.deepEqual(passedOn, ['hello', 'Sharma ka ledger bhejo'], 'OFF: passed on');
  assert.equal(ai.seen.length, 0);
  assert.equal(sent.length, 0);
  assert.equal(store.listMessages('c1', OWNER).total, 0, 'nothing saved by the assistant');
});

test('Voucher Approval replies (APR code, bare YES / NO) always stay with Voucher Approval', async () => {
  await send('yes APR-000061');
  await send('YES');
  await send('no');
  await drain();
  assert.deepEqual(passedOn, ['yes APR-000061', 'YES', 'no']);
  assert.equal(ai.seen.length, 0);
});

test('a sentence starting with yes, or a yes to the assistant\'s question, goes to the assistant', async () => {
  ai.script = [{ text: 'Is it an Optional voucher in Tally?' }, { text: 'Thanks, I will send it.' }, { text: 'Done.' }];
  await send('yes this is option voucher u can share these voucher also');
  await drain();
  assert.deepEqual(passedOn, [], 'a long sentence is not an approval answer');
  await send('yes');
  await drain();
  assert.deepEqual(passedOn, [], 'the assistant asked a question: its yes');
  await send('yes');
  await drain();
  assert.deepEqual(passedOn, ['yes'], 'no question waiting: a bare yes goes to Voucher Approval');
});

test('a listed person: the AI answers in the same chat; the chat is remembered', async () => {
  ai.script = [{ text: 'Namaste Naman! Kya madad karun?' }];
  await send('hello');
  await drain();
  assert.deepEqual(passedOn, []);
  assert.equal(last(OWNER).text, 'Namaste Naman! Kya madad karun?');
  const seen = ai.seen[0];
  assert.equal(seen.provider, 'claude');
  assert.equal(seen.apiKey, 'sk-ant-test-key-0123456789abcdef', "the assistant's own key");
  assert.equal(seen.model, 'claude-opus-5-5');
  assert.match(seen.system, /"Test Co"/);
  assert.match(seen.system, /Now chatting with: Naman\./);
  assert.match(seen.system, /last 12 months/);
  assert.deepEqual(seen.history, [{ role: 'user', text: 'hello' }]);

  ai.script = [{ text: 'Theek hai.' }];
  await send('thanks');
  await drain();
  assert.deepEqual(ai.seen[1].history, [
    { role: 'user', text: 'hello' },
    { role: 'assistant', text: 'Namaste Naman! Kya madad karun?' },
    { role: 'user', text: 'thanks' },
  ]);
  assert.equal(store.usageOn('c1', '2026-12-14').messages, 2);
});

test('ChatGPT can be chosen instead of Claude, with its own key and model', async () => {
  await svc.setApiKey('c1', 'openai', 'sk-proj-test-key-0123456789abcdef');
  await svc.saveSettings('c1', { provider: 'openai', openaiModel: 'gpt-6-mini' });
  ai.script = [{ text: 'hi' }];
  await send('hello');
  await drain();
  assert.equal(ai.seen[0].provider, 'openai');
  assert.equal(ai.seen[0].apiKey, 'sk-proj-test-key-0123456789abcdef');
  assert.equal(ai.seen[0].model, 'gpt-6-mini');
});

test('no API key: a short "not available" answer, the error is in the log', async () => {
  await svc.clearApiKey('c1', 'claude');
  assert.equal(store.getSettings('c1').enabled, false, 'removing the key in use turns it off');
  await assert.rejects(svc.saveSettings('c1', { enabled: true }), /Save the Claude API key first/);
  store.saveSettings('c1', { enabled: true });
  await send('hello');
  await drain();
  assert.match(last(OWNER).text, /not available right now/);
  assert.equal(ai.seen.length, 0);
  assert.equal(store.listLog('c1').rows[0].kind, 'error');
});

// ---------------------------------------------------------------- read tools

test('ledger: the AI calls get_ledger (default 12 months), the statement PDF goes with the answer', async () => {
  ai.script = [{ calls: [{ name: 'get_ledger', input: { party: 'sharma traders' } }] }, { text: '📒 Sharma Traders: closing ₹15,000 Dr. PDF attached.' }];
  await send('Sharma Traders ka ledger bhejo');
  await drain();
  const r = last(OWNER);
  assert.ok(r.document, 'PDF sent');
  assert.equal(r.fileName, 'Ledger Sharma Traders 20261214.pdf');
  assert.equal(r.text, '📒 Sharma Traders: closing ₹15,000 Dr. PDF attached.');
  const result = JSON.parse(ai.seen[0].results[0].content);
  assert.equal(result.party, 'Sharma Traders');
  assert.equal(result.period, '15-Dec-2025 to 14-Dec-2026', 'last 12 months');
  assert.equal(result.opening, '₹5,000.00 Dr');
  assert.equal(result.closing, '₹15,000.00 Dr');
  assert.equal(result.entries, 2);
  assert.match(pdfs[0], /Sharma Traders/);
  assert.match(pdfs[0], /Ledger: Sharma Traders[\s\S]*Ledger Account[\s\S]*Opening Balance[\s\S]*Current Total :[\s\S]*Closing Balance :/, 'laid out like Tally\'s Ledger Vouchers');
  assert.equal(imports().length, 0, 'nothing written to Tally');
});

test('balance sheet: Tally\'s own sides (liabilities / assets with their ledgers) to the AI, the PDF laid out like Tally', async () => {
  ai.script = [{ calls: [{ name: 'get_report', input: { report: 'bs' } }] }, { text: 'Balance Sheet attached.' }];
  await send('balance sheet bhejo');
  await drain();
  const r = JSON.parse(ai.seen[0].results[0].content);
  assert.deepEqual(r.liabilities, ['Capital Account: ₹3,52,000.00 [Owner ₹3,52,000.00]', 'Loans (Liability): nil', 'Profit & Loss A/c: ₹2,27,800.00']);
  assert.deepEqual(r.assets, ['Current Assets: ₹5,79,800.00 [Sundry Debtors ₹1,60,200.00 (negative); Cash-in-Hand ₹7,40,000.00]']);
  assert.equal(r.totalLiabilities, '₹5,79,800.00');
  assert.equal(r.totalAssets, '₹5,79,800.00');
  assert.ok(last(OWNER).document);
  assert.match(pdfs.at(-1), /<th class="l">Liabilities<\/th>[\s\S]*<td class="l gm">Capital Account<\/td>[\s\S]*<td class="l side gm">Current Assets<\/td>/);
  assert.ok(tally.requests.some((b) => b.includes('<ID>Balance Sheet</ID>') && b.includes('<EXPLODEFLAG>Yes</EXPLODEFLAG>')));
  assert.equal(imports().length, 0, 'nothing written to Tally');
});

test('a name that matches several parties: the AI is told to ask which one', async () => {
  ai.script = [{ calls: [{ name: 'get_ledger', input: { party: 'sharma' } }] }, { text: 'Kaun sa? 1. Sharma Electricals 2. Sharma Traders' }];
  await send('sharma ka ledger');
  await drain();
  const r = ai.seen[0].results[0];
  assert.equal(r.isError, true);
  assert.match(r.content, /Several parties match "sharma": Sharma Electricals \| Sharma Traders/);
  assert.equal(last(OWNER).document, false);
});

test('outstanding: only customers who owe, biggest first, with the total', async () => {
  ai.script = [{ calls: [{ name: 'get_outstanding', input: {} }] }, { text: 'done' }];
  await send('kiska kitna baaki hai');
  await drain();
  const result = JSON.parse(ai.seen[0].results[0].content);
  assert.deepEqual(result.list, ['Sharma Traders: ₹15,000.00', 'Gupta Store: ₹2,500.00']);
  assert.equal(result.total, '₹17,500.00');
});

test('each person gets only the ticked tools; staff cannot create, send or edit', async () => {
  ai.script = [{ calls: [{ name: 'create_voucher', input: { voucher_type: 'Sales', party: 'Gupta Store', items: [{ name: 'Cement OPC', qty: 1 }] } }] }, { text: 'Not allowed.' }];
  await send('bill banao', { from: STAFF });
  await drain();
  assert.deepEqual(ai.seen[0].tools, ['find_party', 'get_ledger', 'get_outstanding', 'get_report', 'get_sales_bills', 'get_bill', 'get_approvals']);
  assert.match(ai.seen[0].results[0].content, /not available for this person/);
  assert.equal(store.getPending('c1', STAFF), null);
  assert.equal(imports().length, 0);
});

// ---------------------------------------------------------------- create a voucher (after OK)

test('create voucher: a summary first, nothing in Tally; OK -> created (Optional) and remembered', async () => {
  ai.script = [{ calls: [{ name: 'create_voucher', input: { voucher_type: 'sales', party: 'gupta store', items: [{ name: 'cement opc', qty: 10, rate: 350 }] } }] }];
  await send('Gupta ka 10 bag cement 350 ka bill banao');
  await drain();
  const summary = last(OWNER).text;
  assert.equal(
    summary,
    '🧾 *Sales* (Optional) – 14-Dec-2026\nParty: Gupta Store\nLedger: Sales Account\n• Cement OPC – 10 Bags × ₹350.00 = ₹3,500.00\nTotal: ₹3,500.00\n\nReply *OK* to create it in Tally, or *CANCEL*.',
  );
  assert.equal(imports().length, 0, 'not created before OK');
  assert.equal(ai.seen.length, 1, 'the AI is not asked again after a write tool');

  await send('ok');
  await drain();
  assert.equal(ai.seen.length, 1, 'OK is handled by the app, not the AI');
  assert.equal(imports().length, 1);
  const xml = imports()[0];
  assert.match(xml, /VCHTYPE="Sales" ACTION="Create"/);
  assert.match(xml, /<REFERENCE>AIA-000001<\/REFERENCE>/);
  assert.match(xml, /<ISOPTIONAL>Yes<\/ISOPTIONAL>/);
  assert.match(xml, /<NARRATION>AI Assistant: Naman \(AIA-000001\)<\/NARRATION>/);
  assert.equal(last(OWNER).text, '✅ Sales No. 301 created in Tally (Optional) – 14-Dec-2026, total ₹3,500.00.');
  // Tally's print of the new voucher goes with the answer (as in Voucher with AI)
  assert.equal(prints.calls.length, 1);
  assert.ok(prints.calls[0].voucher.masterId);
  assert.ok(last(OWNER).document, 'PDF sent');
  assert.equal(last(OWNER).fileName, 'AIA-000001 Sales 301.pdf');
  const mine = store.listVouchers('c1');
  assert.equal(mine.length, 1);
  assert.equal(mine[0].voucherNo, '301');
  assert.equal(store.getPending('c1', OWNER), null);
});

test('get_bill finds a voucher this assistant made (Optional, not in the bill list) and sends its Tally print', async () => {
  ai.script = [{ calls: [{ name: 'create_voucher', input: { voucher_type: 'sales', party: 'gupta store', items: [{ name: 'cement opc', qty: 10, rate: 350 }] } }] }];
  await send('Gupta ka 10 bag cement 350 ka bill banao');
  await drain();
  await send('ok');
  await drain();
  prints.calls.length = 0;
  ai.script = [{ calls: [{ name: 'get_bill', input: { number: '301' } }] }, { text: 'Bill 301 attached.' }];
  await send('bill 301 do');
  await drain();
  assert.equal(prints.calls.length, 1, 'printed from Tally by its ID');
  assert.ok(prints.calls[0].voucher.masterId);
  assert.ok(last(OWNER).document, 'PDF sent');
  assert.equal(last(OWNER).fileName, 'Bill 301.pdf');
});

test('the standard rate is used when no rate is given; an unknown item is sent back to the AI to ask', async () => {
  ai.script = [{ calls: [{ name: 'create_voucher', input: { voucher_type: 'Sales', party: 'Gupta Store', items: [{ name: 'Cement OPC', qty: 2 }] } }] }];
  await send('2 bag cement Gupta ko');
  await drain();
  assert.match(last(OWNER).text, /Cement OPC – 2 Bags × ₹360\.00 = ₹720\.00/);

  ai.script = [{ calls: [{ name: 'create_voucher', input: { voucher_type: 'Sales', party: 'Gupta Store', items: [{ name: 'Steel Rod', qty: 2 }] } }] }, { text: 'Steel Rod ka rate kya hai?' }];
  await send('2 kg steel rod Gupta ko');
  await drain();
  assert.match(ai.seen[1].results[0].content, /rate of Steel Rod is missing/);
  assert.equal(last(OWNER).text, 'Steel Rod ka rate kya hai?');
  assert.equal(store.getPending('c1', OWNER), null, 'the earlier summary was dropped by the new request');
});

test('CANCEL (or no answer for 10 minutes): nothing is created', async () => {
  ai.script = [{ calls: [{ name: 'create_voucher', input: { voucher_type: 'Receipt', entries: [{ ledger: 'Cash', type: 'Dr', amount: 5000 }, { ledger: 'Sharma Traders', type: 'Cr', amount: 5000 }] } }] }];
  await send('Sharma se 5000 cash aaya');
  await drain();
  assert.match(last(OWNER).text, /\*Receipt\* \(Optional\)[\s\S]*• Dr Cash: ₹5,000\.00\n• Cr Sharma Traders: ₹5,000\.00/);
  await send('cancel');
  await drain();
  assert.equal(last(OWNER).text, '❌ Cancelled. Nothing was done.');
  assert.equal(imports().length, 0);

  ai.script = [{ calls: [{ name: 'create_voucher', input: { voucher_type: 'Receipt', entries: [{ ledger: 'Cash', type: 'Dr', amount: 5000 }, { ledger: 'Sharma Traders', type: 'Cr', amount: 5000 }] } }] }, { text: 'Kya karna hai?' }];
  await send('Sharma se 5000 cash aaya');
  await drain();
  advance(11 * 60_000);
  await send('ok');
  await drain();
  assert.equal(imports().length, 0, 'too late: OK goes to the AI as a new message');
  assert.equal(last(OWNER).text, 'Kya karna hai?');
});

// ---------------------------------------------------------------- typing, quoted message, messages read together

test('typing… shows in the chat while the AI works, and stops after the answer', async () => {
  presence.length = 0;
  ai.script = [{ text: 'Hello!' }];
  await send('hi');
  await drain();
  const jid = `${OWNER}@s.whatsapp.net`;
  assert.deepEqual(presence[0], { state: 'composing', jid });
  assert.deepEqual(presence[presence.length - 1], { state: 'paused', jid });
});

test('a reply to a message: the quoted text goes to the AI with the new one', async () => {
  ai.script = [{ text: 'Sending it.' }];
  const message = { extendedTextMessage: { text: 'send this bill to Sharma', contextInfo: { stanzaId: 'OUT77', quotedMessage: { conversation: '✅ Sales No. 5 created in Tally' } } } };
  await router.dispatch({ accountId: 'acc1', socket, upsert: { type: 'notify', messages: [{ key: { remoteJid: `${OWNER}@s.whatsapp.net`, fromMe: false, id: `IN${++seq}` }, message, pushName: 'X', messageTimestamp: Math.floor(clock / 1000) }] } });
  await drain();
  const lastTurn = ai.seen[0].history[ai.seen[0].history.length - 1];
  assert.equal(lastTurn.text, '[Reply to: "✅ Sales No. 5 created in Tally"]\nsend this bill to Sharma');
});

test('messages sent close together are read together: one AI call, one answer', async () => {
  ai.script = [{ text: 'Here is the ledger.' }];
  await send('hi');
  await send('Sharma ka ledger');
  await drain();
  assert.equal(ai.seen.length, 1, 'one AI call');
  assert.deepEqual(ai.seen[0].history.slice(-2).map((h) => h.text), ['hi', 'Sharma ka ledger'], 'both messages go to the AI');
  assert.equal(to(OWNER).length, 1, 'one answer');
});

test('instructions are saved, and ON / OFF still works after them', async () => {
  const rules = 'New customers get a credit period of 30 days.\nWhen creating a party, always ask for the mobile number if it is not given.\nIn messages to customers, always write the total amount and end with "- Test Company".\nBefore creating a voucher above ₹50,000, remind: "This is a big amount, please check."';
  const saved = await svc.saveSettings('c1', { instructions: rules });
  assert.equal(saved.settings.instructions, rules);
  const off = await svc.saveSettings('c1', { enabled: false });
  assert.equal(off.settings.enabled, false);
  const on = await svc.saveSettings('c1', { enabled: true });
  assert.equal(on.settings.enabled, true);
  assert.equal(on.settings.instructions, rules);
});

// ---------------------------------------------------------------- send to someone else (after OK)

test('names with small spelling mistakes or other capitals find the Tally name', () => {
  const names = ['ABC Traders', 'Sharma Traders', 'Sharma Electricals', 'Gupta Store'];
  assert.deepEqual(findNames(names, 'abc tarders'), ['ABC Traders']);
  assert.deepEqual(findNames(names, 'ABC TRADERS'), ['ABC Traders']);
  assert.deepEqual(findNames(names, 'gupta stor'), ['Gupta Store']);
  assert.deepEqual(findNames(names, 'abctraders'), ['ABC Traders']);
  assert.deepEqual(findNames(names, 'sharma electrical'), ['Sharma Electricals']);
  assert.deepEqual(findNames(names, 'xyz'), [], 'too far: nothing');
  assert.deepEqual(findNames(names, 'verma traders'), [], 'another word is not a spelling mistake');
});

test('send: to a person of the assistant list by name (not a Tally party)', async () => {
  ai.script = [{ calls: [{ name: 'send_whatsapp', input: { to: 'ravi', text: 'Please check' } }] }];
  await send('ravi ko bolo please check');
  await drain();
  assert.match(last(OWNER).text, /^📤 \*Send on WhatsApp\* to Ravi \(\+919000000002\):/);
});

test('send: "ledger Sharma ko bhej do" -> summary, OK -> the PDF goes to the number in the Tally ledger', async () => {
  ai.script = [{ calls: [{ name: 'get_ledger', input: { party: 'Sharma Traders' } }] }, { text: 'Ledger attached.' }];
  await send('Sharma Traders ka ledger');
  await drain();
  ai.script = [{ calls: [{ name: 'send_whatsapp', input: { to: 'Sharma Traders', text: 'Your ledger statement', attach_last_file: true } }] }];
  await send('ye Sharma ko bhi bhej do');
  await drain();
  assert.match(last(OWNER).text, /^📤 \*Send on WhatsApp\* to Sharma Traders \(\+919811111111\):\n\nYour ledger statement\n\n📎 Ledger Sharma Traders \d{8}\.pdf\n\nReply \*OK\* to send, or \*CANCEL\*\.$/);
  assert.equal(to(SHARMA).length, 0, 'not sent before OK');
  await send('haan');
  await drain();
  assert.equal(to(SHARMA).length, 1);
  assert.ok(to(SHARMA)[0].document);
  assert.equal(to(SHARMA)[0].text, 'Your ledger statement');
  assert.equal(last(OWNER).text, '📤 Sending to Sharma Traders (+919811111111) now.');
});

// ---------------------------------------------------------------- edit (only its own vouchers, after OK)

test('edit: off by default; when on, only its own voucher, before -> after, OK -> altered by Master ID and checked', async () => {
  ai.script = [{ calls: [{ name: 'create_voucher', input: { voucher_type: 'Sales', party: 'Gupta Store', items: [{ name: 'Cement OPC', qty: 10, rate: 350 }] } }] }];
  await send('bill banao');
  await drain();
  await send('ok');
  await drain();
  assert.equal(tally.vouchers[0].amount, 3500);

  ai.script = [{ text: 'Edit is not possible.' }];
  await send('rate 340 karo');
  await drain();
  assert.ok(!ai.seen.at(-1).tools.includes('edit_voucher'), 'edit is off: the AI does not get the tool');

  await svc.saveSettings('c1', { allowEdit: true });
  ai.script = [{ calls: [{ name: 'edit_voucher', input: { voucher: '301', items: [{ name: 'Cement OPC', qty: 10, rate: 340 }] } }] }];
  await send('bill 301 me rate 340 karo');
  await drain();
  const summary = last(OWNER).text;
  assert.match(summary, /^✏️ \*Change Sales 301\*/);
  assert.match(summary, /\*Before:\* \*Sales\* \(Optional\)[\s\S]*= ₹3,500\.00[\s\S]*\*After:\* \*Sales\* \(Optional\)[\s\S]*Cement OPC – 10 Bags × ₹340\.00 = ₹3,400\.00/);
  assert.equal(tally.alters.length, 0);
  await send('ok');
  await drain();
  assert.equal(tally.alters.length, 1);
  assert.ok(tally.alters[0].includes(`<VOUCHER VCHTYPE="Sales" DATE="${store.listVouchers('c1')[0].date}" TAGNAME="MasterID" TAGVALUE="501" ACTION="Alter"`), 'altered by Master ID, same date');
  assert.equal(tally.vouchers.length, 1, 'no second voucher');
  assert.equal(tally.vouchers[0].amount, 3400);
  assert.equal(last(OWNER).text, '✅ Sales 301 changed in Tally – total ₹3,400.00.');

  ai.script = [{ calls: [{ name: 'edit_voucher', input: { voucher: '999', narration: 'x' } }] }, { text: 'Sirf assistant ke banaye voucher badal sakte hain.' }];
  await send('bill 999 badlo');
  await drain();
  assert.match(ai.seen.at(-1).results[0].content, /Only vouchers created by this AI Assistant can be changed/);
});

// ---------------------------------------------------------------- limits, errors, screen

test('daily limit: after the limit the person is told to try tomorrow (no AI call)', async () => {
  await svc.saveSettings('c1', { dailyLimit: 1 });
  ai.script = [{ text: 'one' }];
  await send('first');
  await drain();
  await send('second');
  await drain();
  assert.equal(ai.seen.length, 1);
  assert.match(last(OWNER).text, /today's limit of the AI Assistant is reached \(1 messages\)/);
});

test('an AI error: "not available" answer, logged, other messages still work', async () => {
  ai.script = [new (await import('../../electron/services/assistant/providers.js')).AiError('Claude rate limit or credit limit reached. Try again later.')];
  await send('hello');
  await drain();
  assert.match(last(OWNER).text, /not available right now/);
  assert.match(store.listLog('c1').rows[0].detail, /rate limit/);
});

test('screen: people checks, a number used by another feature is shown, keys are never returned', async () => {
  assert.throws(() => svc.savePerson('c1', { name: 'X', number: '9000000001', role: 'staff', tools: ['reports'] }), /already in the list \(Naman\)/);
  assert.throws(() => svc.savePerson('c1', { name: 'Office', number: '7079538203', role: 'staff', tools: ['reports'] }), /company's own WhatsApp number/);
  assert.throws(() => svc.savePerson('c1', { name: 'Y', number: '9000000005', role: 'staff', tools: [] }), /Tick at least one/);
  await assert.rejects(svc.setApiKey('c1', 'claude', 'sk-wrong'), /starts with "sk-ant-"/);
  const config = await svc.getConfig('c1');
  assert.equal(config.keys.claude.saved, true);
  assert.equal(config.keys.claude.hint, '…cdef');
  assert.doesNotMatch(JSON.stringify(config), /sk-ant-test/);
  assert.equal(config.people.length, 2);
});

test('helpers: dates, name matching, prompt with the owner instructions', () => {
  assert.equal(ymdOf('2026-04-01'), '20260401');
  assert.equal(ymdOf('1-4-2026'), '20260401');
  assert.equal(ymdOf('soon'), null);
  assert.deepEqual(findNames(['Sharma Traders', 'Sharma Electricals'], 'sharma traders'), ['Sharma Traders']);
  assert.deepEqual(findNames(['Sharma Traders', 'Sharma Electricals'], 'sharma'), ['Sharma Traders', 'Sharma Electricals']);
  const person = { name: 'A', role: 'staff', tools: ['reports'] };
  const settings = { ...store.DEFAULT_SETTINGS, instructions: 'Use GST Sales.' };
  const tools = toolsFor(person, settings);
  assert.deepEqual(tools.map((t) => t.name), ['get_report', 'get_sales_bills', 'get_bill']);
  const prompt = systemPrompt({ company: 'Test Co', person, settings, today: '20261214', tools });
  assert.match(prompt, /Today is 14-Dec-2026/);
  assert.match(prompt, /No dates named \(default\): last 12 months = 2025-12-15 to 2026-12-14/);
  assert.match(prompt, /Start a report reply with the period/);
  // delete / cancel: never possible, so the AI must not send the person to the screen for a tick
  assert.match(prompt, /Never possible in the AI Assistant, for anyone[^\n]*deleting anything in Tally[^\n]*you do not have permission[^\n]*done in TallyPrime itself[^\n]*Never say it can be allowed or ticked\./);
  assert.match(prompt, /Only for something the AI Assistant can do but this person's tools do not include[^\n]*can be allowed \(ticked\)/);
  // stable part (cached): rules + owner instructions, nothing that changes per person or day
  const parts = systemParts({ company: 'Test Co', person, settings, today: '20261214' });
  assert.match(parts.stable, /Business instructions from the owner \(follow them\):\nUse GST Sales\.$/);
  assert.doesNotMatch(parts.stable, /Today is|Now chatting with|get_report/);
  assert.match(parts.live, /^Now chatting with: A\.\nToday is 14-Dec-2026/);
  assert.equal(parts.stable, systemParts({ company: 'Test Co', person: { name: 'B', role: 'owner' }, settings, today: '20270101' }).stable);
});

test('date guide: ready periods for the words people use (default 12 months)', () => {
  const g = dateGuide('20261214');
  assert.match(g, /default\): last 12 months = 2025-12-15 to 2026-12-14/);
  assert.match(g, /today \/ aaj: 2026-12-14 to 2026-12-14/);
  assert.match(g, /yesterday \/ kal: 2026-12-13 to 2026-12-13/);
  assert.match(g, /this month \/ is mahine: 2026-12-01 to 2026-12-14/);
  assert.match(g, /last month \/ pichhle mahine: 2026-11-01 to 2026-11-30/);
  assert.match(g, /2 = 2026-10-15 to 2026-12-14/);
  assert.match(g, /this financial year \/ is saal: 2026-04-01 to 2026-12-14/);
  assert.match(g, /last financial year \/ pichhla saal: 2025-04-01 to 2026-03-31/);
  const jan = dateGuide('20260105');
  assert.match(jan, /last month \/ pichhle mahine: 2025-12-01 to 2025-12-31/);
  assert.match(jan, /last week \/ pichhle hafte: 2025-12-29 to 2026-01-04/);
  assert.match(jan, /this financial year \/ is saal: 2025-04-01 to 2026-01-05/);
});

// ---------------------------------------------------------------- outstanding (bill-wise / ledger-wise / payable)
// The test clock moves on from test to test: days are counted from it.
const daysSince = (y, m, d) => Math.round((Date.UTC(new Date(clock).getUTCFullYear(), new Date(clock).getUTCMonth(), new Date(clock).getUTCDate()) - Date.UTC(y, m - 1, d)) / 86_400_000);

test('outstanding of one party: bill-wise from Tally, with due dates, overdue days and a PDF', async () => {
  ai.script = [{ calls: [{ name: 'get_outstanding', input: { party: 'sharma traders' } }] }, { text: 'PDF attached.' }];
  await send('Sharma ka bill-wise outstanding bhejo');
  await drain();
  const result = JSON.parse(ai.seen[0].results[0].content);
  assert.equal(result.party, 'Sharma Traders');
  assert.equal(result.total, '₹15,000.00');
  assert.deepEqual(result.bills, [
    `201 | 01-Jun-2026 | due 01-Jul-2026 | ${daysSince(2026, 7, 1)} days overdue | ₹10,000.00`,
    '205 | 01-Dec-2026 | due 31-Dec-2026 | not due | ₹5,000.00',
  ]);
  assert.deepEqual(result.ageing, ['Not due yet: ₹5,000.00', 'Over 90 days: ₹10,000.00']);
  assert.ok(last(OWNER).document, 'PDF sent');
  assert.match(pdfs.at(-1), /Receivable outstanding \(bill-wise\)/);
});

test('outstanding of everyone, only bills overdue 60+ days: ledger-wise (FIFO) for a ledger without bills', async () => {
  ai.script = [{ calls: [{ name: 'get_outstanding', input: { min_overdue_days: 60 } }] }, { text: 'done' }];
  await send('60 din se purana baaki batao');
  await drain();
  const result = JSON.parse(ai.seen[0].results[0].content);
  assert.equal(result.total, '₹10,000.00', 'Gupta Store (55 days, FIFO) drops out');
  assert.equal(result.party, 'Sharma Traders', 'only one party left');
  assert.equal(result.bills.length, 1);
  assert.ok(daysSince(2026, 10, 20) < 60, 'Gupta Store entry is under 60 days');
  assert.ok(tally.requests.some((b) => b.includes('WATCLedgerEntries') && b.includes('Gupta Store')), 'ledger-wise read for Gupta Store');
});

test('payable outstanding: suppliers we owe', async () => {
  ai.script = [{ calls: [{ name: 'get_outstanding', input: { side: 'payable' } }] }, { text: 'done' }];
  await send('hume kisko kitna dena hai');
  await drain();
  const result = JSON.parse(ai.seen[0].results[0].content);
  assert.match(result.report, /^Payable outstanding as on \d{2}-Dec-2026/);
  assert.deepEqual(result.list, ['Steel Supplier: ₹8,000.00']);
});

// ---------------------------------------------------------------- create a master (after OK)

test('create master: party summary first; OK -> created in Tally and listed', async () => {
  ai.script = [{ calls: [{ name: 'create_master', input: { type: 'party', name: 'Verma Hardware', group: 'sundry debtors', state: 'UP', mobile: '98765 43210', credit_days: 30 } }] }];
  await send('Verma Hardware naam se customer bana do, UP, 30 din credit');
  await drain();
  assert.equal(
    last(OWNER).text,
    '🆕 *New party ledger*\nName: Verma Hardware\nUnder: Sundry Debtors\nGST: Unregistered / Consumer\nState: Uttar Pradesh\nMobile: 9876543210\nCredit period: 30 days\nBill-wise: Yes\n\nReply *OK* to create it in Tally, or *CANCEL*.',
  );
  assert.equal(imports().length, 0, 'not created before OK');

  await send('OK');
  await drain();
  assert.equal(imports().length, 1);
  assert.match(imports()[0], /<LEDGER NAME="Verma Hardware" ACTION="Create">/);
  assert.match(imports()[0], /<PARENT>Sundry Debtors<\/PARENT>/);
  assert.match(imports()[0], /<BILLCREDITPERIOD>30 Days<\/BILLCREDITPERIOD>/);
  assert.equal(last(OWNER).text, '✅ Party ledger "Verma Hardware" created in Tally under Sundry Debtors.');
  assert.deepEqual(store.listMasters('c1').map((m) => [m.type, m.name, m.group]), [['party', 'Verma Hardware', 'Sundry Debtors']]);
});

test('change master: an item\'s selling rate - summary first, OK -> ONE Alter of that item with only the rate', async () => {
  ai.script = [{ calls: [{ name: 'edit_master', input: { name: 'cement opc', rate: 400 } }] }];
  await send('cement opc ka default rate 400 kar do');
  await drain();
  assert.equal(
    last(OWNER).text,
    '✏️ *Change stock item* – Cement OPC\nSelling rate: ₹400.00 / Bags\nEverything else in this master stays as it is.\n\nReply *OK* to save this change in Tally, or *CANCEL*.',
  );
  assert.equal(imports().length, 0, 'not changed before OK');
  await send('OK');
  await drain();
  assert.equal(imports().length, 1);
  assert.match(imports()[0], /<STOCKITEM NAME="Cement OPC" ACTION="Alter">/);
  assert.match(imports()[0], /<STANDARDPRICELIST\.LIST><DATE>\d{8}<\/DATE><RATE>400\.00\/Bags<\/RATE><\/STANDARDPRICELIST\.LIST>/);
  assert.doesNotMatch(imports()[0], /ACTION="Create"|ACTION="Delete"|<PARENT>|<BASEUNITS>/, 'only the rate is sent');
  assert.equal(last(OWNER).text, '✅ Stock item "Cement OPC" updated in Tally (rate).');
  assert.deepEqual(store.listMasters('c1').map((m) => [m.type, m.name]), [['item', 'Cement OPC (changed: rate)']]);
});

test('change master: a party\'s mobile and email - the values now are shown, OK -> Alter of that ledger', async () => {
  ai.script = [{ calls: [{ name: 'edit_master', input: { name: 'Gupta store', mobile: '+91 98765 43210', email: 'accounts@gupta.in' } }] }];
  await send('Gupta Store ka mobile 9876543210 aur email accounts@gupta.in kar do');
  await drain();
  assert.equal(
    last(OWNER).text,
    '✏️ *Change party ledger* – Gupta Store\nMobile: 9876543210 (now: 9811111111)\nEmail: accounts@gupta.in (now: old@gupta.in)\nEverything else in this master stays as it is.\n\nReply *OK* to save this change in Tally, or *CANCEL*.',
  );
  await send('ok');
  await drain();
  assert.match(imports()[0], /<LEDGER NAME="Gupta Store" ACTION="Alter">[\s\S]*<LEDGERMOBILE>9876543210<\/LEDGERMOBILE>[\s\S]*<EMAIL>accounts@gupta\.in<\/EMAIL>/);
  assert.equal(last(OWNER).text, '✅ Ledger "Gupta Store" updated in Tally (mobile, email).');
});

test('change master: wrong name, wrong field, predefined master or no tick -> nothing waits, nothing written', async () => {
  ai.script = [
    { calls: [{ name: 'edit_master', input: { name: 'cement opc2', rate: 400 } }] },
    { calls: [{ name: 'edit_master', input: { name: 'Cement OPC', mobile: '9876543210' } }] },
    { calls: [{ name: 'edit_master', input: { name: 'Sundry Debtors', new_name: 'Customers' } }] },
    { calls: [{ name: 'edit_master', input: { name: 'Cement OPC', rate: 0, hsn: '', gst_rate: 0 } }] },
    { text: 'Batayiye.' },
  ];
  await send('masters badlo');
  await drain();
  const [a, b, c, d] = ai.seen[0].results;
  assert.match(a.content, /"cement opc2" was not found in Tally\. Did you mean: Cement OPC\?/);
  assert.match(b.content, /can be changed only for a party/);
  assert.match(c.content, /"Sundry Debtors" is a predefined Tally master: it is not changed from WhatsApp/);
  assert.match(d.content, /Nothing to change in "Cement OPC"/, 'empty / 0 fields are not a change');
  assert.ok([a, b, c, d].every((r) => r.isError));
  assert.equal(store.getPending('c1', OWNER), null);
  assert.equal(imports().length, 0);
  assert.ok(ai.seen[0].tools.includes('edit_master'), 'the "Create masters" tick gives the change too');
});

test('create master: an existing name, a missing group or an unknown unit goes back to the AI; staff cannot', async () => {
  ai.script = [
    { calls: [{ name: 'create_master', input: { type: 'party', name: 'gupta store', group: 'Sundry Debtors' } }] },
    { calls: [{ name: 'create_master', input: { type: 'party', name: 'New Party' } }] },
    { calls: [{ name: 'create_master', input: { type: 'item', name: 'Paint 1L', unit: 'Ltr' } }] },
    { text: 'Batayiye.' },
  ];
  await send('masters banao');
  await drain();
  const [a, b, c] = ai.seen[0].results;
  assert.match(a.content, /"gupta store" already exists in Tally \(Ledger "Gupta Store" under Sundry Debtors\)/);
  assert.match(b.content, /customer \(Sundry Debtors\) or a supplier \(Sundry Creditors\)/);
  assert.match(c.content, /There is no unit "Ltr" in Tally\. Units: Bags, Kgs, Nos/);
  assert.ok([a, b, c].every((r) => r.isError));
  assert.equal(store.getPending('c1', OWNER), null);
  assert.equal(imports().length, 0);
  assert.ok(ai.seen[0].tools.includes('create_master'), 'owner has it');
});

test('create master: empty / 0 fields sent by the AI are "not given" (no 0% GST item, no 0 rate)', async () => {
  ai.script = [
    {
      calls: [
        {
          name: 'create_master',
          input: { type: 'item', name: 'Battery', group: '', gstin: '', state: '', address: [], pincode: '', mobile: '', email: '', pan: '', credit_days: 0, tax_type: 'CGST', tax_rate: 0, unit: 'nos', hsn: '', gst_rate: 0, rate: 0, formal_name: '', decimals: 0 },
        },
      ],
    },
  ];
  await send('Battery item banao, unit Nos');
  await drain();
  assert.equal(last(OWNER).text, '🆕 *New stock item*\nName: Battery\nUnit: Nos\n\nReply *OK* to create it in Tally, or *CANCEL*.');
  assert.equal(store.getPending('c1', OWNER).kind, 'master', 'the action waits for OK');
  await send('OK');
  await drain();
  assert.match(imports()[0], /<STOCKITEM NAME="Battery" ACTION="Create">/);
  assert.doesNotMatch(imports()[0], /Exempt|STANDARDPRICELIST|<GSTRATE>/);
});

test('an unexpected failure is not run again (no second AI call): the person is told once', async () => {
  // Not an AI-company error (those are answered at once): something unexpected inside the app.
  ai.script = [new Error('Something odd'), new Error('Something odd')];
  await send('outstanding');
  await drain();
  await drain();
  assert.equal(ai.seen.length, 1, 'the AI was called for one run only');
  assert.equal(last(OWNER).text, 'Sorry, something went wrong with this message. Nothing was changed. Please send it again.');
  const job = getDb().prepare("SELECT status, attempts FROM action_queue WHERE kind = 'as.turn' ORDER BY id DESC LIMIT 1").get();
  assert.deepEqual({ ...job }, { status: 'failed', attempts: 1 });
});

test('chat memory for the AI: a long pause starts afresh, at most 12 messages, the newest 5 in full', () => {
  const H = 3_600_000;
  const long = 'x'.repeat(800);
  const msg = (direction, text, createdAt) => ({ direction, text, createdAt });
  // morning talk, 5 hours of silence, then a new question: only the new talk goes
  const day = [msg('in', 'Sharma ka outstanding', 0), msg('out', long, 1000), msg('in', 'aaj ki sale', 5 * H)];
  assert.deepEqual(chatHistory(day), [{ role: 'user', text: 'aaj ki sale' }]);
  // the assistant asked a question before the pause: the answer keeps the talk together
  const asked = [msg('in', 'Sharma ko sale bill banao', 0), msg('out', 'Kaun sa item aur kitni quantity?', 1000), msg('in', '10 Nos Battery', 3 * H)];
  assert.equal(chatHistory(asked).length, 3);
  // 15 messages close together: the newest 12 go, the 7 older ones are cut short, the newest 5 in full
  const many = Array.from({ length: 15 }, (_, i) => msg(i % 2 ? 'out' : 'in', `${i} ${long}`, i * 60_000));
  const h = chatHistory(many);
  assert.equal(h.length, 12);
  assert.match(h[0].text, /^3 x+ …\(shortened\)$/);
  assert.equal(h[0].text.length, 300 + ' …(shortened)'.length);
  assert.ok(h.slice(0, 7).every((m) => m.text.endsWith('…(shortened)')));
  assert.ok(h.slice(7).every((m) => m.text.length === `${14} ${long}`.length || m.text.length === `${9} ${long}`.length));
  assert.equal(h[11].text, `14 ${long}`);
});

test("created voucher: Tally cannot print it -> the answer still goes, without the PDF, and the log says why", async () => {
  prints.fail = true;
  ai.script = [{ calls: [{ name: 'create_voucher', input: { voucher_type: 'Sales', party: 'Gupta Store', items: [{ name: 'Cement OPC', qty: 1, rate: 350 }] } }] }];
  await send('Gupta ka 1 bag cement 350 ka bill banao');
  await drain();
  await send('ok');
  await drain();
  assert.equal(imports().length, 1, 'made once');
  assert.match(last(OWNER).text, /^✅ Sales No\. \d+ created in Tally/);
  assert.equal(last(OWNER).document, false);
  assert.ok(store.listLog('c1').rows.some((r) => r.title === 'No PDF for AIA-000001' && /Tally could not print/.test(r.detail)));
});

test('stock report: "stock report" lists every item (also with no stock or movement); an item filter is said too', async () => {
  // The AI filled every field (as some AIs do): item "" must mean all items, not a filter
  ai.script = [{ calls: [{ name: 'get_report', input: { report: 'stock', from: '', to: '', item: '' } }] }, { text: 'Stock report attached.' }];
  await send('stock report do');
  await drain();
  const all = JSON.parse(ai.seen[0].results[0].content);
  const fmt = (d) => d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' }).replace(/ /g, '-');
  const today = new Date(clock);
  const from = new Date(Date.UTC(today.getUTCFullYear() - 1, today.getUTCMonth(), today.getUTCDate() + 1));
  assert.equal(all.period, `${fmt(from)} to ${fmt(today)}`, 'no dates given: the last 12 months');
  assert.equal(all.items, 3, 'all 3 items');
  assert.ok(all.list.includes('Powder: -82 Pcs (value ₹0.00)'));
  assert.match(all.shows, /^All 3 items\. 1 have stock or a movement in the period, the others show 0\./);
  assert.match(pdfs.at(-1), /<div class="title">Stock Summary<\/div>[\s\S]*Outwards<\/th>[\s\S]*<td class="name l">Powder<\/td>[\s\S]*\(-\)82 Pcs/, 'Tally\'s own Stock Summary, laid out like Tally');

  ai.script = [{ calls: [{ name: 'get_report', input: { report: 'stock', item: 'tally gold' } }] }, { text: 'Only tally gold.' }];
  await send('tally gold ka stock');
  await drain();
  const one = JSON.parse(ai.seen[1].results[0].content);
  assert.deepEqual(one.list, ['tally gold: 0 Pcs (value ₹0.00)']);
  assert.match(one.shows, /^Only items matching "tally gold" \(1 of 3 items\)/);
});

test('the AI\'s filler values are left out before a tool runs', () => {
  assert.deepEqual(
    cleanInput({ report: 'stock', item: '', from: ' ', to: null, items: [{ name: 'Tally Gold', qty: 1, rate: -1 }, { name: 'Box', qty: 2, rate: 0 }, { name: 'Pen', qty: 3, rate: 10 }], entries: [], narration: '' }),
    { report: 'stock', items: [{ name: 'Tally Gold', qty: 1 }, { name: 'Box', qty: 2 }, { name: 'Pen', qty: 3, rate: 10 }] },
  );
});

test('create master: a stock item "under Primary" is accepted (the top of the stock groups)', async () => {
  ai.script = [{ calls: [{ name: 'create_master', input: { type: 'item', name: 'Torch', group: 'Primary', unit: 'Nos', rate: 200 } }] }];
  await send('Torch item banao Primary mein, unit Nos, rate 200');
  await drain();
  assert.match(last(OWNER).text, /^🆕 \*New stock item\*\nName: Torch\n/);
  assert.equal(store.getPending('c1', OWNER).kind, 'master');
});

test('no Owner / Staff: only the ticks decide; a role sent from outside is ignored', async () => {
  const cfg = await svc.savePerson('c1', { name: 'Mohan', number: '9000000007', role: 'owner', tools: ['reports'] });
  const mohan = cfg.people.find((p) => p.name === 'Mohan');
  assert.deepEqual(mohan.tools, ['reports']);
  assert.equal(mohan.role, 'staff', 'not everything ticked: no full access, whatever was sent');
  const all = (await svc.savePerson('c1', { name: 'Sita', number: '9000000008', tools: [...store.PERMISSIONS] })).people.find((p) => p.name === 'Sita');
  assert.equal(all.role, 'owner', 'everything ticked');
  assert.deepEqual(toolsFor(mohan, store.DEFAULT_SETTINGS).map((t) => t.name), ['get_report', 'get_sales_bills', 'get_bill']);
});

// ---------------------------------------------------------------- a voucher from a photo (bill)

const PHOTO_B64 = Buffer.from('JPEG-BILL-PHOTO').toString('base64');

test('photo of a bill without words: taken by the assistant, shown to the AI, nothing made until asked', async () => {
  ai.script = [{ text: 'Sales bill of Gupta Store, 14-Dec-2026, ₹3,500. Shall I make a Sales voucher from it?' }];
  await sendPhoto();
  await drain();
  assert.deepEqual(passedOn, [], 'not passed on to the other features');
  assert.equal(ai.seen.length, 1);
  const h = ai.seen[0].history;
  assert.equal(h.at(-1).text, '[photo]');
  assert.deepEqual(h.at(-1).images, [{ mediaType: 'image/jpeg', data: PHOTO_B64 }]);
  assert.match(ai.seen[0].system, /Photos:/);
  assert.match(ai.seen[0].system, /without words saying what to do: make nothing yet/);
  assert.match(ai.seen[0].system, /Ask only for what Tally needs/);
  assert.match(last(OWNER).text, /Shall I make a Sales voucher/);
  assert.equal(imports().length, 0);
  const saved = store.listMessages('c1', OWNER).rows.find((m) => m.direction === 'in');
  assert.equal(saved.text, '[photo]');
  assert.ok(saved.mediaPath && fs.existsSync(saved.mediaPath), 'the photo is saved');

  // "yes" to the question: the AI sees the photo again and makes the voucher (after OK)
  ai.script = [{ calls: [{ name: 'create_voucher', input: { voucher_type: 'Sales', party: 'Gupta Store', items: [{ name: 'Cement OPC', qty: 10, rate: 350 }], narration: 'Bill No. 77' } }] }];
  await send('haan bana do');
  await drain();
  const h2 = ai.seen[1].history;
  assert.deepEqual(h2.find((m) => m.text === '[photo]').images, [{ mediaType: 'image/jpeg', data: PHOTO_B64 }]);
  assert.match(last(OWNER).text, /Party: Gupta Store[\s\S]*Cement OPC – 10 Bags × ₹350.00[\s\S]*Reply \*OK\*/);
  assert.equal(imports().length, 0, 'not created before OK');
  await send('ok');
  await drain();
  assert.equal(imports().length, 1);
  assert.match(last(OWNER).text, /created in Tally/);
});

test('photo with a caption: the caption and the photo go to the AI together', async () => {
  ai.script = [{ text: 'Which party is this bill for?' }];
  await sendPhoto('iska sales voucher bana do');
  await drain();
  const m = ai.seen[0].history.at(-1);
  assert.equal(m.text, '[photo] iska sales voucher bana do');
  assert.equal(m.images.length, 1);
});

test('a photo that cannot be downloaded: the person is asked to send it again; the AI is not called', async () => {
  photo.fail = true;
  await sendPhoto();
  await drain();
  assert.equal(ai.seen.length, 0);
  assert.equal(last(OWNER).text, 'Sorry, this photo could not be read. Please send it again, or type the details.');
  assert.deepEqual(passedOn, []);
});

test('an AI model that cannot read pictures: the person is asked to type the details', async () => {
  ai.script = [new AiError('Claude did not accept the request: image input is not supported')];
  await sendPhoto('voucher bana do');
  await drain();
  assert.match(last(OWNER).text, /could not read this photo/);
});

test('a photo from a number not in the list still goes on to the other features', async () => {
  await sendPhoto('bill', { from: STRANGER });
  await drain();
  assert.equal(ai.seen.length, 0);
  assert.deepEqual(passedOn, ['bill']);
});

test('chat history: only photos of the newest messages are kept as photos', () => {
  const msg = (direction, text, at, mediaPath) => ({ direction, text, createdAt: at, ...(mediaPath ? { mediaPath } : {}) });
  const list = [msg('in', '[photo]', 0, 'old.jpg'), ...Array.from({ length: 6 }, (_, i) => msg(i % 2 ? 'in' : 'out', `m${i}`, (i + 1) * 1000)), msg('in', '[photo] new', 9000, 'new.jpg')];
  const h = chatHistory(list);
  assert.equal(h[0].photo, undefined, 'an older photo stays text only');
  assert.equal(h.at(-1).photo, 'new.jpg');
});

// ---------------------------------------------------------------- activity log (screen, live)

test('activity log: message received, each AI request (sent / answer / tokens), tools, the answer and WhatsApp send; clear empties it', async () => {
  svc.clearActivity('c1');
  ai.script = [{ calls: [{ name: 'get_ledger', input: { party: 'sharma traders' } }] }, { text: 'Sharma Traders: closing ₹15,000 Dr.' }];
  await send('Sharma Traders ka ledger bhejo');
  await drain();
  const rows = svc.activityLog('c1');
  const find = (re) => rows.find((r) => re.test(r.title));

  const got = find(/^Message received from Naman/);
  assert.ok(got, 'message received');
  assert.equal(got.source, 'whatsapp');
  assert.match(got.detail, /Sharma Traders ka ledger bhejo/);

  const ai1 = find(/^AI request 1 · Claude/);
  assert.ok(ai1, 'first AI request');
  assert.equal(ai1.status, 'ok');
  assert.match(ai1.detail, /asks for: get_ledger · 100 in \/ 20 out tokens/);
  const body1 = svc.activityEntry(ai1.ref);
  assert.match(body1.request, /Naman \(\+919000000001\): Sharma Traders ka ledger bhejo/);
  assert.match(body1.response, /→ get_ledger \{"party":"sharma traders"\}/);

  const ai2 = find(/^AI request 2 /);
  assert.match(ai2.detail, /answered/);
  const body2 = svc.activityEntry(ai2.ref);
  assert.match(body2.request, /Result of get_ledger/, 'the tool result is what the 2nd request carried');
  assert.match(body2.response, /closing ₹15,000 Dr/);

  const tool = find(/^get_ledger/);
  assert.equal(tool.source, 'tool');
  assert.equal(find(/^Answer to Naman/).source, 'ai');
  const sentRow = find(/^Sent: answer to \+919000000001/);
  assert.ok(sentRow, 'WhatsApp send logged');
  assert.equal(sentRow.status, 'ok');

  // the saved log (database) is still written as before
  assert.ok(svc.listLog('c1', { page: 1, pageSize: 50 }).rows.some((r) => r.kind === 'answer'));
  // newest first
  assert.ok(rows.every((r, i) => i === 0 || rows[i - 1].at >= r.at));
  // another company sees nothing of it
  addCompany('c2', 'Other Co');
  assert.equal(svc.activityLog('c2').filter((r) => r.source !== 'tally').length, 0);

  svc.clearActivity('c1');
  assert.equal(svc.activityLog('c1').length, 0);
});

test('activity log: an AI error is logged as failed', async () => {
  svc.clearActivity('c1');
  ai.script = [new AiError('Claude: overloaded')];
  await send('P&L bhejo');
  await drain();
  const row = svc.activityLog('c1').find((r) => /^AI request 1/.test(r.title));
  assert.equal(row.status, 'error');
  assert.match(row.detail, /overloaded/);
});

// ---------------------------------------------------------------- speed

test('speed: Tally lists (parties, masters) are read once for the next messages; after 2 minutes they are read again', async () => {
  const partyReads = () => tally.requests.filter((b) => b.includes('WATCCrParties')).length;
  ai.script = [{ calls: [{ name: 'find_party', input: { name: 'sharma' } }] }, { text: 'Sharma Traders mila.' }];
  await send('sharma ko dhundho');
  await drain();
  assert.equal(partyReads(), 1);

  advance(30_000);
  ai.script = [{ calls: [{ name: 'find_party', input: { name: 'gupta' } }] }, { text: 'Gupta Store mila.' }];
  await send('gupta ko dhundho');
  await drain();
  assert.equal(partyReads(), 1, 'the next message uses the list it just read');

  advance(3 * 60_000);
  ai.script = [{ calls: [{ name: 'find_party', input: { name: 'sharma' } }] }, { text: 'ok' }];
  await send('sharma phir se');
  await drain();
  assert.equal(partyReads(), 2, 'older than 2 minutes: read from Tally again');
});

test('speed: an OK that writes to Tally clears the kept lists (a new master is seen at once)', async () => {
  const masterReads = () => tally.requests.filter((b) => b.includes('WATCMaiLedgers')).length;
  ai.script = [{ calls: [{ name: 'create_master', input: { type: 'party', name: 'Verma Hardware', group: 'Sundry Debtors' } }] }, { text: 'Reply OK.' }];
  await send('Verma Hardware customer banao');
  await drain();
  const before = masterReads();
  assert.ok(before >= 1);
  await send('OK');
  await drain();
  advance(10_000);
  ai.script = [{ calls: [{ name: 'create_master', input: { type: 'party', name: 'Verma Hardware', group: 'Sundry Debtors' } }] }, { text: 'Already there.' }];
  await send('Verma Hardware phir banao');
  await drain();
  assert.ok(masterReads() > before, 'read again after the OK wrote to Tally');
});

test('speed: the same tool failing with the same error twice -> the person is told at once, no more AI calls', async () => {
  ai.script = [
    { calls: [{ name: 'create_master', input: { type: 'item', name: 'Paint 1L', unit: 'Ltr' } }] },
    { calls: [{ name: 'create_master', input: { type: 'item', name: 'Paint 1L', unit: 'Ltr' } }] },
    { calls: [{ name: 'create_master', input: { type: 'item', name: 'Paint 1L', unit: 'Ltr' } }] },
    { text: 'never reached' },
  ];
  await send('Paint 1L item banao unit Ltr');
  await drain();
  assert.equal(ai.script.length, 2, 'stopped after the 2nd identical failure');
  assert.match(last(OWNER).text, /^Sorry, this could not be done: There is no unit "Ltr" in Tally/);
  assert.equal(imports().length, 0);
});
