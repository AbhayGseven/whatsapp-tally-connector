// Reports with AI - the answer to the menu, read by rules (no AI):
//   1 Profit & Loss ("1", "1 6", "1 last 6 months", "p&l 1 saal")
//   2 Balance Sheet ("2", "balance sheet")
//   3 Stock level   ("3" = all items, "3 cement" / "stock cement" = items matching "cement")
//   4 Sales bills   ("4" = bill-wise list of the default period, "4 3 months" / "bills 3 months" =
//                    that period, "4 245" / "bill 245" / "invoice no. A/245" = one bill)
//   5 Customer ledger ("5 sharma" / "ledger sharma" = the ledger statement of the party matching
//                    "sharma", "5 sharma 3 months" = of 3 months; "5" alone: the name is asked for)

export const OPTIONS = Object.freeze({ 1: 'pl', 2: 'bs', 3: 'stock', 4: 'bill', 5: 'ledger' });

const MONTH_WORD = /^(?:months?|mahine|mahina|mahino|mahinon|mnths?|mths?|mon|m)$/;
const MONTH_TOKEN = /^(\d{1,3})(?:months?|mahine|mahina|mnths?|mths?|m)$/;
const YEAR_WORD = /^(?:years?|yrs?|saal|sal|varsh)$/;
const YEAR_TOKEN = /^(\d{1,2})(?:years?|yrs?|saal|sal)$/;
// Words that do not change what is asked for.
const FILLER = new Set([
  'please', 'pls', 'plz', 'kindly', 'send', 'share', 'give', 'show', 'need', 'want', 'bhejo', 'bhej', 'bhejiye', 'bhejna', 'bhejdo', 'do', 'dedo',
  'de', 'dijiye', 'dena', 'dikhao', 'batao', 'chahiye', 'chaiye', 'chahie', 'mujhe', 'muje', 'hame', 'hamein', 'my', 'me', 'i', 'of', 'for', 'the',
  'a', 'last', 'pichle', 'pichhle', 'previous', 'past', 'ka', 'ki', 'ke', 'only', 'sirf', 'bas', 'and', 'aur', 'sir', 'ji', 'bhai', 'option',
  'report', 'wala', 'vala', 'wali', 'vali', 'abhi', 'current', 'kitna', 'kitni', 'hai', 'h', 'what', 'is', 'how', 'much', 'many', 'tak', 'in',
]);

const clean = (text) =>
  String(text ?? '')
    .toLowerCase()
    .replace(/[*_~]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?]+$/, '');

const wordsOf = (t) => t.replace(/[(),!?:;]+/g, ' ').split(' ').filter(Boolean);

// The period in the words: { months } (a number of months / years was said), {} (none), or
// null (other words: not understood by the rules).
function periodOf(words) {
  let months = null;
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    let m = w.match(MONTH_TOKEN);
    if (m) {
      months = Number(m[1]);
      continue;
    }
    m = w.match(YEAR_TOKEN);
    if (m) {
      months = Number(m[1]) * 12;
      continue;
    }
    if (/^\d{1,3}$/.test(w) && (MONTH_WORD.test(words[i + 1] ?? '') || words[i + 1] === undefined)) {
      months = Number(w);
      if (words[i + 1] !== undefined) i += 1;
      continue;
    }
    if (/^\d{1,2}$/.test(w) && YEAR_WORD.test(words[i + 1] ?? '')) {
      months = Number(w) * 12;
      i += 1;
      continue;
    }
    if (FILLER.has(w)) continue;
    return null;
  }
  if (months === 0) return null;
  return months ? { months } : {};
}

// An item name after "3" / "stock": the words without the filler around them.
const itemOf = (words) =>
  words
    .filter((w) => !FILLER.has(w) && !['stock', 'qty', 'quantity', 'item', 'items', 'level', 'godown', 'godownwise', 'warehouse'].includes(w))
    .join(' ')
    .trim();

// Option 3: { item?, months? } - an item name and/or a period ("3 cement 3 months", "3 6m").
function stockOf(words) {
  const keep = [];
  let months = null;
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    let m = w.match(MONTH_TOKEN);
    if (m) {
      months = Number(m[1]);
      continue;
    }
    m = w.match(YEAR_TOKEN);
    if (m) {
      months = Number(m[1]) * 12;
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
    keep.push(w);
  }
  const item = itemOf(keep);
  return { ...(item ? { item } : {}), ...(months ? { months } : {}) };
}

// Option 5: { party?, months? } - a party name and/or a period ("5 sharma traders 3 months").
// The words are kept as written (only a period is taken out): which of them is the party's
// name is found against Tally's party names by findParty() ("5 with ABC Traders",
// "5 for test" where the party is "For Test").
function ledgerOf(words) {
  const keep = [];
  let months = null;
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i];
    let m = w.match(MONTH_TOKEN);
    if (m) {
      months = Number(m[1]);
      continue;
    }
    m = w.match(YEAR_TOKEN);
    if (m) {
      months = Number(m[1]) * 12;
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
    keep.push(w);
  }
  const party = keep.join(' ').trim();
  return { ...(party ? { party } : {}), ...(months ? { months } : {}) };
}

// Words around a party's name in a message ("5 with ABC Traders", "sharma ka ledger bhejo").
const AROUND_NAME = new Set([
  ...FILLER,
  'with', 'by', 'from', 'about', 'on', 'to', 'se', 'naam', 'name', 'named', 'customer', 'customers', 'party', 'parties', 'client', 'ledger', 'ledgers',
  'khata', 'khaata', 'hisab', 'hisaab', 'statement', 'account', 'a/c', 'details', 'detail', 'bhi', 'wale', 'waale',
]);

// The party ledgers meant by what was typed. Every run of words is tried, the longest first:
// a run that is exactly a party's name wins ("for test" -> "For Test"); else the run without
// the words around a name ("with abc traders" -> "abc traders") is matched like an item name
// (exact, else starting with it, else containing every word). -> [names] (empty: none).
export function findParty(parties, typed) {
  const words = String(typed ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const exactOf = (q) => parties.filter((n) => n.toLowerCase().replace(/\s+/g, ' ') === q);
  for (let len = words.length; len >= 1; len -= 1) {
    for (let start = 0; start + len <= words.length; start += 1) {
      const run = words.slice(start, start + len);
      const exact = exactOf(run.join(' '));
      if (exact.length) return exact;
      let a = 0;
      let b = run.length;
      while (a < b && AROUND_NAME.has(run[a])) a += 1;
      while (b > a && AROUND_NAME.has(run[b - 1])) b -= 1;
      if (a === b || a > 0 || b < run.length) continue; // only filler, or tried as the shorter run
      const names = matchItems(parties, run.join(' '));
      if (names.length) return names;
    }
  }
  return [];
}

const BILL_NO = /^[a-z0-9][a-z0-9/\-]*$/i;
const PL_NAME = /^(?:p\s*&\s*l|p\s*and\s*l|pnl|pl|profit\s*(?:&|and)?\s*loss|profit|p\/l)\b/;
const BS_NAME = /^(?:balance\s*sheet|bs|b\/s)\b/;
const STOCK_NAME = /^(?:stock\s*(?:level|summary|report|position)?|inventory)\b/;
const BILL_NAME = /^(?:sales\s*)?(?:bills?|invoices?|inv)(?:\s*(?:list|wise|register))?\b/;
const LEDGER_NAME = /^(?:(?:customer|party)\s*)?(?:ledger|khata|khaata|account\s*statement)\b/;
// A period was said ("3 months", "1 saal", "3m"): option 4 is then the bill list, not a bill number.
const saysPeriod = (words) => words.some((w, i) => MONTH_TOKEN.test(w) || YEAR_TOKEN.test(w) || ((MONTH_WORD.test(w) || YEAR_WORD.test(w)) && /^\d{1,3}$/.test(words[i - 1] ?? '')));
const BILL_WORDS = ['no', 'no.', 'number', '#', 'bill', 'bills', 'invoice', 'invoices', 'list', 'wise', 'sales'];

// Option 4: { billNo } (one bill), { months } (the list of that period), {} (the list of the
// default period) or null (not understood).
function billOf(words) {
  const rest = words.filter((w) => !BILL_WORDS.includes(w));
  if (saysPeriod(rest)) return periodOf(rest);
  const no = rest.filter((w) => !FILLER.has(w));
  if (!no.length) return {};
  if (no.length === 1 && BILL_NO.test(no[0]) && /\d/.test(no[0])) return { billNo: no[0] };
  return null;
}

// -> { option: 1..5, months?, item?, billNo?, party?, byName? } | { invalid: true, lead } | null
export function menuChoice(text) {
  const t = clean(text);
  if (!t) return null;
  // A number of the menu first.
  const lead = t.match(/^([1-5])(?:\s*[.):-]\s*|\s+|$)(.*)$/);
  if (lead) {
    const option = Number(lead[1]);
    const rest = lead[2].trim();
    if (!rest) return { option };
    const words = wordsOf(rest);
    if (option === 1) {
      const period = periodOf(words.filter((w) => !PL_NAME.test(w)));
      return period ? { option, ...period } : { invalid: true, lead: option };
    }
    if (option === 2) return words.every((w) => FILLER.has(w) || ['balance', 'sheet', 'bs'].includes(w)) ? { option } : { invalid: true, lead: option };
    if (option === 3) return { option, ...stockOf(words) };
    if (option === 5) return { option, ...ledgerOf(words) };
    const bill = billOf(words);
    return bill ? { option, ...bill } : { invalid: true, lead: option };
  }
  // The report by its name.
  if (PL_NAME.test(t)) {
    const words = wordsOf(t.replace(PL_NAME, ' '));
    const period = periodOf(words.filter((w) => !['statement', 'account', 'a/c'].includes(w)));
    return period ? { option: 1, ...period, byName: true } : null;
  }
  if (BS_NAME.test(t)) {
    const words = wordsOf(t.replace(BS_NAME, ' '));
    return words.every((w) => FILLER.has(w)) ? { option: 2, byName: true } : null;
  }
  if (STOCK_NAME.test(t)) {
    return { option: 3, ...stockOf(wordsOf(t.replace(STOCK_NAME, ' '))), byName: true };
  }
  if (BILL_NAME.test(t)) {
    const bill = billOf(wordsOf(t.replace(BILL_NAME, ' ')));
    return bill ? { option: 4, ...bill, byName: true } : null;
  }
  if (LEDGER_NAME.test(t)) {
    return { option: 5, ...ledgerOf(wordsOf(t.replace(LEDGER_NAME, ' '))), byName: true };
  }
  return null;
}

// ---------------------------------------------------------------- periods

const pad = (n) => String(n).padStart(2, '0');
export const ymd = (d) => `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;

// The day before a YYYYMMDD date (the opening of a period = the closing of that day).
export function dayBefore(date) {
  return ymd(new Date(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(4, 6)) - 1, Number(date.slice(6, 8)) - 1)));
}

// The start of the financial year (1 April) of a date.
export function fyStart(nowMs) {
  const d = new Date(nowMs);
  return `${d.getUTCMonth() >= 3 ? d.getUTCFullYear() : d.getUTCFullYear() - 1}0401`;
}

// -> { from, to } ('YYYYMMDD'). request: { months } (0 = this month), { fy: true }, { from, to }.
export function periodRange(request, nowMs) {
  const now = new Date(nowMs);
  const to = ymd(now);
  if (/^\d{8}$/.test(request?.from ?? '')) return { from: request.from, to: /^\d{8}$/.test(request?.to ?? '') && request.to < to ? request.to : to };
  if (request?.fy) return { from: fyStart(nowMs), to };
  if (request?.months === 0) return { from: `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}01`, to };
  const months = request?.months > 0 ? request.months : 12;
  // "last 12 months" = 12-Dec-2025 .. 11-Dec-2026 (the day after the same date a year back).
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - months, now.getUTCDate() + 1));
  return { from: ymd(start), to };
}

// Item names that match what was typed: the exact name, else names starting with it, else
// names containing every word of it.
export function matchItems(names, typed) {
  const q = String(typed ?? '').trim().toLowerCase();
  if (!q) return names;
  const exact = names.filter((n) => n.toLowerCase() === q);
  if (exact.length) return exact;
  const starts = names.filter((n) => n.toLowerCase().startsWith(q));
  if (starts.length) return starts;
  const words = q.split(/\s+/);
  return names.filter((n) => words.every((w) => n.toLowerCase().includes(w)));
}
