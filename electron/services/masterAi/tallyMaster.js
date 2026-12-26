// Master with AI - Tally XML: read the masters (to check names, aliases, GSTIN, groups,
// units ...) and the company's features (GST, bill-wise, inventory), create ONE master at a
// time, edit ONE (ACTION="Alter", only for senders allowed to edit); never delete one.
//
// Only collections of the open company are requested (never the "Voucher" report).
import { TallyError, childText, attr, decodeXml, tallyErrorIn } from '../tallyApi.js';
import { isConnectionProblem } from '../queue/index.js';

// The masters of Tally's "Create" menu that can be made from WhatsApp.
//   space: masters of one space share their names in Tally (a ledger cannot have the name
//   of a group; a stock item not the name of a stock group).
export const TYPES = Object.freeze({
  party: { label: 'Party ledger', word: 'Ledger', space: 'accounts' },
  ledger: { label: 'Other ledger', word: 'Ledger', space: 'accounts' },
  group: { label: 'Group', word: 'Group', space: 'accounts' },
  item: { label: 'Stock item', word: 'Stock item', space: 'stock' },
  stockGroup: { label: 'Stock group', word: 'Stock group', space: 'stock' },
  stockCategory: { label: 'Stock category', word: 'Stock category', space: 'stockCategory' },
  unit: { label: 'Unit', word: 'Unit', space: 'unit' },
  godown: { label: 'Godown', word: 'Godown', space: 'godown' },
  costCategory: { label: 'Cost category', word: 'Cost category', space: 'costCategory' },
  costCentre: { label: 'Cost centre', word: 'Cost centre', space: 'costCentre' },
});
export const TYPE_KEYS = Object.freeze(Object.keys(TYPES));
export const sameSpace = (a, b) => Boolean(TYPES[a] && TYPES[b] && TYPES[a].space === TYPES[b].space);

// GST tax ledgers (under Duties & Taxes): Tally's "GST Sub Type" (duty head).
export const DUTY_HEADS = Object.freeze(['Central Tax', 'State Tax', 'Integrated Tax', 'Cess']);
export function dutyHeadOf(text) {
  const t = String(text ?? '').toLowerCase();
  if (/\bcgst\b|central tax/.test(t)) return 'Central Tax';
  if (/\b(sgst|utgst)\b|state tax/.test(t)) return 'State Tax';
  if (/\bigst\b|integrated tax/.test(t)) return 'Integrated Tax';
  if (/\bcess\b/.test(t)) return 'Cess';
  return null;
}

export const escapeXml = (text) =>
  String(text ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);

// Tally writes "&#4; Primary" / "&#4; Not Applicable" for built-in values.
const clean = (text) => decodeXml(text).replace(/\u0004/g, '').trim();

// ---------------------------------------------------------------- GST rules

// GST state codes (first two digits of a GSTIN) -> Tally's state names.
export const GST_STATES = Object.freeze({
  '01': 'Jammu & Kashmir',
  '02': 'Himachal Pradesh',
  '03': 'Punjab',
  '04': 'Chandigarh',
  '05': 'Uttarakhand',
  '06': 'Haryana',
  '07': 'Delhi',
  '08': 'Rajasthan',
  '09': 'Uttar Pradesh',
  10: 'Bihar',
  11: 'Sikkim',
  12: 'Arunachal Pradesh',
  13: 'Nagaland',
  14: 'Manipur',
  15: 'Mizoram',
  16: 'Tripura',
  17: 'Meghalaya',
  18: 'Assam',
  19: 'West Bengal',
  20: 'Jharkhand',
  21: 'Odisha',
  22: 'Chhattisgarh',
  23: 'Madhya Pradesh',
  24: 'Gujarat',
  25: 'Dadra & Nagar Haveli and Daman & Diu',
  26: 'Dadra & Nagar Haveli and Daman & Diu',
  27: 'Maharashtra',
  28: 'Andhra Pradesh',
  29: 'Karnataka',
  30: 'Goa',
  31: 'Lakshadweep',
  32: 'Kerala',
  33: 'Tamil Nadu',
  34: 'Puducherry',
  35: 'Andaman & Nicobar Islands',
  36: 'Telangana',
  37: 'Andhra Pradesh',
  38: 'Ladakh',
  97: 'Other Territory',
});
export const STATE_NAMES = Object.freeze([...new Set(Object.values(GST_STATES))].sort());

const stateKey = (s) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/\band\b/g, '&')
    .replace(/[^a-z&]+/g, '');
const STATE_ALIASES = { up: 'Uttar Pradesh', mp: 'Madhya Pradesh', ap: 'Andhra Pradesh', hp: 'Himachal Pradesh', jk: 'Jammu & Kashmir', wb: 'West Bengal', tn: 'Tamil Nadu', newdelhi: 'Delhi', delhincr: 'Delhi', orissa: 'Odisha', pondicherry: 'Puducherry', uttaranchal: 'Uttarakhand' };
// Tally's state name for what was written ("delhi", "UP", "Tamilnadu"), or null.
export function stateName(text) {
  const k = stateKey(text);
  if (!k) return null;
  return STATE_NAMES.find((s) => stateKey(s) === k) ?? STATE_ALIASES[k] ?? null;
}

const GSTIN_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
// Format + check digit of a GSTIN (15 characters: state, PAN, entity, Z, check digit).
export function isValidGstin(value) {
  const g = String(value ?? '').toUpperCase();
  if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z][A-Z0-9][0-9A-Z]$/.test(g)) return false;
  if (!GST_STATES[g.slice(0, 2)]) return false;
  let sum = 0;
  for (let i = 0; i < 14; i += 1) {
    const product = GSTIN_CHARS.indexOf(g[i]) * (i % 2 ? 2 : 1);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return GSTIN_CHARS[(36 - (sum % 36)) % 36] === g[14];
}
export const gstinState = (gstin) => GST_STATES[String(gstin ?? '').slice(0, 2)] ?? null;
export const gstinPan = (gstin) => String(gstin ?? '').toUpperCase().slice(2, 12);
export const isValidPan = (pan) => /^[A-Z]{5}\d{4}[A-Z]$/.test(String(pan ?? '').toUpperCase());
export const GST_RATES = Object.freeze([0, 0.1, 0.25, 1, 1.5, 3, 5, 6, 7.5, 12, 18, 28, 40]);
// TallyPrime's GST registration types (older releases: "Unregistered" and "Consumer").
export const REGISTRATION_TYPES = Object.freeze(['Regular', 'Composition', 'Unregistered/Consumer']);

// ---------------------------------------------------------------- names

// How Tally compares names: case and extra spaces do not count. "M/s" in front and a
// dot at the end are not part of the name either.
export function nameKey(name) {
  return String(name ?? '')
    .toLowerCase()
    .replace(/^\s*m\s*\/\s*s\.?\s+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.+$/, '')
    .trim();
}
// Name with clean spaces, as it will be saved in Tally.
export const tidyName = (name) => String(name ?? '').replace(/\s+/g, ' ').trim();

const looseKey = (name) => nameKey(name).replace(/[^a-z0-9ऀ-ॿ]+/g, '');

function editDistance(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 3;
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const temp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = temp;
    }
  }
  return prev[b.length];
}

// Names that look almost the same ("Gupta Hardwares" / "Gupta Hardware", "Gupta Hardwre",
// "Gupta-Hardware"): same letters without spaces / punctuation, or 1-2 letters different.
export function looksAlike(a, b) {
  const x = looseKey(a);
  const y = looseKey(b);
  if (!x || !y) return false;
  if (x === y) return true;
  if (Math.min(x.length, y.length) < 5) return false;
  return editDistance(x, y) <= 2;
}

// ---------------------------------------------------------------- read masters

function exportEnvelope(id, company, tdl) {
  return `<ENVELOPE>
  <HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>${id}</ID></HEADER>
  <BODY><DESC>
    <STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT><SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY></STATICVARIABLES>
    <TDL><TDLMESSAGE>${tdl}</TDLMESSAGE></TDL>
  </DESC></BODY>
</ENVELOPE>`;
}

const dataPart = (xml) => xml.slice(Math.max(0, xml.indexOf('<DATA>')));

export const ledgersRequest = (company) =>
  exportEnvelope(
    'WATCMaiLedgers',
    company,
    `<COLLECTION NAME="WATCMaiLedgers" ISMODIFY="No"><TYPE>Ledger</TYPE><FETCH>NAME, PARENT, LANGUAGENAME.LIST, PARTYGSTIN, LEDGSTREGDETAILS.LIST</FETCH></COLLECTION>`,
  );

export const groupsRequest = (company) =>
  exportEnvelope(
    'WATCMaiGroups',
    company,
    `<COLLECTION NAME="WATCMaiGroups" ISMODIFY="No"><TYPE>Group</TYPE><FETCH>NAME, PARENT, LANGUAGENAME.LIST</FETCH>
      <COMPUTE>WATCIsDebtor : $$IsBelongsTo:$$GroupSundryDebtors</COMPUTE>
      <COMPUTE>WATCIsCreditor : $$IsBelongsTo:$$GroupSundryCreditors</COMPUTE></COLLECTION>`,
  );

export const stockItemsRequest = (company) =>
  exportEnvelope(
    'WATCMaiItems',
    company,
    `<COLLECTION NAME="WATCMaiItems" ISMODIFY="No"><TYPE>StockItem</TYPE><FETCH>NAME, PARENT, BASEUNITS, LANGUAGENAME.LIST</FETCH></COLLECTION>`,
  );

export const stockGroupsRequest = (company) =>
  exportEnvelope(
    'WATCMaiStockGroups',
    company,
    `<COLLECTION NAME="WATCMaiStockGroups" ISMODIFY="No"><TYPE>StockGroup</TYPE><FETCH>NAME, PARENT, LANGUAGENAME.LIST</FETCH></COLLECTION>`,
  );

export const unitsRequest = (company) =>
  exportEnvelope('WATCMaiUnits', company, `<COLLECTION NAME="WATCMaiUnits" ISMODIFY="No"><TYPE>Unit</TYPE><FETCH>NAME</FETCH></COLLECTION>`);

// Name + parent masters: stock categories, godowns, cost categories, cost centres.
const simpleRequest = (id, type, fetch = 'NAME, PARENT, LANGUAGENAME.LIST') => (company) =>
  exportEnvelope(id, company, `<COLLECTION NAME="${id}" ISMODIFY="No"><TYPE>${type}</TYPE><FETCH>${fetch}</FETCH></COLLECTION>`);
export const stockCategoriesRequest = simpleRequest('WATCMaiStockCategories', 'StockCategory');
export const godownsRequest = simpleRequest('WATCMaiGodowns', 'Godown');
export const costCategoriesRequest = simpleRequest('WATCMaiCostCategories', 'CostCategory', 'NAME, LANGUAGENAME.LIST');
export const costCentresRequest = simpleRequest('WATCMaiCostCentres', 'CostCentre', 'NAME, PARENT, CATEGORY, LANGUAGENAME.LIST');

export const companyRequest = (company) =>
  exportEnvelope(
    'WATCMaiCompany',
    company,
    `<COLLECTION NAME="WATCMaiCompany" ISMODIFY="No"><TYPE>Company</TYPE><FETCH>NAME, BOOKSFROM, STARTINGFROM, STATENAME, ISGSTON, ISBILLWISEON, ISINVENTORYON, ISCOSTCENTRESON</FETCH></COLLECTION>`,
  );

// The company's features + ALTMSTID: Tally raises ALTMSTID whenever any master is created,
// altered or deleted, so one small read tells whether the remembered lists are still right.
export const companyStateRequest = (company) =>
  exportEnvelope(
    'WATCMaiCompany',
    company,
    `<COLLECTION NAME="WATCMaiCompany" ISMODIFY="No"><TYPE>Company</TYPE><FETCH>NAME, BOOKSFROM, STARTINGFROM, STATENAME, ISGSTON, ISBILLWISEON, ISINVENTORYON, ISCOSTCENTRESON, ALTMSTID</FETCH></COLLECTION>`,
  );

// -> the company's ALTMSTID (a number), or null when this Tally does not report it.
export function parseAltMstId(xml, company) {
  const want = String(company ?? '').trim().toLowerCase();
  let pick = null;
  for (const m of blocks(xml, 'COMPANY')) {
    const name = (attr(m[1], 'NAME') || childText(m[2], 'NAME')).trim().toLowerCase();
    if (name === want) pick = m[2];
    else pick ??= m[2];
  }
  const n = Number(String(pick ? childText(pick, 'ALTMSTID') : '').trim());
  return pick && Number.isFinite(n) && n > 0 ? n : null;
}

// Which of Tally's lists each master type needs (its own list, the lists its name may not
// clash with, and the lists its checks use). Only these are read for that work.
export const LISTS_FOR = Object.freeze({
  party: ['ledgers', 'groups'],
  ledger: ['ledgers', 'groups'],
  group: ['ledgers', 'groups'],
  item: ['items', 'stockGroups', 'units', 'stockCategories'],
  stockGroup: ['items', 'stockGroups'],
  stockCategory: ['stockCategories'],
  unit: ['units'],
  godown: ['godowns'],
  costCategory: ['costCategories'],
  costCentre: ['costCentres', 'costCategories'],
});
// The one list a created / edited master of this type is in.
export const OWN_LIST = Object.freeze({
  party: 'ledgers',
  ledger: 'ledgers',
  group: 'groups',
  item: 'items',
  stockGroup: 'stockGroups',
  stockCategory: 'stockCategories',
  unit: 'units',
  godown: 'godowns',
  costCategory: 'costCategories',
  costCentre: 'costCentres',
});
export const ALL_LISTS = Object.freeze(['ledgers', 'groups', 'items', 'stockGroups', 'units', 'stockCategories', 'godowns', 'costCategories', 'costCentres']);
// The lists needed for these master types (unknown types -> every list).
export function listsFor(types) {
  const out = new Set();
  for (const t of types ?? []) for (const l of LISTS_FOR[t] ?? ALL_LISTS) out.add(l);
  return out.size ? [...out] : [...ALL_LISTS];
}

// The name and the aliases of one master (LANGUAGENAME.LIST / NAME.LIST).
function namesOf(open, body) {
  const main = attr(open, 'NAME') || childText(body, 'NAME');
  const aliases = [];
  for (const list of body.matchAll(/<NAME\.LIST\b[^>]*>([\s\S]*?)<\/NAME\.LIST>/gi)) {
    for (const n of list[1].matchAll(/<NAME>([\s\S]*?)<\/NAME>/gi)) {
      const value = decodeXml(n[1]).trim();
      if (value && nameKey(value) !== nameKey(main) && !aliases.includes(value)) aliases.push(value);
    }
  }
  return { name: decodeXml(main).trim(), aliases };
}

function blocks(xml, tag) {
  return [...dataPart(xml).matchAll(new RegExp(`(<${tag}\\b[^>]*>)([\\s\\S]*?)<\\/${tag}>`, 'gi'))];
}

export function parseLedgers(xml) {
  const out = [];
  for (const m of blocks(xml, 'LEDGER')) {
    const { name, aliases } = namesOf(m[1], m[2]);
    if (!name) continue;
    const gstin = (childText(m[2], 'GSTIN') || childText(m[2], 'PARTYGSTIN') || '').trim().toUpperCase();
    out.push({ name, aliases, group: clean(childText(m[2], 'PARENT')), gstin });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function parseGroups(xml) {
  const out = [];
  for (const m of blocks(xml, 'GROUP')) {
    const { name, aliases } = namesOf(m[1], m[2]);
    if (!name) continue;
    const yes = (tag) => /^yes$/i.test(childText(m[2], tag));
    const debtor = yes('WATCISDEBTOR') || /^sundry debtors$/i.test(name);
    const creditor = yes('WATCISCREDITOR') || /^sundry creditors$/i.test(name);
    out.push({ name, aliases, parent: clean(childText(m[2], 'PARENT')), party: debtor ? 'debtor' : creditor ? 'creditor' : null });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function parseStockItems(xml) {
  const out = [];
  for (const m of blocks(xml, 'STOCKITEM')) {
    const { name, aliases } = namesOf(m[1], m[2]);
    if (!name) continue;
    const unit = clean(childText(m[2], 'BASEUNITS'));
    out.push({ name, aliases, group: clean(childText(m[2], 'PARENT')), unit: /not applicable/i.test(unit) ? '' : unit });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function parseStockGroups(xml) {
  const out = [];
  for (const m of blocks(xml, 'STOCKGROUP')) {
    const { name, aliases } = namesOf(m[1], m[2]);
    if (name) out.push({ name, aliases });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function parseUnits(xml) {
  const out = [];
  for (const m of blocks(xml, 'UNIT')) {
    const name = decodeXml(attr(m[1], 'NAME') || childText(m[2], 'NAME')).trim();
    if (name) out.push(name);
  }
  return out.sort((a, b) => a.localeCompare(b));
}

// Stock categories, godowns, cost categories, cost centres -> [{ name, aliases, parent, category? }]
export function parseSimple(xml, tag) {
  const out = [];
  for (const m of blocks(xml, tag)) {
    const { name, aliases } = namesOf(m[1], m[2]);
    if (!name) continue;
    const row = { name, aliases, parent: clean(childText(m[2], 'PARENT')).replace(/^primary$/i, '') };
    if (tag === 'COSTCENTRE') row.category = clean(childText(m[2], 'CATEGORY'));
    out.push(row);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// The company's features (F11) -> { booksFrom, state, gst, billWise, inventory, costCentres }.
// A feature Tally does not report counts as on (older releases).
export function parseCompany(xml, company) {
  const want = String(company ?? '').trim().toLowerCase();
  let pick = null;
  for (const m of blocks(xml, 'COMPANY')) {
    const name = (attr(m[1], 'NAME') || childText(m[2], 'NAME')).trim().toLowerCase();
    if (name === want) pick = m[2];
    else pick ??= m[2];
  }
  const flag = (tag) => (pick && childText(pick, tag) ? /^yes$/i.test(childText(pick, tag).trim()) : true);
  return {
    booksFrom: parseBooksFrom(xml, company),
    state: pick ? clean(childText(pick, 'STATENAME')) : '',
    gst: flag('ISGSTON'),
    billWise: flag('ISBILLWISEON'),
    inventory: flag('ISINVENTORYON'),
    costCentres: flag('ISCOSTCENTRESON'),
  };
}

// How this Tally keeps a ledger's GST details: 'dated' (TallyPrime 3 and later:
// LEDGSTREGDETAILS.LIST from a date) or 'legacy' (on the ledger itself).
export function gstFormatOf(ledgersXml) {
  const xml = dataPart(String(ledgersXml ?? ''));
  if (/<LEDGSTREGDETAILS\.LIST\b[^>]*>\s*<APPLICABLEFROM/i.test(xml)) return 'dated';
  if (/<(PARTYGSTIN|GSTREGISTRATIONTYPE)\b[^>]*>[^<\s]/i.test(xml.replace(/<LEDGSTREGDETAILS\.LIST[\s\S]*?<\/LEDGSTREGDETAILS\.LIST>/gi, ''))) return 'legacy';
  return 'dated';
}

// -> YYYYMMDD of the books beginning, or null.
export function parseBooksFrom(xml, company) {
  const want = String(company ?? '').trim().toLowerCase();
  let first = null;
  for (const m of blocks(xml, 'COMPANY')) {
    const name = (attr(m[1], 'NAME') || childText(m[2], 'NAME')).trim().toLowerCase();
    const date = [childText(m[2], 'BOOKSFROM'), childText(m[2], 'STARTINGFROM')].find((d) => /^\d{8}$/.test(String(d).trim()));
    if (!date) continue;
    if (name === want) return date.trim();
    first ??= date.trim();
  }
  return first;
}

// ---------------------------------------------------------------- duplicates

// Is a master with this name already in Tally? -> { kind, name, group?, by: 'name' | 'alias' } or null.
// Ledgers share their names with groups (accounting masters); stock items with stock groups.
export function findExisting(masters, type, name) {
  const k = nameKey(name);
  if (!k) return null;
  const hit = (list, kind) => {
    for (const m of list ?? []) {
      if (nameKey(m.name) === k) return { kind, name: m.name, group: m.group ?? m.parent ?? '', by: 'name' };
      const alias = (m.aliases ?? []).find((a) => nameKey(a) === k);
      if (alias) return { kind, name: m.name, group: m.group ?? m.parent ?? '', by: 'alias', alias };
    }
    return null;
  };
  for (const [list, kind] of spaceLists(masters, type)) {
    const found = hit(list, kind);
    if (found) return found;
  }
  return null;
}

// The lists of masters whose names a new master of this type may not take.
function spaceLists(masters, type) {
  const units = (masters.units ?? []).map((u) => (typeof u === 'string' ? { name: u, aliases: [] } : u));
  switch (TYPES[type]?.space) {
    case 'stock':
      return [[masters.items, 'Stock item'], [masters.stockGroups, 'Stock group']];
    case 'stockCategory':
      return [[masters.stockCategories, 'Stock category']];
    case 'unit':
      return [[units, 'Unit']];
    case 'godown':
      return [[masters.godowns, 'Godown']];
    case 'costCategory':
      return [[masters.costCategories, 'Cost category']];
    case 'costCentre':
      return [[masters.costCentres, 'Cost centre']];
    default:
      return [[masters.ledgers, 'Ledger'], [masters.groups, 'Group']];
  }
}

// A ledger that already has this GSTIN, or null.
export function findGstin(masters, gstin) {
  const g = String(gstin ?? '').toUpperCase();
  if (!g) return null;
  return (masters.ledgers ?? []).find((l) => l.gstin === g) ?? null;
}

// Up to 3 existing names that look almost the same (not the same).
export function findSimilar(masters, type, name) {
  const list = spaceLists(masters, type).flatMap(([l]) => l ?? []);
  const out = [];
  for (const m of list) {
    if ([m.name, ...(m.aliases ?? [])].some((n) => looksAlike(n, name)) && !out.includes(m.name)) out.push(m.name);
    if (out.length >= 3) break;
  }
  return out;
}

// ---------------------------------------------------------------- create

const envelope = (company, master) => `<ENVELOPE>
  <HEADER><VERSION>1</VERSION><TALLYREQUEST>Import</TALLYREQUEST><TYPE>Data</TYPE><ID>All Masters</ID></HEADER>
  <BODY>
    <DESC><STATICVARIABLES><SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY></STATICVARIABLES></DESC>
    <DATA><TALLYMESSAGE>${master}
    </TALLYMESSAGE></DATA>
  </BODY>
</ENVELOPE>`;

const nameList = (name) => `<LANGUAGENAME.LIST><NAME.LIST TYPE="String"><NAME>${escapeXml(name)}</NAME></NAME.LIST></LANGUAGENAME.LIST>`;
const tag = (t, v) => (v === null || v === undefined || v === '' ? '' : `<${t}>${escapeXml(v)}</${t}>`);
const amount2 = (n) => (Math.round(Number(n) * 100) / 100).toFixed(2);

function check(m) {
  if (!TYPES[m.type]) throw new TallyError('Unknown master type.');
  if (!m.name) throw new TallyError('The master has no name.');
  if (/"/.test(m.name)) throw new TallyError('A master name cannot contain double quotes.');
  if (['party', 'ledger', 'group'].includes(m.type) && !m.group) throw new TallyError(`The ${TYPES[m.type].word.toLowerCase()} has no group.`);
  if (m.type === 'item' && !m.unit) throw new TallyError('The stock item has no unit.');
}

// opts = { booksFrom (YYYYMMDD), gst, billWise (company features), format: 'dated' | 'legacy' }
const optionsOf = (o) => (o && typeof o === 'object' ? o : { booksFrom: o ?? null });
const registrationOf = (type, format) => (/^(unregistered|consumer)/i.test(type ?? '') ? (format === 'legacy' ? 'Unregistered' : 'Unregistered/Consumer') : type);

// m (ledger) = { type: 'party' | 'ledger', name, group, gstin, registrationType, state,
//   address[], pincode, mobile, email, pan, creditDays, billWise, dutyHead, taxRate, supplyType }
// Party GST and address the way this Tally keeps them: TallyPrime 3 and later in dated lists
// (LEDGSTREGDETAILS / LEDMAILINGDETAILS from the books beginning), older ones on the ledger.
function ledgerXml(company, m, opts) {
  const from = opts.booksFrom || '20170701';
  const legacy = opts.format === 'legacy';
  const gstOn = opts.gst !== false;
  const party = m.type === 'party';
  const address = (m.address ?? []).filter(Boolean);
  const addressList = address.length ? `<ADDRESS.LIST TYPE="String">${address.map((a) => tag('ADDRESS', a)).join('')}</ADDRESS.LIST>` : '';
  let body = '';
  if (party) {
    const regType = registrationOf(m.registrationType || (m.gstin ? 'Regular' : 'Unregistered/Consumer'), opts.format);
    body = `
        <ISBILLWISEON>${opts.billWise !== false && m.billWise !== false ? 'Yes' : 'No'}</ISBILLWISEON>
        ${opts.billWise !== false && m.creditDays ? `<BILLCREDITPERIOD>${Number(m.creditDays)} Days</BILLCREDITPERIOD>` : ''}
        ${addressList}
        <COUNTRYOFRESIDENCE>India</COUNTRYOFRESIDENCE>
        ${tag('LEDSTATENAME', m.state)}
        ${tag('LEDGERMOBILE', m.mobile)}
        ${tag('EMAIL', m.email)}
        ${tag('INCOMETAXNUMBER', m.pan)}`;
    if (legacy) {
      body += `
        <MAILINGNAME.LIST TYPE="String"><MAILINGNAME>${escapeXml(m.name)}</MAILINGNAME></MAILINGNAME.LIST>
        <COUNTRYNAME>India</COUNTRYNAME>
        ${tag('PINCODE', m.pincode)}
        ${gstOn ? `${tag('GSTREGISTRATIONTYPE', regType)}${tag('PARTYGSTIN', m.gstin)}` : ''}`;
    } else {
      body += `${
        gstOn
          ? `
        <LEDGSTREGDETAILS.LIST>
          <APPLICABLEFROM>${from}</APPLICABLEFROM>
          ${tag('GSTREGISTRATIONTYPE', regType)}
          ${tag('STATE', m.state)}
          ${tag('PLACEOFSUPPLY', m.state)}
          ${tag('GSTIN', m.gstin)}
        </LEDGSTREGDETAILS.LIST>`
          : ''
      }
        <LEDMAILINGDETAILS.LIST>
          ${addressList}
          <APPLICABLEFROM>${from}</APPLICABLEFROM>
          ${tag('MAILINGNAME', m.name)}
          ${tag('STATE', m.state)}
          <COUNTRY>India</COUNTRY>
          ${tag('PINCODE', m.pincode)}
        </LEDMAILINGDETAILS.LIST>`;
    }
  } else {
    body = '<ISBILLWISEON>No</ISBILLWISEON>';
    if (gstOn && m.dutyHead) {
      body += `<TAXTYPE>GST</TAXTYPE>${tag('GSTDUTYHEAD', m.dutyHead)}${m.taxRate > 0 ? `<RATEOFTAXCALCULATION>${m.taxRate}</RATEOFTAXCALCULATION>` : ''}`;
    }
    if (gstOn && m.supplyType) body += `<GSTAPPLICABLE>&#4; Applicable</GSTAPPLICABLE>${tag('GSTTYPEOFSUPPLY', m.supplyType)}`;
  }
  return envelope(
    company,
    `
      <LEDGER NAME="${escapeXml(m.name)}" ACTION="Create">
        ${nameList(m.name)}
        <PARENT>${escapeXml(m.group)}</PARENT>${body}
      </LEDGER>`,
  );
}

// m (item) = { type: 'item', name, group (stock group, '' = Primary), category, unit, hsn, gstRate, rate }
// GST on: "Applicable", goods; HSN and rate "Specify Details Here" when sent (TallyPrime 4 and
// later: HSNDETAILS.LIST; the HSN is also written in GSTDETAILS for older releases), else
// Tally's own "As per Company/Stock Group".
function itemXml(company, m, opts) {
  const from = opts.booksFrom || '20170701';
  const hasRate = m.gstRate !== null && m.gstRate !== undefined;
  const rate = Number(m.gstRate ?? 0);
  const duty = (head, value) =>
    `<RATEDETAILS.LIST><GSTRATEDUTYHEAD>${head}</GSTRATEDUTYHEAD><GSTRATEVALUATIONTYPE>Based on Value</GSTRATEVALUATIONTYPE><GSTRATE>${value}</GSTRATE></RATEDETAILS.LIST>`;
  let gst = '';
  if (opts.gst !== false) {
    gst = `
        <GSTAPPLICABLE>&#4; Applicable</GSTAPPLICABLE>
        <GSTTYPEOFSUPPLY>Goods</GSTTYPEOFSUPPLY>`;
    if (m.hsn && opts.format !== 'legacy') {
      gst += `
        <HSNDETAILS.LIST>
          <APPLICABLEFROM>${from}</APPLICABLEFROM>
          <SRCOFHSNDETAILS>Specify Details Here</SRCOFHSNDETAILS>
          ${tag('HSNCODE', m.hsn)}
        </HSNDETAILS.LIST>`;
    }
    if (m.hsn || hasRate) {
      gst += `
        <GSTDETAILS.LIST>
          <APPLICABLEFROM>${from}</APPLICABLEFROM>
          ${hasRate ? '<SRCOFGSTDETAILS>Specify Details Here</SRCOFGSTDETAILS>' : ''}
          <CALCULATIONTYPE>On Value</CALCULATIONTYPE>
          ${tag('HSNCODE', m.hsn)}
          <TAXABILITY>${rate > 0 || !hasRate ? 'Taxable' : 'Exempt'}</TAXABILITY>
          ${hasRate ? `<STATEWISEDETAILS.LIST><STATENAME>&#4; Any</STATENAME>${duty('CGST', rate / 2)}${duty('SGST/UTGST', rate / 2)}${duty('IGST', rate)}</STATEWISEDETAILS.LIST>` : ''}
        </GSTDETAILS.LIST>`;
    }
  }
  const price =
    m.rate > 0 ? `<STANDARDPRICELIST.LIST><DATE>${from}</DATE><RATE>${amount2(m.rate)}/${escapeXml(m.unit)}</RATE></STANDARDPRICELIST.LIST>` : '';
  return envelope(
    company,
    `
      <STOCKITEM NAME="${escapeXml(m.name)}" ACTION="Create">
        ${nameList(m.name)}
        ${m.group ? `<PARENT>${escapeXml(m.group)}</PARENT>` : ''}
        ${m.category ? `<CATEGORY>${escapeXml(m.category)}</CATEGORY>` : ''}
        <BASEUNITS>${escapeXml(m.unit)}</BASEUNITS>${gst}
        ${price}
      </STOCKITEM>`,
  );
}

// Group, stock group, stock category, godown, cost category, cost centre: name + parent
// (empty = Primary); unit: symbol + formal name + decimal places (a simple unit).
function otherXml(company, m) {
  const parent = m.group ? `<PARENT>${escapeXml(m.group)}</PARENT>` : '';
  const named = (tagName, inner) => `
      <${tagName} NAME="${escapeXml(m.name)}" ACTION="Create">
        ${nameList(m.name)}${inner}
      </${tagName}>`;
  switch (m.type) {
    case 'group':
      return envelope(company, named('GROUP', parent));
    case 'stockGroup':
      return envelope(company, named('STOCKGROUP', `${parent}<ISADDABLE>Yes</ISADDABLE>`));
    case 'stockCategory':
      return envelope(company, named('STOCKCATEGORY', parent));
    case 'godown':
      return envelope(company, named('GODOWN', parent));
    case 'costCategory':
      return envelope(company, named('COSTCATEGORY', '<ALLOCATEREVENUE>Yes</ALLOCATEREVENUE><ALLOCATENONREVENUE>No</ALLOCATENONREVENUE>'));
    case 'costCentre':
      return envelope(company, named('COSTCENTRE', `${tag('CATEGORY', m.category)}${parent}`));
    case 'unit':
      return envelope(
        company,
        `
      <UNIT NAME="${escapeXml(m.name)}" ACTION="Create">
        <NAME>${escapeXml(m.name)}</NAME>
        <ISSIMPLEUNIT>Yes</ISSIMPLEUNIT>
        ${tag('ORIGINALNAME', m.formalName)}
        <DECIMALPLACES>${Number(m.decimals) || 0}</DECIMALPLACES>
      </UNIT>`,
      );
    default:
      throw new TallyError('Unknown master type.');
  }
}

export function createMasterXml(company, m, options = null) {
  check(m);
  const opts = optionsOf(options);
  if (m.type === 'item') return itemXml(company, m, opts);
  if (m.type === 'party' || m.type === 'ledger') return ledgerXml(company, m, opts);
  return otherXml(company, m);
}

// ---------------------------------------------------------------- edit (alter)

// Tally's XML tag of each master type.
export const XML_TAG = Object.freeze({
  party: 'LEDGER',
  ledger: 'LEDGER',
  group: 'GROUP',
  item: 'STOCKITEM',
  stockGroup: 'STOCKGROUP',
  stockCategory: 'STOCKCATEGORY',
  unit: 'UNIT',
  godown: 'GODOWN',
  costCategory: 'COSTCATEGORY',
  costCentre: 'COSTCENTRE',
});

// Masters that come with every Tally company: not edited from WhatsApp.
const PREDEFINED = new Set(
  [
    'Branch / Divisions', 'Capital Account', 'Current Assets', 'Current Liabilities', 'Direct Expenses', 'Direct Incomes',
    'Fixed Assets', 'Indirect Expenses', 'Indirect Incomes', 'Investments', 'Loans (Liability)', 'Misc. Expenses (ASSET)',
    'Purchase Accounts', 'Sales Accounts', 'Suspense A/c', 'Bank Accounts', 'Bank OD A/c', 'Cash-in-Hand', 'Deposits (Asset)',
    'Duties & Taxes', 'Loans & Advances (Asset)', 'Provisions', 'Reserves & Surplus', 'Secured Loans', 'Stock-in-Hand',
    'Sundry Creditors', 'Sundry Debtors', 'Unsecured Loans', 'Profit & Loss A/c', 'Main Location', 'Primary Cost Category',
  ].map((n) => nameKey(n)),
);
export const isPredefined = (name) => PREDEFINED.has(nameKey(name));

// The master's own list (not the masters it shares names with).
function ownList(masters, type) {
  switch (type) {
    case 'party':
    case 'ledger':
      return masters.ledgers;
    case 'group':
      return masters.groups;
    case 'item':
      return masters.items;
    case 'stockGroup':
      return masters.stockGroups;
    case 'stockCategory':
      return masters.stockCategories;
    case 'unit':
      return (masters.units ?? []).map((u) => (typeof u === 'string' ? { name: u, aliases: [] } : u));
    case 'godown':
      return masters.godowns;
    case 'costCategory':
      return masters.costCategories;
    case 'costCentre':
      return masters.costCentres;
    default:
      return [];
  }
}

// An existing master of this type by name or alias -> { name, aliases, group, unit? } or null.
export function findOwn(masters, type, name) {
  const k = nameKey(name);
  if (!k) return null;
  const list = ownList(masters, type) ?? [];
  return list.find((m) => nameKey(m.name) === k) ?? list.find((m) => (m.aliases ?? []).some((a) => nameKey(a) === k)) ?? null;
}
// Up to 3 names of this type that look like `name` (for "did you mean").
export function findOwnSimilar(masters, type, name) {
  return (ownList(masters, type) ?? [])
    .filter((m) => [m.name, ...(m.aliases ?? [])].some((n) => looksAlike(n, name) || nameKey(n).includes(nameKey(name))))
    .slice(0, 3)
    .map((m) => m.name);
}

// One ledger's details (to edit a party without losing what is not changed).
export const ledgerDetailRequest = (company, name) =>
  exportEnvelope(
    'WATCMaiLedgerDetail',
    company,
    `<COLLECTION NAME="WATCMaiLedgerDetail" ISMODIFY="No"><TYPE>Ledger</TYPE><FILTER>WATCMaiIsTheLedger</FILTER>
      <FETCH>NAME, PARENT, BILLCREDITPERIOD, LEDGERMOBILE, EMAIL, INCOMETAXNUMBER, LEDSTATENAME, PINCODE, ADDRESS.LIST, PARTYGSTIN, GSTREGISTRATIONTYPE, LEDGSTREGDETAILS.LIST, LEDMAILINGDETAILS.LIST</FETCH></COLLECTION>
      <SYSTEM TYPE="Formulae" NAME="WATCMaiIsTheLedger">$Name = "${escapeXml(name)}"</SYSTEM>`,
  );

// The latest dated entry of a list (TallyPrime 3+), or null.
function latestDated(body, listTag) {
  let best = null;
  for (const m of body.matchAll(new RegExp(`<${listTag.replace('.', '\\.')}\\b[^>]*>([\\s\\S]*?)<\\/${listTag.replace('.', '\\.')}>`, 'gi'))) {
    const from = childText(m[1], 'APPLICABLEFROM').trim();
    if (!/^\d{8}$/.test(from)) continue;
    if (!best || from >= best.from) best = { from, body: m[1] };
  }
  return best;
}
const addressesIn = (body) => [...String(body ?? '').matchAll(/<ADDRESS(?:\s[^>]*)?>([\s\S]*?)<\/ADDRESS>/gi)].map((a) => decodeXml(a[1]).trim()).filter(Boolean);

// -> { gstFrom, registrationType, gstin, state, mailFrom, mailingName, address[], pincode, mobile, email, pan, creditDays } or null
export function parseLedgerDetail(xml) {
  const block = blocks(xml, 'LEDGER')[0];
  if (!block) return null;
  const b = block[2];
  const gst = latestDated(b, 'LEDGSTREGDETAILS.LIST');
  const mail = latestDated(b, 'LEDMAILINGDETAILS.LIST');
  const outside = b.replace(/<LEDGSTREGDETAILS\.LIST[\s\S]*?<\/LEDGSTREGDETAILS\.LIST>|<LEDMAILINGDETAILS\.LIST[\s\S]*?<\/LEDMAILINGDETAILS\.LIST>/gi, '');
  const text = (body, tag) => clean(childText(body ?? '', tag));
  const days = Number.parseInt(text(outside, 'BILLCREDITPERIOD'), 10);
  return {
    gstFrom: gst?.from ?? null,
    registrationType: text(gst?.body, 'GSTREGISTRATIONTYPE') || text(outside, 'GSTREGISTRATIONTYPE'),
    gstin: (text(gst?.body, 'GSTIN') || text(outside, 'PARTYGSTIN')).toUpperCase(),
    state: text(gst?.body, 'STATE') || text(mail?.body, 'STATE') || text(outside, 'LEDSTATENAME'),
    mailFrom: mail?.from ?? null,
    mailingName: text(mail?.body, 'MAILINGNAME'),
    address: addressesIn(mail?.body).length ? addressesIn(mail?.body) : addressesIn(outside),
    pincode: text(mail?.body, 'PINCODE') || text(outside, 'PINCODE'),
    mobile: text(outside, 'LEDGERMOBILE'),
    email: text(outside, 'EMAIL'),
    pan: text(outside, 'INCOMETAXNUMBER'),
    creditDays: Number.isFinite(days) ? days : null,
  };
}

// m = { type, target (the name in Tally), aliases (kept), changes: { name?, group?, ...fields },
//       full: the party's details after the change (party only), unit (item only) }
// Only ACTION="Alter" of that one master, with the changed fields; a party's GST / address
// lists are sent whole (old + new values) with their own date, so nothing else is lost.
export function alterMasterXml(company, m, options = null) {
  const opts = optionsOf(options);
  const tagName = XML_TAG[m.type];
  if (!tagName) throw new TallyError('Unknown master type.');
  if (!m.target) throw new TallyError('Which master should be edited?');
  const c = m.changes ?? {};
  const has = (k) => Object.prototype.hasOwnProperty.call(c, k);
  if (has('name') && /"/.test(c.name ?? '')) throw new TallyError('A master name cannot contain double quotes.');
  const from = opts.booksFrom || '20170701';
  const legacy = opts.format === 'legacy';
  const gstOn = opts.gst !== false;
  const parts = [];
  if (has('name')) {
    parts.push(
      m.type === 'unit'
        ? `<NAME>${escapeXml(c.name)}</NAME>`
        : `<LANGUAGENAME.LIST><NAME.LIST TYPE="String"><NAME>${escapeXml(c.name)}</NAME>${(m.aliases ?? []).map((a) => `<NAME>${escapeXml(a)}</NAME>`).join('')}</NAME.LIST></LANGUAGENAME.LIST>`,
    );
  }
  if (has('group')) parts.push(`<PARENT>${c.group ? escapeXml(c.group) : '&#4; Primary'}</PARENT>`);
  if (m.type === 'party') {
    const f = m.full ?? {};
    const addressList = (f.address ?? []).length ? `<ADDRESS.LIST TYPE="String">${f.address.map((a) => tag('ADDRESS', a)).join('')}</ADDRESS.LIST>` : '';
    if (has('creditDays')) parts.push(`<BILLCREDITPERIOD>${Number(c.creditDays) || 0} Days</BILLCREDITPERIOD>`);
    if (has('mobile')) parts.push(`<LEDGERMOBILE>${escapeXml(c.mobile)}</LEDGERMOBILE>`);
    if (has('email')) parts.push(`<EMAIL>${escapeXml(c.email)}</EMAIL>`);
    if (has('pan')) parts.push(`<INCOMETAXNUMBER>${escapeXml(c.pan)}</INCOMETAXNUMBER>`);
    if (has('state')) parts.push(tag('LEDSTATENAME', f.state));
    if (has('address')) parts.push(addressList);
    const regType = registrationOf(f.registrationType || (f.gstin ? 'Regular' : 'Unregistered/Consumer'), opts.format);
    if (gstOn && (has('gstin') || has('registrationType') || has('state'))) {
      parts.push(
        legacy
          ? `${tag('GSTREGISTRATIONTYPE', regType)}<PARTYGSTIN>${escapeXml(f.gstin ?? '')}</PARTYGSTIN>`
          : `<LEDGSTREGDETAILS.LIST>
          <APPLICABLEFROM>${f.gstFrom || from}</APPLICABLEFROM>
          ${tag('GSTREGISTRATIONTYPE', regType)}
          ${tag('STATE', f.state)}
          ${tag('PLACEOFSUPPLY', f.state)}
          ${tag('GSTIN', f.gstin)}
        </LEDGSTREGDETAILS.LIST>`,
      );
    }
    if (has('address') || has('pincode') || has('state') || has('name')) {
      parts.push(
        legacy
          ? `${has('pincode') ? tag('PINCODE', f.pincode) : ''}${has('name') ? `<MAILINGNAME.LIST TYPE="String"><MAILINGNAME>${escapeXml(c.name)}</MAILINGNAME></MAILINGNAME.LIST>` : ''}`
          : `<LEDMAILINGDETAILS.LIST>
          ${addressList}
          <APPLICABLEFROM>${f.mailFrom || from}</APPLICABLEFROM>
          ${tag('MAILINGNAME', has('name') && (!f.mailingName || nameKey(f.mailingName) === nameKey(m.target)) ? c.name : f.mailingName || m.target)}
          ${tag('STATE', f.state)}
          <COUNTRY>India</COUNTRY>
          ${tag('PINCODE', f.pincode)}
        </LEDMAILINGDETAILS.LIST>`,
      );
    }
  }
  if (m.type === 'item') {
    if (has('rate') && c.rate > 0 && m.unit) {
      parts.push(`<STANDARDPRICELIST.LIST><DATE>${opts.today || from}</DATE><RATE>${amount2(c.rate)}/${escapeXml(m.unit)}</RATE></STANDARDPRICELIST.LIST>`);
    }
    if (gstOn && has('hsn') && !legacy) {
      parts.push(`<HSNDETAILS.LIST><APPLICABLEFROM>${from}</APPLICABLEFROM><SRCOFHSNDETAILS>Specify Details Here</SRCOFHSNDETAILS>${tag('HSNCODE', c.hsn)}</HSNDETAILS.LIST>`);
    }
    if (gstOn && (has('gstRate') || (has('hsn') && legacy))) {
      const hasRate = has('gstRate') && c.gstRate !== null && c.gstRate !== undefined;
      const rate = Number(c.gstRate ?? 0);
      const duty = (head, value) =>
        `<RATEDETAILS.LIST><GSTRATEDUTYHEAD>${head}</GSTRATEDUTYHEAD><GSTRATEVALUATIONTYPE>Based on Value</GSTRATEVALUATIONTYPE><GSTRATE>${value}</GSTRATE></RATEDETAILS.LIST>`;
      parts.push(`<GSTAPPLICABLE>&#4; Applicable</GSTAPPLICABLE><GSTDETAILS.LIST>
          <APPLICABLEFROM>${from}</APPLICABLEFROM>
          ${hasRate ? '<SRCOFGSTDETAILS>Specify Details Here</SRCOFGSTDETAILS>' : ''}
          <CALCULATIONTYPE>On Value</CALCULATIONTYPE>
          ${has('hsn') ? tag('HSNCODE', c.hsn) : ''}
          ${hasRate ? `<TAXABILITY>${rate > 0 ? 'Taxable' : 'Exempt'}</TAXABILITY><STATEWISEDETAILS.LIST><STATENAME>&#4; Any</STATENAME>${duty('CGST', rate / 2)}${duty('SGST/UTGST', rate / 2)}${duty('IGST', rate)}</STATEWISEDETAILS.LIST>` : ''}
        </GSTDETAILS.LIST>`);
    }
  }
  if (!parts.length) throw new TallyError('Nothing to change.');
  return envelope(
    company,
    `
      <${tagName} NAME="${escapeXml(m.target)}" ACTION="Alter">
        ${parts.join('\n        ')}
      </${tagName}>`,
  );
}

export function parseImportResult(xml) {
  const count = (t) => Number(childText(xml, t)) || 0;
  return {
    created: count('CREATED'),
    altered: count('ALTERED'),
    errors: count('ERRORS') + count('EXCEPTIONS'),
    lineError: childText(xml, 'LINEERROR') || null,
  };
}

export const isAlreadyExists = (text) => /already exists|duplicate/i.test(String(text ?? ''));

export class MasterExistsError extends TallyError {}

// ---------------------------------------------------------------- client

// client: createTallyClient() (postXml). All methods throw TallyError on problems.
export function createMasterAiSource(client) {
  async function exportXml(config, body) {
    const xml = await client.postXml(config, body);
    const error = tallyErrorIn(xml);
    if (error) throw new TallyError(`Tally: ${error}`);
    return xml;
  }
  return {
    async masters(config, company) {
      const ledgersXml = await exportXml(config, ledgersRequest(company));
      const ledgers = parseLedgers(ledgersXml);
      const groups = parseGroups(await exportXml(config, groupsRequest(company)));
      const items = parseStockItems(await exportXml(config, stockItemsRequest(company)));
      const stockGroups = parseStockGroups(await exportXml(config, stockGroupsRequest(company)));
      const units = parseUnits(await exportXml(config, unitsRequest(company)));
      // Lists an older Tally may not know: empty instead of failing.
      const optional = async (request, tag) => {
        try {
          return parseSimple(await exportXml(config, request(company)), tag);
        } catch {
          return [];
        }
      };
      const stockCategories = await optional(stockCategoriesRequest, 'STOCKCATEGORY');
      const godowns = await optional(godownsRequest, 'GODOWN');
      const costCategories = await optional(costCategoriesRequest, 'COSTCATEGORY');
      const costCentres = await optional(costCentresRequest, 'COSTCENTRE');
      let features = { booksFrom: null, state: '', gst: true, billWise: true, inventory: true, costCentres: true };
      try {
        features = parseCompany(await exportXml(config, companyRequest(company)), company);
      } catch {
        // the defaults above
      }
      const { booksFrom, ...companyInfo } = features;
      return {
        ledgers,
        groups,
        items,
        stockGroups,
        units,
        stockCategories,
        godowns,
        costCategories,
        costCentres,
        booksFrom,
        company: companyInfo,
        gstFormat: gstFormatOf(ledgersXml),
      };
    },
    // The company's features + ALTMSTID (one small read; see companyStateRequest).
    // -> { booksFrom, company: { state, gst, billWise, inventory, costCentres }, altMstId }
    async companyState(config, company) {
      try {
        const xml = await exportXml(config, companyStateRequest(company));
        const { booksFrom, ...companyInfo } = parseCompany(xml, company);
        return { booksFrom, company: companyInfo, altMstId: parseAltMstId(xml, company) };
      } catch (error) {
        if (isConnectionProblem(error)) throw error;
        return { booksFrom: null, company: { state: '', gst: true, billWise: true, inventory: true, costCentres: true }, altMstId: null };
      }
    },
    // ONE of Tally's lists (see ALL_LISTS) -> { rows, gstFormat? }. Lists an older Tally may not
    // know are empty instead of failing.
    async list(config, company, name) {
      const optional = async (request, tag) => {
        try {
          return parseSimple(await exportXml(config, request(company)), tag);
        } catch (error) {
          if (isConnectionProblem(error)) throw error;
          return [];
        }
      };
      switch (name) {
        case 'ledgers': {
          const xml = await exportXml(config, ledgersRequest(company));
          return { rows: parseLedgers(xml), gstFormat: gstFormatOf(xml) };
        }
        case 'groups':
          return { rows: parseGroups(await exportXml(config, groupsRequest(company))) };
        case 'items':
          return { rows: parseStockItems(await exportXml(config, stockItemsRequest(company))) };
        case 'stockGroups':
          return { rows: parseStockGroups(await exportXml(config, stockGroupsRequest(company))) };
        case 'units':
          return { rows: parseUnits(await exportXml(config, unitsRequest(company))) };
        case 'stockCategories':
          return { rows: await optional(stockCategoriesRequest, 'STOCKCATEGORY') };
        case 'godowns':
          return { rows: await optional(godownsRequest, 'GODOWN') };
        case 'costCategories':
          return { rows: await optional(costCategoriesRequest, 'COSTCATEGORY') };
        case 'costCentres':
          return { rows: await optional(costCentresRequest, 'COSTCENTRE') };
        default:
          throw new Error(`Unknown Tally list: ${name}`);
      }
    },
    // One ledger's details (null when not found).
    async ledgerDetail(config, company, name) {
      return parseLedgerDetail(await exportXml(config, ledgerDetailRequest(company, name)));
    },
    // Edits one master (ACTION="Alter" only). Tally's refusal -> TallyError with its message.
    async alter(config, company, master, options) {
      const result = parseImportResult(await client.postXml(config, alterMasterXml(company, master, options)));
      if (result.altered === 1 && !result.errors) return result;
      if (isAlreadyExists(result.lineError)) throw new MasterExistsError(`Tally: ${result.lineError}`);
      throw new TallyError(`Tally did not change the master${result.lineError ? `: ${result.lineError}` : '.'}`);
    },
    // Creates the master. options: { booksFrom, gst, billWise, format } (or only booksFrom).
    // Tally says it already exists -> MasterExistsError.
    async create(config, company, master, options) {
      const result = parseImportResult(await client.postXml(config, createMasterXml(company, master, options)));
      if (result.created === 1 && !result.errors) return result;
      if (isAlreadyExists(result.lineError)) throw new MasterExistsError(`Tally: ${result.lineError}`);
      throw new TallyError(`Tally did not create the master${result.lineError ? `: ${result.lineError}` : '.'}`);
    },
  };
}
