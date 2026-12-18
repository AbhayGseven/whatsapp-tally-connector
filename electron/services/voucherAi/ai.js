// Voucher with AI - what is sent to the AI and how its answer is read.
//
// Two parts:
//   - fixed rules + the JSON answer format, per voucher family (in the app, so an edited
//     prompt cannot break the answer format)
//   - the sender's prompt ("business instructions"). Empty = defaultPromptFor(type): the
//     checks for that voucher type (party / ledger / item / quantity / rate / sales or
//     purchase ledger). The prompt box on the screen starts with this text.
// Everything the AI picks is checked against Tally again afterwards.
import { KINDS, familyOf } from './tallyVoucher.js';

const COMMON = `Senders write in English, Hindi or Hinglish, often in several short messages (for example the party first, the details later).
Spelling mistakes, short forms and Hindi words are common: match them to the exact Tally names in the lists.
If no date is written, use today.
Read the WHOLE chat and the CURRENT DRAFT first. Never ask again for anything the sender already gave (party, item, quantity, rate, ledger, amount, cash / bank). Ask only for what is still missing, all of it in ONE short question.`;

// "All voucher types": the sender may make any voucher type Voucher with AI supports.
// The AI first finds out which one (or asks), then the voucher is made exactly like for
// a sender with that one type (that type's default prompt and checks).
export const ALL_TYPES = '*';

const ALL_PROMPT = `This chat can make any of the voucher types in VOUCHER TYPES.
First find out which voucher the sender wants to make:
- Goods sold to a customer, a bill / invoice to a customer: Sales. Goods bought, a supplier's bill: Purchase.
- An order from a customer: Sales Order. An order given to a supplier: Purchase Order.
- Money received from someone: Receipt. Money paid to someone: Payment.
- Cash deposited in / withdrawn from the bank, bank to bank: Contra.
- An adjustment between ledgers: Journal.
- Goods returned by a customer: Credit Note. Goods returned to a supplier: Debit Note.
If the sender wrote which voucher it is, or it is clear from the message, use that type.
If there are several types of the same kind (for example "Sales" and "GST Sales") and the sender did not say which one, ask.
If it is not clear which voucher to make, ask. Never guess.`;

// The default business instructions for one voucher type (shown in the prompt box).
export function defaultPromptFor(base) {
  if (base === ALL_TYPES) return ALL_PROMPT;
  const kind = KINDS[base];
  if (!kind) return COMMON;
  if (kind.family === 'accounts') {
    const how = {
      Receipt: 'Money RECEIVED: the party (or other ledger) who paid is Cr; the Cash or Bank ledger that received it is Dr.',
      Payment: 'Money PAID: the party (or expense ledger) who was paid is Dr; the Cash or Bank ledger that paid is Cr.',
      Contra: 'Cash / bank transfer: the Cash or Bank ledger that receives is Dr, the one that gives is Cr (deposit, withdrawal, bank to bank).',
      Journal: 'Adjustment entry: the ledgers that are debited are Dr, the ones that are credited are Cr.',
      Memorandum: 'Memo entry: the ledgers that are debited are Dr, the ones that are credited are Cr.',
    }[base];
    return `${COMMON}

This chat makes ${base} vouchers.
${how}

Before the voucher is created, check:
1. Every ledger is in LEDGERS (exact name). If a ledger is not there, ask for the correct name.
2. Cash or bank: if the sender did not say how the money was paid / received (cash, which bank), ask. "Cash", "nakad", "UPI", "NEFT", "cheque" or a bank name already answers this: do not ask again.
3. Every amount is a number greater than 0, and the Dr total equals the Cr total. Amounts like "5k", "1.5 lakh", "₹5,000" are amounts: read them, do not ask again.
4. If only one amount is written, it is the amount of both sides.
5. If anything is missing or unclear, ask one short, polite question in the sender's language.`;
  }
  const partyWord = kind.ledger === 'sales' ? 'customer' : 'supplier';
  const ledgerWord = kind.ledger === 'sales' ? 'SALES LEDGERS' : 'PURCHASE LEDGERS';
  const rateWord = kind.ledger === 'sales' ? 'selling rate' : 'purchase rate';
  return `${COMMON}

This chat makes ${base} vouchers.

Before the voucher is created, check:
1. Party: the ${partyWord} name must be in PARTIES (exact name). If it is not there, ask for the correct name.
2. Items: every item must be in ITEMS (exact name), with a quantity in the item's unit. If an item is not there or the quantity is missing, ask. "10 pcs", "10 nag", "5 kg", "2 dozen", "10 x 100" are quantities: do not ask again.
3. Rate: use the ${rateWord} written in the message ("@100", "100 rs", "rate 100", "100/pc", "10 x 100" = qty 10 at rate 100). If no rate is written, leave it null and do NOT ask for it: the app takes the rate set in Tally for that item, and asks the sender itself only if Tally has none. A null rate in the CURRENT DRAFT is not missing.
4. ${kind.ledger === 'sales' ? 'Sales' : 'Purchase'} ledger: choose the right ledger from ${ledgerWord} (for example by GST rate, local / interstate, or what the sender says). If there is only one, use it. If you cannot tell, ask.
5. If anything is missing or unclear, ask one short, polite question in the sender's language.`;
}

const FORMAT = {
  items: `{"action":"voucher|ask|cancel|ignore","party":"","ledger":"sales / purchase ledger","date":"YYYY-MM-DD or empty","items":[{"name":"","qty":0,"rate":null}],"narration":"","question":"","summary":"one line: what you understood"}`,
  accounts: `{"action":"voucher|ask|cancel|ignore","date":"YYYY-MM-DD or empty","entries":[{"ledger":"","type":"Dr|Cr","amount":0}],"narration":"","question":"","summary":"one line: what you understood"}`,
};

export function systemPrompt({ voucherType, base, prompt }) {
  const family = familyOf(base) ?? 'items';
  const lists = family === 'items' ? 'PARTIES, ITEMS and the SALES / PURCHASE LEDGERS' : 'LEDGERS (with their group)';
  const complete =
    family === 'items'
      ? 'the party, the sales / purchase ledger and every item with its quantity are known'
      : 'every ledger line with Dr / Cr and amount is known and the Dr total equals the Cr total';
  return `You prepare ONE TallyPrime voucher of type "${voucherType}" (${base}) from a WhatsApp chat.

You get ${lists} (the exact names in Tally), the CURRENT DRAFT (what is already known, may be empty) and the CHAT: earlier messages are marked [OLD], the messages to handle now are marked [NEW]. Lines from "Business" are replies we already sent.

Rules:
1. Combine the CURRENT DRAFT, the [OLD] and the [NEW] messages: details often come in parts. Newer messages override older ones; keep what is already known.
2. Use the EXACT names from the lists. If nothing matches, write the name as the sender wrote it - never choose a different one.
3. Never invent quantities, rates or amounts. A rate that is not written is null - that is fine: the app fills it from Tally, so never ask for a rate (a null rate is NOT missing).
4. If something needed is missing or unclear: action "ask", with ONE short question in the sender's language covering everything still missing (and everything known so far in the other fields). Never ask for anything already given in the CURRENT DRAFT or the chat.
5. When ${complete}: action "voucher" (do not ask for extra details such as narration, rate or confirmation - the app asks for confirmation itself).
6. If the sender cancels ("cancel", "rehne do", "mat banao", "nahi chahiye"): action "cancel".
7. Greetings, thanks and messages that are not about a voucher while the draft is empty: action "ignore".
8. Photos: a message marked (photo) comes with a picture attached below (an order list, bill, slip or screenshot, printed or handwritten). Read the details from it exactly like a typed message and match the names to the lists. Text written by the sender overrides the photo. Never guess a name or number you cannot read clearly: ask for it. A photo that is not about a voucher (selfie, forward, meme) is treated like a greeting.

Answer ONLY with JSON:
${FORMAT[family]}

BUSINESS INSTRUCTIONS:
${prompt || defaultPromptFor(base)}`;
}

const MAX_MASTER_LINES = 3000;
const at = (ms) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');

// The text saved for a photo sent without a caption.
export const PHOTO_TEXT = '[photo]';

const lineOf = (m, mark) => {
  const who =
    m.direction === 'out' ? 'Business' : [m.senderName, m.senderNumber ? `+${m.senderNumber}` : null].filter(Boolean).join(' ') || 'Sender';
  const text = m.mediaPath ? (m.text === PHOTO_TEXT ? '(photo)' : `(photo) ${m.text}`) : m.text;
  return `[${mark}] ${at(m.createdAt)} ${who}: ${text}`;
};

const list = (rows, fmt) => rows.slice(0, MAX_MASTER_LINES).map(fmt).join('\n') || '(none)';

// -> [{ role, content }] for the chat completions API.
// images: data URLs of the photos in the NEW messages (sent with the text; old photos are
// not sent again - what was read from them is in the draft).
// tallyError: Tally refused the last try of this voucher (the sender was asked about it).
export function buildMessages({ voucherType, base, prompt, masters, draft, history, newMessages, today, images = [], tallyError = '' }) {
  const kind = KINDS[base];
  const parts = [`VOUCHER TYPE: ${voucherType} (${base})`, `TODAY: ${today}`];
  if (kind?.family === 'accounts') {
    parts.push(`LEDGERS:\n${list(masters.ledgers ?? [], (l) => `- ${l.name}${l.group ? ` [${l.group}]` : ''}`)}`);
  } else {
    const ledgers = kind?.ledger === 'purchase' ? masters.purchaseLedgers : masters.salesLedgers;
    parts.push(
      `PARTIES:\n${list(masters.parties, (p) => `- ${p.name}`)}`,
      `ITEMS:\n${list(masters.items, (i) => `- ${i.name}${i.unit ? ` (unit ${i.unit})` : ''}`)}`,
      `${kind?.ledger === 'purchase' ? 'PURCHASE' : 'SALES'} LEDGERS:\n${list(ledgers ?? [], (l) => `- ${l}`)}`,
    );
  }
  if (tallyError) {
    parts.push(
      `TALLY REFUSED THE LAST TRY OF THIS VOUCHER: ${tallyError}\nThe sender was asked about it. Use the answer to fix the voucher.`,
    );
  }
  parts.push(
    `CURRENT DRAFT:\n${draft ? JSON.stringify(draft) : '(empty)'}`,
    `CHAT:\n${[...history.map((m) => lineOf(m, 'OLD')), ...newMessages.map((m) => lineOf(m, 'NEW'))].join('\n')}`,
  );
  if (images.length) parts.push(`PHOTOS: ${images.length} photo(s) from the [NEW] messages are attached below.`);
  const text = parts.join('\n\n');
  return [
    { role: 'system', content: systemPrompt({ voucherType, base, prompt }) },
    {
      role: 'user',
      content: images.length ? [{ type: 'text', text }, ...images.map((url) => ({ type: 'image_url', image_url: { url, detail: 'high' } }))] : text,
    },
  ];
}

// ---------------------------------------------------------------- "All": which voucher type

// -> [{ role, content }]: which voucher type the sender wants. types: [{ name, base }].
export function typeMessages({ types, prompt, history, newMessages, today }) {
  const system = `You find out which TallyPrime voucher type a sender wants to make from a WhatsApp chat (the voucher details are read later).

You get VOUCHER TYPES (the exact names in Tally, with their kind) and the CHAT: earlier messages are marked [OLD], the messages to handle now are marked [NEW]. Lines from "Business" are replies we already sent.

Rules:
1. When you know the voucher type: action "type" with the EXACT name from VOUCHER TYPES in "voucherType".
2. When it is not clear: action "ask" with ONE short question in the sender's language asking which voucher to make (the app adds the numbered list of types below your question).
3. If the sender cancels ("cancel", "rehne do", "mat banao", "nahi chahiye"): action "cancel".
4. Greetings, thanks and messages that are not about a voucher: action "ignore".

Answer ONLY with JSON:
{"action":"type|ask|cancel|ignore","voucherType":"","question":"","summary":"one line: what you understood"}

BUSINESS INSTRUCTIONS:
${prompt || ALL_PROMPT}`;
  const text = [
    `VOUCHER TYPES:\n${types.map((t) => `- ${t.name}${t.name !== t.base ? ` (${t.base})` : ''}`).join('\n') || '(none)'}`,
    `TODAY: ${today}`,
    `CHAT:\n${[...history.map((m) => lineOf(m, 'OLD')), ...newMessages.map((m) => lineOf(m, 'NEW'))].join('\n')}`,
  ].join('\n\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: text },
  ];
}

export function parseTypeAnswer(text) {
  const raw = String(text ?? '').trim();
  let data = null;
  try {
    data = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    const m = raw.match(/\{[\s\S]*\}/);
    try {
      data = m ? JSON.parse(m[0]) : null;
    } catch {
      data = null;
    }
  }
  if (!data || typeof data !== 'object') throw new Error('The AI did not answer in the expected format.');
  const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  return {
    action: ['type', 'ask', 'cancel', 'ignore'].includes(data.action) ? data.action : 'ask',
    voucherType: str(data.voucherType, 200),
    question: str(data.question, 300),
    summary: str(data.summary, 300),
  };
}

// ---------------------------------------------------------------- the answer

const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/[^0-9.-]/g, ''));
  return Number.isFinite(n) ? n : null;
};

export function parseAnswer(text) {
  const raw = String(text ?? '').trim();
  let data;
  try {
    data = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    const m = raw.match(/\{[\s\S]*\}/);
    try {
      data = m ? JSON.parse(m[0]) : null;
    } catch {
      data = null;
    }
  }
  if (!data || typeof data !== 'object') throw new Error('The AI did not answer in the expected format.');
  const action = ['voucher', 'ask', 'cancel', 'ignore'].includes(data.action) ? data.action : 'ask';
  const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const date = /^\d{4}-\d{2}-\d{2}$/.test(str(data.date, 10)) ? str(data.date, 10) : '';
  const items = (Array.isArray(data.items) ? data.items : [])
    .map((i) => ({ name: str(i?.name, 200), qty: num(i?.qty), rate: num(i?.rate) }))
    .filter((i) => i.name);
  const entries = (Array.isArray(data.entries) ? data.entries : [])
    .map((e) => {
      const t = str(e?.type, 6).toLowerCase();
      return { ledger: str(e?.ledger, 200), type: t.startsWith('d') ? 'Dr' : t.startsWith('c') ? 'Cr' : '', amount: num(e?.amount) };
    })
    .filter((e) => e.ledger);
  return {
    action,
    party: str(data.party, 200),
    ledger: str(data.ledger, 200),
    date,
    items,
    entries,
    narration: str(data.narration, 300),
    question: str(data.question, 500),
    summary: str(data.summary, 300),
  };
}

// ---------------------------------------------------------------- Tally refused the voucher

// -> [{ role, content }]: can the sender fix what Tally refused (then one question), or only
// the office?
export function rejectionMessages({ voucherType, error, draft, chat = [] }) {
  const system = `A TallyPrime voucher of type "${voucherType}" was prepared from a WhatsApp chat, but Tally REFUSED to create it with the error below.

Decide who can fix it:
- The SENDER, by giving a detail: for example the correct item / party / ledger name, a quantity, a rate, a date. Then action "ask" with ONE short, polite question in the sender's language (see the CHAT).
- Only the OFFICE, in Tally: a ledger / item / godown / GST / company setting, a locked or closed period, a missing master. Then action "office" with a one-line reason.
Never use technical words (XML, TDL, import). Never ask for anything the draft already has right.

Answer ONLY with JSON:
{"action":"ask|office","question":"","reason":""}`;
  const parts = [`TALLY ERROR: ${error}`, `DRAFT:\n${JSON.stringify(draft ?? {})}`];
  parts.push(`CHAT:\n${chat.map((m) => lineOf(m, 'OLD')).join('\n') || '(none)'}`);
  return [
    { role: 'system', content: system },
    { role: 'user', content: parts.join('\n\n') },
  ];
}

export function parseRejectionAnswer(text) {
  const raw = String(text ?? '').trim();
  let data = null;
  try {
    data = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    const m = raw.match(/\{[\s\S]*\}/);
    try {
      data = m ? JSON.parse(m[0]) : null;
    } catch {
      data = null;
    }
  }
  const question = typeof data?.question === 'string' ? data.question.trim().slice(0, 500) : '';
  const reason = typeof data?.reason === 'string' ? data.reason.trim().slice(0, 300) : '';
  // Anything but a clear question goes to the office.
  return data?.action === 'ask' && question ? { action: 'ask', question, reason } : { action: 'office', question: '', reason };
}

// ---------------------------------------------------------------- names

const key = (s) =>
  String(s ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9ऀ-ॿ]+/g, '');

// Exact Tally name for what the AI wrote (case, spaces and punctuation ignored), or null.
export function findName(names, name) {
  const k = key(name);
  if (!k) return null;
  const lower = String(name).trim().toLowerCase();
  return names.find((n) => n.toLowerCase() === lower) ?? names.find((n) => key(n) === k) ?? null;
}

// Up to `limit` Tally names that look like `name` (for "did you mean ...?").
export function similarNames(names, name, limit = 3) {
  const k = key(name);
  if (!k) return [];
  const words = String(name)
    .toLowerCase()
    .split(/[^a-z0-9ऀ-ॿ]+/)
    .filter((w) => w.length >= 3);
  const scored = [];
  for (const n of names) {
    const nk = key(n);
    let score = 0;
    if (nk.includes(k) || k.includes(nk)) score += 5;
    for (const w of words) if (nk.includes(w)) score += 2;
    if (nk.slice(0, 3) === k.slice(0, 3)) score += 1;
    if (score > 0) scored.push({ n, score });
  }
  return scored
    .sort((a, b) => b.score - a.score || a.n.localeCompare(b.n))
    .slice(0, limit)
    .map((s) => s.n);
}
