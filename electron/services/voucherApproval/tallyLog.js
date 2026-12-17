// Voucher Approval - log of every request this feature sends to Tally (shown on its
// screen): what was asked (collection / import), for which company, voucher type and
// dates, how long Tally took, and what came back. Kept in memory only (the newest
// MAX_ENTRIES); nothing is written to disk and nothing is sent anywhere.
//
// It wraps fetch, so every call of the feature's Tally client is seen - also the ones
// that time out or never reach Tally.

import { decodeBody } from '../tallyApi.js';

export const MAX_ENTRIES = 300;
const REQUEST_KEEP = 20_000; // characters of the request XML kept per entry
const RESPONSE_KEEP = 6_000; // characters of Tally's answer kept per entry

const tag = (xml, name) => xml.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, 'i'))?.[1]?.trim() ?? '';
const unescape = (text) =>
  String(text ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
const showDate = (ymd) => (/^\d{8}$/.test(ymd) ? `${ymd.slice(6, 8)}-${ymd.slice(4, 6)}-${ymd.slice(0, 4)}` : ymd);

// Plain words for the requests of Voucher Approval (by the ID in the request header).
const NAMES = {
  WATCVaChanged: 'Scan: new / changed vouchers',
  WATCVaAlterIds: 'Scan: highest AlterID',
  WATCVaByGuid: 'Check: pending vouchers still in Tally',
  WATCVaFull: 'Read one voucher in full',
  WATCVaPrint: 'Invoice print (PDF)',
  WATCPrintVoucher: 'Voucher print (PDF)',
  WATCPrintCompany: 'Company name for the print',
  WATCOpenCompanies: 'Open companies in Tally',
  WATCVoucherTypes: 'Voucher types',
};

// What an Import request of Voucher Approval does.
const vaImportName = (xml) => (/<ISOPTIONAL>No<\/ISOPTIONAL>/i.test(xml) ? 'Approve: make voucher Regular' : 'Reject: write narration');

// What a request asks for, read from its XML. names / importName: another feature's words
// (by default Voucher Approval's).
export function describeRequest(body, { names = NAMES, importName = vaImportName } = {}) {
  const xml = String(body ?? '');
  if (!xml) return { kind: 'GET', requestId: '', name: 'Is Tally running?', company: '', voucherType: '', dates: '', filter: '' };
  const kind = tag(xml, 'TALLYREQUEST') || 'Request';
  const id = tag(xml, 'ID');
  const from = xml.match(/<SVFROMDATE\b[^>]*>(\d{8})</i)?.[1] ?? '';
  const to = xml.match(/<SVTODATE\b[^>]*>(\d{8})</i)?.[1] ?? '';
  const allDates = from === '19000101' && to === '20991231';
  const filter = unescape(xml.match(/<SYSTEM TYPE="Formulae"[^>]*>([\s\S]*?)<\/SYSTEM>/i)?.[1] ?? '').trim();
  const voucherType =
    unescape(xml.match(/<CHILDOF>"?([^"<]*)"?<\/CHILDOF>/i)?.[1] ?? '') ||
    filter.match(/\$VoucherTypeName = "([^"]*)"/i)?.[1] ||
    unescape(xml.match(/VCHTYPE="([^"]*)"/i)?.[1] ?? '');
  let name = names[id] ?? NAMES[id] ?? (id || kind);
  if (/^import$/i.test(kind)) name = importName(xml);
  if (id === 'WATCVaChanged' && /\$IsOptional/i.test(filter)) name = 'Scan: Optional vouchers (first scan)';
  return {
    kind,
    requestId: id, // the ID in the request header (e.g. WATCVaChanged)
    name,
    company: unescape(tag(xml, 'SVCURRENTCOMPANY')),
    voucherType,
    dates: from || to ? (allDates ? 'All dates' : `${showDate(from)} to ${showDate(to)}`) : '',
    filter,
  };
}

const MASTERS = /<(LEDGER|GROUP|STOCKITEM|STOCKGROUP|STOCKCATEGORY|UNIT|GODOWN|COSTCENTRE|COSTCATEGORY|COMPANY)\b/;

// What came back: a count of vouchers / objects and Tally's own error, if any.
function describeResponse(text, requestId) {
  const data = text.slice(Math.max(0, text.indexOf('<DATA>')));
  const vouchers = (data.match(/<VOUCHER\b/gi) ?? []).length;
  const companyList = requestId === 'WATCOpenCompanies';
  const lineError = tag(text, 'LINEERROR');
  const created = tag(text, 'CREATED');
  const altered = tag(text, 'ALTERED');
  const errors = Number(tag(text, 'ERRORS')) || 0;
  let summary = '';
  if (created || altered) summary = `Created ${created || 0}, altered ${altered || 0}, errors ${errors}`;
  else if (vouchers) summary = `${vouchers} voucher(s)`;
  else if (requestId === 'WATCVoucherTypes') summary = `${(data.match(/<VOUCHERTYPE\b/gi) ?? []).length} voucher type(s)`;
  else if (/<HTML/i.test(text)) summary = 'Print page (HTML)';
  else if (companyList) summary = 'List of open companies';
  else if (MASTERS.test(data)) summary = `${(data.match(new RegExp(MASTERS.source, 'gi')) ?? []).length} master(s)`;
  else if (/<RESPONSE>/i.test(text)) summary = tag(text, 'RESPONSE').replace(/<[^>]*>/g, ' ').trim().slice(0, 80);
  else summary = 'No vouchers';
  return { summary, tallyError: lineError || (errors ? `${errors} error(s)` : '') };
}

export class TallyLog {
  #entries = [];
  #nextId = 1;
  #listeners = new Set();

  // names / importName: how this feature's requests are called (see describeRequest).
  constructor({ now = () => Date.now(), names = NAMES, importName = vaImportName } = {}) {
    this.now = now;
    this.describe = { names, importName };
  }

  onChange(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #changed() {
    for (const listener of this.#listeners) {
      try {
        listener();
      } catch {
        // a screen listener never stops the request
      }
    }
  }

  #add(entry) {
    this.#entries.push(entry);
    if (this.#entries.length > MAX_ENTRIES) this.#entries.splice(0, this.#entries.length - MAX_ENTRIES);
    this.#changed();
    return entry;
  }

  // A fetch that logs every request, then behaves exactly like baseFetch.
  wrapFetch(baseFetch = globalThis.fetch) {
    return async (url, options = {}) => {
      const body = typeof options.body === 'string' ? options.body : '';
      const entry = this.#add({
        id: this.#nextId++,
        at: this.now(),
        ...describeRequest(body, this.describe),
        url: String(url).replace(/\/\/[^/@]*@/, '//'), // never a user:password part
        status: 'running',
        ms: null,
        bytes: null,
        summary: '',
        error: '',
        request: body.length > REQUEST_KEEP ? `${body.slice(0, REQUEST_KEEP)}\n… (${body.length} characters in all)` : body,
        response: '',
      });
      const started = Date.now();
      try {
        const response = await baseFetch(url, options);
        const buffer = await response.arrayBuffer();
        const text = decodeBody(buffer);
        const { summary, tallyError } = describeResponse(text, entry.requestId);
        Object.assign(entry, {
          ms: Date.now() - started,
          bytes: buffer.byteLength,
          status: !response.ok ? 'error' : tallyError ? 'tally-error' : 'ok',
          summary: response.ok ? summary : `HTTP ${response.status}`,
          error: response.ok ? tallyError : `Tally returned HTTP ${response.status}`,
          response: text.length > RESPONSE_KEEP ? `${text.slice(0, RESPONSE_KEEP)}\n… (${text.length} characters in all)` : text,
        });
        this.#changed();
        return new Response(buffer, { status: response.status, statusText: response.statusText, headers: response.headers });
      } catch (error) {
        const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
        Object.assign(entry, {
          ms: Date.now() - started,
          status: timedOut ? 'timeout' : 'error',
          error: timedOut ? 'No answer from Tally in time (timed out)' : `Cannot reach Tally: ${error?.message ?? error}`,
        });
        this.#changed();
        throw error;
      }
    };
  }

  // Newest first, without the XML (that comes per entry).
  list({ company = null } = {}) {
    const name = company ? company.toLowerCase() : null;
    return this.#entries
      .filter((e) => !name || !e.company || e.company.toLowerCase() === name)
      .map(({ request, response, ...rest }) => rest)
      .reverse();
  }

  get(id) {
    return this.#entries.find((e) => e.id === Number(id)) ?? null;
  }

  clear() {
    this.#entries = [];
    this.#changed();
  }
}

export const vaTallyLog = new TallyLog();
