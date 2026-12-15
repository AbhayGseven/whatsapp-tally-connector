// Reports with AI - the AI only says WHICH preset report is asked for (Profit & Loss, Balance
// Sheet, Stock level, sales bills, a customer's ledger) and its details (period, as-on date, item,
// bill no., party name).
// The data always comes from Tally; who gets what is decided by the rules.

// Messages given to the AI only when they may be about a report (else the menu, no AI cost).
export const AI_HINTS =
  /\b(profit|loss|p\s*&\s*l|pnl|munafa|fayda|nuksan|balance|sheet|assets?|liabilit\w*|capital|stock|inventory|maal|qty|quantity|godown|warehouse|items?|bill|invoice|inv|report|sales|turnover|income|expenses?|kharcha|kitna|kitni|bacha|bache|available|ledger|khata|khaata|hisab|hisaab|statement)\b/i;
export const AI_MAX_LENGTH = 400;

const pad = (n) => String(n).padStart(2, '0');
const isoOf = (ms) => {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
};

export function aiMessages(text, nowMs) {
  const d = new Date(nowMs);
  const fy = `${d.getUTCMonth() >= 3 ? d.getUTCFullYear() : d.getUTCFullYear() - 1}-04-01`;
  const system = `You read one WhatsApp message that the owner or a salesperson of a business (India; Hindi, English or Hinglish) sent to the business's accounting software (TallyPrime).
They were sent a menu: 1 = Profit & Loss, 2 = Balance Sheet, 3 = Stock level (all items or one item, godown-wise, with the opening / inward / outward / closing of a period), 4 = sales bills (the bill-wise list of a period, or one bill by its number), 5 = customer ledger (one party's ledger statement by name). A message that starts with 1-5 picks that option.
Decide which of these preset reports is asked for:
- "pl": profit & loss, profit, loss, munafa, net profit, gross profit, income vs expenses.
- "bs": balance sheet, assets and liabilities, capital.
- "stock": stock / inventory / maal / quantity of items, in godowns or warehouses. "item" = the item name asked for (as written), or null for all items; a period when one is said ("cement ka 3 mahine ka stock").
- "bill": sales bills / invoices. One bill by its number: "billNo" = the number as written (for example "245", "A/245"). The list of bills of a period (bill-wise, "is mahine ke bill", "sales bills last 3 months"): "billNo" null and the period.
- "ledger": one customer's / party's ledger statement, khata, hisab, account statement ("sharma ka ledger", "gupta ka khata 3 mahine ka"). "party" = the party name as written, or null when no name is given; a period when one is said.
Anything else (sales register, outstanding, GST, day book, purchase report, a new order, chat, greetings) = report null; set "other" to a short English name when it is a report or document they asked for.
Today is ${isoOf(nowMs)}. The financial year started on ${fy}.
Answer only with JSON:
{"report": "pl"|"bs"|"stock"|"bill"|"ledger"|null,
 "period": "default"|"this_month"|"months"|"fy"|"range" (for "pl", "stock", "ledger", and for "bill" without a billNo),
 "months": number (only for "months"; "1 saal" = 12),
 "from": "YYYY-MM-DD", "to": "YYYY-MM-DD" (only for "range"; never after today),
 "asOn": "YYYY-MM-DD" or null (only for "bs"; a date they named, never after today),
 "item": string or null, "billNo": string or null, "party": string or null,
 "other": string or null,
 "reason": "a few words"}
Period rules: nothing said = "default". "this month" = "this_month". "last 3 months" / "1 saal" = "months". "this year" / "is saal" / "current financial year" = "fy". Month names, "last year", "2025-26", exact dates = "range".`;
  return [
    { role: 'system', content: system },
    { role: 'user', content: String(text ?? '').slice(0, AI_MAX_LENGTH) },
  ];
}

const cleanText = (v, max = 60) => {
  const t = typeof v === 'string' ? v.replace(/[*_~`\r\n]+/g, ' ').replace(/\s+/g, ' ').trim() : '';
  return t ? t.slice(0, max) : null;
};
const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;
const ymdOf = (iso) => {
  const m = String(iso ?? '').match(ISO);
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) return null;
  return `${m[1]}${m[2]}${m[3]}`;
};
const KINDS = new Set(['pl', 'bs', 'stock', 'bill', 'ledger']);

// The AI's JSON -> { request: null, other, reason } or { request: { kind, ... }, reason }.
// A broken answer is thrown (the menu is sent then).
export function readAiAnswer(text, nowMs) {
  let a;
  try {
    a = JSON.parse(String(text ?? '').trim());
  } catch {
    throw new Error('The AI answer is not JSON.');
  }
  if (!a || typeof a !== 'object') throw new Error('The AI answer is empty.');
  const reason = typeof a.reason === 'string' ? a.reason.slice(0, 200) : '';
  if (!KINDS.has(a.report)) return { request: null, other: cleanText(a.other, 40), reason };
  const today = isoOf(nowMs).replace(/-/g, '');
  const request = { kind: a.report };
  if (a.report === 'pl' || a.report === 'stock' || a.report === 'ledger' || (a.report === 'bill' && !cleanText(a.billNo, 30))) {
    switch (a.period) {
      case 'this_month':
        request.months = 0;
        break;
      case 'months': {
        const n = Math.round(Number(a.months));
        if (!(n >= 1)) throw new Error('The AI gave no number of months.');
        request.months = Math.min(n, 120);
        break;
      }
      case 'fy':
        request.fy = true;
        break;
      case 'range': {
        const from = ymdOf(a.from);
        let to = ymdOf(a.to) ?? today;
        if (!from) throw new Error('The AI gave no start date.');
        if (to > today) to = today;
        if (from > to) throw new Error('The AI gave a start date after the end date.');
        request.from = from;
        request.to = to;
        break;
      }
      default:
        break;
    }
  }
  if (a.report === 'bs') {
    const asOn = ymdOf(a.asOn);
    if (asOn && asOn < today) request.asOn = asOn;
  }
  if (a.report === 'stock') {
    const item = cleanText(a.item);
    if (item) request.item = item;
  }
  if (a.report === 'ledger') {
    const party = cleanText(a.party);
    if (party) request.party = party;
  }
  if (a.report === 'bill') {
    const no = cleanText(a.billNo, 30);
    if (no && !/\d/.test(no)) return { request: null, other: null, reason: reason || 'no bill number' };
    if (no) request.billNo = no;
  }
  return { request, reason };
}
