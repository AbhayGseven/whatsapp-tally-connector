// Master with AI - what is sent to the AI and how its answer is read.
//
// Two parts (like Voucher with AI):
//   - fixed rules + the JSON answer format (in the app, so an edited prompt cannot break it)
//   - the sender's prompt ("business instructions"); empty = DEFAULT_PROMPT.
// One answer may hold SEVERAL masters (a list in one message, or details for masters that
// are already open). Everything the AI gives is checked again by the app (names, groups,
// units, GSTIN, state, duplicates) before anything is created in Tally.
import { STATE_NAMES, TYPES } from './tallyMaster.js';

export const MAX_MASTERS = 10;

export const DEFAULT_PROMPT = `Senders write in English, Hindi or Hinglish, often in several short messages.
Read the WHOLE chat and the OPEN MASTERS first. Never ask again for anything already given. Ask only for what is still missing, all of it in ONE short question per master.
Follow TallyPrime's own Create screens: fill what Tally needs; optional details only when the sender gives them.

Party ledger (customer / supplier):
1. Name: exactly as the sender writes the firm name (keep "Pvt Ltd", "& Co" etc.). Do not change spellings.
2. Group: a customer / buyer / debtor goes under Sundry Debtors, a supplier / vendor / creditor under Sundry Creditors (or a sub-group of them from the GROUPS lists if the sender names one). If you cannot tell, ask "customer or supplier?".
3. GST on: GSTIN (15 characters) if given - the state comes from it. Without GSTIN the party is "Unregistered/Consumer": then ask for the state. GST off: no GSTIN; state only if given.
4. Address, PIN code, mobile, email, PAN, credit period in days: fill them if given; do not ask for them.

Other ledger (expense, income, bank, cash, tax, capital, loan, asset ...):
1. Name as written; group from GROUPS (for example Indirect Expenses, Direct Expenses, Indirect Incomes, Sales Accounts, Purchase Accounts, Bank Accounts, Duties & Taxes). If unclear, ask for the group.
2. GST tax ledger (CGST / SGST / UTGST / IGST / Cess) under Duties & Taxes: dutyHead = Central Tax / State Tax / Integrated Tax / Cess; gstRate = its percentage if given.
3. Sales / purchase ledger: supplyType Goods or Services only if the sender says it.

Stock item:
1. Name as written; unit from UNITS (bag, Nos, Pcs, kg ...). "1 unit", "default unit", "per piece" are not unit names: use the matching unit from UNITS (the only one if UNITS has one). If the unit is missing or not in UNITS, ask.
2. Stock group from STOCK GROUPS if given (else Primary); stock category if given. HSN code, GST rate % and selling rate if given; do not ask for them.

Group: name + "group" = the parent group from GROUPS (a new primary group cannot be made here). Ask for the parent group if not given.
Stock group / stock category / godown: name; "group" = the parent from its list if given (else Primary).
Unit: "name" = the symbol (kg, Nos, Box); formalName (Kilogram, Numbers ...) and decimals (0-4) if given, else 0.
Cost category: name only. Cost centre: name; "category" from COST CATEGORIES (ask if there are several and none was said); "group" = parent cost centre if given.`;

const ITEM = `{"ref":"","action":"master|alter|ask|cancel|ignore","target":"","type":"party|ledger|item|group|stockGroup|stockCategory|unit|godown|costCategory|costCentre","name":"","group":"","category":"","gstin":"","registrationType":"Regular|Composition|Unregistered/Consumer|","state":"","address":["line 1","line 2"],"pincode":"","mobile":"","email":"","pan":"","creditDays":null,"unit":"","hsn":"","gstRate":null,"rate":null,"dutyHead":"","supplyType":"","formalName":"","decimals":null,"question":"","summary":"one line: what you understood"}`;
const FORMAT = `{"masters":[${ITEM}]}`;

const EDIT_RULE = (canEdit) =>
  canEdit
    ? `12. EDIT an existing master ("Sharma Traders ka address badlo", "Cement ka rate 400 karo", "Rent ka naam Office Rent karo"): action "alter", "type" = its type, "target" = its name as the sender writes it, and ONLY the fields to change ("name" = the new name only when renaming, "group" = the new group / parent only when moving). Fields that can change: party - name, group, gstin, registrationType, state, address, pincode, mobile, email, pan, creditDays; stock item - name, group (stock group), rate (selling price), hsn, gstRate; other masters - name, group. Anything else, and every DELETE / remove request, is ignored: no item for it.`
    : `12. Never change or delete an existing master: this chat only makes NEW masters. A message that asks to edit / alter / rename / change / delete / remove an existing master ("Sharma Traders ka GSTIN badlo", "Rent ledger delete karo") is ignored: no item for it (never make it a new master).`;

export function systemPrompt({ types, prompt, canEdit = false }) {
  const allowed = types.map((t) => `${t} (${TYPES[t].label})`).join(', ');
  return `You prepare TallyPrime masters from a WhatsApp chat. Allowed master types: ${allowed}.

You get the COMPANY features, the lists in Tally (GROUPS, UNITS ...), the OPEN MASTERS (already started, each with its code, may be none) and the CHAT: earlier messages are marked [OLD], the messages to handle now are marked [NEW]. Lines from "Business" are replies we already sent.

Rules:
1. Answer with one item in "masters" per master the [NEW] messages are about: several masters in one message ("ledgers Rent, Electricity and Telephone under Indirect Expenses") are several items (at most ${MAX_MASTERS}).
2. "ref": the code of the OPEN MASTER an item is about (more details, a change, a cancel), else "" for a new master. A message starting with "[reply to MAI-000003]" is a WhatsApp reply to our message about that master: it is about MAI-000003 only. Leave out open masters the [NEW] messages do not touch. Details for "all" / "teeno" / "sab" are for every open master they fit.
3. Combine the open master's details, the [OLD] and the [NEW] messages: details often come in parts. Newer messages override older ones; keep what is already known.
4. "type": party = a customer or supplier ledger; ledger = any other ledger; the other types as named. Only the allowed types.
5. Use the EXACT names from the lists (group, unit, stock group, category, godown, cost centre). If nothing matches, write it as the sender wrote it - never choose a different one.
6. Never invent a GSTIN, PAN, mobile, address, HSN or rate. Leave a field empty ("" or null) when it was not given. From a GSTIN only the state and PAN can be known (the app fills them); the firm name and address cannot be looked up - if the sender asks for that, say so in "question" and go on with what is known.
7. State: one of the Indian state names (${STATE_NAMES.length} states / UTs, e.g. Delhi, Uttar Pradesh, Maharashtra).
8. If something a master needs is missing or unclear: action "ask", with ONE short question in the sender's language (and everything known so far in the other fields). Never ask for anything already given.
9. When the type, the name and what that type needs are known: action "master" (do not ask for optional details or confirmation - the app asks for confirmation itself).
10. If the sender cancels ("cancel", "rehne do", "mat banao", "nahi chahiye"): action "cancel" for that master (ref).
11. Greetings, thanks and messages that are not about a master: {"masters":[]}.
${EDIT_RULE(canEdit)}

Answer ONLY with JSON:
${FORMAT}

BUSINESS INSTRUCTIONS:
${prompt || DEFAULT_PROMPT}`;
}

const MAX_LINES = 1500;
const at = (ms) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
const lineOf = (m, mark) => {
  const who =
    m.direction === 'out' ? 'Business' : [m.senderName, m.senderNumber ? `+${m.senderNumber}` : null].filter(Boolean).join(' ') || 'Sender';
  return `[${mark}] ${at(m.createdAt)} ${who}: ${m.text}`;
};
const list = (rows, fmt) => rows.slice(0, MAX_LINES).map(fmt).join('\n') || '(none)';
const onOff = (v) => (v === false ? 'off' : 'on');

// open: [{ code, status, question, draft }] (draft = the known details).
// -> [{ role, content }] for the chat completions API. The lists of existing ledgers /
// items are NOT sent (they can be long, and the app checks duplicates itself).
export function buildMessages({ types, prompt, canEdit = false, masters, open = [], draft = null, history, newMessages, today }) {
  const has = (...t) => t.some((x) => types.includes(x));
  const c = masters.company ?? {};
  const parts = [
    `ALLOWED TYPES: ${types.join(', ')}`,
    `TODAY: ${today}`,
    `COMPANY: GST ${onOff(c.gst)}; bill-wise ${onOff(c.billWise)}; inventory ${onOff(c.inventory)}; cost centres ${onOff(c.costCentres)}${c.state ? `; state ${c.state}` : ''}`,
  ];
  if (has('party', 'ledger', 'group')) {
    // Grouped under headings (not "Name [customers]"): the AI copies a group name exactly.
    const groups = masters.groups ?? [];
    const of = (kind) => list(groups.filter((g) => (g.party ?? null) === kind), (g) => `- ${g.name}`);
    parts.push(
      `GROUPS - customers (Sundry Debtors and its sub-groups):\n${of('debtor')}`,
      `GROUPS - suppliers (Sundry Creditors and its sub-groups):\n${of('creditor')}`,
      `GROUPS - other:\n${of(null)}`,
    );
  }
  if (has('item', 'stockGroup')) parts.push(`STOCK GROUPS:\n${list(masters.stockGroups ?? [], (g) => `- ${g.name}`)}`);
  if (has('item', 'unit')) parts.push(`UNITS:\n${list(masters.units ?? [], (u) => `- ${typeof u === 'string' ? u : u.name}`)}`);
  if (has('item', 'stockCategory')) parts.push(`STOCK CATEGORIES:\n${list(masters.stockCategories ?? [], (g) => `- ${g.name}`)}`);
  if (has('godown')) parts.push(`GODOWNS:\n${list(masters.godowns ?? [], (g) => `- ${g.name}`)}`);
  if (has('costCategory', 'costCentre')) parts.push(`COST CATEGORIES:\n${list(masters.costCategories ?? [], (g) => `- ${g.name}`)}`);
  if (has('costCentre')) parts.push(`COST CENTRES:\n${list(masters.costCentres ?? [], (g) => `- ${g.name}${g.category ? ` (category ${g.category})` : ''}`)}`);
  // Older callers pass one draft.
  const opened = open.length ? open : draft ? [{ code: '', status: 'collecting', question: '', draft }] : [];
  const openText = opened
    .map((o) => {
      const state = o.status === 'confirming' ? 'waiting for OK' : `waiting for details${o.question ? `: ${o.question.split('\n').slice(0, 3).join(' ')}` : ''}`;
      return `- ${o.code || '(open)'} - ${state}\n  ${JSON.stringify(o.draft ?? {})}`;
    })
    .join('\n');
  parts.push(
    `OPEN MASTERS:\n${openText || '(none)'}`,
    `CHAT:\n${[...history.map((m) => lineOf(m, 'OLD')), ...newMessages.map((m) => lineOf(m, 'NEW'))].join('\n')}`,
  );
  return [
    { role: 'system', content: systemPrompt({ types, prompt, canEdit }) },
    { role: 'user', content: parts.join('\n\n') },
  ];
}

// ---------------------------------------------------------------- the answer

const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/[^0-9.-]/g, ''));
  return Number.isFinite(n) ? n : null;
};

const TYPE_NAMES = Object.keys(TYPES);

function readItem(data) {
  const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : typeof v === 'number' ? String(v).slice(0, max) : '');
  const action = ['master', 'alter', 'ask', 'cancel', 'ignore'].includes(data.action) ? data.action : 'ask';
  const type = TYPE_NAMES.find((t) => t.toLowerCase() === String(data.type ?? '').toLowerCase()) ?? '';
  const address = (Array.isArray(data.address) ? data.address : typeof data.address === 'string' ? data.address.split(/\n|,(?=\s*\S)/) : [])
    .map((a) => str(a, 120))
    .filter(Boolean)
    .slice(0, 4);
  const supply = str(data.supplyType, 20);
  return {
    ref: str(data.ref, 20).toUpperCase(),
    target: str(data.target, 150),
    action,
    type,
    // Fields the sender actually gave (for an edit only these change).
    given: Object.keys(data).filter((k) => data[k] !== null && data[k] !== '' && !(Array.isArray(data[k]) && !data[k].length)),
    name: str(data.name, 150),
    group: str(data.group, 150),
    category: str(data.category, 150),
    gstin: str(data.gstin, 20).toUpperCase().replace(/\s+/g, ''),
    registrationType: str(data.registrationType, 30),
    state: str(data.state, 60),
    address,
    pincode: str(data.pincode, 10).replace(/\s+/g, ''),
    mobile: str(data.mobile, 20),
    email: str(data.email, 120),
    pan: str(data.pan, 12).toUpperCase().replace(/\s+/g, ''),
    creditDays: num(data.creditDays),
    unit: str(data.unit, 40),
    hsn: str(data.hsn, 12).replace(/\s+/g, ''),
    gstRate: num(data.gstRate),
    rate: num(data.rate),
    dutyHead: str(data.dutyHead, 30),
    supplyType: /^goods$/i.test(supply) ? 'Goods' : /^services$/i.test(supply) ? 'Services' : '',
    formalName: str(data.formalName, 60),
    decimals: num(data.decimals),
    question: str(data.question, 500),
    summary: str(data.summary, 300),
  };
}

function readJson(text) {
  const raw = String(text ?? '').trim();
  try {
    return JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    const m = raw.match(/\{[\s\S]*\}/);
    try {
      return m ? JSON.parse(m[0]) : null;
    } catch {
      return null;
    }
  }
}

// -> [item] (empty = nothing about a master). An answer with one master (no "masters" list)
// is read as a list of one.
export function parseAnswers(text) {
  const data = readJson(text);
  if (!data || typeof data !== 'object') throw new Error('The AI did not answer in the expected format.');
  const items = Array.isArray(data.masters) ? data.masters : Array.isArray(data) ? data : [data];
  return items
    .filter((d) => d && typeof d === 'object')
    .map(readItem)
    .slice(0, MAX_MASTERS);
}

// One master (the first).
export function parseAnswer(text) {
  const data = readJson(text);
  if (!data || typeof data !== 'object') throw new Error('The AI did not answer in the expected format.');
  const first = Array.isArray(data.masters) ? data.masters[0] : data;
  return readItem(first && typeof first === 'object' ? first : {});
}
