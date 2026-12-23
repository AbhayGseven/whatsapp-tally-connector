// Reports with AI and Customer Requests with AI - Tally's ORIGINAL report page for the PDF.
//
// The same standard report the app already reads as XML (Profit and Loss, Balance Sheet,
// Stock Summary - "Detailed", the same dates), asked for as HTML instead: TallyPrime renders
// its own report page (its heading, columns and lines). The app only removes Tally's blue
// screen title bar and turns the page into an A4 PDF. Read-only (Export); no TDL is added to
// Tally and nothing is written to it.
//
// When Tally does not give the page (an error, something that is not the report, no answer in
// time) the caller falls back to the app's own Tally-style layout, so a report is always sent.
import { TallyError } from '../tallyApi.js';
import { tallyLookRequest } from '../tallyLook.js';

// Tally's page is given up after this long (the app's Tally-style layout is sent instead), and
// then not asked for again for a while - a Tally that is slow to make a page is not asked again
// and again.
export const ORIGINAL_TIMEOUT_MS = 25_000;
export const ORIGINAL_PAUSE_MS = 30 * 60_000;
export function withTimeout(promise, ms = ORIGINAL_TIMEOUT_MS) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(`Tally did not send the report page within ${Math.round(ms / 1000)} s`), { timedOut: true })), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

const escapeXml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);
const plainText = (html) =>
  String(html ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&(apos|#39);/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .toLowerCase();

// Tally pages are ~1108 px wide; A4 minus margins is ~718 px (as for the invoice print).
export const HTML_SCALE = 0.64;

// What the page must show to be the report that was asked for.
const LOOKS_LIKE = {
  pl: /Profit|Loss/i,
  bs: /Balance\s*Sheet|Liabilit|Assets/i,
  stock: /Stock|Closing/i,
  ledger: /Ledger|Opening|Closing/i,
};

// kind: 'pl' | 'bs' | 'stock'; from / to: YYYYMMDD.
export function tallyHtmlRequest(company, kind, from, to) {
  return tallyLookRequest(company, kind, from, to).replace(/<SVEXPORTFORMAT>[^<]*<\/SVEXPORTFORMAT>/, () => '<SVEXPORTFORMAT>$$SysName:HTML</SVEXPORTFORMAT>');
}

// Tally's "Ledger Vouchers" (one ledger's statement) for a period.
export function ledgerVouchersRequest(company, ledger, from, to) {
  return `<ENVELOPE>
  <HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Data</TYPE><ID>Ledger Vouchers</ID></HEADER>
  <BODY><DESC>
    <STATICVARIABLES>
      <SVEXPORTFORMAT>$$SysName:HTML</SVEXPORTFORMAT>
      <SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>
      <SVFROMDATE TYPE="Date">${from}</SVFROMDATE><SVTODATE TYPE="Date">${to}</SVTODATE>
      <LEDGERNAME>${escapeXml(ledger)}</LEDGERNAME>
    </STATICVARIABLES>
  </DESC></BODY>
</ENVELOPE>`;
}

// The period a Tally page shows, e.g. "1-Dec-26 to 19-Dec-26" or "1-Apr-2026 to 31-Mar-2027"
// -> { from, to } as YYYYMMDD, or null when the page shows none.
const MONTHS = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
const tallyYmd = (d, mon, y) => {
  const month = MONTHS[mon.toLowerCase()];
  return month ? `${y.length === 2 ? `20${y}` : y}${month}${d.padStart(2, '0')}` : null;
};
export function shownPeriod(html) {
  const plain = String(html ?? '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ');
  const m = plain.match(/\b(\d{1,2})-([A-Za-z]{3})-(\d{4}|\d{2})\s+to\s+(\d{1,2})-([A-Za-z]{3})-(\d{4}|\d{2})\b/i);
  if (!m) return null;
  const from = tallyYmd(m[1], m[2], m[3]);
  const to = tallyYmd(m[4], m[5], m[6]);
  return from && to ? { from, to } : null;
}
const showYmd = (ymd) => `${Number(ymd.slice(6, 8))}-${Object.keys(MONTHS)[Number(ymd.slice(4, 6)) - 1].replace(/^./, (c) => c.toUpperCase())}-${ymd.slice(0, 4)}`;

// Tally's HTML, ready to render (A4); throws when it is not the report. mustInclude: names the
// page has to show (a ledger's statement must be THAT ledger's - never another party's).
// period: { from, to } (YYYYMMDD) the page must show - Tally may ignore the dates it is sent
// and give its own current period, and such a page is never sent. A from of 19000101 ("from
// the beginning") accepts any start Tally shows (its books' beginning).
export function cleanReportHtml(html, kind, { mustInclude = [], period = null } = {}) {
  const text = String(html ?? '');
  if (!/<HTML/i.test(text)) {
    const error = text.match(/<LINEERROR>([\s\S]*?)<\/LINEERROR>/i)?.[1] ?? text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
    throw new TallyError(`Tally did not return the report page${error ? `: ${error}` : '.'}`);
  }
  const plain = text.replace(/<[^>]+>/g, ' ');
  if (!LOOKS_LIKE[kind]?.test(plain) || !/\d/.test(plain)) throw new TallyError('Tally returned a page that is not the report.');
  const shown = plainText(text);
  for (const name of mustInclude) {
    if (!shown.includes(String(name).replace(/\s+/g, ' ').trim().toLowerCase())) throw new TallyError(`Tally's page does not show "${name}".`);
  }
  if (period) {
    const got = shownPeriod(text);
    if (!got) throw new TallyError("Tally's page does not show its period.");
    if ((period.from !== '19000101' && got.from !== period.from) || got.to !== period.to) {
      throw new TallyError(`Tally's page shows ${showYmd(got.from)} to ${showYmd(got.to)}, not the period asked for (${period.from === '19000101' ? 'beginning' : showYmd(period.from)} to ${showYmd(period.to)}).`);
    }
  }
  // The first table is Tally's blue screen title bar.
  let body = text.replace(/<TABLE[^>]*bgcolor="#2a67b1"[^>]*>[\s\S]*?<\/TABLE>/i, '');
  body = body.replace(/<HTML[^>]*>/i, '<HTML>');
  const style = '<meta charset="utf-8"><style>@page { size: A4; margin: 10mm; } body { margin: 0; background: #fff; }</style>';
  body = /<HEAD>/i.test(body) ? body.replace(/<HEAD>/i, `<HEAD>${style}`) : body.replace(/<HTML>/i, `<HTML><HEAD>${style}</HEAD>`);
  return body;
}

// client: the feature's Tally client (postXml). -> the cleaned HTML.
export async function tallyReportHtml(client, config, company, kind, from, to) {
  return cleanReportHtml(await client.postXml(config, tallyHtmlRequest(company, kind, from, to)), kind);
}

// One ledger's statement as Tally shows it (must name that ledger and show the period asked for).
export async function tallyLedgerHtml(client, config, company, ledger, from, to) {
  return cleanReportHtml(await client.postXml(config, ledgerVouchersRequest(company, ledger, from, to)), 'ledger', { mustInclude: [ledger], period: { from, to } });
}
