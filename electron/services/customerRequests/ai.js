// Customer Requests with AI - a customer's own words read by AI (the company's OpenAI key and
// model from Settings): "mera 6 mahine ka hisaab bhejo" -> option 1 (ledger), 6 months. The AI
// only says WHAT is asked for (ledger statement / sales invoices and a period); WHO gets it is
// still decided by the rules (number in the ledger, settings, own data only, hourly limit).
// Not understood, no key, or OpenAI not reachable: the customer gets the menu.

// A message is given to the AI only when it may be about these (else the menu is sent, and
// the AI costs nothing).
export const AI_HINTS =
  /\b(ledger|ledgar|leger|statement|stmt|khata|khaata|khatha|hisab|hisaab|hishab|account|a\/c|bills?|bil|invoices?|invoic|inv|challan|report|stock|orders?|purchase|gst|price|quotation|balance|bal|baaki|baki|bakaya|outstanding|due|dues|pending|payment|pdf)\b/i;
export const AI_MAX_LENGTH = 400;

const pad = (n) => String(n).padStart(2, '0');
const isoOf = (ms) => {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
};

export function aiMessages(text, nowMs) {
  const today = isoOf(nowMs);
  const d = new Date(nowMs);
  const fyStart = `${d.getUTCMonth() >= 3 ? d.getUTCFullYear() : d.getUTCFullYear() - 1}-04-01`;
  const system = `You read one WhatsApp message that a customer sent to a business (India; Hindi, English or Hinglish).
Decide if the customer is ASKING TO BE SENT one of these reports from the business's accounts:
- "ledger": their account statement / ledger / khata / hisab / report, also "how much do I owe", "balance", "outstanding", "baaki kitna hai".
- "invoice": their sales bills / invoices / challans.
NOT a request (answer request false): greetings, chat, a NEW order being placed ("10 bag cement bhejo"), sales orders, a question about why/how something happened, a complaint ("bill galat hai"), a payment confirmation, unclear messages ("report chahiye" without saying ledger or bills is unclear), anything else.
The customer was sent a menu: "1" = ledger statement, "2" = sales invoices. A message that starts with 1 or 2 picks that option, and the rest may give the period ("1 of 3 month only" = ledger, 3 months; "2 pichhle 1 saal ka" = invoice, 12 months). If the number and the words disagree ("1 bill bhejo"), answer request false.
Today is ${today}. The financial year started on ${fyStart}.
Answer only with JSON:
{"request": true|false,
 "kind": "ledger"|"invoice"|null,
 "period": "default"|"this_month"|"months"|"all"|"range",
 "months": number of months back (only for "months"; "1 saal" = 12, "2 saal" = 24),
 "from": "YYYY-MM-DD" (only for "range"), "to": "YYYY-MM-DD" (only for "range"),
 "other": "short English name of a report / document they asked for that is NOT a ledger or sales invoice (for example \"stock report\", \"sales order\", \"purchase bill\", \"GST report\", \"price list\")" or null,
 "reason": "a few words"}
A request for any other report or document (stock, sales order, purchase bill, GST, price list, ...) = request false with "other" set. Greetings, chat, complaints, new orders = request false, "other" null.
Period rules: no period said = "default". "this month" = "this_month". "last 3 months" / "2 saal" = "months". "full / all / sab" = "all". Exact dates, month names ("march ka", "april se june"), "last year", "2025-26", "last quarter" = "range" with exact dates (never after today).`;
  return [
    { role: 'system', content: system },
    { role: 'user', content: String(text ?? '').slice(0, AI_MAX_LENGTH) },
  ];
}

// A short, safe name for the WhatsApp text (no formatting characters, one line).
const cleanName = (v) => {
  const t = typeof v === 'string' ? v.replace(/[*_~`\r\n]+/g, ' ').replace(/\s+/g, ' ').trim() : '';
  return t ? t.slice(0, 40) : null;
};

const KINDS = new Set(['ledger', 'invoice']);
const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;
const ymdOf = (iso) => {
  const m = String(iso ?? '').match(ISO);
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) return null;
  return `${m[1]}${m[2]}${m[3]}`;
};

// The AI's JSON -> { request: null, other } (not a request: the menu is sent; other = a report
// that is not offered, e.g. 'stock report': "not available" + the menu) or
// { request: { kind: 'ledger' | 'invoice', months? | all? | from?, to? }, reason }. A broken
// answer is thrown (the menu is sent then too). The longest period is checked by the service.
export function readAiAnswer(text, nowMs) {
  let a;
  try {
    a = JSON.parse(String(text ?? '').trim());
  } catch {
    throw new Error('The AI answer is not JSON.');
  }
  if (!a || typeof a !== 'object') throw new Error('The AI answer is empty.');
  const reason = typeof a.reason === 'string' ? a.reason.slice(0, 200) : '';
  // Sales orders and anything else are not offered: "not available" + the menu.
  const other = cleanName(a.other) || (a.request === true && !KINDS.has(a.kind) ? cleanName(a.kind) : null);
  if (a.request !== true || !KINDS.has(a.kind)) return { request: null, other, reason };
  const request = { kind: a.kind };
  const today = isoOf(nowMs).replace(/-/g, '');
  switch (a.period) {
    case 'this_month':
      request.months = 0;
      break;
    case 'months': {
      const n = Math.round(Number(a.months));
      if (!(n >= 1)) throw new Error('The AI gave no number of months.');
      request.months = Math.min(n, 1200);
      break;
    }
    case 'all':
      request.all = true;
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
  return { request, reason };
}
