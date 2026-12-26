// Feature 2 - Outstanding Reminders: reading customers' pending bills from Tally.
// Read-only. Only TDL collections are requested (no Tally reports: an unknown
// report can open a dialog in Tally and block it).
//
//   1. Debtor ledgers (all groups under Sundry Debtors): name, mobile, closing
//      balance, bill-wise on/off.
//   2. For each debtor that owes money and has bill-wise on: its pending bills
//      ("Bills" collection, Child Of the ledger - Tally's standard way), one
//      customer per request so a request never gets large.
//
// Tally exports debit amounts as negative numbers: a customer who owes us has
// a negative closing balance, and so has each of its pending bills.
import { TallyError, attr, childText, decodeXml, parseVoucherTypes, tallyErrorIn, voucherTypesRequest } from '../tallyApi.js';
import { baseTypeOf } from '../voucherApproval/voucherPrint.js';
import { dateVars } from '../voucherApproval/tallyVouchers.js';
import { fifoBills } from './rules.js';
import { isConnectionProblem } from '../queue/index.js';

// range: { from, to } YYYYMMDD - the current financial year (as in Voucher Approval), sent
// with every request so Tally's own open period never matters: balances and pending bills
// are as on the year's last day (earlier years come in as the opening balance / opening
// bills), and vouchers are read for that year only. null: balances in Tally's open period,
// vouchers of all dates (as before).
const periodVars = (range) => (range ? dateVars(range) : '');
const ALL_DATES = '<SVFROMDATE TYPE="Date">19000101</SVFROMDATE><SVTODATE TYPE="Date">20991231</SVTODATE>';

// Vouchers that are not in the books (Tally's non-accounting vouchers): they never make
// up a ledger balance, so ledger-wise (FIFO) leaves them out.
const NON_ACCOUNTING = new Set(['sales order', 'purchase order', 'delivery note', 'receipt note', 'rejections in', 'rejections out', 'memorandum', 'physical stock', 'stock journal', 'job work in order', 'job work out order', 'material in', 'material out', 'attendance', 'payroll']);
const NON_ACCOUNTING_NAME = /\b(order|delivery note|receipt note|rejections?|memorandum|memo|physical stock|stock journal|material (in|out)|attendance)\b/i;

// True when this voucher type is not an accounting voucher (types: Tally's voucher types
// with their parent; when the list is not available, the type name decides).
export function isNonAccounting(voucherType, types = []) {
  const name = String(voucherType ?? '').trim();
  if (!name) return false;
  const base = baseTypeOf(name, types).toLowerCase();
  if (NON_ACCOUNTING.has(base)) return true;
  const known = types.some((t) => String(t.name).trim().toLowerCase() === name.toLowerCase());
  return !known && NON_ACCOUNTING_NAME.test(name);
}

const escapeXml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);

function envelope(company, id, collection, extraVariables = '') {
  return `<ENVELOPE>
  <HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>${id}</ID></HEADER>
  <BODY><DESC>
    <STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT><SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>${extraVariables}</STATICVARIABLES>
    <TDL><TDLMESSAGE>${collection}</TDLMESSAGE></TDL>
  </DESC></BODY>
</ENVELOPE>`;
}

export function debtorsRequest(company, range = null) {
  return envelope(
    company,
    'WATCDebtors',
    `<COLLECTION NAME="WATCDebtors" ISMODIFY="No"><TYPE>Ledger</TYPE>
      <FETCH>NAME, PARENT, LEDGERMOBILE, LEDGERPHONE, CLOSINGBALANCE, ISBILLWISEON, BILLCREDITPERIOD</FETCH>
      <FILTER>WATCIsDebtor</FILTER></COLLECTION>
    <SYSTEM TYPE="Formulae" NAME="WATCIsDebtor">$$IsBelongsTo:$$GroupSundryDebtors</SYSTEM>`,
    periodVars(range),
  );
}

export function billsRequest(company, ledger, range = null) {
  return envelope(
    company,
    'WATCLedgerBills',
    `<COLLECTION NAME="WATCLedgerBills" ISMODIFY="No"><TYPE>Bills</TYPE><CHILDOF>${escapeXml(ledger)}</CHILDOF>
      <FETCH>NAME, PARENT, BILLDATE, CLOSINGBALANCE, BILLCREDITPERIOD</FETCH></COLLECTION>`,
    periodVars(range),
  );
}

// "-12,000.00" -> -12000. Empty -> 0.
// ---------------------------------------------------------------- group-wise ("Only selected groups")
// A group's name inside a TDL string ("..."): a double quote cannot be written there.
const tdlText = (value) => escapeXml(String(value ?? '').replace(/"/g, ''));

// The customers of ONE group (with its sub-groups) who owe money (a Dr balance, not empty -
// $IsDr alone also lets a zero balance through): Tally sends
// only them, not every debtor of the company.
export function groupDebtorsRequest(company, group, range = null) {
  return envelope(
    company,
    'WATCGroupDebtors',
    `<COLLECTION NAME="WATCGroupDebtors" ISMODIFY="No"><TYPE>Ledger</TYPE>
      <CHILDOF>"${tdlText(group)}"</CHILDOF><BELONGSTO>Yes</BELONGSTO>
      <FETCH>NAME, PARENT, LEDGERMOBILE, LEDGERPHONE, CLOSINGBALANCE, ISBILLWISEON, BILLCREDITPERIOD</FETCH>
      <FILTER>WATCOwes</FILTER></COLLECTION>
    <SYSTEM TYPE="Formulae" NAME="WATCOwes">NOT $$IsEmpty:$ClosingBalance AND $$IsDr:$ClosingBalance</SYSTEM>`,
    periodVars(range),
  );
}

// The pending bills (not cleared) of ALL the customers of ONE group (with its sub-groups),
// in one request - instead of one request per customer.
export function groupBillsRequest(company, group, range = null) {
  return envelope(
    company,
    'WATCGroupBills',
    `<COLLECTION NAME="WATCGroupBills" ISMODIFY="No"><TYPE>Bills</TYPE><CLEARED>No</CLEARED>
      <FETCH>NAME, PARENT, BILLDATE, CLOSINGBALANCE, BILLCREDITPERIOD</FETCH>
      <FILTER>WATCBillInGroup</FILTER></COLLECTION>
    <SYSTEM TYPE="Formulae" NAME="WATCBillInGroup">$$IsLedOfGrp:$Parent:"${tdlText(group)}"</SYSTEM>`,
    periodVars(range),
  );
}

// "All groups": the pending bills (not cleared) of ALL the customers under Sundry Debtors (with
// its sub-groups) in ONE request - instead of one request per customer. Tally's own Sundry
// Debtors group ($$GroupSundryDebtors), so a renamed group is still found.
export function allBillsRequest(company, range = null) {
  return envelope(
    company,
    'WATCAllBills',
    `<COLLECTION NAME="WATCAllBills" ISMODIFY="No"><TYPE>Bills</TYPE><CLEARED>No</CLEARED>
      <FETCH>NAME, PARENT, BILLDATE, CLOSINGBALANCE, BILLCREDITPERIOD</FETCH>
      <FILTER>WATCBillOfDebtor</FILTER></COLLECTION>
    <SYSTEM TYPE="Formulae" NAME="WATCBillOfDebtor">$$IsLedOfGrp:$Parent:$$GroupSundryDebtors</SYSTEM>`,
    periodVars(range),
  );
}

export function amountOf(text) {
  const cleaned = String(text ?? '').replace(/[^\d.-]/g, '');
  const n = Number.parseFloat(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function dataPart(xml) {
  // Tally's header has counts like <LEDGER>49</LEDGER>: parse only inside <DATA>.
  const match = xml.match(/<DATA>([\s\S]*)<\/DATA>/i);
  return match ? match[1] : xml;
}

function check(xml) {
  const error = tallyErrorIn(xml);
  if (error) throw new TallyError(`Tally: ${error}`);
  return xml;
}

export function parseDebtors(xml) {
  const ledgers = [];
  for (const match of dataPart(check(xml)).matchAll(/(<LEDGER\b[^>]*>)([\s\S]*?)<\/LEDGER>/gi)) {
    const [, openTag, body] = match;
    const name = attr(openTag, 'NAME') || childText(body, 'NAME');
    if (!name) continue;
    ledgers.push({
      name,
      group: childText(body, 'PARENT') || null,
      mobile: childText(body, 'LEDGERMOBILE') || childText(body, 'LEDGERPHONE') || null,
      closingBalance: amountOf(childText(body, 'CLOSINGBALANCE')),
      billWise: /^yes$/i.test(childText(body, 'ISBILLWISEON')),
      // The ledger's default credit period (days) - used for the due dates in ledger-wise mode.
      creditDays: parseCreditPeriod(childText(body, 'BILLCREDITPERIOD'))?.days ?? 0,
    });
  }
  return ledgers;
}

// A bill's credit period: "30 Days" / "30" (days after the bill date), or a
// due date ("15-May-2026" / "20260515").
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
export function parseCreditPeriod(text) {
  const value = decodeXml(text);
  if (!value) return null;
  let m = value.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) return { dueDate: Date.UTC(+m[1], +m[2] - 1, +m[3]) };
  m = value.match(/^(\d{1,2})[-\s/]([A-Za-z]{3})[A-Za-z]*[-\s/](\d{2,4})$/);
  if (m && MONTHS[m[2].toLowerCase()] !== undefined) {
    const year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    return { dueDate: Date.UTC(year, MONTHS[m[2].toLowerCase()], Number(m[1])) };
  }
  m = value.match(/^(\d+)\s*(days?)?$/i);
  if (m) return { days: Number(m[1]) };
  return null;
}

// YYYYMMDD -> UTC midnight (ms), or null.
export function dayOf(text) {
  const m = String(text ?? '').trim().match(/^(\d{4})(\d{2})(\d{2})$/);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : null;
}

export function parseBills(xml) {
  const bills = [];
  for (const match of dataPart(check(xml)).matchAll(/(<BILL\b[^>]*>)([\s\S]*?)<\/BILL>/gi)) {
    const [, openTag, body] = match;
    const name = attr(openTag, 'NAME') || childText(body, 'NAME');
    const billDate = dayOf(childText(body, 'BILLDATE'));
    const credit = parseCreditPeriod(childText(body, 'BILLCREDITPERIOD'));
    let dueDate = billDate;
    if (credit?.dueDate) dueDate = credit.dueDate;
    else if (credit?.days !== undefined && billDate !== null) dueDate = billDate + credit.days * 86_400_000;
    bills.push({
      ref: name || 'Bill',
      party: childText(body, 'PARENT') || null,
      billDate,
      dueDate,
      closingBalance: amountOf(childText(body, 'CLOSINGBALANCE')),
    });
  }
  return bills;
}

// ---- voucher details behind each bill (read only when a reminder is sent)

// The vouchers of one customer (party ledger), with their items and the
// customer's bill allocations - to show what each pending bill was for.
export function partyVouchersRequest(company, ledger, range = null) {
  return envelope(
    company,
    'WATCPartyVouchers',
    `<COLLECTION NAME="WATCPartyVouchers" ISMODIFY="No"><TYPE>Voucher</TYPE>
      <FETCH>DATE, MASTERID, VOUCHERTYPENAME, VOUCHERNUMBER, PARTYLEDGERNAME, AMOUNT, NARRATION, ISOPTIONAL, ISCANCELLED, ISDELETED,
        ALLLEDGERENTRIES, ALLINVENTORYENTRIES, LEDGERENTRIES, INVENTORYENTRIES</FETCH>
      <FILTER>WATCThisParty</FILTER></COLLECTION>
    <SYSTEM TYPE="Formulae" NAME="WATCThisParty">$PartyLedgerName = "${escapeXml(String(ledger).replace(/"/g, ''))}"</SYSTEM>`,
    // Vouchers are period-bound in Tally: ask for every date so old bills are found.
    // TYPE="Date" is needed, else Tally ignores the dates and uses its own period.
    range ? dateVars(range) : ALL_DATES,
  );
}

// Ledger-wise: the vouchers of one customer with only their ledger lines (no items), to
// find the debits (sales, debit notes ...) that make up the balance (FIFO).
export function ledgerEntriesRequest(company, ledger, range = null) {
  return envelope(
    company,
    'WATCLedgerEntries',
    `<COLLECTION NAME="WATCLedgerEntries" ISMODIFY="No"><TYPE>Voucher</TYPE>
      <FETCH>DATE, MASTERID, VOUCHERTYPENAME, VOUCHERNUMBER, PARTYLEDGERNAME, ISOPTIONAL, ISCANCELLED, ISDELETED, ALLLEDGERENTRIES, LEDGERENTRIES</FETCH>
      <FILTER>WATCThisParty</FILTER></COLLECTION>
    <SYSTEM TYPE="Formulae" NAME="WATCThisParty">$PartyLedgerName = "${escapeXml(String(ledger).replace(/"/g, ''))}"</SYSTEM>`,
    range ? dateVars(range) : ALL_DATES,
  );
}

// Ledger-wise, many customers: the vouchers of EVERY customer under Sundry Debtors (party
// ledger in Sundry Debtors or its sub-groups) for one stretch of dates (a month) - a few
// requests for the year instead of one per customer. Same fields as ledgerEntriesRequest.
export function debtorEntriesRequest(company, from, to) {
  return envelope(
    company,
    'WATCDebtorEntries',
    `<COLLECTION NAME="WATCDebtorEntries" ISMODIFY="No"><TYPE>Voucher</TYPE>
      <FETCH>DATE, MASTERID, VOUCHERTYPENAME, VOUCHERNUMBER, PARTYLEDGERNAME, ISOPTIONAL, ISCANCELLED, ISDELETED, ALLLEDGERENTRIES, LEDGERENTRIES</FETCH>
      <FILTER>WATCPartyIsDebtor</FILTER></COLLECTION>
    <SYSTEM TYPE="Formulae" NAME="WATCPartyIsDebtor">NOT $IsEmpty:$PartyLedgerName AND $IsLedOfGrp:$PartyLedgerName:$GroupSundryDebtors</SYSTEM>`,
    dateVars({ from, to }),
  );
}

// The months of a range { from, to } (YYYYMMDD) -> [{ from, to }] (the first and last cut to the range).
export function monthsOf(range) {
  const out = [];
  let y = Number(range.from.slice(0, 4));
  let m = Number(range.from.slice(4, 6));
  for (let n = 0; n < 240; n += 1) {
    const first = `${y}${String(m).padStart(2, '0')}01`;
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const last = `${y}${String(m).padStart(2, '0')}${String(lastDay).padStart(2, '0')}`;
    if (first > range.to) break;
    out.push({ from: first < range.from ? range.from : first, to: last > range.to ? range.to : last });
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

// The company's "Books beginning from" date: an opening balance dates from then.
// The groups under Sundry Debtors (all levels): name and parent. Light (no ledgers, no bills).
export function debtorGroupsRequest(company) {
  return envelope(
    company,
    'WATCDebtorGroups',
    `<COLLECTION NAME="WATCDebtorGroups" ISMODIFY="No"><TYPE>Group</TYPE>
      <FETCH>NAME, PARENT</FETCH>
      <FILTER>WATCIsDebtorGroup</FILTER></COLLECTION>
    <SYSTEM TYPE="Formulae" NAME="WATCIsDebtorGroup">$$IsBelongsTo:$$GroupSundryDebtors</SYSTEM>`,
  );
}

// -> [{ name, parent }]
export function parseDebtorGroups(xml) {
  const groups = [];
  for (const m of dataPart(check(xml)).matchAll(/(<GROUP\b[^>]*>)([\s\S]*?)<\/GROUP>/gi)) {
    const name = (attr(m[1], 'NAME') || childText(m[2], 'NAME')).trim();
    if (name) groups.push({ name, parent: childText(m[2], 'PARENT').trim() || null });
  }
  return groups;
}

export function companyBooksRequest(company) {
  return envelope(
    company,
    'WATCCompanyBooks',
    `<COLLECTION NAME="WATCCompanyBooks" ISMODIFY="No"><TYPE>Company</TYPE><FETCH>NAME, BOOKSFROM, STARTINGFROM</FETCH></COLLECTION>`,
  );
}

// -> UTC midnight (ms) of the books beginning date of `company`, or null.
export function parseBooksFrom(xml, company) {
  const want = String(company ?? '').trim().toLowerCase();
  let first = null;
  for (const m of dataPart(check(xml)).matchAll(/(<COMPANY\b[^>]*>)([\s\S]*?)<\/COMPANY>/gi)) {
    const name = (attr(m[1], 'NAME') || childText(m[2], 'NAME')).trim().toLowerCase();
    const date = dayOf(childText(m[2], 'BOOKSFROM')) ?? dayOf(childText(m[2], 'STARTINGFROM'));
    if (date === null) continue;
    if (name === want) return date;
    first ??= date;
  }
  return first;
}

// A block's own fields, without nested <X.LIST> blocks (they repeat AMOUNT etc.).
function ownFields(body) {
  let text = body;
  let previous;
  do {
    previous = text;
    text = text.replace(/<([A-Z0-9_.]+\.LIST)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  } while (text !== previous);
  return text;
}

function listBlocks(body, name) {
  return [...body.matchAll(new RegExp(`<${name}\\.LIST\\b[^>]*>([\\s\\S]*?)<\\/${name}\\.LIST>`, 'gi'))].map((m) => m[1]);
}

// Map: bill name (New Ref) -> { voucherType, voucherNo, date, amount, narration, items[] }
export function parseVoucherDetails(xml, ledger) {
  const details = new Map();
  const target = ledger.toLowerCase();
  for (const match of dataPart(check(xml)).matchAll(/(<VOUCHER\b[^>]*>)([\s\S]*?)<\/VOUCHER>/gi)) {
    const [, openTag, body] = match;
    const top = ownFields(body);
    if (/^yes$/i.test(childText(top, 'ISOPTIONAL')) || /^yes$/i.test(childText(top, 'ISCANCELLED')) || /^yes$/i.test(childText(top, 'ISDELETED'))) continue;
    // Tally sends the same entries as ALL...LIST and as plain ...LIST: use one.
    const ledgerEntries = listBlocks(body, 'ALLLEDGERENTRIES');
    const entries = ledgerEntries.length ? ledgerEntries : listBlocks(body, 'LEDGERENTRIES');
    const itemBlocks = listBlocks(body, 'ALLINVENTORYENTRIES');
    const items = (itemBlocks.length ? itemBlocks : listBlocks(body, 'INVENTORYENTRIES'))
      .map((block) => {
        const own = ownFields(block);
        return {
          item: childText(own, 'STOCKITEMNAME'),
          quantity: childText(own, 'BILLEDQTY') || childText(own, 'ACTUALQTY'),
          rate: childText(own, 'RATE'),
          amount: Math.abs(amountOf(childText(own, 'AMOUNT'))),
        };
      })
      .filter((i) => i.item);
    const voucher = {
      // Tally's record number: used only to ask Tally for the bill's invoice print (PDF).
      masterId: Number(childText(top, 'MASTERID')) || null,
      voucherType: childText(top, 'VOUCHERTYPENAME') || attr(openTag, 'VCHTYPE') || null,
      voucherNo: childText(top, 'VOUCHERNUMBER') || null,
      date: dayOf(childText(top, 'DATE')),
      amount: Math.abs(amountOf(childText(top, 'AMOUNT'))),
      narration: childText(top, 'NARRATION') || null,
      items,
    };
    for (const entry of entries) {
      if (childText(ownFields(entry), 'LEDGERNAME').toLowerCase() !== target) continue;
      for (const bill of listBlocks(entry, 'BILLALLOCATIONS')) {
        const own = ownFields(bill);
        const name = childText(own, 'NAME');
        if (name && /new ref/i.test(childText(own, 'BILLTYPE')) && !details.has(name)) details.set(name, voucher);
      }
    }
  }
  return details;
}

// Ledger-wise: the customer's debits, one per voucher: [{ masterId, voucherType, voucherNo,
// date, amount }] (amount > 0 = the customer owes it). Optional / cancelled / deleted
// vouchers and vouchers that credit the customer (receipts, credit notes) are left out -
// credits are already in the closing balance.
export function parseLedgerDebits(xml, ledger, types = []) {
  const target = String(ledger).toLowerCase();
  const debits = [];
  for (const match of dataPart(check(xml)).matchAll(/(<VOUCHER\b[^>]*>)([\s\S]*?)<\/VOUCHER>/gi)) {
    const [, openTag, body] = match;
    const top = ownFields(body);
    if (/^yes$/i.test(childText(top, 'ISOPTIONAL')) || /^yes$/i.test(childText(top, 'ISCANCELLED')) || /^yes$/i.test(childText(top, 'ISDELETED'))) continue;
    // Orders, delivery / receipt notes, memos ... are not in the books: not part of the balance.
    if (isNonAccounting(childText(top, 'VOUCHERTYPENAME') || attr(openTag, 'VCHTYPE'), types)) continue;
    const ledgerEntries = listBlocks(body, 'ALLLEDGERENTRIES');
    const entries = ledgerEntries.length ? ledgerEntries : listBlocks(body, 'LEDGERENTRIES');
    let net = 0; // Tally: debit = negative
    for (const entry of entries) {
      const own = ownFields(entry);
      if (childText(own, 'LEDGERNAME').toLowerCase() === target) net += amountOf(childText(own, 'AMOUNT'));
    }
    if (net >= -0.005) continue; // not a debit to the customer
    debits.push({
      masterId: Number(childText(top, 'MASTERID')) || null,
      voucherType: childText(top, 'VOUCHERTYPENAME') || attr(openTag, 'VCHTYPE') || null,
      voucherNo: childText(top, 'VOUCHERNUMBER') || null,
      date: dayOf(childText(top, 'DATE')),
      amount: Math.round(-net * 100) / 100,
    });
  }
  return debits;
}

// The same as parseLedgerDebits for MANY customers at once (debtorEntriesRequest): each voucher
// counts for its party ledger, exactly as the one-customer request does ($PartyLedgerName).
// -> into (a Map: party ledger, lower case -> its debits).
export function addDebtorDebits(into, xml, types = []) {
  for (const match of dataPart(check(xml)).matchAll(/(<VOUCHER\b[^>]*>)([\s\S]*?)<\/VOUCHER>/gi)) {
    const [, openTag, body] = match;
    const top = ownFields(body);
    const party = childText(top, 'PARTYLEDGERNAME').trim();
    if (!party) continue;
    for (const d of parseLedgerDebits(`<ENVELOPE><DATA>${openTag}${body}</VOUCHER></DATA></ENVELOPE>`, party, types)) {
      const key = party.toLowerCase();
      if (!into.has(key)) into.set(key, []);
      into.get(key).push(d);
    }
  }
  return into;
}

// A request that Tally did not answer (time-out, busy, not reachable, company closed): the sync
// stops - it does NOT go on the one-request-per-customer way, which would load Tally even more.
// Only a clear "Tally cannot do this request" (an older Tally) goes the old way.
export const stopsTheSync = (error) =>
  isConnectionProblem(error) || /still busy|waited too long|did not answer|was closed in tally|not open in tally/i.test(String(error?.message ?? error ?? ''));

// Ledger-wise: the one-request-for-all way is used from this many owing customers on (fewer:
// one small request each is lighter for Tally than reading every customer's vouchers).
export const MANY_CUSTOMERS = 5;

// What the engine calls. Returns every debtor that owes money, with its bills:
// [{ ledger, mobile, total, billWise, bills: [{ ref, billDate, dueDate, amount }] }]
// amount > 0 = the customer owes it; < 0 = an advance / credit note on account.
// While a sync asks Tally once per customer: every this many requests, is the company still open?
export const CHECK_OPEN_EVERY = 5;

export function createOutstandingSource(client) {
  return {
    // ledgerWise: the balance of each ledger is split into its pending entries by FIFO
    // (Tally's standard for a running account) instead of reading bill-wise bills.
    // onlyGroups: Set of Tally groups (with their sub-groups) - the bills are asked ONLY for
    // customers in them (no request at all for the others: less work for Tally). null = all.
    // groupNames: the ticked groups (with onlyGroups): Tally is asked group by group - the
    // customers of each group (one request) and, bill-wise, all their pending bills (one
    // request). If a group request fails, the company-wide way below is used instead.
    // stats (optional): gets otherGroups = how many owing customers were left out
    // (null when read group-wise: the other groups are not asked at all), groupWise.
    // stillOpen (optional): async check that the company is still open in Tally; called every
    // CHECK_OPEN_EVERY requests of the one-per-customer part, and it throws when the company
    // was closed (the sync stops at once: no more requests for a closed company).
    async fetch(config, company, { ledgerWise = false, onlyGroups = null, groupNames = null, stats = null, range = null, stillOpen = null } = {}) {
      let sinceCheck = 0;
      const beforeRequest = async () => {
        sinceCheck += 1;
        if (stillOpen && sinceCheck >= CHECK_OPEN_EVERY) {
          sinceCheck = 0;
          await stillOpen();
        }
      };
      const groupWise = Boolean(onlyGroups && Array.isArray(groupNames) && groupNames.length);
      let all = null;
      if (groupWise) {
        try {
          const byName = new Map(); // a sub-group ticked with its parent: the same customer twice
          for (const group of groupNames) {
            for (const l of parseDebtors(await client.postXml(config, groupDebtorsRequest(company, group, range)))) byName.set(l.name.toLowerCase(), l);
          }
          all = [...byName.values()];
        } catch (error) {
          if (stopsTheSync(error)) throw error; // Tally did not answer: stop, no request per customer
          all = null; // not available: all debtors, filtered here
        }
      }
      const readByGroup = all !== null;
      if (!readByGroup) all = parseDebtors(await client.postXml(config, debtorsRequest(company, range)));
      // Read group-wise: Tally already kept only those groups (with all their sub-groups).
      const debtors = onlyGroups && !readByGroup ? all.filter((l) => onlyGroups.has(l.group ?? '')) : all;
      if (stats) {
        stats.groupWise = readByGroup;
        stats.otherGroups = readByGroup
          ? null
          : all.filter((l) => -l.closingBalance > 0.005).length - debtors.filter((l) => -l.closingBalance > 0.005).length;
      }
      // Bill-wise, read group-wise: the pending bills of each group in ONE request
      // (ledger name -> bills). Not available -> one request per customer as before.
      let groupBills = null;
      if (readByGroup && !ledgerWise && debtors.some((l) => l.billWise && -l.closingBalance > 0.005)) {
        try {
          const map = new Map();
          const seen = new Set();
          for (const group of groupNames) {
            for (const b of parseBills(await client.postXml(config, groupBillsRequest(company, group, range)))) {
              const key = String(b.party ?? '').toLowerCase();
              if (seen.has(`${key}\u0000${b.ref}`)) continue;
              seen.add(`${key}\u0000${b.ref}`);
              if (!map.has(key)) map.set(key, []);
              map.get(key).push(b);
            }
          }
          groupBills = map;
        } catch (error) {
          if (stopsTheSync(error)) throw error; // Tally did not answer: stop, no request per customer
          groupBills = null;
        }
      }
      // Bill-wise, "All groups": the pending bills of every customer under Sundry Debtors in
      // ONE request (not one per customer). Not available -> one request per customer as before.
      let allBills = false;
      if (!onlyGroups && !ledgerWise && debtors.some((l) => l.billWise && -l.closingBalance > 0.005)) {
        try {
          const map = new Map();
          const seen = new Set();
          for (const b of parseBills(await client.postXml(config, allBillsRequest(company, range)))) {
            const key = String(b.party ?? '').toLowerCase();
            if (seen.has(`${key}\u0000${b.ref}`)) continue;
            seen.add(`${key}\u0000${b.ref}`);
            if (!map.has(key)) map.set(key, []);
            map.get(key).push(b);
          }
          groupBills = map;
          allBills = true;
        } catch (error) {
          if (stopsTheSync(error)) throw error; // Tally did not answer: stop, no 500 requests
          groupBills = null; // an older Tally that cannot do it: one request per customer
        }
      }
      if (stats) {
        stats.groupBills = groupBills !== null && !allBills;
        stats.allBills = allBills;
      }
      const customers = [];
      // Ledger-wise: Tally's voucher types (to leave out non-accounting vouchers such as
      // orders) and the books beginning date (the date of an opening balance), once per
      // sync. Not available -> the type names decide / the oldest entry's date is used.
      let types = [];
      let booksFrom = null;
      if (ledgerWise && debtors.some((l) => -l.closingBalance > 0.005)) {
        try {
          types = parseVoucherTypes(await client.postXml(config, voucherTypesRequest(company)));
        } catch {
          types = [];
        }
        try {
          booksFrom = parseBooksFrom(await client.postXml(config, companyBooksRequest(company)), company);
        } catch {
          booksFrom = null;
        }
      }
      // Ledger-wise, many customers: every customer's vouchers month by month (12 requests for a
      // year, each of a modest size) instead of one request per customer.
      let allDebits = null;
      const owing = debtors.filter((l) => -l.closingBalance > 0.005).length;
      if (ledgerWise && range && owing >= MANY_CUSTOMERS) {
        try {
          const map = new Map();
          let first = true;
          for (const month of monthsOf(range)) {
            if (!first && stillOpen) await stillOpen();
            first = false;
            addDebtorDebits(map, await client.postXml(config, debtorEntriesRequest(company, month.from, month.to)), types);
          }
          allDebits = map;
        } catch (error) {
          if (stopsTheSync(error)) throw error; // Tally did not answer: stop, no request per customer
          allDebits = null; // an older Tally that cannot do it: one request per customer
        }
      }
      if (stats) stats.allEntries = allDebits !== null;
      for (const ledger of debtors) {
        const total = -ledger.closingBalance; // owes us = debit = negative in Tally
        if (total <= 0.005) continue;
        let bills = [];
        if (ledgerWise) {
          let debits;
          if (allDebits) debits = allDebits.get(ledger.name.toLowerCase()) ?? [];
          else {
            await beforeRequest();
            debits = parseLedgerDebits(await client.postXml(config, ledgerEntriesRequest(company, ledger.name, range)), ledger.name, types);
          }
          // Opening / earlier balance: dated from the books beginning (else the oldest entry).
          // With the financial year: what is left is the balance from before the year, dated
          // the year's first day (or the books beginning, when the books start in this year).
          const oldest = debits.reduce((min, d) => (d.date !== null && (min === null || d.date < min) ? d.date : min), null);
          const yearStart = range ? dayOf(range.from) : null;
          const openingDate =
            yearStart !== null
              ? (booksFrom !== null && booksFrom > yearStart ? booksFrom : yearStart)
              : booksFrom !== null && (oldest === null || booksFrom <= oldest) ? booksFrom : oldest;
          bills = fifoBills(debits, total, ledger.creditDays, openingDate);
        } else if (ledger.billWise) {
          if (!groupBills) await beforeRequest();
          const raw = groupBills ? groupBills.get(ledger.name.toLowerCase()) ?? [] : parseBills(await client.postXml(config, billsRequest(company, ledger.name, range)));
          bills = raw
            .filter((b) => Math.abs(b.closingBalance) > 0.005)
            .map((b) => ({ ref: b.ref, billDate: b.billDate, dueDate: b.dueDate, amount: -b.closingBalance }));
        }
        // Bill-wise off (or no bills found): the whole balance, without a date.
        if (bills.length === 0) bills = [{ ref: 'On account', billDate: null, dueDate: null, amount: total }];
        customers.push({ ledger: ledger.name, group: ledger.group, mobile: ledger.mobile, total, billWise: ledger.billWise, bills });
      }
      return customers;
    },

    // The groups under Sundry Debtors (for "reminders only for these groups").
    async debtorGroups(config, company) {
      return parseDebtorGroups(await client.postXml(config, debtorGroupsRequest(company)));
    },

    // Bill name -> the voucher it came from (type, number, date, items), for one customer.
    async voucherDetails(config, company, ledger, range = null) {
      return parseVoucherDetails(await client.postXml(config, partyVouchersRequest(company, ledger, range)), ledger);
    },
  };
}
