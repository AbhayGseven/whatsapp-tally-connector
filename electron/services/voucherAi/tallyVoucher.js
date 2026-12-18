// Voucher with AI - Tally XML: read masters (ledgers, stock items), create a voucher of
// any supported type, read it back.
//
// Two families of voucher types:
//   items     party + stock items (Sales, Purchase, orders, notes) - Invoice view
//   accounts  ledger lines Dr / Cr (Receipt, Payment, Contra, Journal, Memorandum)
// Stock-only types (Stock Journal, Physical Stock, Manufacturing ...) are not supported.
//
// Only collections of the open company are requested (never the "Voucher" report).
import { TallyError, childText, attr, decodeXml, tallyErrorIn } from '../tallyApi.js';

// out: the party is debited and the goods go out (Sales side signs); else the other way.
// ledger: which ledger goes on the item lines. bill: New Ref bill on the party line.
// optional: Tally can keep it as an Optional voucher (Ctrl+L in TallyPrime). Memorandum
// vouchers are not posted to the books at all, so they have no Optional state.
export const KINDS = Object.freeze({
  Sales: { family: 'items', out: true, ledger: 'sales', bill: true, optional: true },
  Purchase: { family: 'items', out: false, ledger: 'purchase', bill: true, optional: true },
  'Sales Order': { family: 'items', out: true, ledger: 'sales', order: true, optional: true },
  'Purchase Order': { family: 'items', out: false, ledger: 'purchase', order: true, optional: true },
  'Credit Note': { family: 'items', out: false, ledger: 'sales', bill: true, optional: true },
  'Debit Note': { family: 'items', out: true, ledger: 'purchase', bill: true, optional: true },
  'Delivery Note': { family: 'items', out: true, ledger: 'sales', optional: true },
  'Receipt Note': { family: 'items', out: false, ledger: 'purchase', optional: true },
  Receipt: { family: 'accounts', optional: true },
  Payment: { family: 'accounts', optional: true },
  Contra: { family: 'accounts', optional: true },
  Journal: { family: 'accounts', optional: true },
  Memorandum: { family: 'accounts', optional: false },
});
export const canBeOptional = (base) => KINDS[base]?.optional === true;
export const BASES = Object.freeze(Object.keys(KINDS));
export const familyOf = (base) => KINDS[base]?.family ?? null;
export const isSalesSide = (base) => KINDS[base]?.ledger === 'sales';
export const isOrder = (base) => KINDS[base]?.order === true;

// The built-in type a voucher type belongs to ("GST Sales" -> "Sales"), or null when it
// is not one this feature can create. types: [{ name, parent }] (tallyClient.listVoucherTypes).
export function baseOf(types, name) {
  const byName = new Map(types.map((t) => [t.name.toLowerCase(), t]));
  let current = String(name ?? '');
  for (let i = 0; i < 10 && current; i += 1) {
    const hit = BASES.find((b) => b.toLowerCase() === current.toLowerCase());
    if (hit) return hit;
    const type = byName.get(current.toLowerCase());
    if (!type || !type.parent || type.parent.toLowerCase() === current.toLowerCase()) return null;
    current = type.parent;
  }
  return null;
}

export const escapeXml = (text) =>
  String(text ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);

// Tally writes "&#4; Not Applicable" / "&#4; Primary" for built-in values.
const clean = (text) => decodeXml(text).replace(/\u0004/g, '').trim();

function exportEnvelope(id, company, tdl, { from, to } = {}) {
  return `<ENVELOPE>
  <HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>${id}</ID></HEADER>
  <BODY><DESC>
    <STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT><SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>${
      // TYPE="Date" is needed: without it Tally ignores the dates and uses its own period
      // (up to its current date), so a voucher dated later is not found.
      from ? `<SVFROMDATE TYPE="Date">${from}</SVFROMDATE><SVTODATE TYPE="Date">${to ?? from}</SVTODATE>` : ''
    }</STATICVARIABLES>
    <TDL><TDLMESSAGE>${tdl}</TDLMESSAGE></TDL>
  </DESC></BODY>
</ENVELOPE>`;
}

const dataPart = (xml) => xml.slice(Math.max(0, xml.indexOf('<DATA>')));

// ---------------------------------------------------------------- masters

export const stockItemsRequest = (company) =>
  exportEnvelope(
    'WATCVaiItems',
    company,
    `<COLLECTION NAME="WATCVaiItems" ISMODIFY="No"><TYPE>StockItem</TYPE><FETCH>NAME, PARENT, BASEUNITS, STANDARDPRICELIST.LIST, STANDARDCOSTLIST.LIST</FETCH></COLLECTION>`,
  );

// All ledgers (accounting vouchers may use any of them), with what kind each one is.
export const ledgersRequest = (company) =>
  exportEnvelope(
    'WATCVaiLedgers',
    company,
    `<COLLECTION NAME="WATCVaiLedgers" ISMODIFY="No"><TYPE>Ledger</TYPE><FETCH>NAME, PARENT</FETCH>
      <COMPUTE>WATCIsDebtor : $$IsBelongsTo:$$GroupSundryDebtors</COMPUTE>
      <COMPUTE>WATCIsCreditor : $$IsBelongsTo:$$GroupSundryCreditors</COMPUTE>
      <COMPUTE>WATCIsSales : $$IsBelongsTo:$$GroupSales</COMPUTE>
      <COMPUTE>WATCIsPurchase : $$IsBelongsTo:$$GroupPurchase</COMPUTE></COLLECTION>`,
  );

// The company's godowns. Tally's default one is "Main Location", but it can be renamed:
// the names are read, never assumed.
export const godownsRequest = (company) =>
  exportEnvelope('WATCVaiGodowns', company, `<COLLECTION NAME="WATCVaiGodowns" ISMODIFY="No"><TYPE>Godown</TYPE><FETCH>NAME, MASTERID</FETCH></COLLECTION>`);

// -> [{ name, masterId }] (Tally's built-in "&#4; ..." placeholders left out)
export function parseGodowns(xml) {
  const list = [];
  for (const m of dataPart(xml).matchAll(/(<GODOWN\b[^>]*>)([\s\S]*?)<\/GODOWN>/gi)) {
    const raw = attr(m[1], 'NAME') || childText(m[2], 'NAME');
    if (!raw || /&#4;|\u0004/.test(raw)) continue;
    const name = clean(raw);
    const id = Number(childText(m[2], 'MASTERID'));
    if (name && !list.some((g) => g.name === name)) list.push({ name, masterId: Number.isFinite(id) && id > 0 ? id : Infinity });
  }
  return list;
}

// The godown item vouchers use - never asked: "Main Location" when it is there; else the only
// godown; else Tally's first one (its default godown, renamed). null = none read.
export function mainGodown(list) {
  if (!Array.isArray(list) || !list.length) return null;
  const main = list.find((g) => g.name.toLowerCase() === 'main location');
  if (main) return main.name;
  return [...list].sort((a, b) => a.masterId - b.masterId)[0].name;
}

// "100.00/Pcs" -> 100 ; "100.00" -> 100
export const rateNumber = (text) => {
  const raw = String(text ?? '').split('/')[0].replace(/[^0-9.-]/g, '');
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
};

function priceList(body, tag) {
  const prices = [];
  const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'gi');
  for (const p of body.matchAll(re)) {
    const date = childText(p[1], 'DATE');
    const rate = rateNumber(childText(p[1], 'RATE'));
    if (rate != null && rate > 0) prices.push({ date: /^\d{8}$/.test(date) ? date : '00000000', rate });
  }
  return prices.sort((a, b) => a.date.localeCompare(b.date));
}

export function parseStockItems(xml) {
  const items = [];
  for (const m of dataPart(xml).matchAll(/(<STOCKITEM\b[^>]*>)([\s\S]*?)<\/STOCKITEM>/gi)) {
    const name = attr(m[1], 'NAME') || childText(m[2], 'NAME');
    if (!name) continue;
    const unit = clean(childText(m[2], 'BASEUNITS'));
    items.push({
      name,
      unit: !unit || /not applicable/i.test(unit) ? '' : unit,
      prices: priceList(m[2], 'STANDARDPRICELIST\\.LIST'), // selling
      costs: priceList(m[2], 'STANDARDCOSTLIST\\.LIST'), // purchase
    });
  }
  return items.sort((a, b) => a.name.localeCompare(b.name));
}

// Standard rate on `date` (YYYYMMDD): the latest one that started on or before it.
export function rateOn(list, date) {
  let rate = null;
  for (const p of list ?? []) if (p.date <= date) rate = p.rate;
  return rate;
}

export function parseLedgers(xml) {
  const ledgers = [];
  const parties = [];
  const salesLedgers = [];
  const purchaseLedgers = [];
  for (const m of dataPart(xml).matchAll(/(<LEDGER\b[^>]*>)([\s\S]*?)<\/LEDGER>/gi)) {
    const name = attr(m[1], 'NAME') || childText(m[2], 'NAME');
    if (!name) continue;
    const yes = (tag) => /^yes$/i.test(childText(m[2], tag));
    const group = clean(childText(m[2], 'PARENT'));
    ledgers.push({ name, group });
    if (yes('WATCISSALES')) salesLedgers.push(name);
    else if (yes('WATCISPURCHASE')) purchaseLedgers.push(name);
    else if (yes('WATCISDEBTOR') || yes('WATCISCREDITOR')) {
      parties.push({ name, group, side: yes('WATCISDEBTOR') ? 'debtor' : 'creditor' });
    }
  }
  const byName = (a, b) => a.localeCompare(b);
  return {
    ledgers: ledgers.sort((a, b) => a.name.localeCompare(b.name)),
    parties: parties.sort((a, b) => a.name.localeCompare(b.name)),
    salesLedgers: salesLedgers.sort(byName),
    purchaseLedgers: purchaseLedgers.sort(byName),
  };
}

// ---------------------------------------------------------------- create

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// 20260401 -> 1-Apr-2026
export const showDate = (d) => `${Number(String(d).slice(6, 8))}-${MONTHS[Number(String(d).slice(4, 6)) - 1]}-${String(d).slice(0, 4)}`;

const amount2 = (n) => (Math.round(Number(n) * 100) / 100).toFixed(2);
const qtyText = (qty, unit) => ` ${Number(qty)}${unit ? ` ${unit}` : ''}`;
const rateText = (rate, unit) => `${amount2(rate)}${unit ? `/${unit}` : ''}`;

export const lineAmount = (line) => Math.round(Number(line.qty) * Number(line.rate) * 100) / 100;
const round2 = (n) => Math.round(n * 100) / 100;
export const voucherTotal = (lines) => round2(lines.reduce((s, l) => s + lineAmount(l), 0));
// Accounting vouchers: the debit side (= the credit side when balanced).
export const entriesTotal = (entries, type = 'Dr') => round2(entries.filter((e) => e.type === type).reduce((s, e) => s + Number(e.amount), 0));

function check(v) {
  if (!KINDS[v.base]) throw new TallyError(`Voucher type "${v.voucherType}" cannot be created by Voucher with AI.`);
  if (!/^\d{8}$/.test(String(v.date ?? ''))) throw new TallyError('The voucher date is missing.');
  if (!v.voucherType) throw new TallyError('The voucher type is missing.');
  if (familyOf(v.base) === 'accounts') {
    if (!(v.entries?.length >= 2)) throw new TallyError('An accounting voucher needs at least two ledger lines.');
    for (const e of v.entries) {
      if (!e.ledger || !['Dr', 'Cr'].includes(e.type) || !(Number(e.amount) > 0)) throw new TallyError(`Ledger line is not complete: ${e.ledger || '?'}`);
    }
    if (entriesTotal(v.entries, 'Dr') !== entriesTotal(v.entries, 'Cr')) throw new TallyError('Debit and credit totals do not match.');
    return;
  }
  if (!v.party) throw new TallyError('The party ledger is missing.');
  if (!v.ledger) throw new TallyError(`The ${isSalesSide(v.base) ? 'sales' : 'purchase'} ledger is missing.`);
  if (!v.lines?.length) throw new TallyError('The voucher has no items.');
  for (const l of v.lines) {
    if (!l.name || !(Number(l.qty) > 0) || !(Number(l.rate) >= 0)) throw new TallyError(`Item line is not complete: ${l.name || '?'}`);
  }
}

// Tally's own export of an Optional voucher has both tags (ISOPTIONAL and, in newer
// TallyPrime releases, VCHSTATUSISOPTIONAL); both are sent.
const optionalTags = (v) => {
  const yes = v.optional && canBeOptional(v.base) ? 'Yes' : 'No';
  return `<ISOPTIONAL>${yes}</ISOPTIONAL>
        <VCHSTATUSISOPTIONAL>${yes}</VCHSTATUSISOPTIONAL>`;
};

const envelope = (company, voucher) => `<ENVELOPE>
  <HEADER><VERSION>1</VERSION><TALLYREQUEST>Import</TALLYREQUEST><TYPE>Data</TYPE><ID>Vouchers</ID></HEADER>
  <BODY>
    <DESC><STATICVARIABLES><SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY></STATICVARIABLES></DESC>
    <DATA><TALLYMESSAGE>${voucher}
    </TALLYMESSAGE></DATA>
  </BODY>
</ENVELOPE>`;

// Receipt / Payment / Contra / Journal / Memorandum: ledger lines.
// Dr = ISDEEMEDPOSITIVE Yes with a negative amount; Cr = No with a positive amount.
function accountingXml(company, v) {
  const lines = v.entries
    .map((e) => {
      const dr = e.type === 'Dr';
      return `
        <ALLLEDGERENTRIES.LIST>
          <LEDGERNAME>${escapeXml(e.ledger)}</LEDGERNAME>
          <ISDEEMEDPOSITIVE>${dr ? 'Yes' : 'No'}</ISDEEMEDPOSITIVE>
          <AMOUNT>${dr ? '-' : ''}${amount2(e.amount)}</AMOUNT>
        </ALLLEDGERENTRIES.LIST>`;
    })
    .join('');
  return envelope(
    company,
    `
      <VOUCHER VCHTYPE="${escapeXml(v.voucherType)}" ACTION="Create" OBJVIEW="Accounting Voucher View">
        <DATE>${v.date}</DATE>
        <EFFECTIVEDATE>${v.date}</EFFECTIVEDATE>
        <VOUCHERTYPENAME>${escapeXml(v.voucherType)}</VOUCHERTYPENAME>
        <PERSISTEDVIEW>Accounting Voucher View</PERSISTEDVIEW>
        ${optionalTags(v)}
        ${v.code ? `<REFERENCE>${escapeXml(v.code)}</REFERENCE>` : ''}
        ${v.narration ? `<NARRATION>${escapeXml(v.narration)}</NARRATION>` : ''}${lines}
      </VOUCHER>`,
  );
}

// v (items) = { voucherType, base, date YYYYMMDD, party, ledger (sales / purchase ledger),
//       lines[{ name, qty, unit, rate }], optional, narration, code (VAI-000001) }
// v (accounts) = { voucherType, base, date, entries[{ ledger, type: 'Dr' | 'Cr', amount }], ... }
// Orders: Tally needs the Order No on the voucher and on every item line with a due
// date, else "Bad Order Number in Voucher!". Tally itself saves orders with ISINVOICE No and
// puts the order number in REFERENCE (our code stays in ORDERNO and the narration).
// Invoices / notes: a New Ref bill named by the code.
export function createVoucherXml(company, v) {
  check(v);
  if (familyOf(v.base) === 'accounts') return accountingXml(company, v);
  const sales = KINDS[v.base].out;
  const order = isOrder(v.base);
  const total = amount2(voucherTotal(v.lines));
  // Sales: party debit (negative amount), items credit. Purchase: the other way round.
  const partyAmount = sales ? `-${total}` : total;
  const bill =
    KINDS[v.base].bill && v.code
      ? `<BILLALLOCATIONS.LIST><NAME>${escapeXml(v.code)}</NAME><BILLTYPE>New Ref</BILLTYPE><AMOUNT>${partyAmount}</AMOUNT></BILLALLOCATIONS.LIST>`
      : '';
  const lines = v.lines
    .map((l) => {
      const amt = amount2(lineAmount(l));
      const signed = sales ? amt : `-${amt}`;
      const qty = escapeXml(qtyText(l.qty, l.unit));
      return `
        <ALLINVENTORYENTRIES.LIST>
          <STOCKITEMNAME>${escapeXml(l.name)}</STOCKITEMNAME>
          <ISDEEMEDPOSITIVE>${sales ? 'No' : 'Yes'}</ISDEEMEDPOSITIVE>
          <RATE>${escapeXml(rateText(l.rate, l.unit))}</RATE>
          <AMOUNT>${signed}</AMOUNT>
          <ACTUALQTY>${qty}</ACTUALQTY>
          <BILLEDQTY>${qty}</BILLEDQTY>
          <BATCHALLOCATIONS.LIST>
            <GODOWNNAME>${escapeXml(v.godown || 'Main Location')}</GODOWNNAME>
            <BATCHNAME>Primary Batch</BATCHNAME>
            ${order ? `<ORDERNO>${escapeXml(v.code)}</ORDERNO><ORDERDUEDATE P="${showDate(v.date)}">${showDate(v.date)}</ORDERDUEDATE>` : ''}
            <AMOUNT>${signed}</AMOUNT>
            <ACTUALQTY>${qty}</ACTUALQTY>
            <BILLEDQTY>${qty}</BILLEDQTY>
          </BATCHALLOCATIONS.LIST>
          <ACCOUNTINGALLOCATIONS.LIST>
            <LEDGERNAME>${escapeXml(v.ledger)}</LEDGERNAME>
            <ISDEEMEDPOSITIVE>${sales ? 'No' : 'Yes'}</ISDEEMEDPOSITIVE>
            <AMOUNT>${signed}</AMOUNT>
          </ACCOUNTINGALLOCATIONS.LIST>
        </ALLINVENTORYENTRIES.LIST>`;
    })
    .join('');
  return envelope(
    company,
    `
      <VOUCHER VCHTYPE="${escapeXml(v.voucherType)}" ACTION="Create" OBJVIEW="Invoice Voucher View">
        <DATE>${v.date}</DATE>
        <EFFECTIVEDATE>${v.date}</EFFECTIVEDATE>
        <VOUCHERTYPENAME>${escapeXml(v.voucherType)}</VOUCHERTYPENAME>
        <PARTYNAME>${escapeXml(v.party)}</PARTYNAME>
        <PARTYLEDGERNAME>${escapeXml(v.party)}</PARTYLEDGERNAME>
        <BASICBUYERNAME>${escapeXml(v.party)}</BASICBUYERNAME>
        <PERSISTEDVIEW>Invoice Voucher View</PERSISTEDVIEW>
        <ISINVOICE>${order ? 'No' : 'Yes'}</ISINVOICE>
        ${optionalTags(v)}
        ${v.code ? `<REFERENCE>${escapeXml(v.code)}</REFERENCE>` : ''}
        ${v.narration ? `<NARRATION>${escapeXml(v.narration)}</NARRATION>` : ''}
        <LEDGERENTRIES.LIST>
          <LEDGERNAME>${escapeXml(v.party)}</LEDGERNAME>
          <ISDEEMEDPOSITIVE>${sales ? 'Yes' : 'No'}</ISDEEMEDPOSITIVE>
          <ISPARTYLEDGER>Yes</ISPARTYLEDGER>
          <AMOUNT>${partyAmount}</AMOUNT>
          ${bill}
        </LEDGERENTRIES.LIST>${lines}
      </VOUCHER>`,
  );
}

// Regular -> Optional for the voucher just created, when Tally did not keep ISOPTIONAL on
// import. Like Ctrl+L in TallyPrime: the voucher is named by its Master ID and only the
// optional tags are sent (the same way Voucher Approval turns Optional into Regular).
export function makeOptionalXml(company, { masterId, date, voucherType }) {
  const id = Math.floor(Number(masterId));
  if (!Number.isFinite(id) || id <= 0) throw new TallyError('The voucher has no Master ID in Tally.');
  if (!/^\d{8}$/.test(String(date ?? ''))) throw new TallyError('The voucher date is missing.');
  return `<ENVELOPE>
  <HEADER><VERSION>1</VERSION><TALLYREQUEST>Import</TALLYREQUEST><TYPE>Data</TYPE><ID>Vouchers</ID></HEADER>
  <BODY>
    <DESC><STATICVARIABLES><SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY></STATICVARIABLES></DESC>
    <DATA><TALLYMESSAGE>
      <VOUCHER DATE="${date}" TAGNAME="MasterID" TAGVALUE="${id}" ACTION="Alter" VCHTYPE="${escapeXml(voucherType)}">
        <ISOPTIONAL>Yes</ISOPTIONAL>
        <VCHSTATUSISOPTIONAL>Yes</VCHSTATUSISOPTIONAL>
      </VOUCHER>
    </TALLYMESSAGE></DATA>
  </BODY>
</ENVELOPE>`;
}

export function parseImportResult(xml) {
  const count = (tag) => Number(childText(xml, tag)) || 0;
  return {
    created: count('CREATED'),
    altered: count('ALTERED'),
    errors: count('ERRORS') + count('EXCEPTIONS'),
    lastMasterId: Number(childText(xml, 'LASTVCHID')) || null,
    lineError: childText(xml, 'LINEERROR') || null,
  };
}

// ---------------------------------------------------------------- read back

const voucherFetch = 'DATE, GUID, MASTERID, VOUCHERNUMBER, VOUCHERTYPENAME, PARTYLEDGERNAME, REFERENCE, ISOPTIONAL';

export const voucherByMasterIdRequest = (company, masterId, date) =>
  exportEnvelope(
    'WATCVaiById',
    company,
    `<COLLECTION NAME="WATCVaiById" ISMODIFY="No"><TYPE>Voucher</TYPE><FETCH>${voucherFetch}</FETCH><FILTER>WATCVaiById</FILTER></COLLECTION>
    <SYSTEM TYPE="Formulae" NAME="WATCVaiById">$MasterId = ${Math.floor(Number(masterId)) || 0}</SYSTEM>`,
    { from: date, to: date },
  );

// The voucher this app made on that date: REFERENCE = code, or the narration has "(code)"
// (Tally replaces REFERENCE with the order number on orders). Used after a restart in the
// middle of creating, so a voucher is never made twice, and when the read-back by Master ID
// finds nothing.
export const voucherByReferenceRequest = (company, code, date) =>
  exportEnvelope(
    'WATCVaiByRef',
    company,
    `<COLLECTION NAME="WATCVaiByRef" ISMODIFY="No"><TYPE>Voucher</TYPE><FETCH>${voucherFetch}</FETCH><FILTER>WATCVaiByRef</FILTER></COLLECTION>
    <SYSTEM TYPE="Formulae" NAME="WATCVaiByRef">$Reference = "${escapeXml(code)}" OR $Narration CONTAINS "(${escapeXml(code)})"</SYSTEM>`,
    { from: date, to: date },
  );

export function parseVoucher(xml) {
  const m = dataPart(xml).match(/(<VOUCHER\b[^>]*>)([\s\S]*?)<\/VOUCHER>/i);
  if (!m) return null;
  const body = m[2];
  return {
    guid: childText(body, 'GUID'),
    masterId: Number(childText(body, 'MASTERID')) || null,
    date: childText(body, 'DATE'),
    voucherNumber: childText(body, 'VOUCHERNUMBER'),
    voucherType: childText(body, 'VOUCHERTYPENAME') || attr(m[1], 'VCHTYPE'),
    party: childText(body, 'PARTYLEDGERNAME'),
    reference: childText(body, 'REFERENCE'),
    isOptional: /^yes$/i.test(childText(body, 'ISOPTIONAL')),
  };
}

// ---------------------------------------------------------------- client

// client: createTallyClient() (postXml). All methods throw TallyError on problems.
export function createVoucherAiSource(client) {
  async function exportXml(config, body) {
    const xml = await client.postXml(config, body);
    const error = tallyErrorIn(xml);
    if (error) throw new TallyError(`Tally: ${error}`);
    return xml;
  }
  return {
    async masters(config, company) {
      const items = parseStockItems(await exportXml(config, stockItemsRequest(company)));
      const ledgers = parseLedgers(await exportXml(config, ledgersRequest(company)));
      return { items, ...ledgers };
    },
    // Voucher with AI only (not part of masters(), which the AI Assistant uses too): the godown
    // to use. null when Tally did not give the list: "Main Location" is sent, as before.
    async mainGodown(config, company) {
      try {
        return mainGodown(parseGodowns(await exportXml(config, godownsRequest(company))));
      } catch (error) {
        if (/^Tally: /.test(error?.message ?? '')) return null;
        throw error; // Tally not reachable / busy: the job waits as usual
      }
    },
    async voucherTypes(config, company) {
      return client.listVoucherTypes(config, company);
    },
    async byMasterId(config, company, masterId, date) {
      return parseVoucher(await exportXml(config, voucherByMasterIdRequest(company, masterId, date)));
    },
    async byReference(config, company, code, date) {
      return parseVoucher(await exportXml(config, voucherByReferenceRequest(company, code, date)));
    },
    async create(config, company, voucher) {
      const result = parseImportResult(await client.postXml(config, createVoucherXml(company, voucher)));
      if (result.created !== 1 || result.errors) {
        throw new TallyError(`Tally did not create the voucher${result.lineError ? `: ${result.lineError}` : '.'}`);
      }
      return result;
    },
    // -> true when Tally altered the voucher.
    async makeOptional(config, company, voucher) {
      const result = parseImportResult(await client.postXml(config, makeOptionalXml(company, voucher)));
      if (result.altered !== 1 || result.errors) {
        throw new TallyError(`Tally did not make the voucher Optional${result.lineError ? `: ${result.lineError}` : '.'}`);
      }
      return true;
    },
  };
}
