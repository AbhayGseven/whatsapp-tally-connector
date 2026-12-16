// Tally's own invoice print as PDF - no TDL has to be loaded in TallyPrime.
//
// Over the normal XML API (port 9000) Tally renders its built-in "Printed
// Invoice" report for one voucher and returns it as HTML (Tally's own layout:
// company, invoice no., buyer, items, HSN/SAC, amount in words, declaration,
// signatory). The report is defined inside the request (Use: Printed Invoice,
// Object: the voucher "ID:<MasterID>"). The app only removes Tally's screen
// title bar and turns that HTML into an A4 PDF, which is sent on WhatsApp.
// Checked on TallyPrime: answers in about 0.5 s.
//
// Only "Printed Invoice" is used: Tally's plain "Voucher" report blocked Tally
// when requested over HTTP, so it is never requested.
import { TallyError, parseVoucherTypes, voucherTypesRequest } from '../tallyApi.js';
import { dateVars } from './tallyVouchers.js';
import {
  baseTypeOf,
  companyForPrintRequest,
  isAccountingPrint,
  parseCompanyForPrint,
  parseVoucherForPrint,
  voucherForPrintRequest,
  voucherPrintHtml,
} from './voucherPrint.js';

const escapeXml = (text) =>
  String(text ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);

// range: { from, to } YYYYMMDD - the current financial year shown on the screen; null = all dates.
export function printRequest(company, masterId, range = null) {
  const id = Math.floor(Number(masterId));
  if (!Number.isFinite(id) || id <= 0) throw new TallyError('The voucher has no MasterID in Tally.');
  return `<ENVELOPE>
  <HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Data</TYPE><ID>WATCVaPrint</ID></HEADER>
  <BODY><DESC>
    <STATICVARIABLES>
      <SVEXPORTFORMAT>$$SysName:HTML</SVEXPORTFORMAT>
      <SVCURRENTCOMPANY>${escapeXml(company)}</SVCURRENTCOMPANY>
      ${dateVars(range)}
    </STATICVARIABLES>
    <TDL><TDLMESSAGE>
      <REPORT NAME="WATCVaPrint" ISMODIFY="No"><USE>Printed Invoice</USE><OBJECT>Voucher : "ID:${id}"</OBJECT></REPORT>
    </TDLMESSAGE></TDL>
  </DESC></BODY>
</ENVELOPE>`;
}

// Tally's HTML for the print, ready to render: the "Accounting Voucher Display"
// screen title bar is removed and A4 page settings are added.
export function cleanPrintHtml(html) {
  const text = String(html ?? '');
  if (!/<HTML/i.test(text)) {
    const error = text.match(/<LINEERROR>([\s\S]*?)<\/LINEERROR>/i)?.[1] ?? text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
    throw new TallyError(`Tally did not return the invoice print${error ? `: ${error}` : '.'}`);
  }
  // The first table is Tally's blue screen title ("Accounting Voucher Display").
  let body = text.replace(/<TABLE[^>]*bgcolor="#2a67b1"[^>]*>[\s\S]*?<\/TABLE>/i, '');
  if (!/Invoice No|Amount Chargeable|Authorised Signatory/i.test(body)) {
    throw new TallyError('Tally returned a page that is not an invoice print.');
  }
  body = body.replace(/<HTML[^>]*>/i, '<HTML>').replace(
    /<HEAD>/i,
    '<HEAD><meta charset="utf-8"><style>@page { size: A4; margin: 10mm; } body { margin: 0; }</style>',
  );
  return body;
}

// Several cleaned prints in one document: the first one's <HEAD>, then each print's
// body on its own page.
export function combinePrintHtml(htmls) {
  const head = String(htmls[0]).match(/<HEAD>[\s\S]*?<\/HEAD>/i)?.[0] ?? '<HEAD><meta charset="utf-8"></HEAD>';
  const bodies = htmls.map((h) => String(h).match(/<BODY[^>]*>([\s\S]*)<\/BODY>/i)?.[1] ?? h);
  const pages = bodies.map((b, i) => `<div style="${i ? 'page-break-before: always;' : ''}">${b}</div>`).join('\n');
  return `<HTML>${head}<BODY BGCOLOR="#ffffff">${pages}</BODY></HTML>`;
}

// Tally pages are ~1108 px wide; A4 minus margins is ~718 px.
export const PRINT_SCALE = 0.64;

// client: createTallyClient() (needs postXml). render(html, file, { scale }) writes the PDF.
export function createTallyPdf(client, render, { rangeFor = () => null } = {}) {
  let queue = Promise.resolve();
  // Voucher types and company header per company, read once every 10 minutes.
  const cache = new Map();
  const CACHE_MS = 10 * 60_000;
  async function cached(key, load) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
    const value = await load();
    cache.set(key, { at: Date.now(), value });
    return value;
  }

  // The print of one voucher as HTML, in Tally's standard layout for its type:
  //  - Payment / Receipt / Contra / Journal (and notes without items): the voucher layout,
  //    from the voucher read over the XML API;
  //  - everything else (Sales, Orders, Purchase ...): Tally's own "Printed Invoice".
  // If the voucher cannot be read, Tally's "Printed Invoice" is used as before.
  async function printHtml(config, company, voucher) {
    let info = null;
    try {
      // Only the voucher's own type (Child Of) in the current year - never the whole company.
      // Not found there -> Tally's "Printed Invoice" below (it opens the voucher by its ID).
      info = parseVoucherForPrint(
        await client.postXml(config, voucherForPrintRequest(company, voucher.masterId, voucher.voucherType || null, rangeFor(company) ?? null)),
      );
    } catch {
      info = null;
    }
    if (info) {
      let types = [];
      try {
        types = await cached(`types:${company}`, async () => parseVoucherTypes(await client.postXml(config, voucherTypesRequest(company))));
      } catch {
        types = [];
      }
      const base = baseTypeOf(info.voucherType, types);
      if (isAccountingPrint(info, base)) {
        let header = null;
        try {
          header = await cached(`company:${company}`, async () => parseCompanyForPrint(await client.postXml(config, companyForPrintRequest(company))));
        } catch {
          header = null;
        }
        return voucherPrintHtml({ company: header?.name ? header : { name: company, address: header?.address ?? [] }, base, voucher: info });
      }
    }
    return cleanPrintHtml(await client.postXml(config, printRequest(company, voucher.masterId, rangeFor(company) ?? null)));
  }

  async function run(config, company, voucher, dest) {
    const html = await printHtml(config, company, voucher);
    await render(html, dest, { scale: PRINT_SCALE });
    return dest;
  }

  // Several vouchers' prints in ONE PDF (one invoice per page). A voucher Tally cannot
  // print is left out. Returns { file (null when none could be printed), results:
  // [{ ok, error }] in the order of `vouchers` }.
  async function runMany(config, company, vouchers, dest) {
    const htmls = [];
    const results = [];
    for (const voucher of vouchers) {
      try {
        htmls.push(await printHtml(config, company, voucher));
        results.push({ ok: true });
      } catch (error) {
        results.push({ ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (htmls.length === 0) return { file: null, results };
    await render(combinePrintHtml(htmls), dest, { scale: PRINT_SCALE });
    return { file: dest, results };
  }

  const queued = (fn) => {
    const job = queue.then(fn);
    queue = job.catch(() => {});
    return job;
  };

  return {
    // Exports the voucher's Tally print to `dest`. One request to Tally at a time.
    export(config, company, voucher, dest) {
      return queued(() => run(config, company, voucher, dest));
    },
    exportMany(config, company, vouchers, dest) {
      return queued(() => runMany(config, company, vouchers, dest));
    },
  };
}
