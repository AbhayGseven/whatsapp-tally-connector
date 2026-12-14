// Tally side of Voucher Approval: fetch changed vouchers by AlterID, read one
// voucher in full, and change it from Optional to Regular.
//
// The fetch is a read-only Collection export (checked against TallyPrime: it
// returns optional vouchers with ISOPTIONAL, ALTERID, GUID and the ledger lines).
// It can be replaced by the customer's own alter-ID script: only
// changedVouchersRequest() needs to change; parseVouchers() reads Tally's
// standard <VOUCHER> XML either way.
import { attr, childText, tallyDate, tallyErrorIn, TallyError } from '../tallyApi.js';

const escapeXml = (text) =>
  String(text ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);
// Inside a TDL formula string double quotes cannot be escaped; GUIDs never contain them.
const tdlString = (text) => escapeXml(String(text ?? '').replace(/"/g, ''));

// Vouchers are period-bound in Tally; ask for the widest range so no date is missed.
// TYPE="Date" is needed: without it Tally ignores the dates and uses its own period (up to
// its current date), so a voucher dated after that date was never found by the scan.
const ALL_DATES = '<SVFROMDATE TYPE="Date">19000101</SVFROMDATE><SVTODATE TYPE="Date">20991231</SVTODATE>';
const FIELDS =
  'GUID, MASTERID, ALTERID, VOUCHERNUMBER, VOUCHERTYPENAME, DATE, PARTYLEDGERNAME, AMOUNT, ISOPTIONAL, ISCANCELLED, ISDELETED, NARRATION, ENTEREDBY';

function collection({ company, id, body, formulas = '' }) {
  return `<ENVELOPE>
  <HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>${id}</ID></HEADER>
  <BODY><DESC>
    <STATICVARIABLES>
      <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
      <SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>${ALL_DATES}
    </STATICVARIABLES>
    <TDL><TDLMESSAGE>
      <COLLECTION NAME="${id}" ISMODIFY="No"><TYPE>Voucher</TYPE>${body}</COLLECTION>${formulas}
    </TDLMESSAGE></TDL>
  </DESC></BODY>
</ENVELOPE>`;
}

// Every voucher created or altered after `afterAlterId` (optional or not, so a
// pending voucher that was made regular or cancelled in Tally is noticed too).
// optionalOnly: the first scan (of a company / a voucher type) reads only Optional vouchers.
// voucherType: only vouchers of this type (the scan asks once per type of the rules).
export function changedVouchersRequest(company, afterAlterId, { optionalOnly = false, voucherType = null } = {}) {
  const after = Math.max(0, Math.floor(Number(afterAlterId) || 0));
  const type = voucherType ? ` AND $VoucherTypeName = "${tdlString(voucherType)}"` : '';
  return collection({
    company,
    id: 'WATCVaChanged',
    body: `<FETCH>${FIELDS}</FETCH><FILTER>WATCVaFilter</FILTER>`,
    formulas: `<SYSTEM TYPE="Formulae" NAME="WATCVaFilter">$AlterID &gt; ${after}${optionalOnly ? ' AND $IsOptional' : ''}${type}</SYSTEM>`,
  });
}

// The highest AlterID of any voucher (start point after the first scan).
export function maxAlterIdRequest(company) {
  return collection({ company, id: 'WATCVaAlterIds', body: '<FETCH>ALTERID</FETCH>' });
}

// Several vouchers by GUID, light fields only (to notice deleted vouchers).
export function vouchersByGuidRequest(company, guids) {
  const condition = guids.map((g) => `$GUID = "${tdlString(g)}"`).join(' OR ');
  return collection({
    company,
    id: 'WATCVaByGuid',
    body: '<FETCH>GUID, ALTERID, ISOPTIONAL, ISCANCELLED</FETCH><FILTER>WATCVaGuids</FILTER>',
    formulas: `<SYSTEM TYPE="Formulae" NAME="WATCVaGuids">${condition}</SYSTEM>`,
  });
}

// One voucher with every native field and its entry lists, exactly as Tally
// stores it: used to send it back unchanged except ISOPTIONAL.
// NATIVEMETHOD * alone returns the entry lists EMPTY (checked on TallyPrime), so
// the ledger / inventory entries are fetched explicitly as well.
export function fullVoucherRequest(company, guid) {
  return collection({
    company,
    id: 'WATCVaFull',
    body:
      '<NATIVEMETHOD>*</NATIVEMETHOD>' +
      '<FETCH>ALLLEDGERENTRIES, ALLINVENTORYENTRIES, LEDGERENTRIES, INVENTORYENTRIES</FETCH>' +
      '<FILTER>WATCVaOne</FILTER>',
    formulas: `<SYSTEM TYPE="Formulae" NAME="WATCVaOne">$GUID = "${tdlString(guid)}"</SYSTEM>`,
  });
}

// ---- parsing -----------------------------------------------------------------

// "-10000.00", "1,180.00", "₹ 1,180.00 Dr" -> number
export function parseAmount(text) {
  const match = String(text ?? '').replace(/,/g, '').match(/-?\d+(\.\d+)?/);
  return match ? Number(match[0]) : 0;
}

const yes = (text) => /^\s*yes\s*$/i.test(text ?? '');

// A voucher's own fields without nested <X.LIST> blocks (they repeat AMOUNT etc.).
function topLevel(body) {
  let text = body;
  let previous;
  do {
    previous = text;
    text = text.replace(/<([A-Z0-9_.]+\.LIST)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  } while (text !== previous);
  return text;
}

function lists(body, names) {
  const pattern = new RegExp(`<((?:${names.join('|')})\\.LIST)\\b[^>]*>([\\s\\S]*?)<\\/\\1>`, 'gi');
  return [...body.matchAll(pattern)].map((m) => m[2]);
}

function parseVoucher(openTag, body) {
  const top = topLevel(body);
  // The full read asks for both ALL*ENTRIES and *ENTRIES, and Tally can return the same
  // lines in both: use the ALL* list when it has lines, else the plain one (never both,
  // or every line - and the amount - would be counted twice).
  const pick = (all, plain) => {
    const a = lists(body, [all]);
    return a.length ? a : lists(body, [plain]);
  };
  const ledgerLines = pick('ALLLEDGERENTRIES', 'LEDGERENTRIES')
    .map((entry) => {
      const own = topLevel(entry);
      return { ledger: childText(own, 'LEDGERNAME'), amount: parseAmount(childText(own, 'AMOUNT')) };
    })
    .filter((l) => l.ledger);
  const itemLines = pick('ALLINVENTORYENTRIES', 'INVENTORYENTRIES')
    .map((entry) => {
      const own = topLevel(entry);
      return {
        item: childText(own, 'STOCKITEMNAME'),
        quantity: childText(own, 'BILLEDQTY') || childText(own, 'ACTUALQTY'),
        rate: childText(own, 'RATE'),
        amount: parseAmount(childText(own, 'AMOUNT')),
      };
    })
    .filter((l) => l.item);
  const topAmount = Math.abs(parseAmount(childText(top, 'AMOUNT')));
  // Tally's XML: debit = negative. Total of debits = voucher value when AMOUNT is missing.
  const debits = ledgerLines.filter((l) => l.amount < 0).reduce((sum, l) => sum - l.amount, 0);
  return {
    guid: childText(top, 'GUID') || attr(openTag, 'REMOTEID') || null,
    alterId: Number(childText(top, 'ALTERID')) || 0,
    // Tally's own record number: used only to ask Tally for its invoice print.
    masterId: Number(childText(top, 'MASTERID')) || null,
    voucherType: childText(top, 'VOUCHERTYPENAME') || attr(openTag, 'VCHTYPE'),
    voucherNo: childText(top, 'VOUCHERNUMBER'),
    date: tallyDate(childText(top, 'DATE')),
    dateRaw: childText(top, 'DATE') || null, // YYYYMMDD, as Tally needs it to identify the voucher
    party: childText(top, 'PARTYLEDGERNAME'),
    amount: topAmount || Math.round(debits * 100) / 100,
    isOptional: yes(childText(top, 'ISOPTIONAL')),
    isCancelled: yes(childText(top, 'ISCANCELLED')),
    isDeleted: yes(childText(top, 'ISDELETED')),
    narration: childText(top, 'NARRATION'),
    enteredBy: childText(top, 'ENTEREDBY'),
    ledgerLines,
    itemLines,
  };
}

// Only <VOUCHER> elements inside <DATA>: Tally's header also has a <VOUCHER>0</VOUCHER> count.
export function parseVouchers(xml) {
  const data = xml.slice(Math.max(0, xml.indexOf('<DATA>')));
  const vouchers = [];
  for (const match of data.matchAll(/(<VOUCHER\b[^>]*>)([\s\S]*?)<\/VOUCHER>/gi)) {
    const voucher = parseVoucher(match[1], match[2]);
    if (voucher.guid) vouchers.push({ ...voucher, raw: match[0] });
  }
  return vouchers;
}

// ---- Optional -> Regular (TallyPrime's standard approval) ---------------------

// The same as Ctrl+L -> Ctrl+A on the voucher inside TallyPrime: the voucher is
// named by its Master ID (unique in the company; voucher numbers are not) and
// ONLY ISOPTIONAL is sent (and, when given, NARRATION: the old narration with the
// approval lines added below it), so nothing else on the voucher changes.
// Checked on TallyPrime: CREATED 0 / ALTERED 1, the same voucher became Regular,
// amount and ledger lines unchanged, no new voucher.
export function approveXml(company, { masterId, date, voucherType, narration = null }) {
  const id = Math.floor(Number(masterId));
  if (!Number.isFinite(id) || id <= 0) throw new TallyError('The voucher has no Master ID in Tally.');
  if (!/^\d{8}$/.test(String(date ?? ''))) throw new TallyError('The voucher date could not be read from Tally.');
  // Line breaks in Tally's narration are CR LF.
  const narrationTag =
    narration === null || narration === undefined
      ? ''
      : `\n        <NARRATION>${escapeXml(narration).replace(/\r?\n/g, '&#13;&#10;')}</NARRATION>`;
  return `<ENVELOPE>
  <HEADER><VERSION>1</VERSION><TALLYREQUEST>Import</TALLYREQUEST><TYPE>Data</TYPE><ID>Vouchers</ID></HEADER>
  <BODY>
    <DESC><STATICVARIABLES><SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY></STATICVARIABLES></DESC>
    <DATA><TALLYMESSAGE>
      <VOUCHER DATE="${date}" TAGNAME="MasterID" TAGVALUE="${id}" ACTION="Alter" VCHTYPE="${escapeXml(voucherType)}">
        <ISOPTIONAL>No</ISOPTIONAL>${narrationTag}
      </VOUCHER>
    </TALLYMESSAGE></DATA>
  </BODY>
</ENVELOPE>`;
}

// Rejected: ONLY the NARRATION of the voucher (by Master ID) is changed; ISOPTIONAL is
// not sent, so the voucher stays Optional and nothing else changes.
export function narrationXml(company, { masterId, date, voucherType, narration }) {
  const id = Math.floor(Number(masterId));
  if (!Number.isFinite(id) || id <= 0) throw new TallyError('The voucher has no Master ID in Tally.');
  if (!/^\d{8}$/.test(String(date ?? ''))) throw new TallyError('The voucher date could not be read from Tally.');
  return `<ENVELOPE>
  <HEADER><VERSION>1</VERSION><TALLYREQUEST>Import</TALLYREQUEST><TYPE>Data</TYPE><ID>Vouchers</ID></HEADER>
  <BODY>
    <DESC><STATICVARIABLES><SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY></STATICVARIABLES></DESC>
    <DATA><TALLYMESSAGE>
      <VOUCHER DATE="${date}" TAGNAME="MasterID" TAGVALUE="${id}" ACTION="Alter" VCHTYPE="${escapeXml(voucherType)}">
        <NARRATION>${escapeXml(narration).replace(/\r?\n/g, '&#13;&#10;')}</NARRATION>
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
    lineError: childText(xml, 'LINEERROR') || null,
  };
}

// ---- client -----------------------------------------------------------------

// client: createTallyClient() (needs postXml). All methods throw TallyError when
// Tally is closed or answers with an error.
export function createVoucherSource(client) {
  async function exportXml(config, body) {
    const xml = await client.postXml(config, body);
    const error = tallyErrorIn(xml);
    if (error) throw new TallyError(`Tally: ${error}`);
    return xml;
  }
  return {
    async changedSince(config, company, afterAlterId, options) {
      return parseVouchers(await exportXml(config, changedVouchersRequest(company, afterAlterId, options))).map(({ raw, ...v }) => v);
    },
    async maxAlterId(config, company) {
      const xml = await exportXml(config, maxAlterIdRequest(company));
      let max = 0;
      for (const m of xml.slice(Math.max(0, xml.indexOf('<DATA>'))).matchAll(/<ALTERID(?:\s[^>]*)?>\s*(\d+)\s*<\/ALTERID>/gi)) {
        max = Math.max(max, Number(m[1]));
      }
      return max;
    },
    // GUIDs that still exist in Tally (with their state), in batches of 40.
    async existing(config, company, guids) {
      const found = new Map();
      for (let i = 0; i < guids.length; i += 40) {
        const xml = await exportXml(config, vouchersByGuidRequest(company, guids.slice(i, i + 40)));
        for (const v of parseVouchers(xml)) found.set(v.guid, v);
      }
      return found;
    },
    // Full voucher (with `raw` XML), or null if it no longer exists.
    async full(config, company, guid) {
      return parseVouchers(await exportXml(config, fullVoucherRequest(company, guid))).find((v) => v.guid === guid) ?? null;
    },
    // Optional -> Regular for one voucher (see approveXml). A problem found
    // before anything is sent is marked notSent (safe to report, nothing changed).
    async approve(config, company, voucher, { narration = null } = {}) {
      let xml;
      try {
        xml = approveXml(company, { masterId: voucher.masterId, date: voucher.dateRaw, voucherType: voucher.voucherType, narration });
      } catch (error) {
        error.notSent = true;
        throw error;
      }
      return parseImportResult(await client.postXml(config, xml));
    },
    // Rejected: only the narration (see narrationXml); the voucher stays Optional.
    async narrate(config, company, voucher, narration) {
      let xml;
      try {
        xml = narrationXml(company, { masterId: voucher.masterId, date: voucher.dateRaw, voucherType: voucher.voucherType, narration });
      } catch (error) {
        error.notSent = true;
        throw error;
      }
      return parseImportResult(await client.postXml(config, xml));
    },
  };
}
