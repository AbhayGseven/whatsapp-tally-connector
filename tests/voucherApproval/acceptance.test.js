// The 8 acceptance tests from the spec, end to end: scan -> rule -> PDF ->
// WhatsApp -> replies through the shared router -> Tally post. Fake Tally and
// fake WhatsApp; real database, state machine, flow, scheduler and router.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { openTempDb, addCompany } from '../helpers/tempDb.js';
import { insertAccount, updateAccount, getDb } from '../../electron/services/database.js';
import { TallyError } from '../../electron/services/tallyApi.js';
import { MessageRouter } from '../../electron/services/messageRouter.js';
import { VoucherApprovalService } from '../../electron/services/voucherApproval/index.js';
import * as store from '../../electron/services/voucherApproval/store.js';
import { parseReply } from '../../electron/services/voucherApproval/replyParser.js';
import { approveXml, parseVouchers } from '../../electron/services/voucherApproval/tallyVouchers.js';
import { approvalNarration } from '../../electron/services/voucherApproval/flow.js';
import { decodeXml } from '../../electron/services/tallyApi.js';

const RAMESH = '919000000001';
const SURESH = '919000000002';
const OWNER = '919000000003';
const STRANGER = '919999999999';
const ACCOUNTS_GROUP = '120363000000000001@g.us';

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
  if (tally.gate) await tally.gate; // holds a scan "running" (add-on test)
  // A Tally error for one voucher type's request only (to test that the others still run).
  if (tally.failType && body.includes(`<CHILDOF>"${tally.failType}"</CHILDOF>`)) return '<ENVELOPE><LINEERROR>Could not read this type</LINEERROR></ENVELOPE>';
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
    const narration = body.match(/<NARRATION>([\s\S]*?)<\/NARRATION>/);
    if (narration) v.narration = decodeXml(narration[1]);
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
    if (body.includes('WATCVaChanged')) tally.typeRequests = [...(tally.typeRequests ?? []), onlyType]; // the scans only
    list = list.filter((v) => v.voucherType.toLowerCase() === onlyType.toLowerCase());
  }
  const xml = list
    .map(
      (v) => `<VOUCHER REMOTEID="${v.guid}" VCHTYPE="${v.voucherType}" ACTION="Create">
  <GUID>${v.guid}</GUID><MASTERID> ${v.masterId}</MASTERID><ALTERID> ${v.alterId}</ALTERID><VOUCHERTYPENAME>${v.voucherType}</VOUCHERTYPENAME>
  <VOUCHERNUMBER>${v.voucherNo}</VOUCHERNUMBER><DATE>20261130</DATE><PARTYLEDGERNAME>${v.party}</PARTYLEDGERNAME>
  <AMOUNT>-${v.amount.toFixed(2)}</AMOUNT><ISOPTIONAL>${v.isOptional ? 'Yes' : 'No'}</ISOPTIONAL><ISCANCELLED>No</ISCANCELLED>${v.narration ? `<NARRATION>${v.narration.replace(/\r?\n/g, '&#13;&#10;')}</NARRATION>` : ''}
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

const lastTo = (jid) => sent.filter((s) => s.jid === jid).at(-1);
const textsTo = (jid) => sent.filter((s) => s.jid === jid && s.content.text).map((s) => s.content.text);
const byGuid = (guid) => store.latestForGuid('c1', guid);
const actions = (approval) => store.listLog(approval.id).map((l) => l.action).filter((a) => a !== 'PDF');

const svc = new VoucherApprovalService();
let dir;

before(() => {
  dir = openTempDb();
  addCompany('c1', 'Test');
  insertAccount({ id: 'acc1', label: 'Office', companyId: 'c1' });
  updateAccount('acc1', { phoneNumber: '917000000001' }); // the company's linked WhatsApp number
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
    start: false,
  });
  svc.saveSettings('c1', { enabled: true, senderSessionId: 'acc1' });
  svc.saveRule('c1', {
    voucherType: 'Sales', amountLimit: '1000',
    checkerType: 'number', checkerValue: RAMESH, checkerName: 'Ramesh',
    approverType: 'group', approverValue: ACCOUNTS_GROUP, approverName: 'Accounts Group',
    senderSessionId: 'acc1',
  });
  svc.saveRule('c1', {
    voucherType: 'Sales', amountLimit: '100000',
    checkerType: 'number', checkerValue: SURESH, checkerName: 'Suresh',
    approverType: 'number', approverValue: OWNER, approverName: 'Owner',
    senderSessionId: 'acc1',
  });
});

// ---------------------------------------------------------------- parser
test('reply parser: YES/NO words, emoji, IDs', () => {
  assert.equal(parseReply('yes').decision, 'yes');
  assert.equal(parseReply('Haan').decision, 'yes');
  assert.equal(parseReply('👍').decision, 'yes');
  assert.equal(parseReply('👍🏽').decision, 'yes');
  assert.equal(parseReply('✅').decision, 'yes');
  assert.equal(parseReply('nahi').decision, 'no');
  assert.equal(parseReply('❌').decision, 'no');
  assert.deepEqual(parseReply('NO APR-000123 wrong rate'), { decision: 'no', code: 'APR-000123', remark: 'wrong rate' });
  assert.equal(parseReply('apr 45 ok').code, 'APR-000045');
  assert.deepEqual(parseReply('APR-000007'), { decision: null, code: 'APR-000007', remark: '' });
  assert.equal(parseReply('hello there'), null);
  assert.equal(parseReply('yesterday'), null, 'not a YES word');
});

// ---------------------------------------------------------------- acceptance
test('1. ₹800 Sales -> ₹1,000 rule -> Checker YES -> Approver YES -> regular in Tally', async () => {
  addVoucher({ guid: 'v800', voucherType: 'Sales', voucherNo: 'S-245', amount: 800 });
  const scan = await svc.scanNow('c1');
  assert.equal(scan.ok, true, scan.error);
  let a = byGuid('v800');
  assert.equal(a.status, 'PENDING_CHECKER');
  assert.match(a.code, /^APR-\d{6}$/);
  assert.match(a.voucherUid, /^VCH-\d{6}$/);
  const toRamesh = lastTo(`${RAMESH}@s.whatsapp.net`);
  assert.equal(toRamesh.content.mimetype, 'application/pdf');
  assert.equal(toRamesh.content.caption, `Approval needed (Checker)\nID: ${a.code}\nPlease reply with YES or NO for approval.`);
  assert.doesNotMatch(toRamesh.content.caption, /Party:|Amount:/, "voucher details are in the PDF, not the message");
  assert.ok(fs.existsSync(a.pdfPath), 'PDF made');
  assert.equal(store.listLog(a.id).find((l) => l.action === 'SENT').waMessageId, toRamesh.id, 'sent message ID saved in va_log');
  assert.equal(store.listLog(a.id)[0].rawText, "PDF: Tally's original invoice print.");
  assert.match(fs.readFileSync(a.pdfPath, 'utf8'), /Invoice No\.[\s\S]*S-245[\s\S]*Authorised Signatory/, "Tally's print of this voucher");
  assert.doesNotMatch(fs.readFileSync(a.pdfPath, 'utf8'), /Accounting Voucher Display/, 'Tally screen title removed');

  // Ramesh replies YES quoting the PDF, from a privacy-ID (@lid) chat.
  await reply('yes', { from: RAMESH, lid: '111@lid', quoted: toRamesh.id });
  a = byGuid('v800');
  assert.equal(a.status, 'PENDING_APPROVER');
  assert.ok(textsTo('111@lid').some((t) => t === `${a.code} approved. Sent to Approver.`));
  assert.ok(lastTo(ACCOUNTS_GROUP).content.document, 'PDF sent to the Approver group');

  await reply(`YES ${a.code}`, { from: '918888888888', group: ACCOUNTS_GROUP });
  a = byGuid('v800');
  assert.equal(a.status, 'POSTED', a.error ?? '');
  assert.equal(tally.vouchers.get('v800').isOptional, false, 'regular in Tally');
  const v800 = tally.vouchers.get('v800');
  assert.match(tally.imports.at(-1), new RegExp(`TAGNAME="MasterID" TAGVALUE="${v800.masterId}" ACTION="Alter"`), 'the same voucher, by Master ID');
  assert.doesNotMatch(tally.imports.at(-1), /LEDGERENTRIES/, 'only ISOPTIONAL is sent (like Ctrl+L, Ctrl+A)');
  assert.deepEqual(actions(a), ['SENT', 'YES', 'SENT', 'YES', 'POSTED']);
  // Narration in Tally: who checked / approved, the date (no time) and the approval ID.
  assert.match(tally.imports.at(-1), /<NARRATION>Checked: Ramesh - 9000000001 - yes - \d{2}-[A-Z][a-z]{2}-\d{4}&#13;&#10;Approved: Accounts Group - 8888888888 - YES - \d{2}-[A-Z][a-z]{2}-\d{4}<\/NARRATION>/);
  assert.match(v800.narration, /^Checked: Ramesh - 9000000001 - yes - .+\r\nApproved: Accounts Group - 8888888888 - YES - \d{2}-[A-Z][a-z]{2}-\d{4}$/, 'no approval ID in the narration');
});

test('narration: old narration kept, approval lines on new lines, remark, date only, never twice', () => {
  const day = new Date(2026, 11, 12, 15, 40).getTime();
  const approval = {
    code: 'APR-000123',
    checker: { type: 'number', value: '919651292995', name: 'abhishek' },
    approver: { type: 'number', value: '919625441390', name: 'naman' },
  };
  const log = [
    { level: 'checker', action: 'SENT', createdAt: day },
    { level: 'checker', action: 'YES', actorNumber: '919651292995', rawText: 'yes rate ok', createdAt: day },
    { level: 'approver', action: 'YES', actorNumber: '919625441390', rawText: 'YES APR-000123', createdAt: day },
  ];
  assert.equal(
    approvalNarration(approval, 'Delivery by 15th', log),
    'Delivery by 15th\nChecked: abhishek - 9651292995 - yes rate ok - 12-Dec-2026\nApproved: naman - 9625441390 - YES - 12-Dec-2026',
  );
  assert.equal(approvalNarration(approval, '', log), 'Checked: abhishek - 9651292995 - yes rate ok - 12-Dec-2026\nApproved: naman - 9625441390 - YES - 12-Dec-2026');
  // No Checker on the rule: only the Approver line.
  assert.equal(approvalNarration({ ...approval, checker: null }, '', log.slice(2)), 'Approved: naman - 9625441390 - YES - 12-Dec-2026');
  // Already written (an earlier attempt): narration is not sent again.
  assert.equal(approvalNarration(approval, 'x\r\nChecked: abhishek - 9651292995 - yes rate ok - 12-Dec-2026\r\nApproved: naman - 9625441390 - YES - 12-Dec-2026', log), null);
  // A group: the group's name and the member's number.
  assert.equal(approvalNarration({ ...approval, checker: null, approver: { type: 'group', value: 'g@g.us', name: 'Test approval group 01' } }, 'voucher created', [{ ...log[2], actorNumber: '919651292995' }]), 'voucher created\nApproved: Test approval group 01 - 9651292995 - YES - 12-Dec-2026');
  // An emoji answer is written as YES / NO (Tally cannot show emoji).
  assert.equal(approvalNarration({ ...approval, checker: null }, '', [{ ...log[2], rawText: '👍' }]), 'Approved: naman - 9625441390 - YES - 12-Dec-2026');
  assert.equal(approvalNarration({ ...approval, checker: null }, '', [{ ...log[2], action: 'NO', rawText: '❌ galat' }]), 'Rejected: naman - 9625441390 - NO galat - 12-Dec-2026');
  // XML: CR LF between lines, text escaped; without narration nothing extra is sent.
  const xml = approveXml('Test', { masterId: 14, date: '20260401', voucherType: 'Sales Order', narration: 'A & B\nApproved: naman' });
  assert.match(xml, /<ISOPTIONAL>No<\/ISOPTIONAL>\s*<NARRATION>A &amp; B&#13;&#10;Approved: naman<\/NARRATION>\s*<\/VOUCHER>/);
  assert.doesNotMatch(approveXml('Test', { masterId: 14, date: '20260401', voucherType: 'Payment' }), /NARRATION/);
});

test('2. ₹50,000 Sales matches the ₹1,00,000 rule, not the ₹1,000 rule', async () => {
  addVoucher({ guid: 'v50k', voucherType: 'Sales', amount: 50000 });
  await svc.scanNow('c1');
  const a = byGuid('v50k');
  assert.equal(a.checker.value, SURESH);
  assert.equal(a.approver.value, OWNER);
  assert.ok(lastTo(`${SURESH}@s.whatsapp.net`).content.document);
});

test('3. ₹2,00,000 above the highest limit -> NO_RULE logged, nothing sent', async () => {
  const before = sent.length;
  addVoucher({ guid: 'v200k', voucherType: 'Sales', amount: 200000 });
  await svc.scanNow('c1');
  const a = byGuid('v200k');
  assert.equal(a.status, 'NO_RULE');
  assert.deepEqual(actions(a), ['NO_RULE']);
  assert.equal(sent.length, before, 'nothing sent');
});

test('4. Checker says NO -> REJECTED, Approver never receives it', async () => {
  const a = byGuid('v50k');
  await reply('No, rate is wrong', { from: SURESH, quoted: lastTo(`${SURESH}@s.whatsapp.net`).id });
  const after = store.getApproval(a.id);
  assert.equal(after.status, 'REJECTED');
  assert.equal(lastTo(`${OWNER}@s.whatsapp.net`), undefined, 'Owner never got it');
  assert.ok(textsTo(`${SURESH}@s.whatsapp.net`).includes(`${a.code} rejected.`));
  assert.equal(tally.vouchers.get('v50k').isOptional, true, 'stays Optional');
  // Only the narration is changed in Tally: the rejection line; ISOPTIONAL is not sent.
  const req = tally.imports.at(-1);
  assert.match(req, /<NARRATION>Rejected: Suresh - 9000000002 - No, rate is wrong - \d{2}-[A-Z][a-z]{2}-\d{4}<\/NARRATION>/);
  assert.doesNotMatch(req, /ISOPTIONAL/);
  assert.match(tally.vouchers.get('v50k').narration, /^Rejected: Suresh - 9000000002 - No, rate is wrong - \d{2}-[A-Z][a-z]{2}-\d{4}$/);
  assert.equal(store.getApproval(a.id).alterId, tally.vouchers.get('v50k').alterId, "the app's own change is not an edit");
  assert.equal(store.listLog(a.id).at(-1).action, 'NARRATION');
  // The next scan does not start a new approval for it.
  await svc.scanNow('c1');
  assert.equal(byGuid('v50k').id, a.id);
  assert.equal(byGuid('v50k').status, 'REJECTED');
});

test('narration on reject: Approver says NO after the Checker YES -> both lines; old narration kept', () => {
  const day = new Date(2026, 11, 12, 15, 40).getTime();
  const approval = {
    code: 'APR-000123',
    checker: { type: 'number', value: '919651292995', name: 'abhishek' },
    approver: { type: 'number', value: '919625441390', name: 'naman' },
  };
  const log = [
    { level: 'checker', action: 'YES', actorNumber: '919651292995', rawText: 'yes', createdAt: day },
    { level: 'approver', action: 'NO', actorNumber: '919625441390', rawText: 'no rate galat hai', createdAt: day },
  ];
  assert.equal(
    approvalNarration(approval, 'Delivery by 15th', log),
    'Delivery by 15th\nChecked: abhishek - 9651292995 - yes - 12-Dec-2026\nRejected: naman - 9625441390 - no rate galat hai - 12-Dec-2026',
  );
  assert.equal(approvalNarration(approval, '', [{ ...log[1], level: 'checker' }]), 'Rejected: abhishek - 9651292995 - no rate galat hai - 12-Dec-2026');
});

test('5. Approver is a group: any member says YES -> approved, member number logged', () => {
  // Covered in test 1: check the YES at approver level recorded the member.
  const a = byGuid('v800');
  const yes = store.listLog(a.id).find((l) => l.level === 'approver' && l.action === 'YES');
  assert.equal(yes.actorNumber, '918888888888');
  assert.equal(yes.chatId, ACCOUNTS_GROUP);
});

test('6. Wrong number replies YES -> ignored and logged', async () => {
  addVoucher({ guid: 'v900', voucherType: 'Sales', amount: 900 });
  await svc.scanNow('c1');
  const a = byGuid('v900');
  await reply(`YES ${a.code}`, { from: STRANGER });
  assert.equal(store.getApproval(a.id).status, 'PENDING_CHECKER');
  const ignored = store.listLog(a.id).find((l) => l.action === 'IGNORED_REPLY');
  assert.equal(ignored.actorNumber, STRANGER);
  // The Approver group answering at the Checker level is also ignored.
  await reply(`YES ${a.code}`, { from: '918888888888', group: ACCOUNTS_GROUP });
  assert.equal(store.getApproval(a.id).status, 'PENDING_CHECKER');
});

test('plain "yes" with two approvals waiting in the chat -> answers the voucher sent last, says which one still waits', async () => {
  addVoucher({ guid: 'v950', voucherType: 'Sales', amount: 950 });
  await svc.scanNow('c1');
  const older = byGuid('v900');
  const latest = byGuid('v950'); // its message was sent to Ramesh after v900's
  await reply('yes', { from: RAMESH });
  assert.equal(store.getApproval(latest.id).status, 'PENDING_APPROVER', 'the last voucher message is the one answered');
  assert.equal(store.getApproval(older.id).status, 'PENDING_CHECKER', 'the other one is untouched');
  const answer = textsTo(`${RAMESH}@s.whatsapp.net`).at(-1);
  assert.match(answer, new RegExp(`^${latest.code} approved\\. Sent to Approver\\.`));
  assert.match(answer, new RegExp(`Still waiting: ${older.code}`));
  // Ordering is by the message sent last: a reminder for the older one would make it "last".
  assert.ok(store.lastSentOrderInChat(latest.id, `${RAMESH}@s.whatsapp.net`) > store.lastSentOrderInChat(older.id, `${RAMESH}@s.whatsapp.net`));
});

test('7. Amount edited in Tally while pending -> old approval cancelled, new one sent', async () => {
  const old = byGuid('v900');
  const v = tally.vouchers.get('v900');
  v.amount = 990;
  v.alterId = ++tally.alterId;
  await svc.scanNow('c1');
  assert.equal(store.getApproval(old.id).status, 'CANCELLED');
  assert.ok(textsTo(`${RAMESH}@s.whatsapp.net`).some((t) => t.startsWith(`${old.code} is cancelled: The voucher was edited`)), 'current person told');
  const fresh = byGuid('v900');
  assert.notEqual(fresh.id, old.id);
  assert.equal(fresh.status, 'PENDING_CHECKER');
  assert.equal(fresh.amount, 990);
  assert.equal(fresh.voucherUid, old.voucherUid, 'same VCH ID, new APR code');
  assert.match(lastTo(`${RAMESH}@s.whatsapp.net`).content.caption ?? '', new RegExp(fresh.code));
});

test('8. Tally closed at final YES -> POST_FAILED; posts on the next cycle after Tally reopens', async () => {
  // v950: Checker YES, then Tally closes, then Approver group YES.
  const a = byGuid('v950');
  await reply(`yes ${a.code}`, { from: RAMESH });
  assert.equal(store.getApproval(a.id).status, 'PENDING_APPROVER');
  tally.up = false;
  await reply(`👍 ${a.code}`, { from: '917777777777', group: ACCOUNTS_GROUP });
  let after = store.getApproval(a.id);
  assert.equal(after.status, 'POST_FAILED');
  assert.match(after.error, /Cannot reach Tally/);
  await svc.scanNow('c1'); // still closed: stays POST_FAILED, no crash
  assert.equal(store.getApproval(a.id).status, 'POST_FAILED');
  tally.up = true;
  await svc.scanNow('c1');
  after = store.getApproval(a.id);
  assert.equal(after.status, 'POSTED');
  assert.equal(tally.vouchers.get('v950').isOptional, false);
});

// ---------------------------------------------------------------- extra safety
test('final YES changes the SAME voucher in Tally (no new voucher)', async () => {
  addVoucher({ guid: 'vsame', voucherType: 'Sales', voucherNo: 'S-7', amount: 700 });
  await svc.scanNow('c1');
  const a = byGuid('vsame');
  const vouchersBefore = tally.vouchers.size;
  await reply(`yes ${a.code}`, { from: RAMESH });
  await reply(`yes ${a.code}`, { from: '918888888888', group: ACCOUNTS_GROUP });
  assert.equal(store.getApproval(a.id).status, 'POSTED');
  assert.equal(tally.vouchers.get('vsame').isOptional, false, 'the same voucher is now Regular');
  assert.equal(tally.vouchers.size, vouchersBefore, 'no extra voucher in Tally');
});

test('deleted in Tally while pending -> cancelled with the reason', async () => {
  addVoucher({ guid: 'vdel', voucherType: 'Sales', amount: 600 });
  await svc.scanNow('c1');
  const a = byGuid('vdel');
  tally.vouchers.delete('vdel');
  await svc.scanNow('c1');
  const after = store.getApproval(a.id);
  assert.equal(after.status, 'CANCELLED');
  assert.match(after.error, /deleted in Tally/);
});

test('late / duplicate reply after a final answer is ignored and logged', async () => {
  const a = byGuid('v800'); // POSTED
  await reply(`no ${a.code}`, { from: '918888888888', group: ACCOUNTS_GROUP });
  assert.equal(store.getApproval(a.id).status, 'POSTED');
  assert.equal(actions(a).at(-1), 'IGNORED_REPLY');
});

test('ordinary chat messages are not touched', async () => {
  const before = sent.length;
  await reply('yes', { from: '916666666666' });
  await reply('hello', { from: RAMESH });
  assert.equal(sent.length, before);
});

test('AlterID is saved per company only after the batch; no double processing', async () => {
  const last = store.getSyncState('c1').lastAlterId;
  assert.equal(last, tally.alterId, 'last synced AlterID = highest in Tally');
  const count = store.listApprovals('c1').length;
  await svc.scanNow('c1');
  assert.equal(store.listApprovals('c1').length, count, 'a scan with nothing new creates nothing');
});

test('approval XML: the standard TallyPrime way - voucher by Master ID, only ISOPTIONAL = No', () => {
  const xml = approveXml('Test & Co', { masterId: 14, date: '20260401', voucherType: 'Payment' });
  assert.match(xml, /<TALLYREQUEST>Import<\/TALLYREQUEST><TYPE>Data<\/TYPE><ID>Vouchers<\/ID>/);
  assert.match(xml, /<VOUCHER DATE="20260401" TAGNAME="MasterID" TAGVALUE="14" ACTION="Alter" VCHTYPE="Payment">\s*<ISOPTIONAL>No<\/ISOPTIONAL>\s*<\/VOUCHER>/);
  assert.match(xml, /<SVCURRENTCOMPANY>Test &amp; Co<\/SVCURRENTCOMPANY>/);
  assert.throws(() => approveXml('Test', { masterId: null, date: '20260401', voucherType: 'Payment' }), /Master ID/);
  assert.throws(() => approveXml('Test', { masterId: 14, date: '1-Apr-2026', voucherType: 'Payment' }), /date/);
});

test('approved voucher that was already made Regular inside Tally -> Posted (not cancelled)', async () => {
  addVoucher({ guid: 'vmanual', voucherType: 'Sales', voucherNo: 'M-1', amount: 450 });
  await svc.scanNow('c1');
  const a = byGuid('vmanual');
  await reply(`yes ${a.code}`, { from: RAMESH });
  tally.vouchers.get('vmanual').isOptional = false; // someone pressed Ctrl+L in Tally meanwhile
  const imports = tally.imports.length;
  await reply(`yes ${a.code}`, { from: '918888888888', group: ACCOUNTS_GROUP });
  assert.equal(store.getApproval(a.id).status, 'POSTED');
  assert.equal(tally.imports.length, imports, 'nothing sent to Tally - it was already Regular');
});

test('parser ignores Tally header <VOUCHER>0</VOUCHER> and reads your real Payment voucher shape', () => {
  const xml = `<ENVELOPE><BODY><DESC><CMPINFO><VOUCHER>0</VOUCHER></CMPINFO></DESC><DATA><COLLECTION>
    <VOUCHER REMOTEID="22699ce5-00000001" VCHTYPE="Payment" OBJVIEW="Accounting Voucher View">
     <DATE TYPE="Date">20260401</DATE><GUID>22699ce5-00000001</GUID><VOUCHERTYPENAME>Payment</VOUCHERTYPENAME>
     <PARTYLEDGERNAME TYPE="String">Cash</PARTYLEDGERNAME><VOUCHERNUMBER>1</VOUCHERNUMBER><ISDELETED>No</ISDELETED>
     <ISOPTIONAL TYPE="Logical">Yes</ISOPTIONAL><ISCANCELLED TYPE="Logical">No</ISCANCELLED>
     <ALTERID TYPE="Number"> 1</ALTERID><AMOUNT TYPE="Amount">-10000.00</AMOUNT>
     <ALLLEDGERENTRIES.LIST><LEDGERNAME TYPE="String">Office</LEDGERNAME><AMOUNT TYPE="Amount">-10000.00</AMOUNT>
       <BILLALLOCATIONS.LIST>      </BILLALLOCATIONS.LIST></ALLLEDGERENTRIES.LIST>
     <ALLLEDGERENTRIES.LIST><LEDGERNAME TYPE="String">Cash</LEDGERNAME><AMOUNT TYPE="Amount">10000.00</AMOUNT></ALLLEDGERENTRIES.LIST>
    </VOUCHER></COLLECTION></DATA></BODY></ENVELOPE>`;
  const [v] = parseVouchers(xml);
  assert.equal(parseVouchers(xml).length, 1);
  assert.deepEqual(
    [v.voucherType, v.voucherNo, v.date, v.party, v.amount, v.alterId, v.isOptional, v.isCancelled],
    ['Payment', '1', '1-Apr-2026', 'Cash', 10000, 1, true, false],
  );
  assert.deepEqual(v.ledgerLines, [{ ledger: 'Office', amount: -10000 }, { ledger: 'Cash', amount: 10000 }]);
});

test('a voucher type without a rule is not asked from Tally; once its rule is added, the next scan sends it', async () => {
  addVoucher({ guid: 'vpay', voucherType: 'Payment', voucherNo: 'P-1', amount: 10000 });
  tally.typeRequests = [];
  await svc.scanNow('c1');
  assert.equal(byGuid('vpay'), null, 'no approval, not even "No rule": Payment has no rule');
  assert.ok(!tally.typeRequests.includes('Payment'), 'Payment was not asked for');
  assert.ok(tally.typeRequests.length > 0, 'the rule types were asked for, one request each');
  svc.saveRule('c1', { voucherType: 'Payment', amountLimit: '100000', approverType: 'number', approverValue: OWNER, approverName: 'Owner' });
  tally.typeRequests = [];
  const summary = await svc.scanNow('c1');
  assert.ok(tally.typeRequests.includes('Payment'), 'now Payment is asked for too');
  assert.deepEqual(tally.typeRequests, [...tally.typeRequests].sort((a, b) => a.localeCompare(b)), 'one type after the other');
  const pay = summary.types.find((t) => t.voucherType === 'Payment');
  assert.equal(pay.found, 1, "Payment's first scan: its Optional vouchers");
  const a = byGuid('vpay');
  assert.equal(a.status, 'PENDING_APPROVER', 'no checker in this rule -> straight to Approver');
  assert.ok(lastTo(`${OWNER}@s.whatsapp.net`).content.caption.includes(a.code));
  // Each type keeps its own last AlterID.
  const progress = svc.getSettings('c1').typeSync;
  assert.ok(progress.find((t) => t.voucherType === 'Payment').lastAlterId >= a.alterId);
  assert.ok(progress.every((t) => t.lastSyncAt), 'every rule type was scanned');
  const again = await svc.recheckNoRule('c1');
  assert.equal(again.stillNoRule, 1, 'the Sales ₹2,00,000 voucher from test 3 (above every Max) still has no rule');
});

test('testing: the same voucher can be sent again as a new approval after it finished', async () => {
  addVoucher({ guid: 'vtest', voucherType: 'Sales', voucherNo: 'T-1', amount: 500 });
  await svc.scanNow('c1');
  const first = byGuid('vtest');
  assert.equal(first.status, 'PENDING_CHECKER');
  await assert.rejects(svc.sendAgain('c1', first.id), /Cancel it first/);

  await reply(`no ${first.code}`, { from: RAMESH }); // Checker rejects
  assert.equal(store.getApproval(first.id).status, 'REJECTED');

  const r1 = await svc.sendAgain('c1', first.id);
  const second = byGuid('vtest');
  assert.equal(r1.code, second.code);
  assert.notEqual(second.id, first.id);
  assert.equal(second.status, 'PENDING_CHECKER');
  assert.equal(second.voucherUid, first.voucherUid, 'same voucher (VCH ID)');
  assert.ok(lastTo(`${RAMESH}@s.whatsapp.net`).content.caption.includes(second.code), 'sent on WhatsApp again');
  await assert.rejects(svc.sendAgain('c1', first.id), /newer approval/, 'only the newest round');

  // Cancel, then again: a third round.
  await svc.cancel('c1', second.id);
  await svc.sendAgain('c1', second.id);
  assert.equal(byGuid('vtest').status, 'PENDING_CHECKER');
  assert.equal(store.approvalsForVoucher(first.voucherUid).length, 3);

  // Not Optional any more in Tally -> refused.
  const third = byGuid('vtest');
  await svc.cancel('c1', third.id);
  tally.vouchers.get('vtest').isOptional = false;
  await assert.rejects(svc.sendAgain('c1', third.id), /no longer Optional/);
});

test("only Tally's print is sent: Tally can't print -> nothing sent; sent at the next scan when it can", async () => {
  tally.printBroken = true;
  addVoucher({ guid: 'vprint', voucherType: 'Sales', voucherNo: 'P-9', amount: 300 });
  const before = sent.length;
  await svc.scanNow('c1');
  const a = byGuid('vprint');
  assert.equal(a.status, 'PENDING_CHECKER');
  assert.equal(sent.length, before, 'no PDF of any other kind is sent');
  assert.match(store.getApproval(a.id).error, /Not sent: Tally's invoice print could not be read/);
  tally.printBroken = false;
  await svc.scanNow('c1');
  assert.equal(store.getApproval(a.id).error, null);
  const msg = lastTo(`${RAMESH}@s.whatsapp.net`);
  assert.ok(msg.content.caption.includes(a.code), 'sent once Tally gave its print');
  assert.match(msg.content.document.toString('utf8'), /Invoice No\.[\s\S]*P-9/);
});

test("an older app-made PDF is replaced by Tally's print before it is sent again", async () => {
  addVoucher({ guid: 'vold', voucherType: 'Sales', voucherNo: 'O-1', amount: 400 });
  await svc.scanNow('c1');
  const a = byGuid('vold');
  // Simulate an approval made by the earlier app version: its PDF was app-made.
  fs.writeFileSync(a.pdfPath, 'APP MADE PDF');
  store.addLog(a.id, { level: 'system', action: 'PDF', rawText: 'PDF: made by the app.' });
  const prints = tally.prints;
  await svc.resend('c1', a.id);
  assert.equal(tally.prints, prints + 1, "Tally's print fetched again");
  assert.match(lastTo(`${RAMESH}@s.whatsapp.net`).content.document.toString('utf8'), /Invoice No\.[\s\S]*O-1/);
  // Next resend re-uses the Tally PDF (no new print).
  await svc.resend('c1', a.id);
  assert.equal(tally.prints, prints + 1);
});

test('Tally creates a new voucher instead of altering -> posting pauses (one copy at most); resume -> same voucher updated', async () => {
  tally.createInsteadOfAlter = true;
  addVoucher({ guid: 'vdup', voucherType: 'Sales', voucherNo: 'D-1', amount: 600 });
  await svc.scanNow('c1');
  const a = byGuid('vdup');
  await reply(`yes ${a.code}`, { from: RAMESH });
  await reply(`yes ${a.code}`, { from: '918888888888', group: ACCOUNTS_GROUP });
  const after = store.getApproval(a.id);
  assert.equal(after.status, 'POST_FAILED');
  assert.equal(after.postBlocked, true);
  assert.equal(after.autoRetry, false);
  assert.equal(textsTo(ACCOUNTS_GROUP).at(-1), `${a.code} approved.`, 'only the approved message is sent');
  const imports = tally.imports.length;
  await svc.scanNow('c1');
  await svc.scanNow('c1');
  assert.equal(tally.imports.length, imports, 'scans do not send it to Tally again');
  await assert.rejects(svc.retryPost('c1', a.id), /posting is stopped/);
  assert.equal(tally.imports.length, imports, 'the Retry button does not send it again');

  // Posting is paused for the company: the next approved voucher waits, nothing is sent to Tally.
  const paused = svc.getSettings('c1');
  assert.equal(paused.postingPaused, true);
  assert.match(paused.postingPausedReason, /Delete the extra voucher in the Day Book, then click Resume posting/);
  addVoucher({ guid: 'vwait', voucherType: 'Sales', voucherNo: 'W-1', amount: 610 });
  await svc.scanNow('c1');
  const w = byGuid('vwait');
  await reply(`yes ${w.code}`, { from: RAMESH });
  await reply(`yes ${w.code}`, { from: '918888888888', group: ACCOUNTS_GROUP });
  assert.equal(store.getApproval(w.id).status, 'APPROVED');
  assert.equal(textsTo(ACCOUNTS_GROUP).at(-1), `${w.code} approved.`, 'only the approved message is sent');
  assert.equal(tally.imports.length, imports, 'nothing sent to Tally while paused -> no second copy');

  // The user fixes Tally's setting and resumes: both are changed in Tally at the next scan.
  tally.createInsteadOfAlter = false;
  const resumed = svc.resumePosting('c1');
  assert.equal(resumed.postingPaused, false);
  assert.equal(resumed.unblocked, 1);
  await svc.scanNow('c1');
  assert.equal(store.getApproval(w.id).status, 'POSTED');
  assert.equal(store.getApproval(a.id).status, 'POSTED');
  assert.equal(tally.vouchers.get('vwait').isOptional, false);
  assert.equal(tally.vouchers.get('vdup').isOptional, false);
});

test('no answer from Tally while altering -> blocked (it may have been applied)', async () => {
  addVoucher({ guid: 'vnoans', voucherType: 'Sales', voucherNo: 'N-1', amount: 650 });
  await svc.scanNow('c1');
  const a = byGuid('vnoans');
  await reply(`yes ${a.code}`, { from: RAMESH });
  const realPost = tallyClient.postXml;
  tallyClient.postXml = async (cfg, body) => {
    if (body.includes('<TALLYREQUEST>Import</TALLYREQUEST>')) throw new TallyError('Tally did not answer within 30 s.');
    return realPost(cfg, body);
  };
  await reply(`yes ${a.code}`, { from: '918888888888', group: ACCOUNTS_GROUP });
  tallyClient.postXml = realPost;
  const after = store.getApproval(a.id);
  assert.equal(after.status, 'POST_FAILED');
  assert.equal(after.postBlocked, true);
  assert.match(after.error, /No answer from Tally while changing/);
});

test('approved (posting waited) and then made Regular inside Tally -> scan records Posted, never Cancelled', async () => {
  addVoucher({ guid: 'vwaitreg', voucherType: 'Sales', voucherNo: 'R-1', amount: 480 });
  await svc.scanNow('c1');
  const a = byGuid('vwaitreg');
  await reply(`yes ${a.code}`, { from: RAMESH });
  tally.up = false; // final YES while Tally is closed -> POST_FAILED (retry)
  await reply(`yes ${a.code}`, { from: '918888888888', group: ACCOUNTS_GROUP });
  tally.up = true;
  assert.equal(store.getApproval(a.id).status, 'POST_FAILED');
  const v = tally.vouchers.get('vwaitreg'); // someone approves it inside Tally (Ctrl+L, Ctrl+A)
  v.isOptional = false;
  v.alterId = ++tally.alterId;
  await svc.scanNow('c1');
  assert.equal(store.getApproval(a.id).status, 'POSTED');
  assert.equal(byGuid('vwaitreg').id, a.id, 'no new approval started');
});

test('after the final YES only "APR-… approved." is sent - no second message about Tally', async () => {
  addVoucher({ guid: 'vonemsg', voucherType: 'Sales', voucherNo: 'O-9', amount: 420 });
  await svc.scanNow('c1');
  const a = byGuid('vonemsg');
  await reply(`yes ${a.code}`, { from: RAMESH });
  const before = textsTo(ACCOUNTS_GROUP).length;
  await reply(`yes ${a.code}`, { from: '918888888888', group: ACCOUNTS_GROUP });
  assert.equal(store.getApproval(a.id).status, 'POSTED', 'still made Regular in Tally');
  assert.deepEqual(textsTo(ACCOUNTS_GROUP).slice(before), [`${a.code} approved.`]);
});

test('"Send approvals from" is automatic: always the company number (a second, older number is never used); own message text', async () => {
  // Older data: a second number on the same company (no longer possible to add).
  insertAccount({ id: 'acc2', label: 'Purchase desk', companyId: 'c1' });
  updateAccount('acc2', { phoneNumber: '917000000002' });
  const sent2 = [];
  const socket2 = {
    ...socket,
    sendMessage: async (jid, content) => {
      const id = `OUT${++seq}`;
      sent2.push({ jid, content, id });
      return { key: { id } };
    },
  };
  const defaultGet = whatsapp.getSocket;
  whatsapp.getSocket = (id) => (id === 'acc2' ? socket2 : defaultGet(id));
  // Whatever number the screen sends, the rule is saved with the company's number.
  const list = svc.saveRule('c1', {
    voucherType: 'Purchase', amountLimit: '5000', checkerType: 'none',
    approverType: 'number', approverValue: OWNER, approverName: 'Owner',
    senderSessionId: 'acc2', messageTemplate: 'Purchase approval please {id}',
  });
  assert.equal(list.find((r) => r.voucherType === 'Purchase').senderSessionId, 'acc1');
  addVoucher({ guid: 'vrulesender', voucherType: 'Purchase', voucherNo: 'P-1', amount: 900 });
  const before = sent.length;
  await svc.scanNow('c1');
  const a = byGuid('vrulesender');
  assert.equal(sent2.length, 0, 'nothing from the other number');
  const msg = sent.slice(before).find((m) => m.jid === `${OWNER}@s.whatsapp.net`);
  assert.match(msg.content.caption, /^Purchase approval please/);
  const fresh = store.getApproval(a.id);
  assert.equal(fresh.senderSessionId, 'acc1');
  assert.equal(fresh.senderNumber, '917000000001');
  assert.equal(store.listLog(a.id).find((l) => l.action === 'SENT').senderNumber, '917000000001');
  await reply('yes', { from: OWNER });
  assert.equal(store.getApproval(a.id).status, 'POSTED');
  assert.equal(tally.vouchers.get('vrulesender').isOptional, false);
  whatsapp.getSocket = defaultGet;
});

test('reminder hours per rule: a rule with 1 h reminds, a rule with 0 never does', async () => {
  svc.saveRule('c1', {
    voucherType: 'Journal', amountLimit: '5000', checkerType: 'none',
    approverType: 'number', approverValue: OWNER, senderSessionId: 'acc1', reminderHours: 1,
  });
  svc.saveRule('c1', {
    voucherType: 'Receipt', amountLimit: '5000', checkerType: 'none',
    approverType: 'number', approverValue: SURESH, senderSessionId: 'acc1', reminderHours: 0,
  });
  addVoucher({ guid: 'vjrnl', voucherType: 'Journal', voucherNo: 'J-1', amount: 100 });
  addVoucher({ guid: 'vrcpt', voucherType: 'Receipt', voucherNo: 'R-1', amount: 100 });
  await svc.scanNow('c1');
  const j = byGuid('vjrnl');
  const r = byGuid('vrcpt');
  // Two hours pass without a reply.
  getDb().prepare('UPDATE va_log SET created_at = created_at - 7200000 WHERE approval_id IN (?, ?)').run(j.id, r.id);
  const summary = await svc.scanNow('c1');
  assert.equal(summary.reminders, 1);
  assert.ok(actions(j).includes('REMINDER'), 'Journal rule (1 h) sent a reminder');
  assert.ok(!actions(r).includes('REMINDER'), 'Receipt rule (0) sent none');
});

test('editing a rule: its waiting approval takes the new Approver and is sent to them at once', async () => {
  const rule = store.listRules('c1').find((r) => r.voucherType === 'Sales' && r.amountLimit === 1000);
  addVoucher({ guid: 'vedit', voucherType: 'Sales', voucherNo: 'S-EDIT', amount: 300 });
  await svc.scanNow('c1');
  const a = byGuid('vedit');
  await reply(`${a.code} yes`, { from: RAMESH });
  assert.equal(store.getApproval(a.id).status, 'PENDING_APPROVER');
  assert.equal(store.getApproval(a.id).approver.value, ACCOUNTS_GROUP);

  // The Approver of the rule changes from the group to a number.
  svc.saveRule('c1', { ...rule, amountLimit: String(rule.amountLimit), approverType: 'number', approverValue: OWNER, approverName: 'Owner' });
  await new Promise((r) => setTimeout(r, 50)); // the update runs in the background
  const after = store.getApproval(a.id);
  assert.deepEqual([after.approver.type, after.approver.value, after.approver.name], ['number', OWNER, 'Owner']);
  assert.equal(after.checker.value, RAMESH, 'the Checker who answered is kept');
  assert.match(lastTo(`${OWNER}@s.whatsapp.net`).content.caption, new RegExp(a.code), 'sent to the new Approver');
  await reply(`${a.code} yes`, { from: OWNER });
  assert.equal(store.getApproval(a.id).status, 'POSTED');
});

test('full voucher read: the same lines in ALLLEDGERENTRIES and LEDGERENTRIES are counted once', () => {
  const entries = (tag) =>
    `<${tag}.LIST><LEDGERNAME>ABC Traders</LEDGERNAME><AMOUNT>-400.00</AMOUNT></${tag}.LIST>` +
    `<${tag}.LIST><LEDGERNAME>Sales</LEDGERNAME><AMOUNT>400.00</AMOUNT></${tag}.LIST>`;
  const items = (tag) => `<${tag}.LIST><STOCKITEMNAME>Pen</STOCKITEMNAME><AMOUNT>400.00</AMOUNT></${tag}.LIST>`;
  const xml = `<ENVELOPE><BODY><DATA><VOUCHER VCHTYPE="Sales Order"><GUID>g-so9</GUID><ALTERID>70</ALTERID>
    <VOUCHERTYPENAME>Sales Order</VOUCHERTYPENAME><VOUCHERNUMBER>9</VOUCHERNUMBER><ISOPTIONAL>Yes</ISOPTIONAL>
    ${entries('ALLLEDGERENTRIES')}${entries('LEDGERENTRIES')}${items('ALLINVENTORYENTRIES')}${items('INVENTORYENTRIES')}
  </VOUCHER></DATA></BODY></ENVELOPE>`;
  const [v] = parseVouchers(xml);
  assert.equal(v.amount, 400, 'not 800');
  assert.equal(v.ledgerLines.length, 2);
  assert.equal(v.itemLines.length, 1);
  // Only the plain list (older Tally answers): still read.
  const [p] = parseVouchers(xml.replace(/ALLLEDGERENTRIES/g, 'X').replace(/<X\.LIST>[\s\S]*?<\/X\.LIST>/g, ''));
  assert.equal(p.amount, 400);
});

test('no loop between two connected numbers: the app never answers its own messages', async () => {
  // acc1 sends the approval; acc2 (also connected to the app) is another number of the company.
  const sentB = [];
  const socketB = {
    ...socket,
    sendMessage: async (jid, content) => {
      const id = `OUTB${++seq}`;
      sentB.push({ jid, content, id });
      return { key: { id } };
    },
  };
  const toB = (text, from) =>
    router.dispatch({
      accountId: 'acc2',
      socket: socketB,
      upsert: { type: 'notify', messages: [{ key: { remoteJid: `${from}@s.whatsapp.net`, fromMe: false, id: `IN${++seq}` }, message: { conversation: text }, pushName: 'X' }] },
    });
  addVoucher({ guid: 'vloop', voucherType: 'Payment', voucherNo: 'P-LOOP', amount: 900 });
  await svc.scanNow('c1');
  const a = byGuid('vloop');
  assert.equal(a.status, 'PENDING_APPROVER');
  const caption = lastTo(`${OWNER}@s.whatsapp.net`).content.caption;
  const before = sent.length;

  // The approval caption and the app's own texts reach the other connected number: no answer.
  await toB(caption, '917000000001');
  await toB(`Reply YES or NO for ${a.code}.`, '917000000001');
  await toB(`${a.code} approved. Sent to Approver.`, '917000000001');
  assert.equal(sentB.length, 0, 'the other number never answers');
  // ...and back on the sending number: no answer either.
  await reply(`Reply YES or NO for ${a.code}.`, { from: OWNER });
  assert.equal(sent.length, before, 'the sending number never answers its own text');

  // A real "APR-… without YES/NO" from the Approver: asked once, not again within 10 minutes.
  await reply(a.code, { from: OWNER });
  await reply(a.code, { from: OWNER });
  assert.equal(sent.slice(before).filter((m) => m.content.text === `Reply YES or NO for ${a.code}.`).length, 1);
  // Someone who is not the Approver: no answer at all.
  await reply(a.code, { from: SURESH });
  assert.equal(sent.slice(before).filter((m) => m.content.text?.startsWith('Reply YES or NO')).length, 1);

  // A YES written to the OTHER number does not count; on the sending number it does.
  await toB(`yes ${a.code}`, OWNER);
  assert.equal(store.getApproval(a.id).status, 'PENDING_APPROVER');
  await reply(`yes ${a.code}`, { from: OWNER });
  assert.equal(store.getApproval(a.id).status, 'POSTED');
});

test("the Approver or Checker cannot be the company's own WhatsApp number (it sends the approvals)", () => {
  // acc1, the company's number, is 917000000001.
  assert.throws(
    () => svc.saveRule('c1', { voucherType: 'Contra', amountLimit: '100', approverType: 'number', approverValue: '917000000001' }),
    /The Approver is this company's own WhatsApp number/,
  );
  assert.throws(
    () => svc.saveRule('c1', { voucherType: 'Contra', amountLimit: '100', checkerType: 'number', checkerValue: '7000000001', approverType: 'number', approverValue: OWNER }),
    /The Checker is this company's own WhatsApp number/,
  );
});

test('scan per voucher type: a rule switched off stops that type; a Tally error on one type does not stop the others', async () => {
  const pay = store.listRules('c1').find((r) => r.voucherType === 'Payment');
  svc.saveRule('c1', { ...pay, amountLimit: String(pay.amountLimit), minAmount: String(pay.minAmount ?? 0), active: false });
  tally.typeRequests = [];
  await svc.scanNow('c1');
  assert.ok(!tally.typeRequests.includes('Payment'), 'rule off: Payment is not asked for any more');
  assert.ok(!svc.getSettings('c1').typeSync.some((t) => t.voucherType === 'Payment'), 'and not shown in the scan progress');

  const before = svc.getSettings('c1').typeSync.find((t) => t.voucherType === 'Sales').lastAlterId;
  addVoucher({ guid: 'vtypeerr', voucherType: 'Sales', voucherNo: 'S-ERR', amount: 300 });
  addVoucher({ guid: 'vtypeok', voucherType: 'Purchase', voucherNo: 'P-OK', amount: 300 });
  tally.failType = 'Sales';
  const summary = await svc.scanNow('c1');
  tally.failType = null;
  assert.match(summary.types.find((t) => t.voucherType === 'Sales').error, /Could not read this type/);
  assert.equal(svc.getSettings('c1').typeSync.find((t) => t.voucherType === 'Sales').lastAlterId, before, 'Sales stays where it was');
  assert.ok(byGuid('vtypeok'), 'Purchase was still scanned and sent');
  assert.equal(byGuid('vtypeerr'), null);
  await svc.scanNow('c1');
  assert.ok(byGuid('vtypeerr'), 'next scan: Sales continues from where it stopped');
});

test('add-on: edit "Scanned up to AlterID" - lowered, the next scan reads from there; an existing approval is not sent again, a missed voucher gets one', async () => {
  await svc.scanNow('c1');
  // A voucher the scan never saw (the Sales position already past it).
  const missed = addVoucher({ guid: 'vmissed', voucherType: 'Sales', voucherNo: 'MISS-1', amount: 700 });
  store.setTypeAlterId('c1', 'Sales', tally.alterId);
  await svc.scanNow('c1');
  assert.equal(byGuid('vmissed'), null, 'skipped: it is below the scan position');

  const approvals = store.listApprovals('c1').length;
  const messages = sent.length;
  const s = svc.setScanFrom('c1', 'sales', 1); // any case of the type name
  assert.equal(s.typeSync.find((t) => t.voucherType === 'Sales').lastAlterId, 1, 'shown on the screen');
  await svc.scanNow('c1');
  assert.ok(byGuid('vmissed'), 'the missed voucher has its approval now');
  assert.equal(store.listApprovals('c1').length, approvals + 1, 'only that one: the others are not started again');
  assert.equal(sent.length - messages, 1, 'one message (for the missed voucher only)');
  assert.ok(store.getTypeSync('c1', 'Sales').lastAlterId >= missed.alterId, 'the position moved on again after the scan');

  assert.throws(() => svc.setScanFrom('c1', 'Sales', 0), /whole number of 1 or more/);
  assert.throws(() => svc.setScanFrom('c1', 'Sales', 2.5), /whole number of 1 or more/);
  assert.throws(() => svc.setScanFrom('c1', 'No Such Type', 10), /not in the approval rules/);
});

test('add-on: edit raised - the vouchers in between are skipped (no approval, no message); other types and settings stay the same', async () => {
  await svc.scanNow('c1');
  const strip = ({ typeSync, ...rest }) => rest;
  const others = (s) => s.typeSync.filter((t) => t.voucherType !== 'Sales').map((t) => [t.voucherType, t.lastAlterId, t.lastSyncAt]);
  const before = svc.getSettings('c1');
  const salesBefore = store.getTypeSync('c1', 'Sales');

  const skipped = addVoucher({ guid: 'vskip', voucherType: 'Sales', voucherNo: 'SKIP-1', amount: 800 });
  const messages = sent.length;
  const after = svc.setScanFrom('c1', 'Sales', skipped.alterId + 3);
  assert.deepEqual(others(after), others(before), 'Purchase, Journal ... positions not touched');
  assert.deepEqual(strip(after), strip(before), 'scan interval, sender and other settings not touched');
  assert.equal(store.getTypeSync('c1', 'Sales').lastSyncAt, salesBefore.lastSyncAt, 'last scan time kept: not treated as a first scan');

  await svc.scanNow('c1');
  assert.equal(byGuid('vskip'), null, 'below the new position: never read');
  const inGap = addVoucher({ guid: 'vgap', voucherType: 'Sales', voucherNo: 'GAP-1', amount: 900 }); // AlterID still <= the position
  await svc.scanNow('c1');
  assert.ok(inGap.alterId <= skipped.alterId + 3);
  assert.equal(byGuid('vgap'), null, 'a new voucher with an AlterID up to the edited number is skipped too');
  assert.equal(sent.length, messages, 'no WhatsApp message for the skipped ones');

  while (tally.alterId < skipped.alterId + 3) addVoucher({ guid: 'vfill' + tally.alterId, voucherType: 'Journal', voucherNo: 'J-F', amount: 10, isOptional: false });
  const next = addVoucher({ guid: 'vafter2', voucherType: 'Sales', voucherNo: 'AFTER-2', amount: 900 });
  assert.ok(next.alterId > skipped.alterId + 3);
  await svc.scanNow('c1');
  assert.ok(byGuid('vafter2'), 'a voucher above the edited number gets its approval: scanning goes on');

  // Lowered back: the skipped ones are read again and get their approvals.
  svc.setScanFrom('c1', 'Sales', skipped.alterId - 1);
  await svc.scanNow('c1');
  assert.ok(byGuid('vskip') && byGuid('vgap'), 'lowered again: the skipped vouchers are started');
  assert.equal(store.listApprovals('c1').filter((a) => a.guid === 'vafter2').length, 1, 'vafter2 is not started a second time');
});

test('add-on: edit lowered past a regular (not optional) voucher and an answered one - neither is started again', async () => {
  await svc.scanNow('c1');
  const regular = addVoucher({ guid: 'vregular', voucherType: 'Sales', voucherNo: 'REG-1', amount: 900, isOptional: false });
  await svc.scanNow('c1');
  const approvals = store.listApprovals('c1').length;
  const messages = sent.length;
  svc.setScanFrom('c1', 'Sales', 1); // every Sales voucher is read again
  await svc.scanNow('c1');
  assert.equal(byGuid(regular.guid), null, 'a regular voucher never needs approval');
  assert.equal(store.listApprovals('c1').length, approvals, 'no new approval for vouchers already done');
  assert.equal(sent.length, messages, 'no message sent again');
  assert.ok(store.getTypeSync('c1', 'Sales').lastAlterId >= regular.alterId, 'position back at the newest Sales voucher');
});

test('add-on: edit is refused while a scan is running; the position stays as it was', async () => {
  let open;
  tally.gate = new Promise((r) => (open = r));
  const running = svc.scanNow('c1');
  await new Promise((r) => setTimeout(r, 30));
  const position = store.getTypeSync('c1', 'Sales').lastAlterId;
  try {
    assert.throws(() => svc.setScanFrom('c1', 'Sales', 1), /A scan is running now/);
    assert.equal(store.getTypeSync('c1', 'Sales').lastAlterId, position);
  } finally {
    tally.gate = null;
    open();
    await running;
  }
  assert.doesNotThrow(() => svc.setScanFrom('c1', 'Sales', position), 'allowed again once the scan has finished');
});

test('add-on: edit input checks - minus, text, too big, empty type, unknown company', () => {
  for (const bad of [-5, NaN, 'abc', 1_000_000_000]) assert.throws(() => svc.setScanFrom('c1', 'Sales', bad), /whole number of 1 or more/);
  assert.throws(() => svc.setScanFrom('c1', '', 10), /not in the approval rules/);
  assert.throws(() => svc.setScanFrom('no-such-company', 'Sales', 10));
});
