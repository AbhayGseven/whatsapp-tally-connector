// Voucher Approval through the REAL action queue: a YES that arrives while Tally is not
// available is recorded at once and the posting waits in the queue; it is done by itself
// once Tally is back. Messages wait while the WhatsApp number is disconnected.
// Fake Tally and fake WhatsApp (same as the acceptance tests); real database and queue.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { openTempDb, addCompany } from '../helpers/tempDb.js';
import { insertAccount, deleteAccount, getAccount, getDb } from '../../electron/services/database.js';
import { TallyError } from '../../electron/services/tallyApi.js';
import { MessageRouter } from '../../electron/services/messageRouter.js';
import { VoucherApprovalService } from '../../electron/services/voucherApproval/index.js';
import * as store from '../../electron/services/voucherApproval/store.js';
import { ActionQueue } from '../../electron/services/queue/index.js';

const RAMESH = '919000000001';
const OWNER = '919000000003';

// ---------------------------------------------------------------- fake Tally
// Like Tally: one AlterID counter for the company; every create/alter takes the next number.
const tally = { vouchers: new Map(), up: true, imports: [], alterId: 0 };
function addVoucher(v) {
  const voucher = {
    voucherNo: '1', date: '30-Nov-2026', party: 'ABC Traders', narration: '', enteredBy: 'maker',
    isOptional: true, isCancelled: false, isDeleted: false, itemLines: [], ...v,
    alterId: ++tally.alterId,
  };
  voucher.masterId = tally.vouchers.size + 1;
  voucher.ledgerLines = [{ ledger: voucher.party, amount: -voucher.amount }, { ledger: 'Sales', amount: voucher.amount }];
  voucher.raw = `<VOUCHER REMOTEID="${voucher.guid}" VCHTYPE="${voucher.voucherType}" ACTION="Create"><ISOPTIONAL>Yes</ISOPTIONAL></VOUCHER>`;
  tally.vouchers.set(voucher.guid, voucher);
  return voucher;
}
const down = () => {
  if (!tally.up) throw new TallyError('Cannot reach Tally at http://localhost:9000.');
};
const tallyClient = {
  listOpenCompanies: async () => (down(), [{ name: 'Test', guid: 'guid-c1' }]),
  listVoucherTypes: async () => [],
  postXml: async () => {
    throw new Error('not used: the test replaces the voucher source');
  },
};
// The flow uses createVoucherSource(tallyClient); give it a client whose postXml
// answers like Tally, driven by the fake voucher map.
tallyClient.postXml = async (_config, body) => {
  down();
  if (body.includes('<USE>Printed Invoice</USE>')) {
    tally.prints = (tally.prints ?? 0) + 1;
    if (tally.printBroken) return '<ENVELOPE><LINEERROR>Could not print</LINEERROR></ENVELOPE>';
    const id = Number(body.match(/"ID:(\d+)"/)[1]);
    const v = [...tally.vouchers.values()].find((x) => x.masterId === id);
    return `<HTML charset="utf-16"><HEAD></HEAD><BODY><TABLE bgcolor="#2a67b1"><TR><TH>Accounting Voucher Display</TH></TR></TABLE>
      <TABLE><TR><TD>Test</TD><TD>Invoice No.</TD><TD>${v.voucherNo}</TD></TR><TR><TD>Amount Chargeable (in words)</TD></TR>
      <TR><TD>Authorised Signatory</TD></TR></TABLE></BODY></HTML>`;
  }
  if (body.includes('<TALLYREQUEST>Import</TALLYREQUEST>') || body.includes('<TALLYREQUEST>Import Data</TALLYREQUEST>')) {
    tally.imports.push(body);
    const masterId = Number(body.match(/TAGNAME="MasterID" TAGVALUE="(\d+)"/)?.[1]);
    const v = [...tally.vouchers.values()].find((x) => x.masterId === masterId);
    if (tally.createInsteadOfAlter) {
      // A Tally that does not find the voucher: a NEW regular voucher, the optional one untouched.
      const copy = { ...v, guid: `${v.guid}-copy${tally.imports.length}`, isOptional: false, alterId: ++tally.alterId };
      tally.vouchers.set(copy.guid, copy);
      return '<RESPONSE><CREATED>1</CREATED><ALTERED>0</ALTERED><ERRORS>0</ERRORS></RESPONSE>';
    }
    if (!v) return '<RESPONSE><CREATED>0</CREATED><ALTERED>0</ALTERED><ERRORS>1</ERRORS><LINEERROR>Voucher not found</LINEERROR></RESPONSE>';
    if (/<ISOPTIONAL>No<\/ISOPTIONAL>/.test(body)) v.isOptional = false;
    v.alterId = ++tally.alterId;
    return '<RESPONSE><CREATED>0</CREATED><ALTERED>1</ALTERED><ERRORS>0</ERRORS></RESPONSE>';
  }
  const all = [...tally.vouchers.values()];
  const after = Number(body.match(/\$AlterID &gt; (\d+)/)?.[1] ?? -1);
  const optionalOnly = body.includes('AND $IsOptional');
  const guids = [...body.matchAll(/\$GUID = "([^"]+)"/g)].map((m) => m[1]);
  let list = all;
  if (guids.length) list = all.filter((v) => guids.includes(v.guid));
  else if (after >= 0) list = all.filter((v) => v.alterId > after && (!optionalOnly || v.isOptional));
  // Like Tally: Child Of the voucher type (case ignored) - the scan asks once per rule type.
  const onlyType = body.match(/<CHILDOF>"([^"]+)"<\/CHILDOF>/)?.[1];
  if (onlyType) {
    tally.typeRequests = [...(tally.typeRequests ?? []), onlyType];
    list = list.filter((v) => v.voucherType.toLowerCase() === onlyType.toLowerCase());
  }
  const xml = list
    .map(
      (v) => `<VOUCHER REMOTEID="${v.guid}" VCHTYPE="${v.voucherType}" ACTION="Create">
  <GUID>${v.guid}</GUID><MASTERID> ${v.masterId}</MASTERID><ALTERID> ${v.alterId}</ALTERID><VOUCHERTYPENAME>${v.voucherType}</VOUCHERTYPENAME>
  <VOUCHERNUMBER>${v.voucherNo}</VOUCHERNUMBER><DATE>20261130</DATE><PARTYLEDGERNAME>${v.party}</PARTYLEDGERNAME>
  <AMOUNT>-${v.amount.toFixed(2)}</AMOUNT><ISOPTIONAL>${v.isOptional ? 'Yes' : 'No'}</ISOPTIONAL><ISCANCELLED>No</ISCANCELLED>
  <ALLLEDGERENTRIES.LIST><LEDGERNAME>${v.party}</LEDGERNAME><AMOUNT>-${v.amount.toFixed(2)}</AMOUNT></ALLLEDGERENTRIES.LIST>
  <ALLLEDGERENTRIES.LIST><LEDGERNAME>Sales</LEDGERNAME><AMOUNT>${v.amount.toFixed(2)}</AMOUNT></ALLLEDGERENTRIES.LIST>
</VOUCHER>`,
    )
    .join('');
  return `<ENVELOPE><BODY><DESC><CMPINFO><VOUCHER>0</VOUCHER></CMPINFO></DESC><DATA><COLLECTION>${xml}</COLLECTION></DATA></BODY></ENVELOPE>`;
};

// ---------------------------------------------------------------- fake WhatsApp
const sent = []; // { jid, content, id }
let seq = 0;
const socket = {
  onWhatsApp: async (num) => [{ exists: true, jid: `${num}@s.whatsapp.net` }],
  sendMessage: async (jid, content) => {
    const id = `OUT${++seq}`;
    sent.push({ jid, content, id });
    return { key: { id } };
  },
  groupFetchAllParticipating: async () => ({}),
  signalRepository: { lidMapping: { getPNForLID: async (lid) => (lid === '111@lid' ? `${RAMESH}:2@s.whatsapp.net` : null) } },
};
const whatsapp = new EventEmitter();
whatsapp.getSocket = (id) => (id === 'acc1' ? socket : null);

const router = new MessageRouter();
router.attach(whatsapp);

// A reply arriving on WhatsApp, through the real router.
async function reply(text, { from, group = null, quoted = null, lid = null } = {}) {
  const key = group
    ? { remoteJid: group, participant: `${from}@s.whatsapp.net`, fromMe: false, id: `IN${++seq}` }
    : { remoteJid: lid ?? `${from}@s.whatsapp.net`, fromMe: false, id: `IN${++seq}` };
  const message = quoted ? { extendedTextMessage: { text, contextInfo: { stanzaId: quoted } } } : { conversation: text };
  await router.dispatch({ accountId: 'acc1', socket, upsert: { type: 'notify', messages: [{ key, message, pushName: 'Someone' }] } });
}

const byGuid = (guid) => store.latestForGuid('c1', guid);
const toRamesh = () => sent.filter((s) => s.jid === `${RAMESH}@s.whatsapp.net`);

let waConnected = true;
whatsapp.getSocket = (id) => (id === 'acc1' && waConnected ? socket : null);

const queue = new ActionQueue();
const svc = new VoucherApprovalService();
let clock = Date.now();
const advance = (ms) => (clock += ms);
// Runs the queue until nothing more is due (like the 1-second timer would).
async function drain(rounds = 6) {
  advance(61_000); // a new minute: the speed limit does not hold the test back
  for (let i = 0; i < rounds; i += 1) await queue.tick();
}

before(() => {
  const dir = openTempDb();
  addCompany('c1', 'Test');
  insertAccount({ id: 'acc1', label: 'Office', companyId: 'c1' });
  queue.init({
    now: () => clock,
    start: false,
    // Like main.js: a number no longer in the app is not waited for (the job reports it).
    whatsappReady: (id) => (!getAccount(id) || whatsapp.getSocket(id) ? null : 'Waiting for WhatsApp: the number is not connected.'),
    tallyReady: () => (tally.up || tally.pretendUp ? null : 'Waiting for Tally: it is not connected.'),
  });
  svc.init({
    tallyClient,
    getTallyConfig: () => ({ host: 'localhost', port: 9000 }),
    whatsapp,
    router,
    dataDir: dir,
    renderPdf: async (html, file) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, html);
    },
    queue,
    start: false,
  });
  svc.saveSettings('c1', { enabled: true });
  svc.saveRule('c1', {
    voucherType: 'Sales', amountLimit: '100000',
    checkerType: 'number', checkerValue: RAMESH, checkerName: 'Ramesh',
    approverType: 'number', approverValue: OWNER, approverName: 'Owner',
    senderSessionId: 'acc1',
  });
});

test('scan -> the approval message goes through the queue (not sent directly)', async () => {
  addVoucher({ guid: 'q1', voucherType: 'Sales', voucherNo: 'S-1', amount: 500 });
  await svc.scanNow('c1');
  assert.equal(byGuid('q1').status, 'PENDING_CHECKER');
  assert.equal(toRamesh().length, 0, 'queued, not yet sent');
  const job = queue.list({ status: 'pending' }).find((j) => j.kind === 'va.send');
  assert.ok(job, 'a va.send job is waiting');
  await drain();
  assert.equal(toRamesh().length, 1);
  assert.equal(toRamesh()[0].content.mimetype, 'application/pdf');
  assert.equal(queue.get(job.id).status, 'done');
});

test('WhatsApp disconnected: the message waits in the queue and goes once it is back', async () => {
  addVoucher({ guid: 'q2', voucherType: 'Sales', voucherNo: 'S-2', amount: 600 });
  waConnected = false;
  await svc.scanNow('c1');
  await drain();
  const before = toRamesh().length;
  const job = queue.list({ status: 'waiting' }).find((j) => j.kind === 'va.send');
  assert.ok(job, 'waiting');
  assert.match(job.waitReason, /WhatsApp/);
  assert.equal(job.attempts, 0);
  // A second scan does not queue the same message twice.
  await svc.scanNow('c1');
  assert.equal(queue.list({ status: 'pending' }).filter((j) => j.kind === 'va.send').length, 1);

  waConnected = true;
  advance(61_000);
  await drain();
  assert.equal(toRamesh().length, before + 1);
  assert.equal(queue.get(job.id).status, 'done');
});

test('Tally down: YES replies are recorded at once; posting waits and is done when Tally is back', async () => {
  const a = byGuid('q1');
  const checkerMsg = toRamesh().find((s) => s.content.caption?.includes(a.code));
  tally.up = false;

  // Checker YES (a reply to the PDF): saved in the queue, handled, answer queued.
  await router.dispatch({
    accountId: 'acc1', socket,
    upsert: { type: 'notify', messages: [{ key: { remoteJid: `${RAMESH}@s.whatsapp.net`, fromMe: false, id: 'IN-Y1' }, message: { extendedTextMessage: { text: 'yes', contextInfo: { stanzaId: checkerMsg.id } } } }] },
  });
  assert.equal(queue.list({}).filter((j) => j.kind === 'va.incoming').length, 1, 'the reply is saved first');
  await drain();
  assert.equal(byGuid('q1').status, 'PENDING_APPROVER');
  assert.ok(sent.some((s) => s.jid === `${RAMESH}@s.whatsapp.net` && s.content.text === `${a.code} approved. Sent to Approver.`), 'answer sent via the queue');
  const toOwner = sent.filter((s) => s.jid === `${OWNER}@s.whatsapp.net` && s.content.caption?.includes(a.code));
  assert.equal(toOwner.length, 1, 'sent to the Approver (the PDF was already made)');

  // The same message delivered twice by WhatsApp is handled once.
  await router.dispatch({
    accountId: 'acc1', socket,
    upsert: { type: 'notify', messages: [{ key: { remoteJid: `${OWNER}@s.whatsapp.net`, fromMe: false, id: 'IN-Y2' }, message: { extendedTextMessage: { text: 'yes', contextInfo: { stanzaId: toOwner[0].id } } } }] },
  });
  await router.dispatch({
    accountId: 'acc1', socket,
    upsert: { type: 'notify', messages: [{ key: { remoteJid: `${OWNER}@s.whatsapp.net`, fromMe: false, id: 'IN-Y2' }, message: { extendedTextMessage: { text: 'yes', contextInfo: { stanzaId: toOwner[0].id } } } }] },
  });
  await drain();
  assert.equal(byGuid('q1').status, 'APPROVED', 'approved, but Tally is down');
  const post = queue.list({ status: 'waiting' }).find((j) => j.kind === 'va.post');
  assert.ok(post, 'the posting waits in the queue');
  assert.match(post.waitReason, /Tally/);
  assert.equal(tally.imports.length, 0, 'nothing sent to Tally while it is down');

  tally.up = true;
  advance(61_000);
  await drain();
  assert.equal(byGuid('q1').status, 'POSTED');
  assert.equal(tally.vouchers.get('q1').isOptional, false, 'regular in Tally');
  assert.equal(queue.get(post.id).status, 'done');
  assert.equal(tally.imports.length, 1, 'posted exactly once');
});

test("the app's own messages and ordinary chat are never queued", async () => {
  const count = queue.list({}).length;
  await router.dispatch({
    accountId: 'acc1', socket,
    upsert: { type: 'notify', messages: [
      { key: { remoteJid: `${OWNER}@s.whatsapp.net`, fromMe: false, id: 'IN-O1' }, message: { conversation: 'Reply YES or NO for APR-000001.' } },
      { key: { remoteJid: `${OWNER}@s.whatsapp.net`, fromMe: false, id: 'IN-O2' }, message: { conversation: 'hello, how are you' } },
    ] },
  });
  assert.equal(queue.list({}).length, count);
});

// ---------------------------------------------------------------- computer was off

const secondsAgo = (s) => Math.floor(Date.now() / 1000) - s;
const offlineBatch = (messages) => router.dispatch({ accountId: 'acc1', socket, upsert: { type: 'append', messages } });
const live = (messages) => router.dispatch({ accountId: 'acc1', socket, upsert: { type: 'notify', messages } });
const replyTo = (from, id, sentMsg, text = 'yes', extra = {}) => ({
  key: { remoteJid: `${from}@s.whatsapp.net`, fromMe: false, id },
  message: { extendedTextMessage: { text, contextInfo: { stanzaId: sentMsg.id } } },
  ...extra,
});
const sentTo = (num, code) => sent.find((s) => s.jid === `${num}@s.whatsapp.net` && s.content.caption?.includes(code));

test('computer off for 2 days: replies written meanwhile are handled after start, in order', async () => {
  addVoucher({ guid: 'off1', voucherType: 'Sales', voucherNo: 'S-OFF', amount: 700 });
  await svc.scanNow('c1');
  await drain();
  const a = byGuid('off1');
  const toChecker = sentTo(RAMESH, a.code);
  assert.ok(toChecker);

  // Saturday Ramesh says YES (app off). Monday WhatsApp delivers it as an offline message.
  await offlineBatch([replyTo(RAMESH, 'OFF-1', toChecker, 'yes', { messageTimestamp: secondsAgo(2 * 86_400) })]);
  const reply = queue.list({}).find((j) => j.kind === 'va.incoming' && /received while offline/.test(j.title));
  assert.ok(reply, 'saved in the queue, marked "received while offline"');
  await drain(10);
  assert.equal(byGuid('off1').status, 'PENDING_APPROVER');
  const toOwner = sentTo(OWNER, a.code);
  assert.ok(toOwner, 'sent to the Approver right after start');

  // The Approver answers: approved and posted to Tally.
  await live([replyTo(OWNER, 'LIVE-1', toOwner)]);
  await drain(10);
  assert.equal(byGuid('off1').status, 'POSTED');
});

test('offline replies are handled oldest first', async () => {
  addVoucher({ guid: 'ord1', voucherType: 'Sales', voucherNo: 'S-O1', amount: 701 });
  addVoucher({ guid: 'ord2', voucherType: 'Sales', voucherNo: 'S-O2', amount: 702 });
  await svc.scanNow('c1');
  await drain();
  const a1 = byGuid('ord1');
  const a2 = byGuid('ord2');
  // Delivered newest first; the app sorts by the time they were written.
  await offlineBatch([
    replyTo(RAMESH, 'ORD-B', sentTo(RAMESH, a2.code), 'no', { messageTimestamp: secondsAgo(3_600) }),
    replyTo(RAMESH, 'ORD-A', sentTo(RAMESH, a1.code), 'yes', { messageTimestamp: secondsAgo(7_200) }),
  ]);
  const jobs = queue.list({}).filter((j) => j.kind === 'va.incoming' && /offline/.test(j.title)).sort((x, y) => x.id - y.id).slice(-2);
  assert.match(jobs[0].title, /: yes$/, 'the older one first');
  await drain(10);
  assert.equal(byGuid('ord1').status, 'PENDING_APPROVER');
  assert.equal(byGuid('ord2').status, 'REJECTED');
});

test('a reply delivered twice (live, then again as offline) is handled once', async () => {
  addVoucher({ guid: 'dup1', voucherType: 'Sales', voucherNo: 'S-DUP', amount: 710 });
  await svc.scanNow('c1');
  await drain();
  const a = byGuid('dup1');
  const reply = replyTo(RAMESH, 'DUP-1', sentTo(RAMESH, a.code), 'yes', { messageTimestamp: secondsAgo(60) });
  await live([reply]);
  await drain();
  const yesCount = () => store.listLog(a.id).filter((l) => l.action === 'YES').length;
  const answers = () => sent.filter((s) => s.content.text === `${a.code} approved. Sent to Approver.`).length;
  assert.equal(yesCount(), 1);
  assert.equal(answers(), 1);
  await offlineBatch([reply]);
  await drain();
  assert.equal(yesCount(), 1, 'not counted again');
  assert.equal(answers(), 1, 'no second answer');
  assert.equal(store.listLog(a.id).filter((l) => l.action === 'IGNORED_REPLY').length, 0);
});

test('offline messages older than 7 days, own messages and channels are not read', async () => {
  const before = queue.list({}).length;
  await offlineBatch([
    { key: { remoteJid: `${RAMESH}@s.whatsapp.net`, fromMe: false, id: 'OLD-1' }, messageTimestamp: secondsAgo(8 * 86_400), message: { conversation: 'YES APR-000001' } },
    { key: { remoteJid: `${RAMESH}@s.whatsapp.net`, fromMe: true, id: 'ME-1' }, messageTimestamp: secondsAgo(60), message: { conversation: 'YES APR-000001' } },
    { key: { remoteJid: '1203@newsletter', fromMe: false, id: 'NL-1' }, messageTimestamp: secondsAgo(60), message: { conversation: 'yes' } },
  ]);
  assert.equal(queue.list({}).length, before);
});

// ---------------------------------------------------------------- errors

test('Tally stops answering while posting: never Failed, posted once Tally is back', async () => {
  addVoucher({ guid: 'pt1', voucherType: 'Sales', voucherNo: 'S-PT', amount: 720 });
  await svc.scanNow('c1');
  await drain();
  const a = byGuid('pt1');
  await live([replyTo(RAMESH, 'PT-1', sentTo(RAMESH, a.code))]);
  await drain();
  // Tally looks connected (last check) but the posting request itself cannot reach it.
  tally.pretendUp = true;
  tally.up = false;
  await live([replyTo(OWNER, 'PT-2', sentTo(OWNER, a.code))]);
  await drain();
  const post = queue.list({}).find((j) => j.kind === 'va.post' && j.payload.approvalId === a.id);
  assert.equal(post.status, 'pending', 'not Failed');
  assert.equal(post.attempts, 0, 'no try counted');
  assert.match(post.waitReason, /Connection problem/);
  const imports = tally.imports.length;
  tally.up = true;
  tally.pretendUp = false;
  advance(61_000);
  await drain();
  assert.equal(byGuid('pt1').status, 'POSTED');
  assert.equal(queue.get(post.id).status, 'done');
  assert.equal(tally.imports.length, imports + 1, 'posted exactly once');
});

test("the number saved in a rule was removed: the approval goes from the company's number", async () => {
  insertAccount({ id: 'acc-old', label: 'Old', companyId: 'c1' });
  getDb().exec('PRAGMA foreign_keys = OFF');
  svc.saveRule('c1', {
    voucherType: 'Purchase', amountLimit: '100000',
    checkerType: 'number', checkerValue: RAMESH, checkerName: 'Ramesh',
    approverType: 'number', approverValue: OWNER, approverName: 'Owner',
  });
  // Older data: the rule still names a number that was removed later.
  getDb().prepare("UPDATE va_rules SET sender_session_id = 'acc-old' WHERE voucher_type = 'Purchase'").run();
  deleteAccount('acc-old');
  addVoucher({ guid: 'p1', voucherType: 'Purchase', voucherNo: 'P-1', amount: 900 });
  await svc.scanNow('c1');
  await drain();
  const a = byGuid('p1');
  const job = queue.list({}).find((j) => j.kind === 'va.send' && j.payload.approvalId === a.id);
  assert.equal(job.status, 'done');
  assert.equal(store.getApproval(a.id).senderSessionId, 'acc1');
  assert.ok(sent.some((s) => s.jid === `${RAMESH}@s.whatsapp.net` && s.content.caption?.includes(a.code)), 'sent to the Checker');
});

// ---------------------------------------------------------------- reminders after 2 days off

test('laptop off 2 days, reminder every 2 h: ONE reminder after start (not 24), the next one 2 h later', async () => {
  svc.saveRule('c1', {
    voucherType: 'Contra', amountLimit: '100000', checkerType: 'none',
    approverType: 'number', approverValue: OWNER, approverName: 'Owner',
    senderSessionId: 'acc1', reminderHours: 2,
  });
  addVoucher({ guid: 'rem1', voucherType: 'Contra', voucherNo: 'C-1', amount: 300 });
  await svc.scanNow('c1');
  await drain();
  const a = byGuid('rem1');
  const toOwner = () => sent.filter((s) => s.jid === `${OWNER}@s.whatsapp.net` && s.content.caption?.includes(a.code));
  assert.equal(toOwner().length, 1, 'the PDF');

  // The laptop is off for 2 days: the PDF was sent 48 hours ago.
  getDb().prepare('UPDATE va_log SET created_at = created_at - ? WHERE approval_id = ?').run(48 * 3_600_000, a.id);

  // Start: several scans run (and nothing is sent between them, e.g. WhatsApp still connecting).
  await svc.scanNow('c1');
  await svc.scanNow('c1');
  await svc.scanNow('c1');
  await drain();
  await svc.scanNow('c1'); // and again after it was sent
  await drain();
  const reminders = () => toOwner().filter((s) => s.content.caption.startsWith('Reminder\n'));
  assert.equal(reminders().length, 1, 'exactly ONE reminder after 2 days off');
  assert.equal(store.listLog(a.id).filter((l) => l.action === 'REMINDER').length, 1);

  // 1 hour later: still nothing new.
  getDb().prepare('UPDATE va_log SET created_at = created_at - ? WHERE approval_id = ?').run(1 * 3_600_000, a.id);
  await svc.scanNow('c1');
  await drain();
  assert.equal(reminders().length, 1, 'not before 2 hours');

  // 2 hours after that reminder: the next one.
  getDb().prepare('UPDATE va_log SET created_at = created_at - ? WHERE approval_id = ?').run(1 * 3_600_000, a.id);
  await svc.scanNow('c1');
  await svc.scanNow('c1');
  await drain();
  assert.equal(reminders().length, 2, 'the next reminder 2 h later - again only one');
});
