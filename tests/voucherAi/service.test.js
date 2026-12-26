// Voucher with AI through the REAL router, action queue and database.
// Fake Tally (masters + import), fake WhatsApp, fake AI (scripted answers).
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openTempDb, addCompany } from '../helpers/tempDb.js';
import { insertAccount, updateAccount, getDb } from '../../electron/services/database.js';
import { TallyError } from '../../electron/services/tallyApi.js';
import { MessageRouter } from '../../electron/services/messageRouter.js';
import { ActionQueue } from '../../electron/services/queue/index.js';
import { VoucherAiService, isConfirm, isCancel, voucherQuietFor } from '../../electron/services/voucherAi/index.js';
import * as store from '../../electron/services/voucherAi/store.js';
import { baseOf, createVoucherXml, mainGodown, parseGodowns } from '../../electron/services/voucherAi/tallyVoucher.js';
import { parseAnswer, findName, similarNames } from '../../electron/services/voucherAi/ai.js';

const RAMESH = '919000000001';
const SURESH = '919000000002';
const GROUP = '120363000000000001@g.us';

// ---------------------------------------------------------------- fake Tally
// keepRegular: like a Tally that ignores ISOPTIONAL on import (the voucher comes out Regular).
const tally = { up: true, imports: [], alters: [], reject: null, created: [], keepRegular: false };
const down = () => {
  if (!tally.up) throw new TallyError('Cannot reach Tally at http://localhost:9000.');
};
const ITEMS_XML = `<ENVELOPE><DATA><COLLECTION>
  <STOCKITEM NAME="Cement OPC 53"><BASEUNITS>bag</BASEUNITS><STANDARDPRICELIST.LIST><DATE>20260401</DATE><RATE>350.00/bag</RATE></STANDARDPRICELIST.LIST><STANDARDCOSTLIST.LIST><DATE>20260401</DATE><RATE>320.00/bag</RATE></STANDARDCOSTLIST.LIST></STOCKITEM>
  <STOCKITEM NAME="TMT Bar 12mm"><BASEUNITS>qtl</BASEUNITS></STOCKITEM>
</COLLECTION></DATA></ENVELOPE>`;
const LEDGERS_XML = `<ENVELOPE><DATA><COLLECTION>
  <LEDGER NAME="Sharma Traders"><PARENT>Sundry Debtors</PARENT><WATCISDEBTOR>Yes</WATCISDEBTOR></LEDGER>
  <LEDGER NAME="Gupta Suppliers"><PARENT>Sundry Creditors</PARENT><WATCISCREDITOR>Yes</WATCISCREDITOR></LEDGER>
  <LEDGER NAME="Sales"><PARENT>Sales Accounts</PARENT><WATCISSALES>Yes</WATCISSALES></LEDGER>
  <LEDGER NAME="Purchase"><PARENT>Purchase Accounts</PARENT><WATCISPURCHASE>Yes</WATCISPURCHASE></LEDGER>
  <LEDGER NAME="Cash"><PARENT>Cash-in-Hand</PARENT></LEDGER>
  <LEDGER NAME="HDFC Bank"><PARENT>Bank Accounts</PARENT></LEDGER>
</COLLECTION></DATA></ENVELOPE>`;
const TWO_SALES = LEDGERS_XML.replace('</COLLECTION>', '<LEDGER NAME="Sales GST 18%"><PARENT>Sales Accounts</PARENT><WATCISSALES>Yes</WATCISSALES></LEDGER></COLLECTION>');
const tallyClient = {
  listVoucherTypes: async () => [
    { name: 'Sales', parent: 'Sales' },
    { name: 'GST Sales', parent: 'Sales' },
    { name: 'Purchase', parent: 'Purchase' },
    { name: 'Sales Order', parent: 'Sales Order' },
    { name: 'Journal', parent: 'Journal' },
    { name: 'Receipt', parent: 'Receipt' },
    { name: 'Stock Journal', parent: 'Stock Journal' },
  ],
  postXml: async (_config, body) => {
    down();
    if (body.includes('<USE>Printed Invoice</USE>')) {
      tally.prints = (tally.prints ?? 0) + 1;
      if (tally.printBroken) return '<ENVELOPE><LINEERROR>Could not print</LINEERROR></ENVELOPE>';
      const id = body.match(/"ID:(\d+)"/)[1];
      return `<HTML><BODY><TABLE><TR><TD>Invoice No.</TD><TD>${id}</TD><TD>Authorised Signatory</TD></TR></TABLE></BODY></HTML>`;
    }
    if (body.includes('WATCVaiGodowns')) return tally.godownsXml ?? '<ENVELOPE><DATA><COLLECTION><GODOWN NAME="Main Location"><MASTERID>1</MASTERID></GODOWN></COLLECTION></DATA></ENVELOPE>';
    if (body.includes('WATCVaiItems')) return ITEMS_XML;
    if (body.includes('WATCVaiLedgers')) return tally.ledgersXml ?? LEDGERS_XML;
    if (body.includes('ACTION="Alter"')) {
      tally.alters.push(body);
      const v = tally.created.find((x) => x.masterId === Number(body.match(/TAGVALUE="(\d+)"/)[1]));
      if (!v) return '<RESPONSE><ALTERED>0</ALTERED><ERRORS>1</ERRORS><LINEERROR>Voucher not found</LINEERROR></RESPONSE>';
      v.optional = /<ISOPTIONAL>Yes<\/ISOPTIONAL>/.test(body);
      return '<RESPONSE><CREATED>0</CREATED><ALTERED>1</ALTERED><ERRORS>0</ERRORS></RESPONSE>';
    }
    if (body.includes('<TALLYREQUEST>Import</TALLYREQUEST>')) {
      tally.imports.push(body);
      if (tally.reject) return `<RESPONSE><CREATED>0</CREATED><ERRORS>1</ERRORS><LINEERROR>${tally.reject}</LINEERROR></RESPONSE>`;
      const masterId = 100 + tally.imports.length;
      const number = String(tally.created.length + 1);
      const order = /VCHTYPE="[^"]*Order"/.test(body);
      tally.created.push({
        masterId,
        number,
        // like Tally: an order's REFERENCE becomes the order number
        ref: order ? number : body.match(/<REFERENCE>([^<]+)<\/REFERENCE>/)?.[1],
        narration: body.match(/<NARRATION>([^<]+)<\/NARRATION>/)?.[1] ?? '',
        optional: !tally.keepRegular && /<ISOPTIONAL>Yes<\/ISOPTIONAL>/.test(body),
      });
      return `<RESPONSE><CREATED>1</CREATED><ERRORS>0</ERRORS><LASTVCHID>${masterId}</LASTVCHID></RESPONSE>`;
    }
    if (body.includes('WATCVaiById')) {
      const id = Number(body.match(/\$MasterId = (\d+)/)[1]);
      const v = tally.created.find((x) => x.masterId === id);
      return `<ENVELOPE><DATA>${v ? `<VOUCHER><MASTERID>${v.masterId}</MASTERID><VOUCHERNUMBER>${v.number}</VOUCHERNUMBER><ISOPTIONAL>${v.optional ? 'Yes' : 'No'}</ISOPTIONAL></VOUCHER>` : ''}</DATA></ENVELOPE>`;
    }
    if (body.includes('WATCVaiByRef')) {
      const ref = body.match(/\$Reference = "([^"]+)"/)[1];
      assert.ok(body.includes(`$Narration CONTAINS "(${ref})"`), 'also looks in the narration');
      const v = tally.created.find((x) => x.ref === ref || x.narration.includes(`(${ref})`));
      return `<ENVELOPE><DATA>${v ? `<VOUCHER><MASTERID>${v.masterId}</MASTERID><VOUCHERNUMBER>${v.number}</VOUCHERNUMBER><REFERENCE>${v.ref}</REFERENCE><ISOPTIONAL>${v.optional ? 'Yes' : 'No'}</ISOPTIONAL></VOUCHER>` : ''}</DATA></ENVELOPE>`;
    }
    throw new Error(`unexpected Tally request: ${body.slice(0, 200)}`);
  },
};

// ---------------------------------------------------------------- fake WhatsApp
const sent = [];
let seq = 0;
const presence = [];
const socket = {
  sendPresenceUpdate: async (state, jid) => { presence.push({ state, jid }); },
  sendMessage: async (jid, content) => {
    sent.push({ jid, text: content.text ?? content.caption, document: content.document ?? null, fileName: content.fileName ?? null });
    return { key: { id: `OUT${++seq}` } };
  },
  groupFetchAllParticipating: async () => ({ [GROUP]: { id: GROUP, subject: 'Purchase Team' } }),
  // WhatsApp privacy IDs this session knows (number -> lid)
  signalRepository: { lidMapping: { getLIDForPN: async (pn) => (pn === `${RAMESH}@s.whatsapp.net` ? '130652955492381:12@lid' : null) } },
};
const whatsapp = new EventEmitter();
whatsapp.getSocket = (id) => (id === 'acc1' ? socket : null);

// ---------------------------------------------------------------- fake AI
const ai = {
  keySaved: true,
  calls: [],
  answer: null, // (callIndex, messages) -> object
  get: async () => ({ apiKey: { saved: ai.keySaved }, model: { name: 'gpt-6' } }),
  chatJson: async (_companyId, messages) => {
    ai.calls.push(messages);
    return { text: JSON.stringify(ai.answer(ai.calls.length, messages)) };
  },
};

// ---------------------------------------------------------------- app
// Fake photo download: the bytes per WhatsApp message id; 'fail' = download error.
const photos = new Map();
const router = new MessageRouter({
  downloadMedia: async (raw) => {
    const bytes = photos.get(raw.key.id) ?? Buffer.from('JPEGDATA');
    if (bytes === 'fail') throw new Error('media expired');
    return bytes;
  },
});
const passedOn = [];
const queue = new ActionQueue();
const svc = new VoucherAiService();
let clock = new Date(2026, 11, 5, 11, 0, 0).getTime();
const advance = (ms) => (clock += ms);

async function send(text, { from = RAMESH, group = null, quoted = null, name = 'Ramesh' } = {}) {
  const key = group
    ? { remoteJid: group, participant: `${from}@s.whatsapp.net`, fromMe: false, id: `IN${++seq}` }
    : { remoteJid: `${from}@s.whatsapp.net`, fromMe: false, id: `IN${++seq}` };
  const message = quoted ? { extendedTextMessage: { text, contextInfo: { stanzaId: quoted } } } : { conversation: text };
  await router.dispatch({
    accountId: 'acc1',
    socket,
    upsert: { type: 'notify', messages: [{ key, message, pushName: name, messageTimestamp: Math.floor(clock / 1000) }] },
  });
}
// A photo (optionally with a caption) from Ramesh. bytes: what the download gives ('fail' = error).
async function sendPhoto(caption = '', { from = RAMESH, bytes = null } = {}) {
  const id = `IN${++seq}`;
  if (bytes) photos.set(id, bytes);
  await router.dispatch({
    accountId: 'acc1',
    socket,
    upsert: {
      type: 'notify',
      messages: [{ key: { remoteJid: `${from}@s.whatsapp.net`, fromMe: false, id }, message: { imageMessage: { caption, mimetype: 'image/jpeg', fileLength: 1234 } }, pushName: 'Ramesh', messageTimestamp: Math.floor(clock / 1000) }],
    },
  });
}
const imagesIn = (call) => (Array.isArray(call[1].content) ? call[1].content.filter((p) => p.type === 'image_url').map((p) => p.image_url.url) : []);
const textOf = (call) => (Array.isArray(call[1].content) ? call[1].content.find((p) => p.type === 'text').text : call[1].content);

// Runs the queue like the 1-second timer would, after the quiet time.
async function drain({ wait = 61_000, rounds = 8 } = {}) {
  advance(wait);
  for (let i = 0; i < rounds; i += 1) await queue.tick();
}
const toRamesh = () => sent.filter((s) => s.jid === `${RAMESH}@s.whatsapp.net`).map((s) => s.text);
const lastEntry = () => store.listEntries('c1', { limit: 1 }).rows[0];

let sender;
before(() => {
  openTempDb();
  addCompany('c1', 'Test');
  insertAccount({ id: 'acc1', label: 'Office', companyId: 'c1' });
  updateAccount('acc1', { phoneNumber: '917079538203' });
  queue.init({ whatsappReady: (id) => (id === 'acc1' ? null : 'Waiting for WhatsApp: not connected.'), tallyReady: () => null, now: () => clock, start: false });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wtc-vai-'));
  const renderPdf = async (html, file) => fs.writeFileSync(file, `%PDF ${html.length}`);
  svc.init({ tallyClient, getTallyConfig: () => ({ host: 'localhost', port: 9000 }), whatsapp, router, ai, queue, renderPdf, dataDir: dir, now: () => clock, start: false });
  router.register('after', (msg) => (passedOn.push(msg.text), true));
});

beforeEach(async () => {
  getDb().exec("DELETE FROM vai_entries; DELETE FROM vai_messages; DELETE FROM vai_log; DELETE FROM vai_senders; DELETE FROM action_queue; DELETE FROM sqlite_sequence WHERE name = 'vai_entries'");
  Object.assign(tally, { up: true, imports: [], reject: null, created: [], alters: [], keepRegular: false, ledgersXml: null, godownsXml: null, prints: 0, printBroken: false });
  sent.length = 0;
  presence.length = 0;
  passedOn.length = 0;
  ai.calls.length = 0;
  ai.keySaved = true;
  await svc.saveSettings('c1', { enabled: true });
  await svc.saveSender('c1', { kind: 'number', target: '9000000001', name: 'Ramesh', accountId: 'acc1', voucherType: 'Sales', voucherBase: 'Sales', history: 4, confirm: true });
  sender = store.findSender('c1', 'number', RAMESH);
  advance(3_600_000);
});

const complete = { action: 'voucher', party: 'Sharma Traders', date: '', items: [{ name: 'Cement OPC 53', qty: 10, rate: null }], summary: 'Sharma 10 cement' };

// ---------------------------------------------------------------- tests

test('details in parts -> read together after the quiet time -> summary -> OK -> Optional voucher in Tally', async () => {
  ai.answer = () => complete;
  await send('Sharma Traders');
  advance(200);
  await send('cement 10 bag');
  await drain({ wait: 0, rounds: 2 }); // still within the 0.5 s quiet time: nothing read yet
  assert.equal(ai.calls.length, 0, 'waits for more messages');
  await drain();
  assert.equal(ai.calls.length, 1, 'both messages read in one go');
  const chat = ai.calls[0][1].content;
  assert.match(chat, /\[NEW\].*Sharma Traders/);
  assert.match(chat, /\[NEW\].*cement 10 bag/);
  const system = ai.calls[0][0].content;
  assert.match(system, /BUSINESS INSTRUCTIONS:\nSenders write in English/, 'the default prompt of the voucher type');
  assert.match(system, /Party: the customer name must be in PARTIES/);
  assert.match(system, /Sales ledger: choose the right ledger from SALES LEDGERS/);
  assert.match(chat, /SALES LEDGERS:\n- Sales/);
  assert.doesNotMatch(chat, /HDFC Bank/, 'a sales voucher gets parties, items and sales ledgers only');

  const e = lastEntry();
  assert.equal(e.status, 'confirming');
  assert.equal(e.data.items[0].rate, 350, 'rate from Tally (standard selling price)');
  assert.equal(e.data.items[0].rateFrom, 'tally');
  assert.equal(e.total, 3500);
  assert.match(toRamesh().at(-1), /Please check VAI-000001:\nSales – Sharma Traders[\s\S]*Cement OPC 53 10 bag × ₹350\.00 = ₹3,500\.00[\s\S]*Reply OK/);
  assert.equal(tally.imports.length, 0, 'nothing in Tally before OK');

  await send('OK');
  await drain();
  assert.equal(tally.imports.length, 1);
  const xml = tally.imports[0];
  assert.match(xml, /<ISOPTIONAL>Yes<\/ISOPTIONAL>/);
  assert.match(xml, /<REFERENCE>VAI-000001<\/REFERENCE>/);
  assert.match(xml, /<PARTYLEDGERNAME>Sharma Traders<\/PARTYLEDGERNAME>/);
  assert.match(xml, /<LEDGERNAME>Sales<\/LEDGERNAME>/, 'the only Sales Accounts ledger');
  assert.equal(lastEntry().status, 'created');
  assert.equal(lastEntry().voucherNumber, '1');
  assert.match(toRamesh().at(-1), /✅ VAI-000001: Sales no\. 1 created in Tally for Sharma Traders, total ₹3,500\.00\.\n\(Optional voucher/);
  assert.equal(passedOn.length, 0, 'every message was taken by Voucher with AI');
});

test('unknown item -> the sender is asked (with a suggestion); the answer continues the same voucher', async () => {
  ai.answer = (n) =>
    n === 1
      ? { action: 'voucher', party: 'Sharma Traders', items: [{ name: 'Cement 53', qty: 10, rate: 360 }] }
      : { ...complete, items: [{ name: 'Cement OPC 53', qty: 10, rate: 360 }] };
  await send('Sharma Traders 10 bag cement 53 @360');
  await drain();
  let e = lastEntry();
  assert.equal(e.status, 'collecting');
  assert.match(toRamesh().at(-1), /Item "Cement 53" was not found in Tally\. Did you mean: Cement OPC 53\?\n\n\(VAI-000001\)/);

  await send('Cement OPC 53');
  await drain();
  assert.equal(ai.calls.length, 2);
  const second = ai.calls[1][1].content;
  assert.match(second, /CURRENT DRAFT:\n\{"party":"Sharma Traders"/, 'the draft goes back to the AI');
  assert.match(second, /\[OLD\].*Sharma Traders 10 bag/);
  assert.match(second, /\[OLD\].*Business: Item "Cement 53"/, 'our question is in the history');
  assert.match(second, /\[NEW\].*Cement OPC 53/);
  e = lastEntry();
  assert.equal(e.code, 'VAI-000001', 'same voucher, not a new one');
  assert.equal(e.status, 'confirming');
  assert.equal(e.data.items[0].rate, 360, 'the rate from the message wins over Tally');
});

test('missing party, quantity and rate are asked; chat history sends only the last N messages', async () => {
  await svc.saveSender('c1', { ...sender, history: 2 });
  ai.answer = () => ({ action: 'voucher', party: '', items: [{ name: 'TMT Bar 12mm', qty: null, rate: null }] });
  advance(1_000 - (clock % 1_000)); // WhatsApp's time is in whole seconds
  for (const t of ['one', 'two', 'three']) {
    await send(t);
    await drain({ wait: 100, rounds: 1 });
  }
  ai.answer = () => ({ action: 'ignore' });
  await drain(); // the three are read and ignored (no voucher)
  ai.calls.length = 0;
  ai.answer = () => ({ action: 'voucher', party: '', items: [{ name: 'TMT Bar 12mm', qty: null, rate: null }] });
  await send('tmt bar chahiye');
  await drain();
  const chat = ai.calls[0][1].content;
  assert.equal((chat.match(/\[OLD\]/g) ?? []).length, 2, 'history = 2');
  assert.match(chat, /\[OLD\].*two/);
  assert.doesNotMatch(chat, /\[OLD\].*one/);
  const q = toRamesh().at(-1);
  assert.match(q, /Please send the customer \(party\) name\./);
  assert.match(q, /Please send the quantity of TMT Bar 12mm\./);
  assert.match(q, /Please send the rate of TMT Bar 12mm\./, 'no rate in the message and none in Tally');
});

test('company OFF, sender OFF, unknown number and Voucher Approval replies are passed on', async () => {
  ai.answer = () => complete;
  await send('hello', { from: SURESH });
  assert.deepEqual(passedOn, ['hello'], 'not a sender');
  await send('APR-000012 yes');
  await send('YES'); // no AI voucher waiting: an approval answer
  assert.deepEqual(passedOn, ['hello', 'APR-000012 yes', 'YES']);

  await svc.saveSender('c1', { ...sender, enabled: false });
  await send('Sharma 10 cement');
  assert.equal(passedOn.at(-1), 'Sharma 10 cement', 'sender OFF');
  await svc.saveSender('c1', { ...sender, enabled: true });

  await svc.saveSettings('c1', { enabled: false });
  await send('Sharma 10 cement again');
  assert.equal(passedOn.at(-1), 'Sharma 10 cement again', 'company OFF');
  await drain();
  assert.equal(ai.calls.length, 0);
});

test('confirm off + Regular: created straight away, as a Regular voucher', async () => {
  await svc.saveSender('c1', { ...sender, confirm: false, createAs: 'regular' });
  ai.answer = () => complete;
  await send('Sharma 10 cement');
  await drain();
  assert.equal(tally.imports.length, 1);
  assert.match(tally.imports[0], /<ISOPTIONAL>No<\/ISOPTIONAL>/);
  assert.doesNotMatch(toRamesh().join('\n'), /Please check/);
  assert.match(toRamesh().at(-1), /created in Tally/);
  assert.doesNotMatch(toRamesh().at(-1), /Optional voucher/);
});

test('group sender + Purchase: party is credited, items debited, purchase ledger and standard cost', async () => {
  await svc.saveSender('c1', { kind: 'group', target: GROUP, name: 'Purchase Team', accountId: 'acc1', voucherType: 'Purchase', voucherBase: 'Purchase', confirm: false });
  ai.answer = () => ({ action: 'voucher', party: 'Gupta Suppliers', items: [{ name: 'cement opc 53', qty: 5, rate: null }] });
  await send('Gupta se 5 bag cement aaya', { from: SURESH, group: GROUP });
  await drain();
  const xml = tally.imports[0];
  assert.ok(xml, 'created');
  assert.match(xml, /VCHTYPE="Purchase"/);
  assert.match(xml, /<LEDGERNAME>Gupta Suppliers<\/LEDGERNAME>\s*<ISDEEMEDPOSITIVE>No<\/ISDEEMEDPOSITIVE>\s*<ISPARTYLEDGER>Yes<\/ISPARTYLEDGER>\s*<AMOUNT>1600\.00<\/AMOUNT>/);
  assert.match(xml, /<RATE>320\.00\/bag<\/RATE>/, 'standard cost for purchases');
  assert.match(xml, /<LEDGERNAME>Purchase<\/LEDGERNAME>\s*<ISDEEMEDPOSITIVE>Yes<\/ISDEEMEDPOSITIVE>\s*<AMOUNT>-1600\.00<\/AMOUNT>/);
  assert.equal(sent.at(-1).jid, GROUP, 'answer in the group');
});

test('Tally down while creating: waits, then created once; after a restart mid-create it is not made twice', async () => {
  await svc.saveSender('c1', { ...sender, confirm: false });
  ai.answer = () => complete;
  await send('Sharma 10 cement');
  tally.up = false;
  // The chat is read only when Tally is available (it needs the party / item lists).
  queue.init({ whatsappReady: () => null, tallyReady: () => (tally.up ? null : 'Waiting for Tally: not running.'), now: () => clock, start: false });
  await drain();
  assert.equal(ai.calls.length, 0, 'waiting for Tally');
  tally.up = true;
  await drain();
  await drain();
  assert.equal(tally.imports.length, 1);
  assert.equal(lastEntry().status, 'created');

  // Restart in the middle: the entry still says "queued" but Tally already has it.
  const e = lastEntry();
  store.updateEntry(e.id, { status: 'queued' });
  await queue.enqueue({ kind: 'vai.post', companyId: 'c1', title: 'again', payload: { entryId: e.id } });
  await drain();
  assert.equal(tally.imports.length, 1, 'found by its reference, not created again');
  assert.equal(lastEntry().status, 'created');
  queue.init({ whatsappReady: () => null, tallyReady: () => null, now: () => clock, start: false });
});

// The fake AI's answer to "Tally refused it - can the sender fix it?"
const isRefusedCall = (messages) => /Tally REFUSED to create it/.test(messages[0].content);

test('Tally refuses the voucher and only the office can fix it: Failed at once (no useless retries), the sender is told', async () => {
  await svc.saveSender('c1', { ...sender, confirm: false });
  ai.answer = (_n, messages) => (isRefusedCall(messages) ? { action: 'office', reason: 'the sales ledger is missing in Tally' } : complete);
  tally.reject = "Ledger 'Sales' does not exist!";
  await send('Sharma 10 cement');
  for (let i = 0; i < 6; i += 1) await drain({ wait: 31 * 60_000 });
  assert.equal(tally.imports.length, 1, 'the same voucher is not sent again 3 times');
  const refused = ai.calls.find(isRefusedCall);
  assert.match(refused[1].content, /TALLY ERROR: Ledger 'Sales' does not exist!/, 'the AI got Tally\'s reason');
  const e = lastEntry();
  assert.equal(e.status, 'failed');
  assert.match(e.error, /Ledger 'Sales' does not exist/);
  assert.match(toRamesh().at(-1), /could not be created in Tally\. The office will check it\./);
  assert.ok(store.listLog(e.id).some((l) => l.action === 'TALLY REFUSED'));
});

test('CANCEL while waiting for OK; no API key -> waits', async () => {
  ai.answer = () => complete;
  await send('Sharma 10 cement');
  await drain();
  assert.equal(lastEntry().status, 'confirming');
  await send('cancel');
  await drain();
  assert.equal(lastEntry().status, 'cancelled');
  assert.match(toRamesh().at(-1), /❌ VAI-000001 cancelled\. Nothing was created in Tally\./);
  assert.equal(tally.imports.length, 0);

  ai.keySaved = false;
  await send('Sharma 5 cement');
  await drain();
  assert.equal(ai.calls.length, 1, 'not read without a key');
  const job = getDb().prepare("SELECT wait_reason FROM action_queue WHERE kind = 'vai.process' AND status = 'pending'").get();
  assert.match(job.wait_reason, /Waiting for an OpenAI API key/);
});

test('sender settings are checked', async () => {
  await assert.rejects(svc.saveSender('c1', { kind: 'number', target: '12', accountId: 'acc1', voucherType: 'Sales', voucherBase: 'Sales' }), /valid mobile number/);
  await assert.rejects(svc.saveSender('c1', { kind: 'number', target: '9000000001', accountId: 'acc1', voucherType: 'Sales', voucherBase: 'Sales' }), /already in the list/);
  await assert.rejects(svc.saveSender('c1', { kind: 'number', target: '7079538203', accountId: 'acc1', voucherType: 'Sales', voucherBase: 'Sales' }), /receiving WhatsApp number itself/);
  await assert.rejects(svc.saveSender('c1', { kind: 'number', target: '9000000009', accountId: 'acc1', voucherType: 'Stock Journal', voucherBase: 'Stock Journal' }), /cannot be created/);
  await assert.rejects(svc.saveSender('c1', { kind: 'number', target: '9000000009', accountId: 'acc1', voucherType: 'Sales', voucherBase: 'Sales', history: 50 }), /0 to 20/);
  const types = await svc.listVoucherTypes('c1');
  assert.deepEqual(
    types.map((t) => [t.name, t.base, t.supported]),
    [['Sales', 'Sales', true], ['GST Sales', 'Sales', true], ['Purchase', 'Purchase', true], ['Sales Order', 'Sales Order', true],
      ['Journal', 'Journal', true], ['Receipt', 'Receipt', true], ['Stock Journal', null, false]],
    'every Tally voucher type is listed',
  );
  const cfg = await svc.getConfig('c1');
  assert.equal(cfg.senders[0].history, 4);
  // "Received on" is automatic: the company's number, even if another id is sent or the saved one is gone.
  assert.equal(cfg.companyAccountId, 'acc1');
  assert.ok(cfg.senders.every((x) => x.accountId === 'acc1'));
  const saved = await svc.saveSender('c1', { ...cfg.senders[0], accountId: 'gone-number' });
  assert.ok(saved.senders.every((x) => x.accountId === 'acc1'), 'saved with the company number');
  assert.equal(cfg.ai.model, 'gpt-6');
});

// ---------------------------------------------------------------- pure helpers

test('helpers: confirm / cancel words, answer parsing, names, voucher types, order XML', () => {
  for (const t of ['OK', 'ok ji', 'Haan', 'yes', '👍', 'theek hai']) assert.ok(isConfirm(t), t);
  for (const t of ['ok but 5 bags', 'sharma traders', '10']) assert.ok(!isConfirm(t), t);
  for (const t of ['cancel', 'nahi chahiye', 'rehne do', '❌']) assert.ok(isCancel(t), t);
  assert.ok(!isCancel('no 5 bags more please add'));
  const a = parseAnswer('```json\n{"action":"voucher","party":"X","items":[{"name":"A","qty":"10","rate":"350"}]}\n```');
  assert.deepEqual(a.items, [{ name: 'A', qty: 10, rate: 350 }]);
  assert.throws(() => parseAnswer('sorry'), /expected format/);
  assert.equal(findName(['Sharma Traders'], 'sharma  traders.'), 'Sharma Traders');
  assert.deepEqual(similarNames(['Sharma Traders', 'Gupta'], 'Sharma Trdrs'), ['Sharma Traders']);
  assert.equal(baseOf([{ name: 'A', parent: 'B' }, { name: 'B', parent: 'Sales Order' }], 'A'), 'Sales Order');
  const xml = createVoucherXml('Test', {
    voucherType: 'Sales Order', base: 'Sales Order', date: '20261205', party: 'P', ledger: 'Sales', code: 'VAI-000009',
    lines: [{ name: 'I', qty: 2, unit: 'bag', rate: 10 }],
  });
  assert.match(xml, /<ORDERNO>VAI-000009<\/ORDERNO><ORDERDUEDATE P="5-Dec-2026">/);
  assert.doesNotMatch(xml, /BILLALLOCATIONS/, 'orders have no bill');
});

test('several sales ledgers: the AI chooses one (checked); none chosen -> the sender is asked', async () => {
  tally.ledgersXml = TWO_SALES;
  await svc.saveSender('c1', { ...sender, confirm: false });
  ai.answer = () => ({ ...complete, ledger: 'sales gst 18%' });
  await send('Sharma 10 cement GST 18');
  await drain();
  assert.match(tally.imports[0], /<LEDGERNAME>Sales GST 18%<\/LEDGERNAME>/);
  assert.match(ai.calls[0][1].content, /SALES LEDGERS:\n- Sales\n- Sales GST 18%/);

  ai.answer = () => ({ ...complete, ledger: '' });
  await send('Sharma 5 cement');
  await drain();
  assert.match(toRamesh().at(-1), /Which sales ledger should be used: Sales, Sales GST 18%\?/);
  assert.equal(tally.imports.length, 1);
});

test('Receipt (accounting voucher): ledgers checked, Dr = Cr, Cash Dr / party Cr in Tally', async () => {
  await svc.saveSender('c1', { ...sender, voucherType: 'Receipt', voucherBase: 'Receipt', confirm: true });
  const cfg = await svc.getConfig('c1');
  assert.match(cfg.defaultPrompts.Receipt, /Money RECEIVED/);
  ai.answer = () => ({ action: 'voucher', entries: [{ ledger: 'cash', type: 'Dr', amount: 5000 }, { ledger: 'Sharma Traders', type: 'Cr', amount: 4000 }] });
  await send('Sharma se 5000 cash mila');
  await drain();
  assert.match(ai.calls[0][1].content, /LEDGERS:\n[\s\S]*- HDFC Bank \[Bank Accounts\]/, 'all ledgers with groups');
  assert.doesNotMatch(ai.calls[0][1].content, /ITEMS:/);
  assert.match(toRamesh().at(-1), /Debit total ₹5,000\.00 and credit total ₹4,000\.00 do not match/);

  ai.answer = () => ({ action: 'voucher', entries: [{ ledger: 'Cash', type: 'Dr', amount: 5000 }, { ledger: 'Sharma Traders', type: 'Cr', amount: 5000 }] });
  await send('5000 hi hai');
  await drain();
  assert.match(toRamesh().at(-1), /Please check VAI-000001:\nReceipt\nDate: [\s\S]*Dr Cash: ₹5,000\.00\nCr Sharma Traders: ₹5,000\.00/);
  await send('ok');
  await drain();
  const xml = tally.imports[0];
  assert.match(xml, /OBJVIEW="Accounting Voucher View"/);
  assert.match(xml, /<LEDGERNAME>Cash<\/LEDGERNAME>\s*<ISDEEMEDPOSITIVE>Yes<\/ISDEEMEDPOSITIVE>\s*<AMOUNT>-5000\.00<\/AMOUNT>/);
  assert.match(xml, /<LEDGERNAME>Sharma Traders<\/LEDGERNAME>\s*<ISDEEMEDPOSITIVE>No<\/ISDEEMEDPOSITIVE>\s*<AMOUNT>5000\.00<\/AMOUNT>/);
  assert.match(toRamesh().at(-1), /✅ VAI-000001: Receipt no\. 1 created in Tally for Sharma Traders, total ₹5,000\.00/);
});

test('prompt: unchanged = default (saved empty), edited = saved for that sender', async () => {
  const cfg = await svc.getConfig('c1');
  await svc.saveSender('c1', { ...sender, prompt: cfg.defaultPrompts.Sales });
  assert.equal(store.getSender(sender.id).prompt, null, 'the default text is not stored');
  await svc.saveSender('c1', { ...sender, prompt: 'Only cement orders. Always ask for the site name.' });
  assert.equal(store.getSender(sender.id).prompt, 'Only cement orders. Always ask for the site name.');
  ai.answer = () => complete;
  await send('Sharma 10 cement');
  await drain();
  assert.match(ai.calls[0][0].content, /BUSINESS INSTRUCTIONS:\nOnly cement orders/);
});

test('after creating: Tally print (PDF) back to the sender with the text; no print -> text only', async () => {
  await svc.saveSender('c1', { ...sender, confirm: false });
  ai.answer = () => complete;
  await send('Sharma 10 cement');
  await drain();
  await drain();
  const last = sent.at(-1);
  assert.equal(tally.prints, 1, "Tally's own print was used");
  assert.ok(last.document, 'sent as a document');
  assert.equal(last.fileName, 'VAI-000001 Sales 1.pdf');
  assert.match(last.text, /✅ VAI-000001: Sales no\. 1 created in Tally for Sharma Traders/);
  assert.equal(sent.filter((x) => /created in Tally/.test(x.text)).length, 1, 'the text is sent once (as the caption)');

  tally.printBroken = true;
  await send('Sharma 5 cement');
  await drain();
  await drain();
  const again = sent.at(-1);
  assert.equal(again.document, null, 'no PDF');
  assert.match(again.text, /✅ VAI-000002: Sales no\. 2 created/, 'but the text still goes');
  assert.match(store.listLog(lastEntry().id).map((l) => l.detail).join(' '), /could not print/);
});

test('Sales Order can be Optional: ISOPTIONAL Yes, ISINVOICE No, order no. on the lines', async () => {
  await svc.saveSender('c1', { ...sender, voucherType: 'Sales Order', voucherBase: 'Sales Order', createAs: 'optional', confirm: false });
  assert.equal(store.getSender(sender.id).createAs, 'optional', 'saved as Optional');
  const cfg = await svc.getConfig('c1');
  assert.equal(cfg.bases.find((b) => b.name === 'Sales Order').canBeOptional, true);
  assert.equal(cfg.bases.find((b) => b.name === 'Memorandum').canBeOptional, false);
  ai.answer = () => complete;
  await send('Sharma 10 cement order');
  await drain();
  await drain();
  const xml = tally.imports[0];
  assert.match(xml, /<ISOPTIONAL>Yes<\/ISOPTIONAL>/);
  assert.match(xml, /<VCHSTATUSISOPTIONAL>Yes<\/VCHSTATUSISOPTIONAL>/);
  assert.match(xml, /<ISINVOICE>No<\/ISINVOICE>/);
  assert.match(xml, /<ORDERNO>VAI-000001<\/ORDERNO>/);
  assert.equal(tally.alters.length, 0, 'Tally kept it Optional: nothing altered');
  assert.equal(lastEntry().status, 'created');
  assert.equal(lastEntry().voucherNumber, '1');
  assert.match(sent.at(-1).text, /Sales Order no\. 1 created[\s\S]*Optional voucher/);
});

test('Tally saves it Regular anyway: the same voucher is altered to Optional', async () => {
  await svc.saveSender('c1', { ...sender, voucherType: 'Sales Order', voucherBase: 'Sales Order', createAs: 'optional', confirm: false });
  tally.keepRegular = true;
  ai.answer = () => complete;
  await send('Sharma 10 cement order');
  await drain();
  await drain();
  assert.equal(tally.imports.length, 1, 'created once');
  assert.equal(tally.alters.length, 1);
  assert.match(tally.alters[0], /TAGNAME="MasterID" TAGVALUE="101" ACTION="Alter"/);
  assert.match(tally.alters[0], /<ISOPTIONAL>Yes<\/ISOPTIONAL>/);
  assert.doesNotMatch(tally.alters[0], /INVENTORYENTRIES|LEDGERENTRIES/, 'only the optional tags are sent');
  assert.equal(tally.created[0].optional, true);
  assert.match(store.listLog(lastEntry().id).map((l) => l.detail).join(' '), /changed to Optional/);
  assert.match(sent.at(-1).text, /Optional voucher/);
});

test('Optional Sales Order: restart in the middle finds it by narration (Tally replaced REFERENCE)', async () => {
  await svc.saveSender('c1', { ...sender, voucherType: 'Sales Order', voucherBase: 'Sales Order', createAs: 'optional', confirm: false });
  ai.answer = () => complete;
  await send('Sharma 10 cement order');
  advance(61_000);
  for (let i = 0; i < 8 && lastEntry()?.status !== 'queued'; i += 1) await queue.tick(); // until the AI is done
  const entry = lastEntry();
  assert.equal(entry.status, 'queued');
  assert.equal(tally.imports.length, 0);
  // as if the earlier try created it and the app closed before saving that
  tally.created.push({ masterId: 555, number: '9', ref: '9', narration: `From WhatsApp (${entry.code})`, optional: true });
  store.updateEntry(entry.id, { postStartedAt: clock });
  await drain();
  assert.equal(tally.imports.length, 0, 'not created twice');
  assert.equal(lastEntry().status, 'created');
  assert.equal(lastEntry().tallyMasterId, 555);
});

test('Regular chosen for a Sales Order: ISOPTIONAL No, no "Optional" note', async () => {
  await svc.saveSender('c1', { ...sender, voucherType: 'Sales Order', voucherBase: 'Sales Order', createAs: 'regular', confirm: false });
  ai.answer = () => complete;
  await send('Sharma 10 cement order');
  await drain();
  await drain();
  assert.match(tally.imports[0], /<ISOPTIONAL>No<\/ISOPTIONAL>/);
  assert.equal(tally.alters.length, 0);
  assert.equal(lastEntry().data.createAs, 'regular');
  assert.doesNotMatch(sent.at(-1).text, /Optional voucher/);
});

test('privacy ID (@lid) without a number: matched through the session, voucher made', async () => {
  await svc.saveSender('c1', { ...sender, confirm: false });
  ai.answer = () => complete;
  await router.dispatch({
    accountId: 'acc1',
    socket: { signalRepository: { lidMapping: { getPNForLID: async () => null } } }, // the router cannot resolve it
    upsert: { type: 'notify', messages: [{ key: { remoteJid: '130652955492381@lid', fromMe: false, id: 'LID1' }, message: { conversation: 'Sharma 10 cement' }, pushName: 'Ramesh', messageTimestamp: Math.floor(clock / 1000) }] },
  });
  await drain();
  await drain();
  assert.equal(lastEntry()?.status, 'created');
  assert.equal(tally.imports.length, 1);
  // an unknown privacy ID is still not taken
  await router.dispatch({
    accountId: 'acc1',
    socket: {},
    upsert: { type: 'notify', messages: [{ key: { remoteJid: '999999@lid', fromMe: false, id: 'LID2' }, message: { conversation: 'Sharma 10 cement' }, messageTimestamp: Math.floor(clock / 1000) }] },
  });
  await drain();
  assert.equal(tally.imports.length, 1);
});

test('voucher type changed while a voucher is open: continues with the CURRENT type', async () => {
  ai.answer = () => complete;
  await send('Sharma 10 cement');
  await drain();
  assert.equal(lastEntry().status, 'confirming');
  assert.equal(lastEntry().voucherType, 'Sales');
  // changed on the screen to Sales Order before the OK
  await svc.saveSender('c1', { ...store.getSender(sender.id), voucherType: 'Sales Order', voucherBase: 'Sales Order', createAs: 'optional' });
  await send('ok');
  await drain();
  assert.equal(tally.imports.length, 0, 'the OK for the old Sales summary does not create it');
  assert.equal(lastEntry().voucherType, 'Sales Order');
  assert.equal(lastEntry().status, 'confirming', 'asked again with the new type');
  assert.match(store.listLog(lastEntry().id).map((l) => `${l.action} ${l.detail}`).join(' '), /TYPE CHANGED Sales -> Sales Order/);
  assert.match(ai.calls.at(-1)[0].content, /type "Sales Order"/);
  await send('ok');
  await drain();
  await drain();
  assert.equal(tally.imports.length, 1);
  assert.match(tally.imports[0], /VCHTYPE="Sales Order"/);
  assert.match(tally.imports[0], /<ISOPTIONAL>Yes<\/ISOPTIONAL>/);
});

test('the number saved for the sender was logged out: the company number receives and replies', async () => {
  await svc.saveSender('c1', { ...sender, confirm: false });
  getDb().prepare("UPDATE vai_senders SET account_id = 'gone-number' WHERE id = ?").run(sender.id);
  ai.answer = () => complete;
  await send('Sharma 10 cement');
  await drain();
  await drain();
  assert.equal(lastEntry()?.status, 'created');
  assert.equal(lastEntry().accountId, 'acc1');
  assert.ok(toRamesh().some((t) => /✅ VAI-/.test(t)), 'the reply went from the company number');
});

// ---------------------------------------------------------------- photos

test('photo with a caption: the photo goes to the AI with the text, same flow (summary -> OK -> voucher)', async () => {
  ai.answer = () => complete;
  await sendPhoto('Sharma ka order', { bytes: Buffer.from('ORDERPHOTO') });
  await drain();
  assert.equal(ai.calls.length, 1);
  const [img] = imagesIn(ai.calls[0]);
  assert.equal(img, `data:image/jpeg;base64,${Buffer.from('ORDERPHOTO').toString('base64')}`);
  assert.equal(ai.calls[0][1].content[1].image_url.detail, 'high');
  assert.match(textOf(ai.calls[0]), /\[NEW\].*: \(photo\) Sharma ka order/);
  assert.match(textOf(ai.calls[0]), /PHOTOS: 1 photo\(s\)/);
  assert.match(ai.calls[0][0].content, /8\. Photos:/, 'the photo rule is in the fixed rules');
  assert.equal(lastEntry().status, 'confirming', 'confirm setting of the sender is used as before');
  const msg = store.entryMessages(lastEntry().id).find((m) => m.direction === 'in');
  assert.ok(msg.mediaPath && fs.existsSync(msg.mediaPath), 'the photo is saved');
  await send('ok');
  await drain();
  assert.equal(tally.imports.length, 1, 'created in Tally like a typed order');
});

test('photo without a caption is read too; an old photo is not sent again with the next message', async () => {
  ai.answer = (n) => (n === 1 ? { action: 'ask', party: '', items: [{ name: 'Cement OPC 53', qty: 10, rate: null }], question: 'Which customer?' } : complete);
  await sendPhoto('');
  await drain();
  assert.equal(passedOn.length, 0, 'taken by Voucher with AI, not ignored');
  assert.equal(imagesIn(ai.calls[0]).length, 1);
  assert.match(textOf(ai.calls[0]), /\[NEW\].*: \(photo\)$/m);
  await send('Sharma Traders');
  await drain();
  assert.equal(ai.calls.length, 2);
  assert.equal(imagesIn(ai.calls[1]).length, 0, 'the old photo is not sent again');
  assert.equal(typeof ai.calls[1][1].content, 'string');
  assert.match(textOf(ai.calls[1]), /\[OLD\].*: \(photo\)/);
  assert.equal(lastEntry().status, 'confirming');
});

test('photo that cannot be downloaded / read: the sender is asked to send again or type it', async () => {
  ai.answer = () => complete;
  await sendPhoto('', { bytes: 'fail' });
  await drain();
  assert.equal(ai.calls.length, 0, 'nothing for the AI');
  assert.ok(toRamesh().some((t) => /photo could not be read/.test(t)));
  // with a caption: the caption is still read
  await sendPhoto('Sharma 10 cement', { bytes: 'fail' });
  await drain();
  assert.equal(ai.calls.length, 1);
  assert.equal(imagesIn(ai.calls[0]).length, 0);
  assert.match(textOf(ai.calls[0]), /Sharma 10 cement/);
});

test('AI model cannot read photos: the sender is asked to type it, nothing fails', async () => {
  const chat = ai.chatJson;
  ai.chatJson = async (id, messages) => {
    if (Array.isArray(messages[1].content)) throw new Error('OpenAI: Invalid content type. image_url is only supported by certain models.');
    return chat(id, messages);
  };
  try {
    ai.answer = () => complete;
    await sendPhoto('');
    await drain();
    assert.ok(toRamesh().some((t) => /photo could not be read/.test(t)));
    assert.equal(getDb().prepare("SELECT COUNT(*) n FROM action_queue WHERE status = 'failed'").get().n, 0);
  } finally {
    ai.chatJson = chat;
  }
});

test('a photo from someone who is not a sender is passed on (not read)', async () => {
  await sendPhoto('hello', { from: SURESH });
  await drain();
  assert.deepEqual(passedOn, ['hello']);
  assert.equal(ai.calls.length, 0);
});

// ---------------------------------------------------------------- not completed
const nothing = { action: 'ask', party: '', items: [], question: 'Please send the customer name and items.', summary: 'no details' };

test('no rate in the message or in Tally -> the rate of the last voucher with that item; a new rate replaces it', async () => {
  // TMT Bar 12mm has no standard price in Tally: the first time the rate is asked.
  ai.answer = () => ({ action: 'voucher', party: 'Sharma Traders', items: [{ name: 'TMT Bar 12mm', qty: 2, rate: null }], summary: 'tmt' });
  await send('tmt 2');
  await drain();
  assert.match(toRamesh().at(-1), /Please send the rate of TMT Bar 12mm/);
  ai.answer = () => ({ action: 'voucher', party: 'Sharma Traders', items: [{ name: 'TMT Bar 12mm', qty: 2, rate: 5000 }], summary: 'tmt' });
  await send('5000');
  await drain();
  await send('OK');
  await drain();
  assert.equal(lastEntry().status, 'created');

  // Next voucher: no rate written -> 5000 from the last voucher, not asked again.
  ai.answer = () => ({ action: 'voucher', party: 'Sharma Traders', items: [{ name: 'TMT Bar 12mm', qty: 3, rate: null }], summary: 'tmt' });
  await send('tmt 3');
  await drain();
  const e = lastEntry();
  assert.equal(e.code, 'VAI-000002');
  assert.equal(e.status, 'confirming');
  assert.equal(e.data.items[0].rate, 5000);
  assert.equal(e.data.items[0].rateFrom, 'last');
  assert.doesNotMatch(toRamesh().join('\n'), /VAI-000002[\s\S]*Please send the rate/);
  assert.match(toRamesh().at(-1), /TMT Bar 12mm 3 qtl × ₹5,000\.00 = ₹15,000\.00 \(last rate\)[\s\S]*send the changes \(for example another rate\)/);
  assert.equal(ai.calls.at(-1)[1].content.includes('"rate":5000'), false, 'the AI is not told the last rate as if the sender wrote it');

  // The sender changes it: the new rate is used.
  ai.answer = () => ({ action: 'voucher', party: 'Sharma Traders', items: [{ name: 'TMT Bar 12mm', qty: 3, rate: 5200 }], summary: 'tmt' });
  await send('rate 5200');
  await drain();
  assert.equal(lastEntry().data.items[0].rate, 5200);
  assert.equal(lastEntry().data.items[0].rateFrom, 'message');
  assert.doesNotMatch(toRamesh().at(-1), /last rate/);
  await send('OK');
  await drain();
  assert.match(tally.imports.at(-1), /5200/);
});

test('the same question again -> the cancel offer shows an example message with real names', async () => {
  ai.answer = () => ({ action: 'voucher', party: 'Sharma Traders', items: [{ name: 'Coffee powder', qty: 4, rate: null }], summary: 'coffee' });
  await send('coffee powder 4');
  await drain();
  assert.match(toRamesh().at(-1), /Item "Coffee powder" was not found/);
  assert.doesNotMatch(toRamesh().at(-1), /Send it like this/);
  await send('Abc');
  await drain();
  const offer = toRamesh().at(-1);
  assert.match(offer, /^The details are still missing:\nItem "Coffee powder" was not found[\s\S]*\n\nSend it like this: Sharma Traders, Cement OPC 53 4 bag, rate 100\n\nReply OK to cancel this voucher/);
  await send('Trader');
  await drain();
  assert.match(toRamesh().at(-1), /Send it like this:[\s\S]*Reply OK to cancel this voucher/, 'still the cancel offer (the same question)');
});

test('same details asked again -> the sender is asked to cancel; OK cancels it', async () => {
  ai.answer = () => nothing;
  await send('Yee');
  await drain();
  assert.equal(lastEntry().status, 'collecting');
  const first = toRamesh().at(-1);
  assert.doesNotMatch(first, /Reply OK to cancel/);
  await send('Yew');
  await drain();
  const offer = toRamesh().at(-1);
  assert.match(offer, /^The details are still missing:\n[\s\S]+\n\nReply OK to cancel this voucher, or send the details to create it\.\n\n\(VAI-000001\)$/);
  assert.equal(lastEntry().status, 'collecting');
  // asked again: still the cancel question, not the plain one
  await send('hmm');
  await drain();
  assert.match(toRamesh().at(-1), /Reply OK to cancel this voucher/);
  const calls = ai.calls.length;
  await send('OK');
  await drain();
  assert.equal(ai.calls.length, calls, 'OK is not sent to the AI');
  assert.equal(lastEntry().status, 'cancelled');
  assert.match(toRamesh().at(-1), /❌ VAI-000001 cancelled\. Nothing was created in Tally\./);
  assert.equal(tally.imports.length, 0);
  const log = store.listLog(lastEntry().id).map((l) => l.action);
  assert.ok(log.includes('ASKED TO CANCEL'));
});

test('asked to cancel, then the details come -> the voucher is made as usual', async () => {
  ai.answer = (n) => (n <= 2 ? nothing : complete);
  await send('hello');
  await drain();
  await send('wait');
  await drain();
  assert.match(toRamesh().at(-1), /Reply OK to cancel/);
  await send('Sharma Traders cement 10 bag');
  await drain();
  assert.equal(lastEntry().status, 'confirming');
  assert.match(toRamesh().at(-1), /Please check VAI-000001[\s\S]*Reply OK/);
  await send('OK');
  await drain();
  assert.equal(lastEntry().status, 'created', 'now OK creates the voucher');
  assert.equal(tally.imports.length, 1);
});

test('no reply for 2 hours while details are missing -> cancelled by AI, the sender is told why', async () => {
  ai.answer = () => nothing;
  await send('Yee');
  await drain();
  const e = lastEntry();
  advance(60 * 60_000);
  assert.equal(await svc.cancelIdle(), 0, 'not yet after 1 hour');
  await send('Yew'); // a reply: the 2 hours start again
  await drain();
  advance(100 * 60_000);
  assert.equal(await svc.cancelIdle(), 0, 'the last reply was 1 h 40 min ago');
  advance(25 * 60_000);
  assert.equal(await svc.cancelIdle(), 1);
  assert.equal(store.getEntry(e.id).status, 'cancelled');
  await drain({ wait: 1_000 });
  assert.match(toRamesh().at(-1), /❌ VAI-000001 cancelled by AI: no reply for 2 hours and the voucher details were not complete\. Nothing was created in Tally\.\nSend the full details again to make a new voucher\./);
  assert.match(store.listLog(e.id).at(-1).detail, /^Cancelled by AI: no reply for 2 hours and the voucher details were not complete\. Asked: /);
  assert.equal(await svc.cancelIdle(), 0, 'only once');
});

test('waiting for OK (all details given) is not cancelled after 2 hours', async () => {
  ai.answer = () => complete;
  await send('Sharma Traders cement 10 bag');
  await drain();
  assert.equal(lastEntry().status, 'confirming');
  advance(5 * 60 * 60_000);
  assert.equal(await svc.cancelIdle(), 0);
  assert.equal(lastEntry().status, 'confirming');
});

// ---------------------------------------------------------------- group: one voucher per member
test('group: two members at the same time -> each gets an own voucher, own questions and own OK', async () => {
  await svc.saveSender('c1', { kind: 'group', target: GROUP, name: 'Sales Team', accountId: 'acc1', voucherType: 'Sales', voucherBase: 'Sales', confirm: true });
  ai.answer = (_n, messages) => {
    const chat = messages[1].content;
    if (/TMT 2 qtl/.test(chat)) return { action: 'voucher', party: 'Sharma Traders', items: [{ name: 'TMT Bar 12mm', qty: 2, rate: 5000 }], summary: 'TMT' };
    return complete;
  };
  await send('Sharma Traders cement 10 bag', { from: RAMESH, group: GROUP, name: 'Ramesh' });
  await send('Sharma Traders TMT 2 qtl @5000', { from: SURESH, group: GROUP, name: 'Suresh' });
  await drain();

  assert.equal(ai.calls.length, 2, 'each member read separately');
  for (const call of ai.calls) {
    const chat = call[1].content;
    assert.ok(/cement 10 bag/.test(chat) !== /TMT 2 qtl/.test(chat), 'a member\'s chat has only his own messages');
  }
  const rows = store.listEntries('c1', { limit: 5 }).rows;
  assert.equal(rows.length, 2, 'two vouchers');
  assert.ok(rows.every((e) => e.status === 'confirming'));
  assert.deepEqual(rows.map((e) => e.member).sort(), [RAMESH, SURESH].sort());
  const inGroup = sent.filter((m) => m.jid === GROUP).map((m) => m.text);
  assert.ok(inGroup.some((t) => /^👤 Ramesh\nPlease check VAI-00000\d:[\s\S]*Cement OPC 53/.test(t)), 'answer starts with the member name');
  assert.ok(inGroup.some((t) => /^👤 Suresh\nPlease check VAI-00000\d:[\s\S]*TMT Bar 12mm/.test(t)));
  const list = await svc.listEntries('c1');
  assert.ok(list.rows.some((e) => e.senderName === 'Sales Team · Suresh'), 'the list shows the member');

  // Suresh's OK creates only Suresh's voucher
  await send('OK', { from: SURESH, group: GROUP, name: 'Suresh' });
  await drain();
  assert.equal(tally.imports.length, 1);
  assert.match(tally.imports[0], /TMT Bar 12mm/);
  const byMember = (m) => store.listEntries('c1', { limit: 5 }).rows.find((e) => e.member === m);
  assert.equal(byMember(SURESH).status, 'created');
  assert.equal(byMember(RAMESH).status, 'confirming', 'Ramesh\'s voucher still waits for Ramesh');

  // Ramesh cancels his own
  await send('cancel', { from: RAMESH, group: GROUP, name: 'Ramesh' });
  await drain();
  assert.equal(byMember(RAMESH).status, 'cancelled');
  assert.equal(byMember(SURESH).status, 'created');
  assert.match(sent.at(-1).text, /^👤 Ramesh\n❌ VAI-00000\d cancelled/);
});

test('private chat: unchanged (no member, no name line)', async () => {
  ai.answer = () => complete;
  await send('Sharma Traders cement 10 bag');
  await drain();
  assert.equal(lastEntry().member, '');
  assert.match(toRamesh().at(-1), /^Please check VAI-000001/);
});

// ---------------------------------------------------------------- "All voucher types"
const isTypeCall = (messages) => /^You find out which TallyPrime voucher type/.test(messages[0].content);
async function makeAll() {
  await svc.saveSender('c1', { id: sender.id, kind: 'number', target: '9000000001', name: 'Ramesh', voucherType: '*', voucherBase: '*', history: 4, confirm: true });
  sender = store.findSender('c1', 'number', RAMESH);
}

test('All voucher types: the type is clear from the message -> that type, then the usual flow', async () => {
  await makeAll();
  assert.equal(sender.voucherType, '*');
  assert.equal(sender.prompt, null, 'the default "All" prompt');
  assert.equal(sender.createAs, 'optional');
  ai.answer = (_n, messages) => (isTypeCall(messages) ? { action: 'type', voucherType: 'Sales', summary: 'a sales bill' } : complete);
  await send('sales bill Sharma Traders cement 10 bag');
  await drain();
  assert.equal(ai.calls.length, 2, 'one call for the type, one for the voucher');
  const [typeCall, voucherCall] = ai.calls;
  assert.match(typeCall[0].content, /BUSINESS INSTRUCTIONS:\nThis chat can make any of the voucher types/);
  assert.match(typeCall[1].content, /VOUCHER TYPES:\n- Sales\n- GST Sales \(Sales\)\n- Purchase\n- Sales Order\n- Receipt\n- Journal$/m);
  assert.doesNotMatch(typeCall[1].content, /Stock Journal/, 'types Voucher with AI cannot create are not offered');
  // The voucher itself: exactly like a Sales sender (Sales default prompt and lists).
  assert.match(voucherCall[0].content, /You prepare ONE TallyPrime voucher of type "Sales" \(Sales\)/);
  assert.match(voucherCall[0].content, /Party: the customer name must be in PARTIES/);
  const e = lastEntry();
  assert.equal(e.voucherType, 'Sales');
  assert.equal(e.status, 'confirming');
  assert.match(toRamesh().at(-1), /^Please check VAI-000001:\nSales – Sharma Traders/);
  await send('OK');
  await drain();
  assert.equal(lastEntry().status, 'created');
  assert.match(tally.imports[0], /VCHTYPE="Sales"/);
  assert.match(tally.imports[0], /<ISOPTIONAL>Yes<\/ISOPTIONAL>/);
});

test('All voucher types: not clear -> the sender is asked with a numbered list; "4" -> Sales Order', async () => {
  await makeAll();
  ai.answer = (_n, messages) =>
    isTypeCall(messages)
      ? { action: 'ask', question: 'Kaun sa voucher banana hai?', summary: 'cement for Sharma' }
      : { ...complete, summary: 'order' };
  await send('Sharma Traders cement 10 bag');
  await drain();
  let e = lastEntry();
  assert.equal(e.voucherType, '*');
  assert.equal(e.status, 'collecting');
  assert.equal(
    toRamesh().at(-1),
    'Kaun sa voucher banana hai?\n1. Sales\n2. GST Sales\n3. Purchase\n4. Sales Order\n5. Receipt\n6. Journal\nReply with the number or the name.\n\n(VAI-000001)',
  );
  assert.equal(ai.calls.length, 1, 'only the type was asked');

  await send('4');
  await drain();
  assert.equal(ai.calls.length, 2, 'the answer "4" needs no AI call for the type');
  assert.ok(!isTypeCall(ai.calls[1]));
  assert.match(ai.calls[1][0].content, /of type "Sales Order" \(Sales Order\)/);
  assert.match(ai.calls[1][1].content, /\[OLD\].*Sharma Traders cement 10 bag/, 'the details sent before are read with it');
  e = lastEntry();
  assert.equal(e.id, 1, 'the same voucher continues');
  assert.equal(e.voucherType, 'Sales Order');
  assert.equal(e.status, 'confirming');
  assert.ok(store.listLog(e.id).some((l) => l.action === 'TYPE CHOSEN' && l.detail === 'Sales Order (the sender chose it)'));
});

test('All voucher types: a greeting is ignored; the type can also be answered by name', async () => {
  await makeAll();
  ai.answer = (_n, messages) => (isTypeCall(messages) ? { action: 'ignore', summary: 'hello' } : complete);
  await send('hello');
  await drain();
  assert.equal(store.listEntries('c1', { limit: 5 }).rows.length, 0, 'no voucher started');
  assert.equal(toRamesh().length, 0, 'no answer');

  ai.answer = (_n, messages) => (isTypeCall(messages) ? { action: 'ask', question: 'Which voucher?' } : complete);
  await send('Sharma Traders cement 10 bag');
  await drain();
  await send('gst sales');
  await drain();
  const e = lastEntry();
  assert.equal(e.voucherType, 'GST Sales');
  assert.equal(e.voucherBase, 'Sales');
  assert.equal(e.status, 'confirming');
});

test('activity log: message received, waiting, AI request with read time and answer, voucher steps; Clear keeps the steps', async () => {
  svc.clearActivity('c1');
  ai.answer = () => complete;
  advance(1_000 - (clock % 1_000)); // WhatsApp's time is in whole seconds
  await send('Sharma Traders cement 10 bag');
  await drain({ wait: 0, rounds: 2 });
  await drain();
  const rows = svc.activityLog('c1');
  const titles = rows.map((r) => r.title);
  assert.ok(titles.includes('Message received'), titles.join(' | '));
  assert.ok(titles.includes('Waiting for more messages'));
  const answer = rows.find((r) => r.title === 'AI answer');
  assert.ok(answer, 'AI answer row');
  assert.equal(answer.source, 'ai');
  assert.ok(answer.ms !== null, 'how long the AI took');
  assert.match(answer.detail, /read \d+(\.\d)? s after the last message/);
  const body = svc.activityEntry(answer.ref);
  assert.match(body.request, /Sharma Traders/);
  assert.ok(body.response.length > 0);
  const step = rows.find((r) => r.title === 'Summary sent - waiting for OK');
  assert.ok(step, 'voucher step from vai_log');
  assert.equal(step.voucher.code, 'VAI-000001');
  assert.ok(rows.every((r, i) => i === 0 || rows[i - 1].at >= r.at), 'newest first');

  svc.clearActivity('c1');
  const after = svc.activityLog('c1');
  assert.ok(!after.some((r) => r.source === 'ai' || r.title === 'Message received'));
  assert.ok(after.some((r) => r.source === 'voucher'), "vouchers' steps stay");
});

test('quiet time from the messages: 0.5 s for every message', () => {
  assert.equal(voucherQuietFor(['Sales order Sharma Traders cement 10 bag @ 350']), 500);
  assert.equal(voucherQuietFor(['Sharma Traders, cement 10 bag, rate 350']), 500);
  assert.equal(voucherQuietFor(['sales order'], { asked: true }), 500);
  assert.equal(voucherQuietFor(['2'], { asked: true }), 500);
  assert.equal(voucherQuietFor([''], { photo: true }), 500);
  assert.equal(voucherQuietFor(['Sharma Traders']), 500);
  assert.equal(voucherQuietFor(['new order']), 500);
});

test('a message goes to the AI ~0.5 s after it; messages within 0.5 s are read together', async () => {
  ai.answer = () => complete;
  await send('Sales order Sharma Traders cement 10 bag @ 350');
  await drain({ wait: 0, rounds: 2 });
  assert.equal(ai.calls.length, 0, 'not at once');
  await drain({ wait: 500, rounds: 3 });
  assert.equal(ai.calls.length, 1, 'read after 0.5 s');
  assert.equal(lastEntry().status, 'confirming');

  await send('CANCEL');
  await drain();
  ai.calls.length = 0;
  advance(1_000 - (clock % 1_000)); // WhatsApp's time is in whole seconds
  await send('Sharma Traders');
  await drain({ wait: 300, rounds: 3 });
  assert.equal(ai.calls.length, 0, 'still waiting at 0.3 s');
  await send('cement 10 bag @ 350');
  await drain({ wait: 0, rounds: 1 }); // the message is saved
  await drain({ wait: 500, rounds: 3 });
  assert.equal(ai.calls.length, 1, 'both messages read together, ~0.5 s after the last one');
  assert.match(ai.calls[0][1].content, /Sharma Traders[\s\S]*cement 10 bag/);
});

test('"typing..." shows in the WhatsApp chat of the sender while the AI reads, and stops after (not during the wait)', async () => {
  let duringAi = null;
  ai.answer = () => {
    duringAi = presence.map((p) => p.state);
    return complete;
  };
  advance(1_000 - (clock % 1_000)); // WhatsApp's time is in whole seconds
  await send('Sharma Traders cement 10 bag');
  await drain({ wait: 0, rounds: 2 });
  assert.equal(presence.length, 0, 'no typing while only waiting for more messages');
  await drain();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(duringAi, ['composing'], 'typing... while the AI reads');
  assert.equal(presence.at(-1).state, 'paused', 'typing stops after');
  assert.ok(presence.every((p) => p.jid === `${RAMESH}@s.whatsapp.net`), 'in the chat of the sender');
  assert.equal(lastEntry().status, 'confirming', 'the voucher works as before');
});

test('a message that arrives while the AI is reading is read again after 0.5 s, not after 1 minute', async () => {
  let extraSent = false;
  ai.answer = () => {
    if (!extraSent) {
      extraSent = true;
      // arrives while the AI is reading the first message
      send('cement 10 bag').catch(() => {});
      return { action: 'ask', party: 'Sharma Traders', items: [], question: 'Kaunsa item aur kitna?' };
    }
    return complete;
  };
  await send('Sharma Traders');
  await drain({ wait: 500, rounds: 3 });
  assert.equal(ai.calls.length, 1);
  await drain({ wait: 1_000, rounds: 3 });
  assert.equal(ai.calls.length, 2, 'read again within ~1 s');
  assert.equal(lastEntry().status, 'confirming');
});

test('Tally refuses and the sender can fix it: the AI asks, the answer continues the SAME voucher, created on the next try', async () => {
  await svc.saveSender('c1', { ...sender, confirm: false });
  ai.answer = (_n, messages) => {
    if (isRefusedCall(messages)) return { action: 'ask', question: 'Tally mein cement ki quantity 10 nahi ban rahi. Sahi quantity bataiye?' };
    return complete;
  };
  tally.reject = 'Negative stock not allowed: Cement OPC 53';
  await send('Sharma 10 cement');
  await drain();
  await drain();
  assert.equal(tally.imports.length, 1);
  let e = lastEntry();
  assert.equal(e.status, 'collecting', 'not Failed: waiting for the sender');
  assert.match(toRamesh().at(-1), /Sahi quantity bataiye\?\n\n\(VAI-000001\)/);
  assert.doesNotMatch(toRamesh().join('\n'), /could not be created/);

  tally.reject = null;
  ai.answer = (_n, messages) => {
    assert.match(textOf(messages), /TALLY REFUSED THE LAST TRY OF THIS VOUCHER: Negative stock not allowed/, 'the AI sees why Tally refused it');
    return { ...complete, items: [{ name: 'Cement OPC 53', qty: 4, rate: null }] };
  };
  await send('4 bag kar do');
  await drain();
  assert.equal(tally.imports.length, 2, 'created again');
  e = lastEntry();
  assert.equal(e.code, 'VAI-000001', 'the same voucher, no new code');
  assert.equal(e.status, 'created');
  assert.match(tally.imports[1], /<ACTUALQTY> 4 bag<\/ACTUALQTY>/);
});

test('Tally refuses again and again: asked at most twice, then Failed as before', async () => {
  await svc.saveSender('c1', { ...sender, confirm: false });
  ai.answer = (_n, messages) => (isRefusedCall(messages) ? { action: 'ask', question: 'Please send the correct date.' } : complete);
  tally.reject = 'Voucher date is before the books beginning';
  await send('Sharma 10 cement');
  await drain();
  await drain();
  for (const reply of ['1 Dec', '2 Dec']) {
    await send(reply);
    await drain();
    await drain();
  }
  assert.equal(tally.imports.length, 3);
  assert.equal(lastEntry().status, 'failed');
  assert.equal(toRamesh().filter((t) => /Please send the correct date/.test(t)).length, 2);
  assert.match(toRamesh().at(-1), /could not be created in Tally\. The office will check it\./);
});

// ---------------------------------------------------------------- godown (automatic, never asked)
const godownsXml = (...list) =>
  `<ENVELOPE><DATA><COLLECTION>${list.map(([n, id]) => `<GODOWN NAME="${n}"><MASTERID>${id}</MASTERID></GODOWN>`).join('')}</COLLECTION></DATA></ENVELOPE>`;
const godownIn = (xml) => [...xml.matchAll(/<GODOWNNAME>([^<]*)<\/GODOWNNAME>/g)].map((m) => m[1]);

test('godown is picked automatically, never asked: one renamed godown -> that one; several -> Main Location, else the first', async () => {
  await svc.saveSender('c1', { ...sender, confirm: false });
  ai.answer = () => complete;
  const cases = [
    [godownsXml(['Shop', 5]), 'Shop'],
    [godownsXml(['Warehouse', 9], ['Main Location', 1]), 'Main Location'],
    [godownsXml(['Warehouse', 9], ['Shop', 4]), 'Shop'],
    ['<ENVELOPE><LINEERROR>Could not read</LINEERROR></ENVELOPE>', 'Main Location'],
  ];
  for (const [xml, expected] of cases) {
    tally.godownsXml = xml;
    advance(3_600_000); // the lists are read again
    await send('Sharma 10 cement');
    await drain();
    assert.deepEqual(godownIn(tally.imports.at(-1)), [expected], xml);
  }
  assert.ok(!ai.calls.some((c) => /godown/i.test(textOf(c))), 'the AI is never told about godowns');
  assert.ok(!toRamesh().some((t) => /godown/i.test(t)), 'the sender is never asked');
});

test('godown list: Tally placeholders left out; mainGodown rules', () => {
  const list = parseGodowns(`<ENVELOPE><DATA><COLLECTION>
    <GODOWN NAME="&#4; Not Applicable"></GODOWN><GODOWN NAME="B"><MASTERID>7</MASTERID></GODOWN><GODOWN NAME="A &amp; Co"><MASTERID>3</MASTERID></GODOWN>
  </COLLECTION></DATA></ENVELOPE>`);
  assert.deepEqual(list.map((g) => g.name), ['B', 'A & Co']);
  assert.equal(mainGodown(list), 'A & Co', 'the first one in Tally');
  assert.equal(mainGodown([{ name: 'main location', masterId: 9 }, { name: 'X', masterId: 1 }]), 'main location');
  assert.equal(mainGodown([]), null);
});
