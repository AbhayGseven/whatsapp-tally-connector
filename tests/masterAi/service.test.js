// Master with AI through the REAL router, action queue and database.
// Fake Tally (masters + import), fake WhatsApp, fake AI (scripted answers).
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { openTempDb, addCompany } from '../helpers/tempDb.js';
import { insertAccount, updateAccount, getDb } from '../../electron/services/database.js';
import { TallyError } from '../../electron/services/tallyApi.js';
import { MessageRouter } from '../../electron/services/messageRouter.js';
import { ActionQueue } from '../../electron/services/queue/index.js';
import { MasterAiService, codesIn, isAllWord, isNewWord, quietFor } from '../../electron/services/masterAi/index.js';
import * as store from '../../electron/services/masterAi/store.js';
import * as vaiStore from '../../electron/services/voucherAi/store.js';
import { createMasterXml, dutyHeadOf, findExisting, gstFormatOf, parseCompany, isValidGstin, looksAlike, nameKey, parseGroups, parseLedgers, stateName } from '../../electron/services/masterAi/tallyMaster.js';
import { parseAnswer, parseAnswers } from '../../electron/services/masterAi/ai.js';

const RAMESH = '919000000001';
const SURESH = '919000000002';
const GROUP = '120363000000000001@g.us';
const GSTIN = '07ABCDE1234F1Z2'; // valid check digit, Delhi
const GSTIN_UP = '09PQRST5678K1Z0'; // valid, Uttar Pradesh

// ---------------------------------------------------------------- fake Tally
// altMstId: null = an older Tally that does not report ALTMSTID; a number = raised by every create / alter.
// reads: the IDs of the lists read (to count Tally calls).
const tally = { up: true, imports: [], ledgers: [], items: [], others: [], features: '', reject: null, altMstId: null, reads: [] };
const BASE_LEDGERS = [
  { name: 'Sharma Traders', parent: 'Sundry Debtors', alias: 'ST', gstin: '', address: ['Old Road'], state: 'Delhi', pincode: '110001', mobile: '9811111111' },
  { name: 'Gupta Hardware', parent: 'Sundry Debtors', gstin: GSTIN_UP },
  { name: 'Cash', parent: 'Cash-in-Hand' },
];
const GROUPS_XML = `<ENVELOPE><DATA><COLLECTION>
  <GROUP NAME="Sundry Debtors"><PARENT>&#4; Primary</PARENT><WATCISDEBTOR>Yes</WATCISDEBTOR><WATCISCREDITOR>No</WATCISCREDITOR></GROUP>
  <GROUP NAME="Sundry Creditors"><PARENT>&#4; Primary</PARENT><WATCISDEBTOR>No</WATCISDEBTOR><WATCISCREDITOR>Yes</WATCISCREDITOR></GROUP>
  <GROUP NAME="Delhi Customers"><PARENT>Sundry Debtors</PARENT><WATCISDEBTOR>Yes</WATCISDEBTOR></GROUP>
  <GROUP NAME="Indirect Expenses"><PARENT>&#4; Primary</PARENT></GROUP>
  <GROUP NAME="Bank Accounts"><PARENT>&#4; Primary</PARENT></GROUP>
  <GROUP NAME="Duties &amp; Taxes"><PARENT>Current Liabilities</PARENT></GROUP>
  <GROUP NAME="Current Liabilities"><PARENT>&#4; Primary</PARENT></GROUP>
</COLLECTION></DATA></ENVELOPE>`;
// Masters made by the tests that are not ledgers / items: { tag, name, parent, category }.
const othersRows = (tag) =>
  tally.others
    .filter((o) => o.tag === tag)
    .map((o) => `<${tag} NAME="${o.name}"><PARENT>${o.parent || '&#4; Primary'}</PARENT>${o.category ? `<CATEGORY>${o.category}</CATEGORY>` : ''}</${tag}>`)
    .join('');
const othersXml = (tag, base = '') => `<ENVELOPE><DATA><COLLECTION>${base}${othersRows(tag)}</COLLECTION></DATA></ENVELOPE>`;
const ledgerXml = (l) =>
  `<LEDGER NAME="${l.name}"><LANGUAGENAME.LIST><NAME.LIST TYPE="String"><NAME>${l.name}</NAME>${l.alias ? `<NAME>${l.alias}</NAME>` : ''}</NAME.LIST></LANGUAGENAME.LIST><PARENT>${l.parent}</PARENT>${
    l.gstin ? `<LEDGSTREGDETAILS.LIST><GSTIN>${l.gstin}</GSTIN></LEDGSTREGDETAILS.LIST>` : ''
  }</LEDGER>`;
const itemXml = (i) => `<STOCKITEM NAME="${i.name}"><PARENT>&#4; Primary</PARENT><BASEUNITS>${i.unit}</BASEUNITS></STOCKITEM>`;
const tallyClient = {
  postXml: async (_config, body) => {
    if (!tally.up) throw new TallyError('Cannot reach Tally at http://localhost:9000.');
    const readId = body.match(/<TYPE>Collection<\/TYPE><ID>([^<]+)<\/ID>/)?.[1];
    if (readId) tally.reads.push(readId);
    if (body.includes('WATCMaiLedgerDetail')) {
      const want = body.match(/\$Name = "([^"]+)"/)[1].replace(/&amp;/g, '&');
      const l = tally.ledgers.find((x) => x.name === want);
      if (!l) return '<ENVELOPE><DATA><COLLECTION></COLLECTION></DATA></ENVELOPE>';
      return `<ENVELOPE><DATA><COLLECTION><LEDGER NAME="${l.name}"><PARENT>${l.parent}</PARENT>${l.mobile ? `<LEDGERMOBILE>${l.mobile}</LEDGERMOBILE>` : ''}<LEDGSTREGDETAILS.LIST><APPLICABLEFROM>20260401</APPLICABLEFROM><GSTREGISTRATIONTYPE>${l.gstin ? 'Regular' : 'Unregistered/Consumer'}</GSTREGISTRATIONTYPE><STATE>${l.state ?? ''}</STATE>${l.gstin ? `<GSTIN>${l.gstin}</GSTIN>` : ''}</LEDGSTREGDETAILS.LIST><LEDMAILINGDETAILS.LIST><ADDRESS.LIST>${(l.address ?? []).map((a) => `<ADDRESS>${a}</ADDRESS>`).join('')}</ADDRESS.LIST><APPLICABLEFROM>20260401</APPLICABLEFROM><MAILINGNAME>${l.name}</MAILINGNAME><STATE>${l.state ?? ''}</STATE><PINCODE>${l.pincode ?? ''}</PINCODE></LEDMAILINGDETAILS.LIST></LEDGER></COLLECTION></DATA></ENVELOPE>`;
    }
    if (body.includes('WATCMaiLedgers')) return `<ENVELOPE><DATA><COLLECTION>${tally.ledgers.map(ledgerXml).join('')}</COLLECTION></DATA></ENVELOPE>`;
    if (body.includes('WATCMaiGroups')) return GROUPS_XML.replace('</COLLECTION>', `${othersRows('GROUP')}</COLLECTION>`);
    if (body.includes('WATCMaiItems')) return `<ENVELOPE><DATA><COLLECTION>${tally.items.map(itemXml).join('')}</COLLECTION></DATA></ENVELOPE>`;
    if (body.includes('WATCMaiStockGroups')) return othersXml('STOCKGROUP', '<STOCKGROUP NAME="Cement"></STOCKGROUP>');
    if (body.includes('WATCMaiUnits')) return othersXml('UNIT', '<UNIT NAME="bag"></UNIT><UNIT NAME="Nos"></UNIT><UNIT NAME="kg"></UNIT>');
    if (body.includes('WATCMaiStockCategories')) return othersXml('STOCKCATEGORY');
    if (body.includes('WATCMaiGodowns')) return othersXml('GODOWN', '<GODOWN NAME="Main Location"></GODOWN>');
    if (body.includes('WATCMaiCostCategories')) return othersXml('COSTCATEGORY', '<COSTCATEGORY NAME="Primary Cost Category"></COSTCATEGORY>');
    if (body.includes('WATCMaiCostCentres')) return othersXml('COSTCENTRE');
    if (body.includes('WATCMaiCompany')) return `<ENVELOPE><DATA><COLLECTION><COMPANY NAME="Test"><BOOKSFROM>20260401</BOOKSFROM>${tally.features}${tally.altMstId ? `<ALTMSTID>${tally.altMstId}</ALTMSTID>` : ''}</COMPANY></COLLECTION></DATA></ENVELOPE>`;
    if (body.includes('<ID>All Masters</ID>')) {
      tally.imports.push(body);
      const alter = body.match(/<([A-Z]+) NAME="([^"]+)" ACTION="Alter">/);
      if (alter && !tally.reject) {
        const list = alter[1] === 'LEDGER' ? tally.ledgers : alter[1] === 'STOCKITEM' ? tally.items : tally.others;
        const m = list.find((x) => x.name === alter[2].replace(/&amp;/g, '&'));
        const renamed = body.match(/<NAME.LIST TYPE="String"><NAME>([^<]+)<\/NAME>/)?.[1];
        if (m && renamed) m.name = renamed.replace(/&amp;/g, '&');
        const parent = body.match(/<PARENT>([^<]+)<\/PARENT>/)?.[1];
        if (m && parent) m.parent = parent;
        if (tally.altMstId) tally.altMstId += 1;
        return '<RESPONSE><CREATED>0</CREATED><ALTERED>1</ALTERED><ERRORS>0</ERRORS></RESPONSE>';
      }
      if (tally.reject) return `<RESPONSE><CREATED>0</CREATED><ERRORS>1</ERRORS><LINEERROR>${tally.reject}</LINEERROR></RESPONSE>`;
      const name = body.match(/<([A-Z]+) NAME="([^"]+)" ACTION="Create">/);
      const parent = body.match(/<PARENT>([^<]+)<\/PARENT>/)?.[1] ?? '';
      if (!['LEDGER', 'STOCKITEM'].includes(name[1])) tally.others.push({ tag: name[1], name: name[2], parent, category: body.match(/<CATEGORY>([^<]+)<\/CATEGORY>/)?.[1] ?? '' });
      else if (name[1] === 'LEDGER') tally.ledgers.push({ name: name[2].replace(/&amp;/g, '&'), parent, gstin: body.match(/<GSTIN>([^<]+)<\/GSTIN>/)?.[1] ?? '' });
      else tally.items.push({ name: name[2], unit: body.match(/<BASEUNITS>([^<]+)</)[1] });
      if (tally.altMstId) tally.altMstId += 1;
      return '<RESPONSE><CREATED>1</CREATED><ALTERED>0</ALTERED><ERRORS>0</ERRORS></RESPONSE>';
    }
    throw new Error(`unexpected Tally request: ${body.slice(0, 200)}`);
  },
};

// ---------------------------------------------------------------- fake WhatsApp / AI
const sent = [];
let seq = 0;
const presence = [];
const socket = {
  sendPresenceUpdate: async (state, jid) => {
    presence.push({ state, jid });
  },
  sendMessage: async (jid, content) => {
    sent.push({ jid, text: content.text });
    return { key: { id: `OUT${++seq}` } };
  },
  groupFetchAllParticipating: async () => ({ [GROUP]: { id: GROUP, subject: 'Accounts Team' } }),
};
const whatsapp = new EventEmitter();
whatsapp.getSocket = (id) => (id === 'acc1' ? socket : null);

const ai = {
  calls: [],
  answer: null,
  get: async () => ({ apiKey: { saved: true }, model: { name: 'gpt-6' } }),
  chatJson: async (_c, messages) => {
    ai.calls.push(messages);
    return { text: JSON.stringify(ai.answer(ai.calls.length, messages)) };
  },
};

const router = new MessageRouter();
const passedOn = [];
const queue = new ActionQueue();
const svc = new MasterAiService();
let clock = new Date(2026, 11, 10, 11, 0, 0).getTime();
const advance = (ms) => (clock += ms);

async function send(text, { from = RAMESH, group = null, name = 'Ramesh', photo = false, quote = null } = {}) {
  const key = group ? { remoteJid: group, participant: `${from}@s.whatsapp.net`, fromMe: false, id: `IN${++seq}` } : { remoteJid: `${from}@s.whatsapp.net`, fromMe: false, id: `IN${++seq}` };
  const message = photo
    ? { imageMessage: { caption: text, mimetype: 'image/jpeg' } }
    : quote
      ? { extendedTextMessage: { text, contextInfo: { stanzaId: 'OUT-Q', quotedMessage: { conversation: quote } } } }
      : { conversation: text };
  await router.dispatch({ accountId: 'acc1', socket, upsert: { type: 'notify', messages: [{ key, message, pushName: name, messageTimestamp: Math.floor(clock / 1000) }] } });
}
async function drain({ wait = 61_000, rounds = 8 } = {}) {
  advance(wait);
  for (let i = 0; i < rounds; i += 1) await queue.tick();
}
const toRamesh = () => sent.filter((s) => s.jid === `${RAMESH}@s.whatsapp.net`).map((s) => s.text);
const lastEntry = () => store.listEntries('c1', { limit: 1 }).rows[0];

before(() => {
  openTempDb();
  addCompany('c1', 'Test');
  insertAccount({ id: 'acc1', label: 'Office', companyId: 'c1' });
  updateAccount('acc1', { phoneNumber: '917079538203' });
  queue.init({ whatsappReady: (id) => (id === 'acc1' ? null : 'Waiting for WhatsApp: not connected.'), tallyReady: () => null, now: () => clock, start: false });
  svc.init({ tallyClient, getTallyConfig: () => ({ host: 'localhost', port: 9000 }), whatsapp, router, ai, queue, now: () => clock, start: false });
  router.register('after', (msg) => (passedOn.push(msg.text), true));
});

beforeEach(async () => {
  getDb().exec("DELETE FROM mai_entries; DELETE FROM mai_messages; DELETE FROM mai_log; DELETE FROM mai_senders; DELETE FROM vai_senders; DELETE FROM action_queue; DELETE FROM sqlite_sequence WHERE name = 'mai_entries'");
  Object.assign(tally, { up: true, imports: [], ledgers: BASE_LEDGERS.map((l) => ({ ...l })), items: [{ name: 'Cement OPC 53', unit: 'bag' }], others: [], features: '', reject: null, altMstId: null, reads: [] });
  sent.length = 0;
  presence.length = 0;
  passedOn.length = 0;
  ai.calls.length = 0;
  await svc.saveSettings('c1', { enabled: true });
  await svc.saveSender('c1', { kind: 'number', target: '9000000001', name: 'Ramesh', types: ['party', 'ledger', 'item'], history: 4, confirm: true });
  advance(3_600_000);
});

const party = { action: 'master', type: 'party', name: 'Verma Electricals', group: 'Sundry Debtors', gstin: GSTIN, state: '', address: ['12 Main Road', 'Karol Bagh'], pincode: '110005', mobile: '+91 98111 22334', creditDays: 30, summary: 'new customer' };

// ---------------------------------------------------------------- tests

test('party ledger: AI -> checked -> summary -> OK -> created in Tally (standard tags), only Create', async () => {
  ai.answer = () => party;
  await send('New customer Verma Electricals GST 07ABCDE1234F1Z2, 12 Main Road Karol Bagh 110005, 9811122334, 30 days credit');
  await drain();
  const e = lastEntry();
  assert.equal(e.status, 'confirming');
  assert.equal(e.data.state, 'Delhi', 'state from the GSTIN');
  assert.equal(e.data.pan, 'ABCDE1234F', 'PAN from the GSTIN');
  assert.equal(e.data.mobile, '9811122334');
  const summary = toRamesh().at(-1);
  assert.match(summary, /Please check MAI-000001:\nParty ledger – Verma Electricals\nGroup: Sundry Debtors\nGSTIN: 07ABCDE1234F1Z2 \(Regular\)\nState: Delhi · PIN 110005/);
  assert.match(summary, /Bill-wise: Yes · Credit period: 30 days[\s\S]*Reply OK/);
  assert.equal(tally.imports.length, 0, 'nothing in Tally before OK');

  await send('OK');
  await drain();
  assert.equal(tally.imports.length, 1);
  const xml = tally.imports[0];
  assert.match(xml, /<LEDGER NAME="Verma Electricals" ACTION="Create">/);
  assert.doesNotMatch(xml, /ACTION="Alter"|ACTION="Delete"/);
  assert.match(xml, /<PARENT>Sundry Debtors<\/PARENT>/);
  assert.match(xml, /<ISBILLWISEON>Yes<\/ISBILLWISEON>/);
  assert.match(xml, /<BILLCREDITPERIOD>30 Days<\/BILLCREDITPERIOD>/);
  assert.doesNotMatch(xml, /<PARTYGSTIN>/, 'TallyPrime 3+: GST only in the dated list');
  assert.match(xml, /<LEDSTATENAME>Delhi<\/LEDSTATENAME>/);
  assert.match(xml, /<LEDMAILINGDETAILS.LIST>[\s\S]*<MAILINGNAME>Verma Electricals<\/MAILINGNAME>[\s\S]*<PINCODE>110005<\/PINCODE>/);
  assert.match(xml, /<LEDGSTREGDETAILS.LIST>\s*<APPLICABLEFROM>20260401<\/APPLICABLEFROM>\s*<GSTREGISTRATIONTYPE>Regular<\/GSTREGISTRATIONTYPE>[\s\S]*<STATE>Delhi<\/STATE>[\s\S]*<GSTIN>07ABCDE1234F1Z2<\/GSTIN>/);
  assert.match(xml, /<INCOMETAXNUMBER>ABCDE1234F<\/INCOMETAXNUMBER>/);
  assert.match(xml, /<ADDRESS>12 Main Road<\/ADDRESS><ADDRESS>Karol Bagh<\/ADDRESS>/);
  assert.equal(lastEntry().status, 'created');
  assert.match(toRamesh().at(-1), /✅ MAI-000001: Ledger "Verma Electricals" created in Tally \(Sundry Debtors\)\./);
  assert.equal(passedOn.length, 0);
});

test('Tally reads: only the lists the work needs; remembered while Tally has not changed (ALTMSTID)', async () => {
  tally.altMstId = 500;
  await svc.saveSender('c1', { ...store.listSenders('c1')[0], types: ['party', 'ledger'] });
  ai.answer = () => party;
  await send('New customer Verma Electricals GST 07ABCDE1234F1Z2, 12 Main Road Karol Bagh 110005, 9811122334, 30 days credit');
  await drain();
  assert.equal(lastEntry().status, 'confirming');
  const lists = tally.reads.filter((r) => r !== 'WATCMaiCompany');
  assert.deepEqual([...new Set(lists)].sort(), ['WATCMaiGroups', 'WATCMaiLedgers'], 'a ledger sender: ledgers + groups only (no items, units, godowns ...)');

  tally.reads.length = 0;
  await send('OK');
  await drain();
  assert.equal(lastEntry().status, 'created');
  assert.deepEqual(tally.reads.filter((r) => r !== 'WATCMaiCompany'), ['WATCMaiLedgers'], 'OK -> create: nothing read again before; after it only the ledgers');
  assert.ok(tally.reads.filter((r) => r === 'WATCMaiCompany').length <= 2, 'one small company read per step');

  // The next ledger: Tally unchanged since -> everything from memory.
  tally.reads.length = 0;
  ai.answer = () => ({ ...party, name: 'Kapoor Stores', gstin: '', state: 'Delhi' });
  await send('New customer Kapoor Stores Delhi');
  await drain();
  assert.equal(lastEntry().status, 'confirming');
  assert.deepEqual(tally.reads.filter((r) => r !== 'WATCMaiCompany'), [], 'nothing read again');

  // Someone makes a ledger in Tally by hand: ALTMSTID moves -> read again, and it is seen.
  tally.ledgers.push({ name: 'Kapoor Stores', parent: 'Sundry Debtors' });
  tally.altMstId += 1;
  tally.reads.length = 0;
  await send('OK');
  await drain();
  assert.ok(tally.reads.includes('WATCMaiLedgers'), 'read again after the change in Tally');
  assert.equal(tally.imports.length, 1, 'not created twice');
  assert.match(toRamesh().at(-1), /Kapoor Stores" already exists in Tally/);
});

test('"typing..." shows in the WhatsApp chat of the sender while the AI reads, and stops after', async () => {
  let duringAi = null;
  ai.answer = () => {
    duringAi = presence.map((p) => p.state);
    return party;
  };
  await send('New customer Verma Electricals GST 07ABCDE1234F1Z2, 12 Main Road Karol Bagh 110005, 9811122334, 30 days credit');
  await drain();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(duringAi, ['composing'], 'typing... while the AI reads');
  assert.equal(presence.at(-1).state, 'paused', 'typing stops after');
  assert.ok(presence.every((p) => p.jid === `${RAMESH}@s.whatsapp.net`), 'in the chat of the sender');
  assert.equal(lastEntry().status, 'confirming', 'the master works as before');
});

test('group with a note ("Sundry Debtors [customers]") is found; the AI gets the groups by heading', async () => {
  let sent = '';
  ai.answer = (_n, messages) => {
    sent = messages.at(-1).content;
    return { ...party, group: 'Sundry Debtors [customers]' };
  };
  await send('New customer Verma Electricals GST 07ABCDE1234F1Z2');
  await drain();
  assert.equal(lastEntry().status, 'confirming');
  assert.equal(lastEntry().data.group, 'Sundry Debtors');
  assert.match(sent, /GROUPS - customers \(Sundry Debtors and its sub-groups\):\n- Delhi Customers\n- Sundry Debtors\n/);
  assert.doesNotMatch(sent, /\[customers\]/);
});

test('already in Tally (name, case / spaces / M/s, alias, group name, GSTIN): never created, sender told', async () => {
  const cases = [
    [{ ...party, name: 'm/s  sharma traders.', gstin: '' , state: 'Delhi' }, /Ledger "m\/s sharma traders\." already exists in Tally as "Sharma Traders" \(Sundry Debtors\)/],
    [{ ...party, name: 'ST', gstin: '', state: 'Delhi' }, /already exists in Tally as an alias of "Sharma Traders"/],
    [{ ...party, name: 'Indirect Expenses', gstin: '', state: 'Delhi' }, /Group "Indirect Expenses" already exists in Tally/],
    [{ ...party, name: 'Gupta Hardware Store', gstin: GSTIN_UP }, /GSTIN 09PQRST5678K1Z0 is already in ledger "Gupta Hardware"/],
  ];
  for (const [answer, why] of cases) {
    ai.answer = () => answer;
    await send(`new party ${answer.name}`);
    await drain();
    const e = lastEntry();
    assert.equal(e.status, 'exists', answer.name);
    assert.match(toRamesh().at(-1), why);
    assert.match(toRamesh().at(-1), /Nothing was created\.$/);
  }
  assert.equal(tally.imports.length, 0);
});

test('almost the same name -> asked; NEW creates it, the next one CANCEL', async () => {
  ai.answer = () => ({ ...party, name: 'Sharma Trader', gstin: '', state: 'UP' });
  await send('new party Sharma Trader, UP');
  await drain();
  assert.equal(lastEntry().status, 'collecting');
  assert.match(toRamesh().at(-1), /A similar ledger is already in Tally: Sharma Traders\.\nIf it is a different one, reply NEW to create it; otherwise reply CANCEL\./);
  const calls = ai.calls.length;
  await send('new');
  await drain();
  assert.equal(ai.calls.length, calls, 'NEW is not sent to the AI');
  assert.equal(lastEntry().status, 'confirming');
  assert.match(toRamesh().at(-1), /Party ledger – Sharma Trader[\s\S]*GST: Unregistered\/Consumer\nState: Uttar Pradesh/);
  await send('ok');
  await drain();
  assert.equal(lastEntry().status, 'created');
  assert.match(tally.imports[0], /<GSTREGISTRATIONTYPE>Unregistered\/Consumer<\/GSTREGISTRATIONTYPE>/);
});

test('missing / wrong details are asked: group, state, GSTIN check digit, unit', async () => {
  ai.answer = (n) =>
    [
      { action: 'master', type: 'party', name: 'Kapoor & Sons', group: '', gstin: '', state: '' },
      { action: 'master', type: 'party', name: 'Kapoor & Sons', group: 'Sundry Creditors', gstin: '07ABCDE1234F1Z9', state: '' },
      { action: 'master', type: 'party', name: 'Kapoor & Sons', group: 'Sundry Creditors', gstin: GSTIN, state: 'Maharashtra' },
      { action: 'master', type: 'party', name: 'Kapoor & Sons', group: 'Sundry Creditors', gstin: GSTIN, state: 'Delhi' },
    ][n - 1];
  await send('new supplier Kapoor & Sons');
  await drain();
  assert.match(toRamesh().at(-1), /Is Kapoor & Sons a customer \(Sundry Debtors\) or a supplier \(Sundry Creditors\)\?\nPlease send the state of Kapoor & Sons \(or its GSTIN\)\./);
  await send('supplier, gst 07ABCDE1234F1Z9');
  await drain();
  assert.match(toRamesh().at(-1), /GSTIN "07ABCDE1234F1Z9" is not valid\. Please check it\./);
  await send('07ABCDE1234F1Z2 maharashtra');
  await drain();
  assert.match(toRamesh().at(-1), /The GSTIN is from Delhi, but the state sent is Maharashtra\. Which is right\?/);
  await send('delhi');
  await drain();
  assert.equal(lastEntry().status, 'confirming');
  await send('OK');
  await drain();
  assert.match(tally.imports[0], /<LEDGER NAME="Kapoor &amp; Sons" ACTION="Create">[\s\S]*<PARENT>Sundry Creditors<\/PARENT>/);
});

test('stock item: unit and stock group from Tally, GST details; duplicate item refused', async () => {
  ai.answer = (n) =>
    n === 1
      ? { action: 'master', type: 'item', name: 'Cement PPC', group: 'Cement', unit: 'bags', hsn: '2523', gstRate: 28, rate: 380 }
      : { action: 'master', type: 'item', name: 'Cement PPC', group: 'Cement', unit: 'bag', hsn: '2523', gstRate: 28, rate: 380 };
  await send('new item Cement PPC bag hsn 2523 gst 28 rate 380');
  await drain();
  assert.match(toRamesh().at(-1), /Unit "bags" is not in Tally\. Units: bag, kg, Nos\./);
  await send('bag');
  await drain();
  assert.match(toRamesh().at(-1), /Stock item – Cement PPC\nUnit: bag\nStock group: Cement\nHSN: 2523\nGST: 28%\nSelling rate: ₹380/);
  await send('OK');
  await drain();
  const xml = tally.imports[0];
  assert.match(xml, /<STOCKITEM NAME="Cement PPC" ACTION="Create">[\s\S]*<PARENT>Cement<\/PARENT>[\s\S]*<BASEUNITS>bag<\/BASEUNITS>/);
  assert.match(xml, /<HSNCODE>2523<\/HSNCODE>[\s\S]*<GSTRATEDUTYHEAD>CGST<\/GSTRATEDUTYHEAD><GSTRATEVALUATIONTYPE>Based on Value<\/GSTRATEVALUATIONTYPE><GSTRATE>14<\/GSTRATE>[\s\S]*<GSTRATEDUTYHEAD>IGST<\/GSTRATEDUTYHEAD><GSTRATEVALUATIONTYPE>Based on Value<\/GSTRATEVALUATIONTYPE><GSTRATE>28<\/GSTRATE>/);
  assert.match(xml, /<RATE>380\.00\/bag<\/RATE>/);
  assert.match(toRamesh().at(-1), /✅ MAI-000001: Stock item "Cement PPC" created in Tally \(Cement\)\./);

  ai.answer = () => ({ action: 'master', type: 'item', name: 'cement opc 53', unit: 'bag' });
  await send('new item cement opc 53');
  await drain();
  assert.equal(lastEntry().status, 'exists');
  assert.match(toRamesh().at(-1), /Stock item "cement opc 53" already exists in Tally as "Cement OPC 53"/);
});

test('made in Tally meanwhile (after OK): checked again before creating -> already exists', async () => {
  ai.answer = () => party;
  await send('new customer Verma Electricals');
  await drain();
  assert.equal(lastEntry().status, 'confirming');
  tally.ledgers.push({ name: 'Verma Electricals', parent: 'Sundry Debtors' }); // someone made it by hand
  advance(3 * 60_000);
  await send('OK');
  await drain();
  assert.equal(tally.imports.length, 0, 'not sent to Tally');
  assert.equal(lastEntry().status, 'exists');
  assert.match(toRamesh().at(-1), /⚠️ MAI-000001: Ledger "Verma Electricals" already exists in Tally \(Sundry Debtors\)\. Nothing was created\./);
});

test('Tally itself says "already exists": not Failed, the sender is told', async () => {
  ai.answer = () => ({ ...party, confirm: false });
  await svc.saveSender('c1', { ...store.listSenders('c1')[0], confirm: false });
  tally.reject = "Ledger 'Verma Electricals' already exists";
  await send('new customer Verma Electricals');
  await drain();
  assert.equal(lastEntry().status, 'exists');
  assert.match(toRamesh().at(-1), /already exists in Tally/);
});

test('Tally down while creating: waits, then created once', async () => {
  ai.answer = () => party;
  await send('new customer Verma Electricals');
  await drain();
  tally.up = false;
  await send('OK');
  await drain();
  assert.equal(lastEntry().status, 'queued', 'waits for Tally, not Failed');
  tally.up = true;
  await drain();
  assert.equal(lastEntry().status, 'created');
  assert.equal(tally.imports.length, 1);
});

test('sender control: types allowed, ON/OFF, company OFF, photo not read, not in Voucher with AI too', async () => {
  // only stock items for this sender
  await svc.saveSender('c1', { ...store.listSenders('c1')[0], types: ['item'] });
  ai.answer = () => party;
  await send('new customer Verma Electricals');
  await drain();
  assert.match(toRamesh().at(-1), /This chat can create only: Stock item\./);
  assert.equal(tally.imports.length, 0);

  // sender OFF -> passed on, not read
  await svc.saveSender('c1', { ...store.listSenders('c1')[0], enabled: false });
  await send('new item X');
  assert.deepEqual(passedOn, ['new item X']);
  await svc.saveSender('c1', { ...store.listSenders('c1')[0], enabled: true });
  // company OFF
  await svc.saveSettings('c1', { enabled: false });
  await send('new item Y');
  assert.deepEqual(passedOn, ['new item X', 'new item Y']);
  await svc.saveSettings('c1', { enabled: true });

  // a photo: asked to type
  await send('', { photo: true });
  await drain({ wait: 1_000 });
  assert.match(toRamesh().at(-1), /Photos are not read for masters\. Please type the details/);

  // approval replies are left to Voucher Approval
  await send('APR-000012 yes');
  assert.equal(passedOn.at(-1), 'APR-000012 yes');

  // one chat cannot be in Voucher with AI and Master with AI
  vaiStore.saveSender('c1', null, { kind: 'number', target: SURESH, name: 'Suresh', accountId: 'acc1', enabled: true, voucherType: 'Sales', voucherBase: 'Sales', prompt: null, history: 4, confirm: true, createAs: 'optional' });
  await assert.rejects(svc.saveSender('c1', { kind: 'number', target: SURESH, types: ['party'] }), /is a sender in Voucher with AI \(Suresh\)/);
  await assert.rejects(svc.saveSender('c1', { kind: 'number', target: '9111111111', types: [] }), /Choose what this sender may create/);
});

test('group: two members at the same time -> own master each, own OK', async () => {
  await svc.saveSender('c1', { kind: 'group', target: GROUP, name: 'Accounts Team', types: ['party', 'item'], confirm: true });
  ai.answer = (_n, messages) => {
    const chat = messages[1].content;
    if (/\[NEW\].*Cement PPC/.test(chat)) return { action: 'master', type: 'item', name: 'Cement PPC', unit: 'bag' };
    return party;
  };
  await send('new customer Verma Electricals 07ABCDE1234F1Z2', { from: RAMESH, group: GROUP, name: 'Ramesh' });
  await send('new item Cement PPC bag', { from: SURESH, group: GROUP, name: 'Suresh' });
  await drain();
  const rows = store.listEntries('c1', { limit: 5 }).rows;
  assert.equal(rows.length, 2);
  assert.ok(rows.every((e) => e.status === 'confirming'));
  const inGroup = sent.filter((m) => m.jid === GROUP).map((m) => m.text);
  assert.ok(inGroup.some((t) => /^👤 Ramesh\nPlease check MAI-00000\d:\nParty ledger – Verma Electricals/.test(t)));
  assert.ok(inGroup.some((t) => /^👤 Suresh\nPlease check MAI-00000\d:\nStock item – Cement PPC/.test(t)));
  await send('OK', { from: SURESH, group: GROUP, name: 'Suresh' });
  await drain();
  assert.equal(tally.imports.length, 1);
  assert.match(tally.imports[0], /STOCKITEM NAME="Cement PPC"/);
  const byMember = (m) => store.listEntries('c1', { limit: 5 }).rows.find((e) => e.member === m);
  assert.equal(byMember(SURESH).status, 'created');
  assert.equal(byMember(RAMESH).status, 'confirming');
  const list = svc.listEntries('c1');
  assert.ok(list.rows.some((e) => e.senderName === 'Accounts Team · Ramesh'));
});

test('no reply for 2 hours while details are missing -> cancelled by AI', async () => {
  ai.answer = () => ({ action: 'ask', type: 'party', name: 'Verma Electricals', question: 'Customer or supplier?' });
  await send('new party Verma Electricals');
  await drain();
  assert.equal(lastEntry().status, 'collecting');
  advance(2 * 60 * 60_000 + 60_000);
  assert.equal(await svc.cancelIdle(), 1);
  await drain({ wait: 1_000 });
  assert.equal(lastEntry().status, 'cancelled');
  assert.match(toRamesh().at(-1), /❌ MAI-000001 cancelled by AI: no reply for 2 hours and the master details were not complete/);
});

const entries = () => store.listEntries('c1', { limit: 20 }).rows.sort((a, b) => a.id - b.id);
const ledgerOf = (name) => ({ action: 'master', type: 'ledger', name, group: 'Indirect Expenses', summary: name });

test('several masters in one message: one MAI each; "OK MAI-2" creates one; plain OK asks; ALL creates the rest', async () => {
  ai.answer = () => ({ masters: [ledgerOf('Rent'), ledgerOf('Electricity'), ledgerOf('Telephone')] });
  await send('ledgers Rent, Electricity, Telephone under Indirect Expenses');
  await drain();
  assert.deepEqual(entries().map((e) => [e.code, e.name, e.status]), [
    ['MAI-000001', 'Rent', 'confirming'],
    ['MAI-000002', 'Electricity', 'confirming'],
    ['MAI-000003', 'Telephone', 'confirming'],
  ]);
  assert.match(toRamesh().at(-1), /Please check MAI-000003:[\s\S]*3 masters are waiting\. To create this one: reply to this message with OK \(or send OK MAI-000003\); ALL creates all of them\./);
  const calls = ai.calls.length;
  await send('OK MAI-000002');
  await drain();
  assert.equal(ai.calls.length, calls, 'OK is not sent to the AI');
  assert.equal(tally.imports.length, 1);
  assert.match(tally.imports[0], /<LEDGER NAME="Electricity" ACTION="Create">/);
  assert.deepEqual(entries().map((e) => e.status), ['confirming', 'created', 'confirming']);
  await send('ok');
  await drain();
  assert.equal(tally.imports.length, 1, 'plain OK with 2 waiting: nothing created');
  assert.match(toRamesh().at(-1), /2 masters are waiting for OK:\n• MAI-000001 – Other ledger Rent\n• MAI-000003 – Other ledger Telephone\n\nReply ALL to create all of them, or OK MAI-000001 \(or reply to its message with OK\) for only one\./);
  assert.equal(ai.calls.length, calls, 'not sent to the AI');
  await send('sab ok');
  await drain();
  assert.deepEqual(entries().map((e) => e.status), ['created', 'created', 'created']);
  assert.equal(tally.imports.length, 3);
});

test('only one master waiting: plain OK (not a reply) creates it', async () => {
  ai.answer = () => ({ masters: [ledgerOf('Rent')] });
  await send('Rent ledger Indirect Expenses');
  await drain();
  await send('ok');
  await drain();
  assert.equal(lastEntry().status, 'created');
  assert.equal(isAllWord('teeno bana do'), true);
  assert.equal(isAllWord('sab ki unit Pcs'), false);
});

test('OK as a WhatsApp reply to one summary creates only that master; changes as a reply go to it', async () => {
  ai.answer = (n) =>
    n === 1
      ? { masters: [ledgerOf('Rent'), ledgerOf('Electricity'), ledgerOf('Telephone')] }
      : { masters: [{ ...ledgerOf('Telephone'), ref: 'MAI-000003', name: 'Telephone Expenses' }] };
  await send('ledgers Rent, Electricity, Telephone under Indirect Expenses');
  await drain();
  const summaries = toRamesh();
  const second = summaries.find((t) => t.startsWith('Please check MAI-000002'));
  await send('ok', { quote: second });
  await drain();
  assert.equal(tally.imports.length, 1, 'only the quoted master');
  assert.match(tally.imports[0], /<LEDGER NAME="Electricity" ACTION="Create">/);
  assert.deepEqual(entries().map((e) => e.status), ['confirming', 'created', 'confirming']);
  // A change sent as a reply: the AI is told which master it is about.
  await send('naam Telephone Expenses kar do', { quote: summaries.find((t) => t.startsWith('Please check MAI-000003')) });
  await drain();
  assert.match(ai.calls.at(-1).at(-1).content, /\[reply to MAI-000003\] naam Telephone Expenses kar do/);
  assert.equal(entries()[2].name, 'Telephone Expenses');
  assert.equal(entries()[0].status, 'confirming', 'the others wait');
});

test('"1 unit" / "default unit" is not a unit name: the only unit in Tally is used', async () => {
  tally.items = [];
  ai.answer = () => ({ action: 'master', type: 'item', name: 'Tally Gold', unit: 'unit', rate: 30000 });
  await send('item Tally Gold default 1 unit, rate 30000');
  await drain();
  assert.match(toRamesh().at(-1), /Please send the unit of Tally Gold \(bag, kg, Nos\)/, 'several units in Tally: asked');
});

test('details for one of several open masters go to that one (ref); CANCEL with a code', async () => {
  const kapoor = { action: 'ask', type: 'party', name: 'Kapoor & Sons', group: 'Sundry Creditors', question: 'State?' };
  const mehta = { action: 'ask', type: 'party', name: 'Mehta Bros', group: 'Sundry Debtors', question: 'State?' };
  ai.answer = (n) => (n === 1 ? { masters: [kapoor, mehta] } : { masters: [{ ...mehta, ref: 'MAI-000002', action: 'master', state: 'Punjab' }] });
  await send('supplier Kapoor & Sons, customer Mehta Bros');
  await drain();
  assert.deepEqual(entries().map((e) => e.status), ['collecting', 'collecting']);
  await send('Mehta Punjab se hai');
  await drain();
  const sentToAi = ai.calls.at(-1).at(-1).content;
  assert.match(sentToAi, /OPEN MASTERS:\n- MAI-000001 - waiting for details[\s\S]*- MAI-000002 - waiting for details/);
  assert.deepEqual(entries().map((e) => e.status), ['collecting', 'confirming']);
  assert.equal(entries()[1].data.state, 'Punjab');
  await send('cancel MAI-000001');
  await drain();
  assert.deepEqual(entries().map((e) => e.status), ['cancelled', 'confirming']);
});

test("company features: GST off -> no GST details asked or sent; bill-wise off; inventory off -> no stock item", async () => {
  tally.features = '<ISGSTON>No</ISGSTON><ISBILLWISEON>No</ISBILLWISEON><ISINVENTORYON>No</ISINVENTORYON>';
  ai.answer = (n) =>
    n === 1
      ? { action: 'master', type: 'party', name: 'Local Buyer', group: 'Sundry Debtors', creditDays: 15 }
      : { action: 'master', type: 'item', name: 'Sand', unit: 'bag' };
  await send('customer Local Buyer');
  await drain();
  assert.equal(lastEntry().status, 'confirming', 'no state / GSTIN asked when GST is off');
  assert.match(toRamesh().at(-1), /Bill-wise: No/);
  assert.match(ai.calls[0].at(-1).content, /COMPANY: GST off; bill-wise off; inventory off/);
  await send('ok');
  await drain();
  assert.doesNotMatch(tally.imports[0], /LEDGSTREGDETAILS|GSTREGISTRATIONTYPE|BILLCREDITPERIOD/);
  assert.match(tally.imports[0], /<ISBILLWISEON>No<\/ISBILLWISEON>/);
  await send('item Sand, bag');
  await drain();
  assert.match(toRamesh().at(-1), /Inventory is off in this company/);
});

test('GST tax ledger under Duties & Taxes: type of duty GST + duty head (Tally rule)', async () => {
  ai.answer = () => ({ action: 'master', type: 'ledger', name: 'CGST', group: 'Duties & Taxes', gstRate: 9 });
  await send('CGST ledger banao duties and taxes mein 9%');
  await drain();
  assert.match(toRamesh().at(-1), /Group: Duties & Taxes\nType of duty: GST · Central Tax · 9%/);
  await send('ok');
  await drain();
  assert.match(tally.imports[0], /<TAXTYPE>GST<\/TAXTYPE><GSTDUTYHEAD>Central Tax<\/GSTDUTYHEAD><RATEOFTAXCALCULATION>9<\/RATEOFTAXCALCULATION>/);
});

test('other masters: group, stock group, unit, godown, cost centre; checked like Tally', async () => {
  getDb().exec('DELETE FROM mai_senders');
  const types = ['party', 'ledger', 'group', 'item', 'stockGroup', 'stockCategory', 'unit', 'godown', 'costCategory', 'costCentre'];
  await svc.saveSender('c1', { kind: 'number', target: '9000000001', name: 'Ramesh', types, history: 4, confirm: false });
  ai.answer = (n) =>
    n === 1
      ? {
          masters: [
            { action: 'master', type: 'group', name: 'Office Expenses', group: 'Indirect Expenses' },
            { action: 'master', type: 'stockGroup', name: 'Steel', group: '' },
            { action: 'master', type: 'unit', name: 'box', formalName: 'Boxes', decimals: 0 },
            { action: 'master', type: 'godown', name: 'Shop Godown', group: 'Main Location' },
            { action: 'master', type: 'costCentre', name: 'Delhi Branch' },
          ],
        }
      : { masters: [{ action: 'master', type: 'unit', name: 'KG' }, { action: 'master', type: 'group', name: 'Loose Group' }] };
  await send('create group Office Expenses, stock group Steel, unit box, godown Shop Godown, cost centre Delhi Branch');
  await drain();
  assert.deepEqual(entries().map((e) => e.status), ['created', 'created', 'created', 'created', 'created']);
  const xml = tally.imports.join('\n');
  assert.match(xml, /<GROUP NAME="Office Expenses" ACTION="Create">[\s\S]*?<PARENT>Indirect Expenses<\/PARENT>/);
  assert.match(xml, /<STOCKGROUP NAME="Steel" ACTION="Create">[\s\S]*?<ISADDABLE>Yes<\/ISADDABLE>/);
  assert.match(xml, /<UNIT NAME="box" ACTION="Create">\s*<NAME>box<\/NAME>\s*<ISSIMPLEUNIT>Yes<\/ISSIMPLEUNIT>\s*<ORIGINALNAME>Boxes<\/ORIGINALNAME>\s*<DECIMALPLACES>0<\/DECIMALPLACES>/);
  assert.match(xml, /<GODOWN NAME="Shop Godown" ACTION="Create">[\s\S]*?<PARENT>Main Location<\/PARENT>/);
  assert.match(xml, /<COSTCENTRE NAME="Delhi Branch" ACTION="Create">[\s\S]*?<CATEGORY>Primary Cost Category<\/CATEGORY>/);
  assert.match(toRamesh().join('\n'), /✅ MAI-000002: Stock group "Steel" created in Tally\./);
  // Unit "KG" is "kg" already; a group needs its parent group.
  await send('unit KG and group Loose Group');
  await drain();
  assert.match(toRamesh().join('\n'), /⚠️ MAI-000006: Unit "KG" already exists in Tally as "kg"\. Nothing was created\./);
  assert.match(toRamesh().at(-1), /Under which group should "Loose Group" be created\?/);
  assert.equal(tally.imports.length, 5);
});

test('XML in the format of this Tally: HSN / GST "Specify Details Here", legacy releases, company features', () => {
  const item = createMasterXml('Test', { type: 'item', name: 'Cement', unit: 'bag', hsn: '2523', gstRate: 28 }, { booksFrom: '20260401' });
  assert.match(item, /<GSTAPPLICABLE>&#4; Applicable<\/GSTAPPLICABLE>\s*<GSTTYPEOFSUPPLY>Goods<\/GSTTYPEOFSUPPLY>/);
  assert.match(item, /<HSNDETAILS.LIST>\s*<APPLICABLEFROM>20260401<\/APPLICABLEFROM>\s*<SRCOFHSNDETAILS>Specify Details Here<\/SRCOFHSNDETAILS>\s*<HSNCODE>2523<\/HSNCODE>/);
  assert.match(item, /<GSTDETAILS.LIST>[\s\S]*<SRCOFGSTDETAILS>Specify Details Here<\/SRCOFGSTDETAILS>[\s\S]*<GSTRATE>28<\/GSTRATE>/);
  const plainItem = createMasterXml('Test', { type: 'item', name: 'Sand', unit: 'bag' }, { booksFrom: '20260401' });
  assert.doesNotMatch(plainItem, /GSTDETAILS|HSNDETAILS/, 'no details sent: Tally keeps "As per Company/Stock Group"');
  const legacy = createMasterXml('Test', { type: 'party', name: 'A', group: 'Sundry Debtors', registrationType: 'Unregistered/Consumer', state: 'Delhi' }, { format: 'legacy' });
  assert.match(legacy, /<GSTREGISTRATIONTYPE>Unregistered<\/GSTREGISTRATIONTYPE>/);
  assert.doesNotMatch(legacy, /LEDGSTREGDETAILS/);
  assert.equal(gstFormatOf('<ENVELOPE><DATA><LEDGER><LEDGSTREGDETAILS.LIST><APPLICABLEFROM>20260401</APPLICABLEFROM></LEDGSTREGDETAILS.LIST></LEDGER></DATA></ENVELOPE>'), 'dated');
  assert.equal(gstFormatOf('<ENVELOPE><DATA><LEDGER><PARTYGSTIN>07ABCDE1234F1Z2</PARTYGSTIN></LEDGER></DATA></ENVELOPE>'), 'legacy');
  assert.equal(gstFormatOf('<ENVELOPE><DATA></DATA></ENVELOPE>'), 'dated');
  assert.deepEqual(
    parseCompany('<ENVELOPE><DATA><COMPANY NAME="Test"><BOOKSFROM>20260401</BOOKSFROM><STATENAME>Delhi</STATENAME><ISGSTON>Yes</ISGSTON><ISBILLWISEON>No</ISBILLWISEON></COMPANY></DATA></ENVELOPE>', 'Test'),
    { booksFrom: '20260401', state: 'Delhi', gst: true, billWise: false, inventory: true, costCentres: true },
  );
  assert.deepEqual(codesIn('OK MAI-000003, mai 4'), { codes: ['MAI-000003', 'MAI-000004'], rest: 'OK' });
  assert.equal(dutyHeadOf('IGST 18%'), 'Integrated Tax');
  assert.equal(dutyHeadOf('Output SGST'), 'State Tax');
  assert.equal(parseAnswers('{"masters":[]}').length, 0);
  assert.equal(parseAnswers('{"action":"master","type":"unit","name":"kg"}')[0].type, 'unit');
});

const editSender = async (canEdit, confirm = true) => {
  getDb().exec('DELETE FROM mai_senders');
  await svc.saveSender('c1', { kind: 'number', target: '9000000001', name: 'Ramesh', types: ['party', 'ledger', 'item', 'group'], canEdit, history: 4, confirm });
};

test('edit without "May edit": ignored (nothing asked, nothing changed)', async () => {
  await editSender(false);
  ai.answer = () => ({ masters: [{ action: 'alter', type: 'party', target: 'Sharma Traders', mobile: '9822222222' }] });
  await send('Sharma Traders ka mobile 9822222222 kar do');
  await drain();
  assert.equal(entries().length, 0);
  assert.equal(toRamesh().length, 0);
  assert.equal(tally.imports.length, 0);
  assert.doesNotMatch(ai.calls[0][0].content, /EDIT an existing master/);
});

test('party edit (May edit): only the given fields, OK always asked, one Alter with the dated lists kept', async () => {
  await editSender(true, false); // creates directly - an edit still asks for OK
  ai.answer = () => ({ masters: [{ action: 'alter', type: 'party', target: 'sharma traders', name: 'Sharma Traders', address: ['5 New Road', 'Karol Bagh'], mobile: '+91 98222 22222' }] });
  await send('Sharma Traders ka address 5 New Road, Karol Bagh aur mobile 9822222222');
  await drain();
  assert.match(ai.calls[0][0].content, /EDIT an existing master/);
  const e = entries()[0];
  assert.equal(e.status, 'confirming');
  assert.equal((await svc.listEntries('c1', {})).rows[0].typeLabel, 'Edit · Party ledger');
  assert.deepEqual(Object.keys(e.data.changes), ['address', 'mobile'], 'the name was not changed');
  assert.match(toRamesh().at(-1), /EDIT Party ledger – Sharma Traders\nAddress: 5 New Road, Karol Bagh \(now: Old Road\)\nMobile: 9822222222 \(now: 9811111111\)\n\nReply OK to save this change in Tally/);
  assert.equal(tally.imports.length, 0);
  await send('ok');
  await drain();
  const xml = tally.imports[0];
  assert.match(xml, /<LEDGER NAME="Sharma Traders" ACTION="Alter">/);
  assert.doesNotMatch(xml, /ACTION="Create"|ACTION="Delete"|<PARENT>|LEDGSTREGDETAILS|<LANGUAGENAME.LIST>/);
  assert.match(xml, /<LEDGERMOBILE>9822222222<\/LEDGERMOBILE>/);
  assert.match(xml, /<LEDMAILINGDETAILS.LIST>\s*<ADDRESS.LIST TYPE="String"><ADDRESS>5 New Road<\/ADDRESS><ADDRESS>Karol Bagh<\/ADDRESS><\/ADDRESS.LIST>\s*<APPLICABLEFROM>20260401<\/APPLICABLEFROM>\s*<MAILINGNAME>Sharma Traders<\/MAILINGNAME>\s*<STATE>Delhi<\/STATE>\s*<COUNTRY>India<\/COUNTRY>\s*<PINCODE>110001<\/PINCODE>/);
  assert.equal(entries()[0].status, 'created');
  assert.match(toRamesh().at(-1), /✏️ MAI-000001: Ledger "Sharma Traders" updated in Tally \(address, mobile\)\./);
});

test('edit checks like Tally: name in use, not found (did you mean), predefined, GSTIN of another ledger', async () => {
  await editSender(true);
  ai.answer = () => ({
    masters: [
      { action: 'alter', type: 'party', target: 'Sharma Traders', name: 'Gupta Hardware' },
      { action: 'alter', type: 'party', target: 'Shrma Tradrs', mobile: '9822222222' },
      { action: 'alter', type: 'group', target: 'Sundry Debtors', name: 'Customers' },
      { action: 'alter', type: 'party', target: 'ST', gstin: GSTIN_UP },
    ],
  });
  await send('4 changes');
  await drain();
  const replies = toRamesh().join('\n---\n');
  assert.match(replies, /Ledger "Gupta Hardware" already exists in Tally: choose another name\./);
  assert.match(replies, /Ledger "Shrma Tradrs" was not found in Tally\. Did you mean: Sharma Traders\?/);
  assert.match(replies, /"Sundry Debtors" is a predefined Tally master: it is not changed from WhatsApp\./);
  assert.match(replies, /GSTIN 09PQRST5678K1Z0 is already in ledger "Gupta Hardware"\./);
  assert.deepEqual(entries().map((e) => e.status), ['collecting', 'collecting', 'collecting', 'collecting']);
  assert.equal(tally.imports.length, 0);
});

test('stock item edit: selling price, GST rate, rename -> one Alter; read back by the new name', async () => {
  await editSender(true);
  ai.answer = () => ({ masters: [{ action: 'alter', type: 'item', target: 'Cement OPC 53', name: 'Cement OPC 53 Grade', rate: 400, gstRate: 18 }] });
  await send('Cement OPC 53 ka rate 400, GST 18% aur naam Cement OPC 53 Grade');
  await drain();
  assert.match(toRamesh().at(-1), /EDIT Stock item – Cement OPC 53\nName: Cement OPC 53 Grade \(now: Cement OPC 53\)\nSelling rate: ₹400\nGST %: 18/);
  await send('ok');
  await drain();
  const xml = tally.imports[0];
  assert.match(xml, /<STOCKITEM NAME="Cement OPC 53" ACTION="Alter">/);
  assert.match(xml, /<LANGUAGENAME.LIST><NAME.LIST TYPE="String"><NAME>Cement OPC 53 Grade<\/NAME><\/NAME.LIST><\/LANGUAGENAME.LIST>/);
  assert.match(xml, /<STANDARDPRICELIST.LIST><DATE>\d{8}<\/DATE><RATE>400.00\/bag<\/RATE><\/STANDARDPRICELIST.LIST>/);
  assert.match(xml, /<GSTRATEDUTYHEAD>CGST<\/GSTRATEDUTYHEAD><GSTRATEVALUATIONTYPE>Based on Value<\/GSTRATEVALUATIONTYPE><GSTRATE>9<\/GSTRATE>/);
  assert.equal(entries()[0].status, 'created');
  assert.equal(entries()[0].name, 'Cement OPC 53 Grade');
  assert.match(toRamesh().at(-1), /✏️ MAI-000001: Stock item "Cement OPC 53 Grade" updated in Tally \(name, rate, gstRate\)\./);
});

test('helpers: GSTIN check digit, state names, names, XML parsing, answer parsing', () => {
  assert.ok(isValidGstin(GSTIN));
  assert.ok(isValidGstin('27AAPFU0939F1ZV'));
  assert.ok(!isValidGstin('07ABCDE1234F1Z9'), 'wrong check digit');
  assert.ok(!isValidGstin('99ABCDE1234F1Z2'), 'no such state');
  assert.equal(stateName('up'), 'Uttar Pradesh');
  assert.equal(stateName('Tamilnadu'), 'Tamil Nadu');
  assert.equal(stateName('Jammu and Kashmir'), 'Jammu & Kashmir');
  assert.equal(stateName('Atlantis'), null);
  assert.equal(nameKey('  M/s. Gupta   Hardware. '), 'gupta hardware');
  assert.ok(looksAlike('Gupta Hardwares', 'Gupta Hardware'));
  assert.ok(looksAlike('Gupta-Hardware', 'Gupta Hardware'));
  assert.ok(!looksAlike('Gupta Hardware', 'Verma Electricals'));
  assert.ok(isNewWord('NEW'));
  assert.ok(isNewWord('naya hai'));
  assert.ok(!isNewWord('new item cement'));
  const ledgers = parseLedgers(`<ENVELOPE><DATA><LEDGER NAME="A &amp; B"><LANGUAGENAME.LIST><NAME.LIST><NAME>A &amp; B</NAME><NAME>AB</NAME></NAME.LIST></LANGUAGENAME.LIST><PARENT>Sundry Debtors</PARENT><PARTYGSTIN>${GSTIN}</PARTYGSTIN></LEDGER></DATA></ENVELOPE>`);
  assert.deepEqual(ledgers, [{ name: 'A & B', aliases: ['AB'], group: 'Sundry Debtors', gstin: GSTIN }]);
  assert.equal(findExisting({ ledgers, groups: [] }, 'party', 'ab').by, 'alias');
  assert.equal(parseGroups(GROUPS_XML).find((g) => g.name === 'Delhi Customers').party, 'debtor');
  const a = parseAnswer('```json\n{"action":"master","type":"party","name":"X","gstin":"07abcde1234f1z2 ","address":"Line 1, Line 2","creditDays":"30"}\n```');
  assert.equal(a.gstin, GSTIN);
  assert.deepEqual(a.address, ['Line 1', 'Line 2']);
  assert.equal(a.creditDays, 30);
  assert.throws(() => createMasterXml('Test', { type: 'party', name: 'A"B', group: 'Sundry Debtors' }), /double quotes/);
  const other = createMasterXml('Test', { type: 'ledger', name: 'Office Rent', group: 'Indirect Expenses' });
  assert.match(other, /<LEDGER NAME="Office Rent" ACTION="Create">[\s\S]*<PARENT>Indirect Expenses<\/PARENT>[\s\S]*<ISBILLWISEON>No<\/ISBILLWISEON>/);
  assert.doesNotMatch(other, /GSTREGISTRATIONTYPE|PARTYGSTIN/);
});

test('activity log: message received, AI request + answer, master steps; Clear keeps the masters', async () => {
  svc.clearActivity('c1');
  ai.answer = () => party;
  await send('New customer Verma Electricals GST 07ABCDE1234F1Z2, 12 Main Road Karol Bagh 110005, 9811122334, 30 days credit');
  await drain();
  const rows = svc.activityLog('c1');
  const titles = rows.map((r) => r.title);
  assert.ok(titles.includes('Message received'), titles.join(' | '));
  const answer = rows.find((r) => r.title === 'AI answer');
  assert.ok(answer, 'AI answer row');
  assert.equal(answer.source, 'ai');
  assert.ok(answer.hasBody);
  const body = svc.activityEntry(answer.ref);
  assert.match(body.request, /Verma Electricals/);
  assert.match(body.response, /Verma Electricals/);
  assert.ok(titles.includes('Summary sent - waiting for OK'), 'master step from mai_log');
  assert.ok(rows.every((r, i) => i === 0 || rows[i - 1].at >= r.at), 'newest first');

  svc.clearActivity('c1');
  const after = svc.activityLog('c1');
  assert.ok(!after.some((r) => r.source === 'ai' || r.title === 'Message received'));
  assert.ok(after.some((r) => r.source === 'master'), 'masters\' steps stay');
});

test('quiet time from the messages: complete 5 s, answer 10 s, short 30 s', () => {
  assert.equal(quietFor(['New customer Verma Electricals GST 07ABCDE1234F1Z2, 12 Main Road Karol Bagh 110005, 9811122334']), 5_000);
  assert.equal(quietFor(['Ledger Office Rent under Indirect Expenses']), 5_000);
  assert.equal(quietFor(['Sundry Debtors'], { asked: true }), 10_000);
  assert.equal(quietFor(['new party']), 30_000);
  assert.equal(quietFor(['Ramesh']), 30_000);
});

test('a complete message goes to the AI ~5 s after it, a short one waits ~30 s', async () => {
  ai.answer = () => party;
  await send('New customer Verma Electricals GST 07ABCDE1234F1Z2, 12 Main Road Karol Bagh 110005, 9811122334, 30 days credit');
  await drain({ wait: 0, rounds: 2 });
  assert.equal(ai.calls.length, 0, 'not at once');
  await drain({ wait: 5_000, rounds: 3 });
  assert.equal(ai.calls.length, 1, 'read after 5 s');
  assert.equal(lastEntry().status, 'confirming');

  ai.calls.length = 0;
  await send('CANCEL');
  await drain();
  ai.answer = () => ({ action: 'none', reply: 'Please send the details.' });
  await send('new party');
  await drain({ wait: 6_000, rounds: 3 });
  assert.equal(ai.calls.length, 0, 'short message: still waiting at 6 s');
  // the full details arrive: read ~5 s after them, not 30 s after the first message
  ai.answer = () => party;
  await send('Verma Electricals GST 07ABCDE1234F1Z2, 12 Main Road Karol Bagh 110005, 9811122334');
  await drain({ wait: 5_000, rounds: 3 });
  assert.equal(ai.calls.length, 1, 'both messages read together');
  assert.match(JSON.stringify(ai.calls[0]), /new party[\s\S]*Verma Electricals/);
});

