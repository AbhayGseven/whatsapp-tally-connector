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

// Tally's HTML, ready to render (A4); throws when it is not the report. mustInclude: names the
// page has to show (a ledger's statement must be THAT ledger's - never another party's).
export function cleanReportHtml(html, kind, { mustInclude = [] } = {}) {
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

// One ledger's statement as Tally shows it (must name that ledger).
export async function tallyLedgerHtml(client, config, company, ledger, from, to) {
  return cleanReportHtml(await client.postXml(config, ledgerVouchersRequest(company, ledger, from, to)), 'ledger', { mustInclude: [ledger] });
}
