// Customer Requests with AI - the customer's answer to the menu (no AI: "1", "2", "1 3 months")
// and the numbers / group IDs written in a Ledger.
import { normalizePhone } from '../voucherApproval/rules.js';

// ---------------------------------------------------------------- the answer to the menu

// The options of the menu: 1 = ledger statement, 2 = sales invoices (bills).
export const OPTIONS = Object.freeze({ 1: 'ledger', 2: 'invoice' });

const MONTH_WORDS = '(?:months?|mahine|mahina|mahino|mahinon|mnths?|mths?|mon|m)';
// The option, then (after a space or ".", ")", ":", "-") the months: "1", "1.", "2 3", "2 - 3 months".
// "13" / "12" (no space) are not "1 + 3 months".
const CHOICE = new RegExp(`^([12])(?:\\s*[.):-]?|(?:\\s*[.):-]\\s*|\\s+)(\\d{1,3})\\s*${MONTH_WORDS}?)$`);

// An option may also be sent by its name: "ledger statement", "ledger status", "bill",
// "sales invoice", "mera ledger bhejo", "ledger statement of 3 months", "2 sales invoice".
const OPTION_NAMES = {
  1: ['ledger statement', 'ledger status', 'ledger', 'ledgar', 'leger', 'statement', 'account statement', 'statement of account', 'ledger report', 'ledger stmt', 'khata', 'khaata', 'hisab', 'hisaab'],
  2: ['sales invoice', 'sales invoices', 'sales invoice bill', 'invoice', 'invoices', 'bill', 'bills', 'sales bill', 'sales bills', 'invoice bill', 'invoices bills'],
};
// Words around the name that do not change what is asked for.
const FILLER_WORDS = new Set(['please', 'pls', 'plz', 'kindly', 'send', 'share', 'give', 'need', 'want', 'bhejo', 'bhej', 'bhejiye', 'bhejna', 'bhejdo', 'do', 'dedo', 'de', 'dijiye', 'dena', 'chahiye', 'chaiye', 'chahie', 'mujhe', 'muje', 'hame', 'hamein', 'mera', 'meri', 'mere', 'hamara', 'hamari', 'my', 'me', 'i', 'of', 'for', 'the', 'a', 'last', 'pichle', 'pichhle', 'previous', 'ka', 'ki', 'ke', 'sir', 'ji', 'bhai', 'bhaiya', 'option', 'no', 'number', 'only', 'sirf', 'bas', 'and', 'aur', 'wala', 'vala', 'wali', 'vali', 'wale', 'vale', 'ka', 'tak', 'in', 'from', 'se', 'past', 'recent']);
const MONTH_WORD = new RegExp(`^${MONTH_WORDS}$`);
const MONTH_TOKEN = new RegExp(`^(\\d{1,3})${MONTH_WORDS}$`);
// "1 saal" / "2 years" = 12 / 24 months.
const YEAR_WORDS = '(?:years?|yrs?|saal|sal|varsh)';
const YEAR_WORD = new RegExp(`^${YEAR_WORDS}$`);
const YEAR_TOKEN = new RegExp(`^(\\d{1,2})${YEAR_WORDS}$`);

// "1 of 3 month only", "1 last 6 month", "2 for 1 saal", "1 and statement chaiye 6 month ka":
// the option number, a period and words that do not change it. The number and a name that
// disagree ("1 bill bhejo") are not understood.
function optionByName(t) {
  const words = t.replace(/[(),.!?:;/-]+/g, ' ').split(' ').filter(Boolean);
  let lead = null;
  if (words[0] === '1' || words[0] === '2') lead = Number(words.shift());
  let months = null;
  const rest = [];
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    const joined = w.match(MONTH_TOKEN);
    if (joined) {
      months = Number(joined[1]);
      continue;
    }
    const joinedYears = w.match(YEAR_TOKEN);
    if (joinedYears) {
      months = Number(joinedYears[1]) * 12;
      continue;
    }
    if (/^\d{1,3}$/.test(w) && MONTH_WORD.test(words[i + 1] ?? '')) {
      months = Number(w);
      i += 1;
      continue;
    }
    if (/^\d{1,2}$/.test(w) && YEAR_WORD.test(words[i + 1] ?? '')) {
      months = Number(w) * 12;
      i += 1;
      continue;
    }
    if (/\d/.test(w)) return lead ? { invalid: true } : null; // "bill 45": a number, not a period
    if (!FILLER_WORDS.has(w)) rest.push(w);
  }
  const phrase = rest.join(' ');
  // "1 of 3 month only": only the number and the period.
  if (lead && !phrase) return months === 0 ? { invalid: true } : { option: lead, months };
  const option = [1, 2].find((n) => OPTION_NAMES[n].includes(phrase)) ?? null;
  if (!option || (lead && lead !== option)) return lead ? { invalid: true } : null;
  if (months === 0) return { invalid: true };
  return { option, months, byName: true };
}

// "1" -> { option: 1, months: null }; "2 3 months" / "2 - 3 mahine" / "1) 6" -> { option, months };
// "ledger statement" / "bill 6 months" -> { option, months, byName: true }; a message that
// starts with 1 / 2 but says more -> { invalid: true }; anything else -> null.
export function menuChoice(text) {
  const t = String(text ?? '')
    .toLowerCase()
    .replace(/[*_~]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!]+$/, '');
  if (!t) return null;
  const m = t.match(CHOICE);
  if (m) {
    const months = m[2] === undefined ? null : Number(m[2]);
    if (months === 0) return { invalid: true };
    return { option: Number(m[1]), months };
  }
  const named = optionByName(t);
  if (named) return named;
  return /^[12]\b/.test(t) ? { invalid: true } : null;
}

// In a group the menu is sent only when someone asks for it (not after every message).
export const GROUP_TRIGGER = /\b(menu|options?|ledger|ledgar|statement|khata|khaata|hisab|hisaab|bills?|invoices?|report|balance|baaki|baki)\b/i;

// ---------------------------------------------------------------- statement period

const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;

// -> { from: 'YYYYMMDD', to: 'YYYYMMDD' }. Default: the current financial year (1 April).
// Own dates (read by the AI): request.from / request.to.
export function statementPeriod(request, nowMs) {
  const now = new Date(nowMs);
  const to = ymd(now);
  if (/^\d{8}$/.test(request?.from ?? '')) return { from: request.from, to: /^\d{8}$/.test(request?.to ?? '') && request.to < to ? request.to : to };
  if (request?.all) return { from: '19000101', to };
  if (request?.months === 0) return { from: `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}01`, to };
  if (request?.months > 0) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - request.months, now.getUTCDate()));
    return { from: ymd(d), to };
  }
  const year = now.getUTCMonth() >= 3 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
  return { from: `${year}0401`, to };
}

// ---------------------------------------------------------------- numbers in a ledger

// A WhatsApp group ID: "120363000000000001@g.us", old style "919812345678-1612345678@g.us",
// or the bare new-style number "120363000000000001".
const GROUP_ID = /(\d{6,}(?:-\d{6,})?)@g\.us/gi;
const BARE_GROUP = /\b(120363\d{9,})\b/g;

// Text of the ledger's mobile / phone fields -> [{ kind: 'number' | 'group', target }].
// Several numbers may be written in one field: "98765 43210, 91234-56789 / +91 99999 88888".
export function contactsIn(text) {
  const out = [];
  const add = (kind, target) => {
    if (target && !out.some((c) => c.kind === kind && c.target === target)) out.push({ kind, target });
  };
  let rest = String(text ?? '');
  rest = rest.replace(GROUP_ID, (_, id) => {
    add('group', `${id}@g.us`);
    return ' , ';
  });
  rest = rest.replace(BARE_GROUP, (_, id) => {
    add('group', `${id}@g.us`);
    return ' , ';
  });
  for (const part of rest.split(/[,;/|\n]|\s{2,}|\bor\b|\band\b/i)) {
    const digits = part.replace(/\D/g, '');
    if (!digits) continue;
    const whole = digits.length <= 13 ? normalizePhone(part) : null;
    if (whole) {
      add('number', whole);
      continue;
    }
    // Two numbers with one space between them: each on its own.
    for (const token of part.split(/\s+/)) {
      const phone = normalizePhone(token);
      if (phone) add('number', phone);
    }
  }
  return out;
}
