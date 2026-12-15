// AI Assistant - create ONE master in Tally (party, other ledger, group, stock item, stock
// group, stock category, unit, godown, cost category, cost centre) or change ONE existing master
// (only the fields given: name, group, a party's GSTIN / state / address / PIN / mobile / email
// / PAN / credit days, an item's selling rate / HSN / GST rate), always after the person replies
// OK - the same rules as Master with AI. Its own code: it only CALLS the Tally XML helpers of
// Master with AI (read the masters, build the XML); that feature's settings, senders and data
// are not used or changed. Masters are never deleted.
import {
  findExisting,
  findGstin,
  findOwn,
  findOwnSimilar,
  findSimilar,
  gstinPan,
  isPredefined,
  gstinState,
  GST_RATES,
  isValidGstin,
  isValidPan,
  nameKey,
  stateName,
  dutyHeadOf,
  tidyName,
  TYPES,
} from '../masterAi/tallyMaster.js';

export class MasterInputError extends Error {}

// The AI often sends every field, the unused ones as "" / 0 / [] : those were not given.
const given = (v) => v !== undefined && v !== null && v !== '' && !(typeof v === 'number' && v === 0) && !(Array.isArray(v) && v.length === 0);

// What the AI writes -> the master types of Master with AI.
export const MASTER_TYPES = Object.freeze({
  party: 'party',
  ledger: 'ledger',
  group: 'group',
  item: 'item',
  stock_group: 'stockGroup',
  unit: 'unit',
  godown: 'godown',
  stock_category: 'stockCategory',
  cost_category: 'costCategory',
  cost_centre: 'costCentre',
});

const fail = (text) => {
  throw new MasterInputError(text);
};
const findIn = (list, name) => {
  const k = nameKey(name);
  return (list ?? []).find((m) => nameKey(m.name ?? m) === k || (m.aliases ?? []).some((a) => nameKey(a) === k)) ?? null;
};
const suggest = (list, typed) => {
  const words = nameKey(typed).split(' ').filter(Boolean);
  return (list ?? [])
    .map((m) => m.name ?? m)
    .filter((n) => words.some((w) => nameKey(n).includes(w)))
    .slice(0, 8);
};

// input (from the AI) + the masters of Tally -> the master to create, or MasterInputError.
export function buildMaster(input, masters) {
  const type = MASTER_TYPES[input.type];
  if (!type) fail(`Type must be one of: ${Object.keys(MASTER_TYPES).join(', ')}.`);
  const name = tidyName(input.name);
  if (!name) fail('The name is missing.');
  if (name.length > 100) fail('The name is too long (at most 100 characters).');
  if (/"/.test(name)) fail('A name cannot contain double quotes.');
  // Tally's own switches (F11): no stock masters without inventory, no cost centres without them.
  if (['item', 'stockGroup', 'stockCategory', 'unit', 'godown'].includes(type) && masters.company?.inventory === false) {
    fail(`Inventory is off in this company (F11: Company Features), so a ${TYPES[type].label.toLowerCase()} cannot be created.`);
  }
  if (['costCategory', 'costCentre'].includes(type) && masters.company?.costCentres === false) fail('Cost centres are off in this company (F11: Company Features).');
  const exists = findExisting(masters, type, name);
  if (exists) fail(`"${name}" already exists in Tally (${exists.kind} "${exists.name}"${exists.group ? ` under ${exists.group}` : ''}${exists.by === 'alias' ? ', as its alias' : ''}). Nothing to create.`);
  const m = { type, name };

  const group = tidyName(input.group);
  if (type === 'party' || type === 'ledger' || type === 'group') {
    if (!group) {
      if (type === 'party') fail('Is it a customer (Sundry Debtors) or a supplier (Sundry Creditors)? Ask the person.');
      fail(`Under which group? Ask the person (for example ${type === 'group' ? 'Indirect Expenses, Sundry Debtors, Sundry Creditors' : 'Bank Accounts, Indirect Expenses, Duties & Taxes, Sales Accounts'}).`);
    }
    if (type === 'group' && nameKey(group) === 'primary') fail('A group directly under Primary cannot be made here. Ask under which group it goes (for example Indirect Expenses, Sundry Debtors).');
    {
      const g = findIn(masters.groups, group);
      if (!g) fail(`There is no group "${group}" in Tally.${suggest(masters.groups, group).length ? ` Groups like it: ${suggest(masters.groups, group).join(' | ')}.` : ''} Ask the person.`);
      m.group = g.name;
      if (type === 'party' && !g.party) fail(`"${g.name}" is not a customer / supplier group. A party goes under Sundry Debtors, Sundry Creditors or a group inside them (or make it an other ledger).`);
    }
  }
  if (type === 'item' || type === 'stockGroup') {
    if (group && nameKey(group) !== 'primary') {
      const g = findIn(masters.stockGroups, group);
      if (!g) fail(`There is no stock group "${group}" in Tally.${suggest(masters.stockGroups, group).length ? ` Stock groups like it: ${suggest(masters.stockGroups, group).join(' | ')}.` : ''}`);
      m.group = g.name;
    } else m.group = '';
  }
  if (type === 'godown') {
    if (group) {
      const g = findIn(masters.godowns, group);
      if (!g) fail(`There is no godown "${group}" in Tally.`);
      m.group = g.name;
    } else m.group = '';
  }
  if (type === 'stockCategory' || type === 'costCentre') {
    const [list, what] = type === 'stockCategory' ? [masters.stockCategories, 'stock category'] : [masters.costCentres, 'cost centre'];
    if (group && nameKey(group) !== 'primary') {
      const g = findIn(list, group);
      if (!g) fail(`There is no ${what} "${group}" in Tally.`);
      m.group = g.name;
    } else m.group = '';
  }
  if (type === 'costCentre') {
    const cats = masters.costCategories ?? [];
    const category = tidyName(input.category);
    if (category) {
      const c = findIn(cats, category);
      if (!c) fail(`There is no cost category "${category}" in Tally.${cats.length ? ` Cost categories: ${cats.slice(0, 8).map((x) => x.name).join(' | ')}.` : ''}`);
      m.category = c.name;
    } else if (cats.length > 1) fail(`Which cost category (${cats.slice(0, 8).map((x) => x.name).join(' | ')})? Ask the person.`);
    else m.category = cats[0]?.name ?? '';
  }
  if (type === 'item' && tidyName(input.category) && nameKey(input.category) !== 'primary') {
    const c = findIn(masters.stockCategories, input.category);
    if (!c) fail(`There is no stock category "${tidyName(input.category)}" in Tally.`);
    m.category = c.name;
  }

  if (type === 'party') {
    const gstin = String(input.gstin ?? '').replace(/\s+/g, '').toUpperCase();
    if (gstin) {
      if (!isValidGstin(gstin)) fail(`GSTIN "${gstin}" is not valid. Ask the person to check it.`);
      const used = findGstin(masters, gstin);
      if (used) fail(`GSTIN ${gstin} is already in the ledger "${used.name}". Nothing to create.`);
      m.gstin = gstin;
    }
    let state = null;
    if (input.state) {
      state = stateName(input.state);
      if (!state) fail(`"${input.state}" is not an Indian state name. Ask the person.`);
    }
    m.state = state ?? (gstin ? gstinState(gstin) : null) ?? masters.company?.state ?? null;
    m.registrationType = gstin ? 'Regular' : 'Unregistered/Consumer';
    const pan = String(input.pan ?? '').trim().toUpperCase() || (gstin ? gstinPan(gstin) : '');
    if (pan && !isValidPan(pan)) fail(`PAN "${pan}" is not valid.`);
    m.pan = pan || null;
    const address = Array.isArray(input.address) ? input.address : String(input.address ?? '').split(/\n|;/);
    m.address = address.map((a) => tidyName(a)).filter(Boolean).slice(0, 4);
    const pin = String(input.pincode ?? '').replace(/\s+/g, '');
    if (pin && !/^\d{6}$/.test(pin)) fail(`Pincode "${pin}" is not valid (6 digits).`);
    m.pincode = pin || null;
    const mobile = String(input.mobile ?? '').replace(/[^\d+]/g, '');
    if (mobile && mobile.replace(/\D/g, '').length < 10) fail(`Mobile "${input.mobile}" is too short.`);
    m.mobile = mobile || null;
    const email = String(input.email ?? '').trim();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(`Email "${email}" is not valid.`);
    m.email = email || null;
    if (given(input.credit_days)) {
      const days = Number(input.credit_days);
      if (!Number.isInteger(days) || days < 0 || days > 999) fail('Credit days must be a whole number from 0 to 999.');
      m.creditDays = days || null;
    }
    m.billWise = true;
  }

  if (type === 'ledger') {
    const taxGroup = /duties\s*&\s*taxes/i.test(m.group) || findIn(masters.groups, m.group)?.parent?.match(/duties\s*&\s*taxes/i);
    if (taxGroup) {
      // The name says it best ("IGST 18%"); the AI's tax_type only when the name does not.
      m.dutyHead = dutyHeadOf(name) ?? (given(input.tax_type) ? dutyHeadOf(input.tax_type) : null);
      if (given(input.tax_rate)) {
        const rate = Number(input.tax_rate);
        if (!(rate >= 0 && rate <= 100)) fail('Tax rate must be from 0 to 100.');
        m.taxRate = rate;
      }
    }
  }

  if (type === 'item') {
    const unit = tidyName(input.unit);
    if (!unit) fail('The unit is missing (for example Nos, Pcs, Kg, Box). Ask the person.');
    const u = (masters.units ?? []).find((x) => nameKey(x) === nameKey(unit));
    if (!u) fail(`There is no unit "${unit}" in Tally. Units: ${(masters.units ?? []).slice(0, 15).join(', ')}. Create the unit first (type unit) or use one of these.`);
    m.unit = u;
    const hsn = String(input.hsn ?? '').replace(/\s+/g, '');
    if (hsn && !/^\d{4,8}$/.test(hsn)) fail(`HSN "${hsn}" is not valid (4 to 8 digits).`);
    m.hsn = hsn || null;
    // 0 = not given (the AI fills it in): an exempt item is marked in Tally itself.
    if (given(input.gst_rate)) {
      const rate = Number(input.gst_rate);
      if (!GST_RATES.includes(rate)) fail(`GST rate ${input.gst_rate}% is not a GST rate (${GST_RATES.join(', ')}).`);
      m.gstRate = rate;
    }
    if (given(input.rate)) {
      const rate = Number(input.rate);
      if (!(rate >= 0)) fail('The standard rate must be a number.');
      m.rate = rate;
    }
  }

  if (type === 'unit') {
    if (name.length > 15 || /\s/.test(name)) fail('A unit symbol is short and has no spaces (for example Nos, Kg, Box). Put the full name in formal_name.');
    m.formalName = tidyName(input.formal_name) || null;
    const d = given(input.decimals) ? Number(input.decimals) : 0;
    if (!Number.isInteger(d) || d < 0 || d > 4) fail('Decimal places must be 0 to 4.');
    m.decimals = d;
  }

  return { master: m, similar: findSimilar(masters, type, name) };
}

const money = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// The summary the person checks before replying OK.
export function masterText(m, similar = []) {
  const lines = [`🆕 *New ${TYPES[m.type].label.toLowerCase()}*`, `Name: ${m.name}`];
  if (m.type === 'party' || m.type === 'ledger' || m.type === 'group') lines.push(`Under: ${m.group}`);
  if ((m.type === 'item' || m.type === 'stockGroup') && m.group) lines.push(`Stock group: ${m.group}`);
  if (m.type === 'godown' && m.group) lines.push(`Under godown: ${m.group}`);
  if (m.type === 'stockCategory' && m.group) lines.push(`Under: ${m.group}`);
  if (m.type === 'costCentre') lines.push(`Category: ${m.category || 'Primary Cost Category'}`, `Under: ${m.group || 'Primary'}`);
  if (m.type === 'item' && m.category) lines.push(`Stock category: ${m.category}`);
  if (m.type === 'party') {
    lines.push(m.gstin ? `GSTIN: ${m.gstin} (Regular)` : 'GST: Unregistered / Consumer');
    if (m.state) lines.push(`State: ${m.state}`);
    if (m.address?.length) lines.push(`Address: ${m.address.join(', ')}${m.pincode ? ` - ${m.pincode}` : ''}`);
    else if (m.pincode) lines.push(`Pincode: ${m.pincode}`);
    if (m.mobile) lines.push(`Mobile: ${m.mobile}`);
    if (m.email) lines.push(`Email: ${m.email}`);
    if (m.pan) lines.push(`PAN: ${m.pan}`);
    if (m.creditDays) lines.push(`Credit period: ${m.creditDays} days`);
    lines.push('Bill-wise: Yes');
  }
  if (m.type === 'ledger' && m.dutyHead) lines.push(`GST tax: ${m.dutyHead}${m.taxRate ? ` ${m.taxRate}%` : ''}`);
  if (m.type === 'item') {
    lines.push(`Unit: ${m.unit}`);
    if (m.hsn) lines.push(`HSN: ${m.hsn}`);
    if (m.gstRate !== undefined) lines.push(`GST rate: ${m.gstRate}%`);
    if (m.rate > 0) lines.push(`Standard rate: ${money(m.rate)} / ${m.unit}`);
  }
  if (m.type === 'unit') {
    if (m.formalName) lines.push(`Full name: ${m.formalName}`);
    lines.push(`Decimal places: ${m.decimals}`);
  }
  if (similar.length) lines.push('', `⚠️ Names like it already in Tally: ${similar.join(', ')}. Check it is not the same.`);
  return lines.join('\n');
}

// ---------------------------------------------------------------- change an existing master

// The master lists of each type (to find the one to change).
const OWN_ORDER = ['party', 'group', 'item', 'stockGroup', 'stockCategory', 'unit', 'godown', 'costCategory', 'costCentre'];
const tickedType = (t) => (t === 'ledger' ? 'party' : t);

// "9876543210", "+91 98765 43210", "098765..." -> 10 digits, or null (as Master with AI).
function mobileOf(text) {
  let d = String(text ?? '').replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) ? d : null;
}

// Which existing master is meant -> { type, found } or MasterInputError (not found: names like
// it are offered; never guessed - a change must hit the right master).
export function editTarget(input, masters) {
  const typed = tidyName(input.name);
  if (!typed) fail('Which master should be changed? Ask the person for its name.');
  let types = OWN_ORDER;
  if (input.type) {
    const t = MASTER_TYPES[input.type];
    if (!t) fail(`Type must be one of: ${Object.keys(MASTER_TYPES).join(', ')}.`);
    types = [tickedType(t)];
  }
  const hits = [];
  for (const t of types) {
    const found = findOwn(masters, t, typed);
    if (found) hits.push({ type: t, found });
  }
  if (!hits.length) {
    const like = [...new Set(types.flatMap((t) => findOwnSimilar(masters, t, typed)))].slice(0, 5);
    fail(`"${typed}" was not found in Tally.${like.length ? ` Did you mean: ${like.join(' | ')}? Ask the person which one.` : ' Ask the person for the exact name.'}`);
  }
  if (hits.length > 1) fail(`"${typed}" is in Tally as ${hits.map((h) => `${TYPES[h.type].label.toLowerCase()} "${h.found.name}"`).join(' and ')}. Ask the person which one (and send type).`);
  let { type, found } = hits[0];
  // A ledger: party or other ledger by its group.
  if (type === 'party' || type === 'ledger') type = findIn(masters.groups, found.group)?.party ? 'party' : 'ledger';
  if (isPredefined(found.name)) fail(`"${found.name}" is a predefined Tally master: it is not changed from WhatsApp.`);
  return { type, found };
}

const PARTY_FIELDS = ['gstin', 'registration_type', 'state', 'address', 'pincode', 'mobile', 'email', 'pan', 'credit_days'];
const ITEM_FIELDS = ['rate', 'hsn', 'gst_rate'];
export const partyFieldsIn = (input) => PARTY_FIELDS.some((k) => given(input[k]));

// The change, checked like Master with AI: { type, target, aliases, unit, changes, before }.
// detail: the party's details from Tally (party only, when a party field changes).
export function buildEdit(input, masters, { type, found }, detail = {}) {
  const problems = [];
  const changes = {};
  const company = masters.company ?? {};
  const has = (k) => given(input[k]);
  const before = { group: found.group ?? found.parent ?? '', ...(detail ?? {}) };

  if (type !== 'party' && PARTY_FIELDS.some(has)) problems.push(`GSTIN, state, address, PIN, mobile, email, PAN and credit days can be changed only for a party (customer / supplier); "${found.name}" is a ${TYPES[type].label.toLowerCase()}.`);
  if (type !== 'item' && ITEM_FIELDS.some(has)) problems.push(`Selling rate, HSN and GST rate can be changed only for a stock item; "${found.name}" is a ${TYPES[type].label.toLowerCase()}.`);

  // Name (Tally: unique among the masters that share names).
  if (has('new_name')) {
    const name = tidyName(input.new_name);
    if (nameKey(name) !== nameKey(found.name)) {
      const clash = findExisting(masters, type, name);
      if (/"/.test(name)) problems.push('The name cannot contain double quotes (").');
      else if (name.length > 100) problems.push('The name is too long (at most 100 characters).');
      else if (type === 'unit' && /\s/.test(name)) problems.push('A unit symbol has no spaces (for example Nos, Kg, Box).');
      else if (clash && nameKey(clash.name) !== nameKey(found.name)) problems.push(`${clash.kind} "${clash.name}" already exists in Tally: choose another name.`);
      else changes.name = name;
    }
  }

  // Group / parent.
  if (has('group') && !['unit', 'costCategory'].includes(type)) {
    const text = tidyName(input.group);
    const current = found.group ?? found.parent ?? '';
    const lists = { party: masters.groups, ledger: masters.groups, group: masters.groups, item: masters.stockGroups, stockGroup: masters.stockGroups, stockCategory: masters.stockCategories, godown: masters.godowns, costCentre: masters.costCentres };
    if (/^primary$/i.test(text) && !['party', 'ledger', 'group'].includes(type)) {
      if (current) changes.group = '';
    } else {
      const g = findIn(lists[type], text);
      if (!g) problems.push(`Group "${text}" was not found in Tally.`);
      else if (nameKey(g.name) !== nameKey(current)) {
        let wrong = null;
        if (type === 'party' && !g.party) wrong = `"${g.name}" is not a customer / supplier group. Use Sundry Debtors or Sundry Creditors (or their sub-groups).`;
        if (type === 'ledger' && g.party) wrong = `"${g.name}" is a customer / supplier group: an other ledger is not moved there from WhatsApp.`;
        // Tally: a master cannot be under itself or under one of its own sub-masters.
        let p = g;
        for (let i = 0; !wrong && p && i < 30; i += 1) {
          if (nameKey(p.name) === nameKey(found.name)) wrong = `"${found.name}" cannot be under "${g.name}" (it is the same or its own sub-group).`;
          const parent = p.parent;
          p = parent ? (lists[type] ?? []).find((x) => nameKey(x.name) === nameKey(parent)) : null;
        }
        if (wrong) problems.push(wrong);
        else changes.group = g.name;
      }
    }
  }

  if (type === 'party') {
    const d = detail ?? {};
    const gstOn = company.gst !== false;
    if (has('gstin') && gstOn) {
      const gstin = String(input.gstin).replace(/\s+/g, '').toUpperCase();
      if (!isValidGstin(gstin)) problems.push(`GSTIN "${input.gstin}" is not valid. Please check it.`);
      else {
        const owner = findGstin(masters, gstin);
        if (owner && nameKey(owner.name) !== nameKey(found.name)) problems.push(`GSTIN ${gstin} is already in ledger "${owner.name}".`);
        else {
          changes.gstin = gstin;
          changes.state = gstinState(gstin);
          changes.pan = gstinPan(gstin);
          changes.registrationType = /composition/i.test(input.registration_type ?? '') ? 'Composition' : 'Regular';
        }
      }
    } else if (has('registration_type') && /unregistered|consumer/i.test(input.registration_type) && gstOn) {
      changes.registrationType = 'Unregistered/Consumer';
      changes.gstin = '';
    } else if (has('registration_type') && /composition/i.test(input.registration_type) && d.gstin && gstOn) {
      changes.registrationType = 'Composition';
    }
    if (has('state')) {
      const state = stateName(input.state);
      const gstin = changes.gstin ?? d.gstin;
      if (!state) problems.push(`State "${input.state}" was not recognised. Please send the full state name.`);
      else if (gstin && gstinState(gstin) !== state) problems.push(`The GSTIN ${gstin} is from ${gstinState(gstin)}: the state cannot be ${state}.`);
      else if (!changes.state) changes.state = state;
    }
    if (has('address')) {
      const address = (Array.isArray(input.address) ? input.address : String(input.address).split(/\n|;/)).map((a) => tidyName(a)).filter(Boolean).slice(0, 4);
      if (address.length) changes.address = address;
    }
    if (has('pincode')) {
      const pin = String(input.pincode).replace(/\s+/g, '');
      if (/^[1-9]\d{5}$/.test(pin)) changes.pincode = pin;
      else problems.push(`PIN code "${input.pincode}" is not valid (6 digits).`);
    }
    if (has('mobile')) {
      const mobile = mobileOf(input.mobile);
      if (mobile) changes.mobile = mobile;
      else problems.push(`Mobile "${input.mobile}" is not a valid 10-digit number.`);
    }
    if (has('email')) {
      const email = String(input.email).trim();
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) changes.email = email;
      else problems.push(`Email "${email}" is not valid.`);
    }
    if (has('pan') && !changes.pan) {
      const pan = String(input.pan).trim().toUpperCase();
      const gstin = changes.gstin ?? d.gstin;
      if (!isValidPan(pan)) problems.push(`PAN "${input.pan}" is not valid.`);
      else if (gstin && gstinPan(gstin) !== pan) problems.push(`The PAN ${pan} does not match the GSTIN (PAN ${gstinPan(gstin)}).`);
      else changes.pan = pan;
    }
    if (has('credit_days')) {
      const days = Number(input.credit_days);
      if (company.billWise === false) problems.push('Bill-wise is off in this company: no credit period.');
      else if (Number.isInteger(days) && days >= 0 && days <= 365) changes.creditDays = days;
      else problems.push('Credit period must be whole days (0 to 365).');
    }
  }

  if (type === 'item') {
    if (has('rate')) {
      const rate = Number(input.rate);
      if (!(rate > 0)) problems.push('The selling rate must be more than 0.');
      else if (!found.unit) problems.push(`"${found.name}" has no unit in Tally, so a rate cannot be set. Set its unit in Tally first.`);
      else changes.rate = rate;
    }
    if ((has('hsn') || has('gst_rate')) && company.gst === false) problems.push('GST is off in this company: no HSN / GST rate.');
    else {
      if (has('hsn')) {
        const hsn = String(input.hsn).replace(/\s+/g, '');
        if (/^\d{4,8}$/.test(hsn)) changes.hsn = hsn;
        else problems.push(`HSN code "${input.hsn}" is not valid (4 to 8 digits).`);
      }
      if (has('gst_rate')) {
        const rate = Number(input.gst_rate);
        if (GST_RATES.includes(rate)) changes.gstRate = rate;
        else problems.push(`GST rate ${input.gst_rate}% is not a GST rate (${GST_RATES.join(', ')}).`);
      }
    }
  }

  if (problems.length) fail(problems.join('\n'));
  if (!Object.keys(changes).length) fail(`Nothing to change in "${found.name}" (the values are the same or none was given). Ask the person what to change.`);
  return { type, target: found.name, aliases: found.aliases ?? [], unit: found.unit ?? '', changes, before };
}

// The summary the person checks before replying OK (new value, and the value now when known).
export function editText(e) {
  const b = e.before ?? {};
  const c = e.changes;
  const now = (v) => (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length) ? '' : ` (now: ${Array.isArray(v) ? v.join(', ') : v})`);
  const rows = [
    ['name', 'Name', e.target],
    ['group', e.type === 'item' ? 'Stock group' : ['party', 'ledger', 'group'].includes(e.type) ? 'Group' : 'Under', b.group],
    ['gstin', 'GSTIN', b.gstin],
    ['registrationType', 'GST registration', b.registrationType],
    ['state', 'State', b.state],
    ['address', 'Address', b.address],
    ['pincode', 'PIN code', b.pincode],
    ['mobile', 'Mobile', b.mobile],
    ['email', 'Email', b.email],
    ['pan', 'PAN', b.pan],
    ['creditDays', 'Credit period (days)', b.creditDays],
    ['rate', 'Selling rate', null],
    ['hsn', 'HSN', null],
    ['gstRate', 'GST %', null],
  ];
  const lines = [`✏️ *Change ${TYPES[e.type].label.toLowerCase()}* – ${e.target}`];
  for (const [key, title, was] of rows) {
    if (!(key in c)) continue;
    const value = Array.isArray(c[key]) ? c[key].join(', ') : c[key] === '' ? (key === 'group' ? 'Primary' : '(none)') : c[key];
    lines.push(`${title}: ${key === 'rate' ? `${money(value)} / ${e.unit}` : key === 'gstRate' ? `${value}%` : value}${now(was)}`);
  }
  lines.push('Everything else in this master stays as it is.');
  return lines.join('\n');
}
