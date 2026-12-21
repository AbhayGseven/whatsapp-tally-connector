// AI Assistant - the tools the AI may call. Each tool only CALLS code of the app that already
// exists (Tally requests, report / statement PDFs, the voucher XML of Voucher with AI);
// nothing of the other features is changed.
//
//   read tools   run at once, their answer goes back to the AI (and a PDF to the person)
//   write tools  (send a message, create / edit a voucher) never run here: they are checked
//                and return { pending } - the app shows the summary and waits for the
//                person's OK (see index.js)
import path from 'node:path';
import { TallyError } from '../tallyApi.js';
import { normalizePhone } from '../voucherApproval/rules.js';
import { baseTypeOf } from '../voucherApproval/voucherPrint.js';
import * as vaStore from '../voucherApproval/store.js';
import { fetchOutstanding, onlyOverdue, outstandingContent, outstandingHtml } from './outstandingTool.js';
import { MasterInputError, buildEdit, buildMaster, editTarget, editText, masterText, partyFieldsIn } from './masterTool.js';
import { buildStockSummary, dayBefore, parseStockMoves, stockMovesRequest, stockSummaryHtml } from './stockSummary.js';
import { matchItems, periodRange } from '../reportsAi/parse.js';
import { bsHtml, pickBill, plHtml, summariseBs, summarisePl } from '../reportsAi/tallyReports.js';
import { buildStatement, drCr, money, showDate } from '../customerRequests/tallyRequests.js';
import { balanceSheetHtml, ledgerVouchersHtml, profitLossHtml, splitBalanceSheet, stockSummaryHtml as tallyStockHtml, voucherRegisterHtml } from '../tallyLook.js';
import { isConnectionProblem } from '../queue/index.js';
import { KINDS, baseOf, canBeOptional, createVoucherXml, entriesTotal, familyOf, isSalesSide, lineAmount, rateOn, voucherTotal } from '../voucherAi/tallyVoucher.js';

export class ToolError extends Error {}

const LIST_MAX = 25;
const RESULT_MAX = 8000;
const safeName = (text) => String(text ?? '').replace(/[\\/:*?"<>|]/g, '-').slice(0, 80);
const round2 = (n) => Math.round(Number(n) * 100) / 100;

// "2026-12-14" / "20261214" / "14-12-2026" -> "20261214", or null.
export function ymdOf(text) {
  const s = String(text ?? '').trim();
  let m = s.match(/^(\d{4})-?(\d{2})-?(\d{2})$/);
  if (m) return `${m[1]}${m[2]}${m[3]}`;
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (m) return `${m[3]}${m[2].padStart(2, '0')}${m[1].padStart(2, '0')}`;
  return null;
}

// The period of a read tool: own dates, else the last `months` months up to today.
// Every report of the assistant covers the last 12 months unless the person names other dates.
export const DEFAULT_MONTHS = 12;

function period(input, months, now) {
  const from = ymdOf(input?.from);
  const to = ymdOf(input?.to);
  if (from) return periodRange({ from, ...(to ? { to } : {}) }, now);
  return periodRange({ months }, now);
}

// Names matching what was typed: the exact name (any case) wins.
export function findNames(names, typed) {
  const q = String(typed ?? '').trim().toLowerCase();
  if (!q) return [];
  const exact = names.filter((n) => n.toLowerCase() === q);
  if (exact.length) return exact;
  const hits = matchItems(names, q);
  return hits.length ? hits : closeNames(names, q);
}

// Small spelling mistakes ("abc tarders" -> ABC Traders, "gupta stor" -> Gupta Store): every
// typed word is close to a word of the name (1 letter wrong, 2 in long words). Only the closest
// names come back; a write tool still shows the exact name and waits for OK.
const wordsOf = (t) => String(t ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean);
const allowed = (w) => (w.length >= 8 ? 2 : w.length >= 4 ? 1 : 0);
function distance(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 99;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i];
    for (let j = 1; j <= b.length; j += 1) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
export function closeNames(names, typed) {
  const typedWords = wordsOf(typed);
  if (!typedWords.length || typedWords.join('').length < 4) return [];
  let best = Infinity;
  let hits = [];
  for (const name of names) {
    const nameWords = wordsOf(name);
    let total = 0;
    for (const w of typedWords) {
      let d = Infinity;
      for (const x of nameWords) d = Math.min(d, x.startsWith(w) && w.length >= 3 ? 0 : distance(w, x));
      if (d > allowed(w)) {
        total = Infinity;
        break;
      }
      total += d;
    }
    // or the whole name without spaces ("abctraders")
    const joined = distance(typedWords.join(''), nameWords.join(''));
    if (joined <= allowed(typedWords.join(''))) total = Math.min(total, joined);
    if (total === Infinity) continue;
    if (total < best) {
      best = total;
      hits = [name];
    } else if (total === best) hits.push(name);
  }
  return hits;
}

// One name for what was typed, or a ToolError the AI can show / ask about.
function oneName(names, typed, what) {
  const hits = findNames(names, typed);
  if (hits.length === 1) return hits[0];
  if (!hits.length) throw new ToolError(`No ${what} matches "${typed}" in Tally. Ask the person for the exact name.`);
  const plural = what === 'party' ? 'parties' : `${what}s`;
  throw new ToolError(`Several ${plural} match "${typed}": ${[...hits].sort().slice(0, LIST_MAX).join(' | ')}. Ask the person which one.`);
}

const s = (value) => ({ type: 'string', description: value });
const n = (value) => ({ type: 'number', description: value });
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const FROM = s('YYYY-MM-DD; leave out for the default period');
const TO = s('YYYY-MM-DD; default today');
const ITEMS = {
  type: 'array',
  items: obj({ name: s('Stock item'), qty: n('Quantity'), rate: n('Per unit; leave out to use the standard rate') }, ['name', 'qty']),
};
const ENTRIES = {
  type: 'array',
  description: 'Receipt / Payment / Contra / Journal lines; Dr total = Cr total',
  items: obj({ ledger: s('Ledger'), type: { type: 'string', enum: ['Dr', 'Cr'] }, amount: n('Amount') }, ['ledger', 'type', 'amount']),
};

// ---------------------------------------------------------------- definitions
// Kept short: they go with every AI call. Rules shared by all tools are in systemPrompt().

// permission: which tick on the person enables the tool (store.PERMISSIONS).
export const TOOLS = [
  {
    name: 'find_party',
    permission: ['ledger', 'send'],
    description: 'Find customer / supplier ledgers by part of the name, with their WhatsApp numbers.',
    parameters: obj({ name: s('Name or part of it') }, ['name']),
  },
  {
    name: 'get_ledger',
    permission: ['ledger'],
    description: 'Ledger statement of one party (opening, entries, closing) as PDF.',
    parameters: obj({ party: s('Party name'), from: FROM, to: TO }, ['party']),
  },
  {
    name: 'get_outstanding',
    permission: ['ledger'],
    description:
      'Outstanding as on today, as PDF. receivable = customers who owe us, payable = suppliers we owe. detail: parties (totals) or bills (bill date, due date, overdue days, ageing); default bills for one party, parties for all. method: auto (Tally bills, else ledger-wise FIFO), bill, ledger.',
    parameters: obj({
      side: { type: 'string', enum: ['receivable', 'payable'] },
      party: s('One party'),
      detail: { type: 'string', enum: ['parties', 'bills'] },
      method: { type: 'string', enum: ['auto', 'bill', 'ledger'] },
      min_overdue_days: n('Only bills overdue at least this many days'),
    }),
  },
  {
    name: 'get_report',
    permission: ['reports'],
    description: 'Profit & Loss (pl), Balance Sheet (bs, as on `to`) or stock (stock) as PDF.',
    parameters: obj({ report: { type: 'string', enum: ['pl', 'bs', 'stock'] }, from: FROM, to: TO, item: s('Stock: only when the person names an item for this report; leave out for all items') }, ['report']),
  },
  {
    name: 'get_sales_bills',
    permission: ['reports'],
    description: 'Sales bills of a period with the total, as PDF.',
    parameters: obj({ from: FROM, to: TO, party: s('One party') }),
  },
  {
    name: 'get_bill',
    permission: ['reports'],
    description: "One sales bill (Optional ones too) or a voucher this assistant made, by number, with Tally's print as PDF.",
    parameters: obj({ number: s('Bill number') }, ['number']),
  },
  {
    name: 'get_approvals',
    permission: ['approvals'],
    description: 'Voucher Approval: one approval by code (APR-…), or the list still waiting.',
    parameters: obj({ code: s('APR-… code') }),
  },
  {
    name: 'get_masters',
    permission: ['create', 'edit', 'masters'],
    description: 'Names in Tally, to show choices or find an exact name: items (unit, rate), ledgers (group), voucher types, groups, stock groups, units, godowns.',
    parameters: obj({ kind: { type: 'string', enum: ['items', 'ledgers', 'voucher_types', 'groups', 'stock_groups', 'units', 'godowns'] }, search: s('Part of the name') }, ['kind']),
  },
  {
    name: 'send_whatsapp',
    permission: ['send'],
    write: true,
    description: 'Send a WhatsApp message to a number, a party (number from its ledger) or a person of the assistant list, optionally with the last PDF of this chat.',
    parameters: obj({ to: s('Number or party name'), text: s('The message'), attach_last_file: { type: 'boolean' } }, ['to', 'text']),
  },
  {
    name: 'create_voucher',
    permission: ['create'],
    write: true,
    description: 'Create a voucher. Sales / Purchase / orders / notes: party + items. Receipt / Payment / Contra / Journal: entries.',
    parameters: obj(
      {
        voucher_type: s('As in Tally, e.g. Sales, GST Sales, Receipt'),
        date: s('YYYY-MM-DD; default today'),
        party: s('Party (item vouchers)'),
        sales_ledger: s('Sales / purchase ledger, if Tally has several'),
        items: ITEMS,
        entries: ENTRIES,
        narration: s('Narration'),
      },
      ['voucher_type'],
    ),
  },
  {
    name: 'create_master',
    permission: ['masters'],
    write: true,
    description:
      'Create one master: party (customer / supplier), ledger, group, item, stock_group, stock_category, unit, godown, cost_category or cost_centre. It checks duplicates, groups and units itself. Needs: party -> customer or supplier; ledger / group -> parent group; item -> unit.',
    parameters: obj(
      {
        type: { type: 'string', enum: ['party', 'ledger', 'group', 'item', 'stock_group', 'stock_category', 'unit', 'godown', 'cost_category', 'cost_centre'] },
        name: s('New name (unit: symbol, e.g. Box)'),
        group: s('Parent. party: Sundry Debtors (customer) / Sundry Creditors (supplier); item: stock group'),
        gstin: s('Party GSTIN'),
        state: s('Party state'),
        address: { type: 'array', items: { type: 'string' } },
        pincode: s('Party pincode'),
        mobile: s('Party mobile'),
        email: s('Party email'),
        pan: s('Party PAN'),
        credit_days: n('Party credit days'),
        tax_type: { type: 'string', enum: ['CGST', 'SGST', 'IGST', 'Cess'], description: 'Tax ledger under Duties & Taxes' },
        tax_rate: n('Tax ledger rate %'),
        unit: s('Item unit, e.g. Nos'),
        hsn: s('Item HSN'),
        gst_rate: n('Item GST %'),
        rate: n('Item selling rate'),
        formal_name: s('Unit full name'),
        decimals: n('Unit decimal places'),
        category: s('Item: stock category; cost_centre: cost category'),
      },
      ['type', 'name'],
    ),
  },
  {
    name: 'edit_master',
    permission: ['masters'],
    write: true,
    description:
      'Change ONE existing master (party, ledger, group, item, stock group, stock category, unit, godown, cost category, cost centre): only the fields given change, the rest stays. Party: GSTIN, registration, state, address, PIN, mobile, email, PAN, credit days. Item: selling rate, HSN, GST %. Any: new_name, group (parent). Never deletes.',
    parameters: obj(
      {
        name: s('The master as it is in Tally now (as typed)'),
        type: { type: 'string', enum: ['party', 'ledger', 'group', 'item', 'stock_group', 'stock_category', 'unit', 'godown', 'cost_category', 'cost_centre'], description: 'Only when the same name is several kinds' },
        new_name: s('Rename to'),
        group: s('New parent group / stock group / godown'),
        gstin: s('Party GSTIN'),
        registration_type: { type: 'string', enum: ['Regular', 'Composition', 'Unregistered/Consumer'] },
        state: s('Party state'),
        address: { type: 'array', items: { type: 'string' } },
        pincode: s('Party PIN'),
        mobile: s('Party mobile'),
        email: s('Party email'),
        pan: s('Party PAN'),
        credit_days: n('Party credit days'),
        rate: n('Item standard selling rate'),
        hsn: s('Item HSN'),
        gst_rate: n('Item GST %'),
      },
      ['name'],
    ),
  },
  {
    name: 'edit_voucher',
    permission: ['edit'],
    write: true,
    description: 'Change a voucher this assistant made (its number, AIA- code or "last"). Give only what changes; items / entries replace all lines.',
    parameters: obj(
      {
        voucher: s('Number, AIA- code or "last"'),
        date: s('YYYY-MM-DD'),
        party: s('Party'),
        sales_ledger: s('Sales / purchase ledger'),
        items: ITEMS,
        entries: ENTRIES,
        narration: s('Narration'),
      },
      ['voucher'],
    ),
  },
];

// The tools a person may use (their ticks; edit only when the company allows edits).
export function toolsFor(person, settings) {
  const allowed = new Set(person.tools);
  if (!settings.allowEdit) allowed.delete('edit');
  return TOOLS.filter((t) => t.permission.some((p) => allowed.has(p)));
}

// ---------------------------------------------------------------- shared look-ups (cached per turn)

// ctx.lookups (optional): a short-lived cache kept between messages of the same company, so the
// next message does not read the same Tally lists again (cleared when the assistant creates or
// changes something in Tally). A read that fails is never kept.
async function memo(ctx, key, fn) {
  ctx.cache ??= new Map();
  if (!ctx.cache.has(key)) {
    const shared = ctx.lookups?.get(key);
    ctx.cache.set(key, shared !== undefined ? shared : await fn());
    if (shared === undefined) ctx.lookups?.set(key, ctx.cache.get(key));
  }
  return ctx.cache.get(key);
}
const contacts = (ctx) => memo(ctx, 'contacts', () => ctx.src.requests.contacts(ctx.config, ctx.company.name));
const partyMatches = async (ctx, typed) => findNames((await contacts(ctx)).parties, typed).length > 0;
// A person of this company's AI Assistant list, by name (one only), e.g. "send it to Naman".
function personNamed(ctx, typed) {
  let people = [];
  try {
    people = ctx.store?.listPeople?.(ctx.company.id) ?? [];
  } catch {
    people = [];
  }
  const hits = findNames(people.map((p) => p.name), typed);
  return hits.length === 1 ? people.find((p) => p.name === hits[0]) : null;
}
const masters = (ctx) => memo(ctx, 'masters', () => ctx.src.vouchers.masters(ctx.config, ctx.company.name));
const allMasters = (ctx) => memo(ctx, 'allMasters', () => ctx.src.masters.masters(ctx.config, ctx.company.name));
const voucherTypes = (ctx) => memo(ctx, 'types', () => ctx.src.vouchers.voucherTypes(ctx.config, ctx.company.name));

async function pdf(ctx, html, name) {
  if (!ctx.renderPdf || !ctx.pdfDir) return null;
  const file = path.join(ctx.pdfDir, `${safeName(`${ctx.turnId}-${name}`)}.pdf`);
  await ctx.renderPdf(html, file, { scale: 1 });
  return { file, fileName: `${safeName(name)}.pdf` };
}

// A PDF laid out like Tally's own report (as in Reports with AI): tallyHtml reads Tally's report;
// Tally cannot give it -> the simple PDF (appHtml), so a PDF always comes. Tally not reachable:
// the error goes on (the tool says Tally is not available).
async function tallyStylePdf(ctx, tallyHtml, appHtml, name) {
  if (!ctx.renderPdf || !ctx.pdfDir) return null;
  let html;
  try {
    html = await tallyHtml();
  } catch (error) {
    if (isConnectionProblem(error)) throw error;
    html = await appHtml();
  }
  return pdf(ctx, html, name);
}

// ---------------------------------------------------------------- read tools

const RUN = {
  async find_party(input, ctx) {
    const { rows, parties } = await contacts(ctx);
    const hits = findNames(parties, input.name).slice(0, LIST_MAX);
    if (!hits.length) return { content: { matches: [], note: `No party matches "${input.name}".` } };
    const numbers = (ledger) => rows.filter((r) => r.ledger === ledger && r.kind === 'number').map((r) => r.target);
    return { content: { matches: hits.map((name) => ({ name, whatsapp: numbers(name) })) } };
  },

  async get_ledger(input, ctx) {
    const { parties } = await contacts(ctx);
    const ledger = oneName(parties, input.party, 'party');
    const { from, to } = period(input, DEFAULT_MONTHS, ctx.now);
    const vouchers = await ctx.src.requests.vouchers(ctx.config, ctx.company.name, ledger);
    const info = await ctx.src.requests.ledger(ctx.config, ctx.company.name, ledger);
    let types = [];
    try {
      types = await voucherTypes(ctx);
    } catch {
      types = [];
    }
    const st = buildStatement({ opening: info?.opening ?? 0, vouchers, from, to, types });
    // Laid out like Tally's Ledger Vouchers (To / By the other ledger, Current Total, Closing Balance).
    const file = await pdf(ctx, ledgerVouchersHtml({ companyName: ctx.company.name, ledger, statement: st, tallyClosing: info?.closing ?? null }), `Ledger ${ledger} ${to}`);
    return {
      file,
      content: {
        party: ledger,
        period: `${showDate(from)} to ${showDate(to)}`,
        opening: drCr(st.opening),
        debit: money(st.debit),
        credit: money(st.credit),
        closing: drCr(st.closing),
        closingMeaning: st.closing < 0 ? 'Dr: the party owes us' : st.closing > 0 ? 'Cr: we owe the party / advance' : 'nil',
        entries: st.rows.length,
        lastEntries: st.rows.slice(-8).map((r) => `${showDate(r.date)} ${r.voucherType} ${r.voucherNo} ${r.debit ? `Dr ${money(r.debit)}` : `Cr ${money(r.credit)}`}`),
        pdf: file ? 'The full statement PDF is sent with your reply.' : 'No PDF.',
      },
    };
  },

  async get_outstanding(input, ctx) {
    const side = input.side === 'payable' ? 'payable' : 'receivable';
    const minDays = Number(input.min_overdue_days) > 0 ? Math.floor(Number(input.min_overdue_days)) : 0;
    const detail = minDays > 0 || input.detail === 'bills' || (!input.detail && Boolean(input.party));
    const method = ['bill', 'ledger'].includes(input.method) ? input.method : 'auto';
    let report = await fetchOutstanding(ctx.tallyClient, ctx.config, ctx.company.name, { side, method, party: input.party || null, detail, now: ctx.now, match: findNames });
    if (input.party && !report.parties.length) {
      return { content: `No ${side === 'payable' ? 'supplier we owe' : 'customer who owes us'} matches "${input.party}". Check the name with find_party.` };
    }
    if (input.party && report.parties.length > 1 && report.parties.length <= LIST_MAX && detail) {
      // Several parties match: ask which one (no PDF yet).
      return { content: `Several parties match "${input.party}": ${report.parties.map((p) => p.name).sort().join(' | ')}. Ask the person which one.` };
    }
    if (minDays) report = onlyOverdue(report, minDays);
    if (!report.parties.length) return { content: minDays ? `Nothing is overdue ${minDays}+ days.` : 'Nothing is outstanding.' };
    const label = `${side === 'payable' ? 'Payable' : 'Outstanding'}${report.parties.length === 1 ? ` ${report.parties[0].name}` : ''} ${periodRange({}, ctx.now).to}`;
    const file = await pdf(ctx, outstandingHtml(report, { companyName: ctx.company.name, detail, minDays }), label);
    return { file, content: outstandingContent(report, { detail, minDays }) };
  },

  async get_report(input, ctx) {
    const company = ctx.company.name;
    if (input.report === 'bs') {
      const asOn = ymdOf(input.to) ?? periodRange({}, ctx.now).to;
      const asOnMs = Date.UTC(Number(asOn.slice(0, 4)), Number(asOn.slice(4, 6)) - 1, Number(asOn.slice(6, 8)));
      const fyFrom = periodRange({ fy: true }, asOnMs).from;
      // Tally's own Balance Sheet with its sub-groups / ledgers: liabilities and assets on Tally's
      // sides (Tally sends liabilities negative), the PDF laid out like Tally's.
      let lines = null;
      try {
        lines = await ctx.src.reports.tallyLines(ctx.config, company, 'bs', fyFrom, asOn);
      } catch (error) {
        if (isConnectionProblem(error)) throw error;
        lines = null;
      }
      if (lines) {
        const bs = splitBalanceSheet(lines);
        const file = await pdf(ctx, balanceSheetHtml({ companyName: company, asOn, lines }), `Balance Sheet ${asOn}`);
        const side = (groups) =>
          groups.map((g) => `${g.name}: ${g.amount === null ? 'nil' : money(g.amount)}${g.amount < 0 ? ' (negative)' : ''}${g.subs.length ? ` [${g.subs.map((x) => `${x.name} ${money(x.amount)}${x.amount < 0 ? ' (negative)' : ''}`).join('; ')}]` : ''}`);
        return {
          file,
          content: {
            asOn: showDate(asOn),
            liabilities: side(bs.liabilities),
            assets: side(bs.assets),
            totalLiabilities: money(bs.totalLiabilities),
            totalAssets: money(bs.totalAssets),
          },
        };
      }
      const bs = summariseBs(await ctx.src.reports.report(ctx.config, company, 'bs', fyFrom, asOn));
      const file = await pdf(ctx, bsHtml({ companyName: company, asOn, bs }), `Balance Sheet ${asOn}`);
      return {
        file,
        content: {
          asOn: showDate(asOn),
          liabilities: bs.liabilities.map((l) => `${l.name}: ${money(l.amount)}`),
          assets: bs.assets.map((l) => `${l.name}: ${money(l.amount)}`),
          totalLiabilities: money(bs.totalLiabilities),
          totalAssets: money(bs.totalAssets),
        },
      };
    }
    const { from, to } = period(input, DEFAULT_MONTHS, ctx.now);
    if (input.report === 'pl') {
      const pl = summarisePl(await ctx.src.reports.report(ctx.config, company, 'pl', from, to));
      const file = await tallyStylePdf(
        ctx,
        async () => profitLossHtml({ companyName: company, from, to, lines: await ctx.src.reports.tallyLines(ctx.config, company, 'pl', from, to) }),
        () => plHtml({ companyName: company, from, to, pl }),
        `Profit and Loss ${to}`,
      );
      return {
        file,
        content: {
          period: `${showDate(from)} to ${showDate(to)}`,
          groups: pl.groups.map((l) => `${l.name}: ${money(l.amount)} ${l.amount < 0 ? 'Dr' : 'Cr'}`),
          grossProfit: pl.gross === null ? null : money(pl.gross) + (pl.gross < 0 ? ' (loss)' : ''),
          netProfit: money(pl.net) + (pl.net < 0 ? ' (loss)' : ''),
        },
      };
    }
    if (input.report !== 'stock') throw new ToolError('report must be pl, bs or stock.');
    let items = await ctx.src.reports.stockItems(ctx.config, company, from, to);
    const allCount = items.length;
    if (input.item) {
      const names = new Set(matchItems(items.map((i) => i.name), input.item));
      items = items.filter((i) => names.has(i.name));
      if (!items.length) return { content: { note: `No stock item matches "${input.item}".` } };
    }
    // Every item is listed (also with no stock and no movement), with the opening of the period.
    const moved = items.filter((i) => Math.abs(i.qty) > 0.0005 || (i.inward ?? 0) > 0 || (i.outward ?? 0) > 0).length;
    // Tell the AI what this report is, so it can say it (one item asked for / all items).
    const shows = input.item
      ? `Only items matching "${input.item}" (${items.length} of ${allCount} items). Say this in your reply.`
      : `All ${allCount} items. ${moved} have stock or a movement in the period, the others show 0. Optional vouchers and orders do not change stock in Tally.`;
    if (!items.length) return { content: { period: `${showDate(from)} to ${showDate(to)}`, shows, note: 'Tally has no stock items.' } };
    // Tally's Stock Summary: opening = the closing of the day before; in / out values from the
    // period's vouchers. Either part not readable -> the report still comes, with less in it.
    let opening = [];
    try {
      const before = dayBefore(from);
      opening = await ctx.src.reports.stockItems(ctx.config, company, before, before);
    } catch {
      opening = [];
    }
    let moves = null;
    try {
      let types = [];
      try {
        types = await voucherTypes(ctx);
      } catch {
        types = [];
      }
      moves = parseStockMoves(await ctx.tallyClient.postXml(ctx.config, stockMovesRequest(company, from, to)), types);
    } catch {
      moves = null;
    }
    const summary = buildStockSummary({ closing: items, opening, moves });
    // The PDF: Tally's own Stock Summary laid out like Tally (only the items asked for); Tally
    // cannot give it -> the summary made here.
    const wanted = new Set(items.map((i) => i.name.toLowerCase()));
    const file = await tallyStylePdf(
      ctx,
      async () => {
        const rows = (await ctx.src.reports.stockSummary(ctx.config, company, from, to)).filter((r) => wanted.has(r.name.toLowerCase()));
        if (!rows.length) throw new Error('the items are not in Tally\'s Stock Summary');
        return tallyStockHtml({ companyName: company, from, to, rows });
      },
      () => stockSummaryHtml({ companyName: company, from, to, summary }),
      `Stock Summary ${to}`,
    );
    const t = summary.total;
    return {
      file,
      content: {
        period: `${showDate(from)} to ${showDate(to)}`,
        shows,
        items: items.length,
        list: summary.rows.slice(0, LIST_MAX).map((r) => `${r.name}: ${r.closing.qty} ${r.unit ?? ''}`.trim() + ` (value ${money(r.closing.value ?? 0)})`),
        more: items.length > LIST_MAX ? items.length - LIST_MAX : 0,
        totals: {
          opening: t.opening === null ? 'not known' : money(t.opening),
          inwards: t.inward === null ? 'not known' : money(t.inward),
          outwards: t.outward === null ? 'not known' : money(t.outward),
          closing: t.closing === null ? 'not known' : money(t.closing),
        },
      },
    };
  },

  async get_sales_bills(input, ctx) {
    const { from, to } = period(input, DEFAULT_MONTHS, ctx.now);
    let types = [];
    try {
      types = await voucherTypes(ctx);
    } catch {
      types = [];
    }
    let bills = (await ctx.src.reports.periodBills(ctx.config, ctx.company.name, from, to)).filter(
      (b) => !b.optional && !b.cancelled && b.date >= from && b.date <= to && baseTypeOf(b.voucherType, types).toLowerCase() === 'sales',
    );
    if (input.party) {
      const names = new Set(findNames([...new Set(bills.map((b) => b.party))], input.party));
      bills = bills.filter((b) => names.has(b.party));
    }
    bills.sort((a, b) => (b.date === a.date ? (b.masterId ?? 0) - (a.masterId ?? 0) : b.date.localeCompare(a.date)));
    const total = round2(bills.reduce((sum, b) => sum + b.amount, 0));
    // Laid out like Tally's Sales Register (oldest first).
    const register = [...bills].reverse().map((b) => ({ date: b.date, particulars: b.party, voucherType: b.voucherType, voucherNo: b.voucherNo, debit: b.amount, credit: 0 }));
    const file = bills.length ? await pdf(ctx, voucherRegisterHtml({ companyName: ctx.company.name, title: 'Sales Register', from, to, rows: register }), `Sales bills ${to}`) : null;
    return {
      file,
      content: {
        period: `${showDate(from)} to ${showDate(to)}`,
        bills: bills.length,
        total: money(total),
        list: bills.slice(0, LIST_MAX).map((b) => `${b.voucherNo || '-'} | ${showDate(b.date)} | ${b.party || '-'} | ${money(b.amount)}`),
        more: bills.length > LIST_MAX ? bills.length - LIST_MAX : 0,
      },
    };
  },

  async get_bill(input, ctx) {
    let types = [];
    try {
      types = await voucherTypes(ctx);
    } catch {
      types = [];
    }
    const bills = await ctx.src.reports.bills(ctx.config, ctx.company.name, String(input.number));
    const sales = bills.filter((b) => !b.cancelled && b.masterId && baseTypeOf(b.voucherType, types).toLowerCase() === 'sales');
    let bill = pickBill(sales, String(input.number));
    if (!bill) {
      // A voucher made by this assistant (any type, e.g. a Sales Order): printed by its Tally ID.
      const key = String(input.number).trim().toLowerCase();
      const mine = ctx.store?.listVouchers?.(ctx.company.id, 200)?.find((x) => x.masterId && (String(x.voucherNo ?? '').toLowerCase() === key || x.code.toLowerCase() === key));
      if (mine) bill = { masterId: mine.masterId, voucherNo: mine.voucherNo || mine.code, date: mine.date, party: mine.data?.party ?? '', amount: voucherAmount(mine.data), voucherType: mine.voucherType, optional: !!mine.data?.optional };
    }
    if (!bill) return { content: { note: `No sales bill number ${input.number} in Tally.` } };
    let file = null;
    if (ctx.tallyPdf && ctx.pdfDir) {
      try {
        file = { file: await ctx.tallyPdf.export(ctx.config, ctx.company.name, bill, path.join(ctx.pdfDir, `${safeName(`${ctx.turnId}-bill-${bill.voucherNo}`)}.pdf`)), fileName: `${safeName(`Bill ${bill.voucherNo}`)}.pdf` };
      } catch {
        file = null;
      }
    }
    return {
      file,
      content: { number: bill.voucherNo, date: showDate(bill.date), party: bill.party, amount: money(bill.amount), type: bill.voucherType, ...(bill.optional ? { optional: true } : {}), pdf: file ? "Tally's print is sent with your reply." : 'The print could not be made.' },
    };
  },

  async get_approvals(input, ctx) {
    const show = (a) => ({
      code: a.code,
      status: a.status,
      voucher: `${a.voucherType ?? ''} ${a.voucherNo ?? ''}`.trim(),
      date: a.voucherDate,
      party: a.party,
      amount: a.amount === null || a.amount === undefined ? null : money(a.amount),
      checker: a.checker?.name || a.checker?.value || null,
      approver: a.approver?.name || a.approver?.value || null,
    });
    if (input.code) {
      const a = vaStore.getApprovalByCode(String(input.code).trim().toUpperCase());
      if (!a || a.companyId !== ctx.company.id) return { content: { note: `No approval ${input.code} for this company.` } };
      return { content: show(a) };
    }
    const waiting = vaStore.listByStatus(ctx.company.id, ['PENDING_CHECKER', 'PENDING_APPROVER']);
    return { content: { waiting: waiting.length, list: waiting.slice(0, LIST_MAX).map(show) } };
  },

  async get_masters(input, ctx) {
    if (input.kind === 'voucher_types') {
      const types = await voucherTypes(ctx);
      const ok = types.filter((t) => baseOf(types, t.name)).map((t) => `${t.name} (${baseOf(types, t.name)})`);
      return { content: { voucherTypes: input.search ? ok.filter((t) => t.toLowerCase().includes(String(input.search).toLowerCase())) : ok } };
    }
    if (['groups', 'stock_groups', 'units', 'godowns'].includes(input.kind)) {
      const all = await allMasters(ctx);
      const list = { groups: all.groups, stock_groups: all.stockGroups, units: all.units, godowns: all.godowns }[input.kind] ?? [];
      const text = list.map((x) => (typeof x === 'string' ? x : x.parent && !/primary/i.test(x.parent) ? `${x.name} (under ${x.parent})` : x.name));
      const shown = input.search ? text.filter((x) => x.toLowerCase().includes(String(input.search).toLowerCase())) : text;
      return { content: { [input.kind]: shown.slice(0, 80), more: Math.max(0, shown.length - 80) } };
    }
    const m = await masters(ctx);
    const today = periodRange({}, ctx.now).to;
    if (input.kind === 'items') {
      const names = input.search ? new Set(findNames(m.items.map((i) => i.name), input.search)) : null;
      const items = m.items.filter((i) => !names || names.has(i.name));
      return {
        content: {
          items: items.slice(0, 40).map((i) => ({ name: i.name, unit: i.unit, sellingRate: rateOn(i.prices, today), purchaseRate: rateOn(i.costs, today) })),
          more: Math.max(0, items.length - 40),
        },
      };
    }
    const names = input.search ? new Set(findNames(m.ledgers.map((l) => l.name), input.search)) : null;
    const ledgers = m.ledgers.filter((l) => !names || names.has(l.name));
    return {
      content: {
        ledgers: ledgers.slice(0, 40).map((l) => `${l.name} (${l.group})`),
        more: Math.max(0, ledgers.length - 40),
        salesLedgers: m.salesLedgers,
        purchaseLedgers: m.purchaseLedgers,
      },
    };
  },

  // ---------------------------------------------------------------- write tools (checked, not run)

  async send_whatsapp(input, ctx) {
    const text = String(input.text ?? '').trim();
    if (!text) throw new ToolError('The message text is empty.');
    const to = String(input.to ?? '').trim();
    let chatId = null;
    let label = null;
    const digits = to.replace(/[\s+()-]/g, '');
    if (/^\d{10,15}$/.test(digits)) {
      const number = normalizePhone(digits);
      if (!number) throw new ToolError(`"${to}" is not a valid WhatsApp number.`);
      chatId = `${number}@s.whatsapp.net`;
      label = `+${number}`;
    } else if (!(await partyMatches(ctx, to)) && personNamed(ctx, to)) {
      const person = personNamed(ctx, to);
      chatId = `${person.number}@s.whatsapp.net`;
      label = `${person.name} (+${person.number})`;
    } else {
      const { rows, parties } = await contacts(ctx);
      const ledger = oneName(parties, to, 'party');
      const contact = rows.find((r) => r.ledger === ledger && r.kind === 'number') ?? rows.find((r) => r.ledger === ledger && r.kind === 'group');
      if (!contact) throw new ToolError(`No WhatsApp number is written in the Tally ledger of ${ledger}. Ask the person for the number.`);
      chatId = contact.kind === 'group' ? (String(contact.target).endsWith('@g.us') ? contact.target : `${contact.target}@g.us`) : `${contact.target}@s.whatsapp.net`;
      label = contact.kind === 'group' ? `${ledger} (WhatsApp group)` : `${ledger} (+${contact.target})`;
    }
    const file = input.attach_last_file ? ctx.lastFile : null;
    if (input.attach_last_file && !file) throw new ToolError('No PDF was made in this chat yet, so nothing can be attached.');
    const summary = [`📤 *Send on WhatsApp* to ${label}:`, '', text, ...(file ? ['', `📎 ${file.fileName}`] : []), '', 'Reply *OK* to send, or *CANCEL*.'].join('\n');
    return { pending: { kind: 'send', payload: { chatId, label, text, ...(file ? { file: file.file, fileName: file.fileName } : {}) }, summary } };
  },

  async create_voucher(input, ctx) {
    const v = await buildVoucher(input, ctx, null);
    return { pending: { kind: 'create', payload: { v }, summary: `${voucherText(v, ctx)}\n\nReply *OK* to create it in Tally, or *CANCEL*.` } };
  },

  async create_master(input, ctx) {
    const { master, similar } = buildMaster(input, await allMasters(ctx));
    return { pending: { kind: 'master', payload: { master }, summary: `${masterText(master, similar)}\n\nReply *OK* to create it in Tally, or *CANCEL*.` } };
  },

  // A change of one existing master (as Master with AI): checked here, done only after OK.
  async edit_master(input, ctx) {
    const all = await allMasters(ctx);
    const target = editTarget(input, all);
    // A party's details from Tally: the summary shows the values now, nothing else is lost.
    const detail = target.type === 'party' && partyFieldsIn(input) ? ((await ctx.src.masters.ledgerDetail(ctx.config, ctx.company.name, target.found.name)) ?? {}) : {};
    const edit = buildEdit(input, all, target, detail);
    // Kind 'master' (the table allows it); payload.edit says it is a change, not a new master.
    return { pending: { kind: 'master', payload: { edit }, summary: `${editText(edit)}\n\nReply *OK* to save this change in Tally, or *CANCEL*.` } };
  },

  async edit_voucher(input, ctx) {
    const key = String(input.voucher ?? '').trim();
    const mine = ctx.store.listVouchers(ctx.company.id, 200);
    const old =
      key.toLowerCase() === 'last'
        ? mine.find((x) => x.number === ctx.person.number) ?? mine[0]
        : mine.find((x) => x.code.toLowerCase() === key.toLowerCase()) ?? mine.find((x) => String(x.voucherNo ?? '').toLowerCase() === key.toLowerCase());
    if (!old) throw new ToolError(`Only vouchers created by this AI Assistant can be changed, and "${key}" is not one of them.`);
    const v = await buildVoucher(input, ctx, old.data);
    const before = voucherText(old.data, ctx, { title: 'Before' });
    const after = voucherText(v, ctx, { title: 'After' });
    let note = '';
    try {
      if (vaStore.getSettings(ctx.company.id).enabled) note = '\n\nNote: if Voucher Approval has a rule for this voucher type, it asks for approval again after the change.';
    } catch {
      note = '';
    }
    return {
      pending: {
        kind: 'edit',
        payload: { voucherId: old.id, v },
        summary: `✏️ *Change ${old.voucherType} ${old.voucherNo || old.code}*\n\n${before}\n\n${after}${note}\n\nReply *OK* to change it in Tally, or *CANCEL*.`,
      },
    };
  },
};

// ---------------------------------------------------------------- vouchers

// The voucher of create_voucher / edit_voucher, checked against Tally's names.
// base: the voucher being changed (edit) or null (new).
async function buildVoucher(input, ctx, base) {
  const m = await masters(ctx);
  const types = await voucherTypes(ctx);
  const typeName = input.voucher_type ?? base?.voucherType;
  const typeHit = types.find((t) => t.name.toLowerCase() === String(typeName ?? '').trim().toLowerCase());
  const supported = types.filter((t) => baseOf(types, t.name)).map((t) => t.name);
  if (!typeHit) throw new ToolError(`No voucher type "${typeName}" in Tally. Types that can be made: ${supported.join(', ')}.`);
  const kind = baseOf(types, typeHit.name);
  if (!kind || !KINDS[kind]) throw new ToolError(`"${typeHit.name}" cannot be made by the assistant. Types that can be made: ${supported.join(', ')}.`);
  const date = input.date ? ymdOf(input.date) : base?.date ?? periodRange({}, ctx.now).to;
  if (!date) throw new ToolError(`"${input.date}" is not a date (use YYYY-MM-DD).`);
  const v = {
    voucherType: typeHit.name,
    base: kind,
    date,
    optional: base ? base.optional : ctx.settings.createAs === 'optional' && canBeOptional(kind),
    narration: input.narration !== undefined ? String(input.narration ?? '').trim() : base?.narration ?? '',
  };
  const ledgerNames = m.ledgers.map((l) => l.name);
  if (familyOf(kind) === 'accounts') {
    const entries = input.entries ?? (base?.base && familyOf(base.base) === 'accounts' ? base.entries : null);
    if (!entries?.length) throw new ToolError('Give the ledger entries (ledger, Dr / Cr, amount).');
    v.entries = entries.map((e) => ({ ledger: oneName(ledgerNames, e.ledger, 'ledger'), type: e.type === 'Cr' ? 'Cr' : 'Dr', amount: round2(e.amount) }));
    if (v.entries.some((e) => !(e.amount > 0))) throw new ToolError('Every ledger line needs an amount above 0.');
    if (entriesTotal(v.entries, 'Dr') !== entriesTotal(v.entries, 'Cr')) throw new ToolError(`Dr total ${money(entriesTotal(v.entries, 'Dr'))} and Cr total ${money(entriesTotal(v.entries, 'Cr'))} do not match.`);
  } else {
    const sales = isSalesSide(kind);
    const partyNames = [...new Set([...m.parties.map((p) => p.name), ...ledgerNames])];
    const party = input.party ?? base?.party;
    if (!party) throw new ToolError('Which party (customer / supplier) is this voucher for?');
    v.party = oneName(partyNames, party, 'party');
    const books = sales ? m.salesLedgers : m.purchaseLedgers;
    const wanted = input.sales_ledger ?? base?.ledger;
    if (wanted) v.ledger = oneName(books.length ? books : ledgerNames, wanted, sales ? 'sales ledger' : 'purchase ledger');
    else if (books.length === 1) v.ledger = books[0];
    else if (!books.length) throw new ToolError(`Tally has no ${sales ? 'sales' : 'purchase'} ledger.`);
    else throw new ToolError(`Which ${sales ? 'sales' : 'purchase'} ledger? ${books.join(' | ')}`);
    const lines = input.items ?? (base && familyOf(base.base) === 'items' ? base.lines : null);
    if (!lines?.length) throw new ToolError('Give the items (name, quantity, rate).');
    const itemNames = m.items.map((i) => i.name);
    v.lines = lines.map((l) => {
      const name = oneName(itemNames, l.name, 'stock item');
      const item = m.items.find((i) => i.name === name);
      const qty = Number(l.qty);
      if (!(qty > 0)) throw new ToolError(`The quantity of ${name} is missing.`);
      let rate = l.rate === undefined || l.rate === null || l.rate === '' ? null : Number(l.rate);
      if (rate === null) rate = rateOn(sales ? item.prices : item.costs, date);
      if (rate === null || !(rate >= 0)) throw new ToolError(`The rate of ${name} is missing (Tally has no standard rate). Ask the person.`);
      return { name, qty, unit: item.unit, rate: round2(rate) };
    });
    v.godown = base?.godown;
  }
  // The same check Tally's XML gets (nothing is sent).
  try {
    createVoucherXml(ctx.company.name, { ...v, code: 'AIA-000000' });
  } catch (error) {
    throw new ToolError(error?.message ?? String(error));
  }
  return v;
}

export const voucherAmount = (v) => (familyOf(v.base) === 'accounts' ? entriesTotal(v.entries, 'Dr') : voucherTotal(v.lines));

export function voucherText(v, ctx, { title = null } = {}) {
  const mode = canBeOptional(v.base) ? (v.optional ? 'Optional' : 'Regular') : '';
  const head = `${title ? `*${title}:* ` : '🧾 '}*${v.voucherType}*${mode ? ` (${mode})` : ''} – ${showDate(v.date)}`;
  const body =
    familyOf(v.base) === 'accounts'
      ? v.entries.map((e) => `• ${e.type} ${e.ledger}: ${money(e.amount)}`)
      : [`Party: ${v.party}`, `Ledger: ${v.ledger}`, ...v.lines.map((l) => `• ${l.name} – ${l.qty}${l.unit ? ` ${l.unit}` : ''} × ${money(l.rate)} = ${money(lineAmount(l))}`)];
  return [head, ...body, `Total: ${money(voucherAmount(v))}`, ...(v.narration ? [`Narration: ${v.narration}`] : [])].join('\n');
}

// ---------------------------------------------------------------- run one call

// -> { content (text for the AI), isError, file?, pending? }
// Some AIs fill every field, also the ones the person never gave ("", [], null, rate 0 / -1).
// Those are left out here, so a tool never mistakes a filler for a real value.
export function cleanInput(value) {
  if (Array.isArray(value)) return value.map(cleanInput);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, v] of Object.entries(value)) {
    if (v === null || v === undefined) continue;
    if (typeof v === 'string' && !v.trim()) continue;
    if (Array.isArray(v) && !v.length) continue;
    if (key === 'rate' && typeof v === 'number' && v <= 0) continue; // 0 / -1: "not given" (the standard rate is used or asked)
    out[key] = cleanInput(v);
  }
  return out;
}

export async function runTool(name, input, ctx) {
  const def = TOOLS.find((t) => t.name === name);
  if (!def || !ctx.allowed.has(name)) return { content: `The tool ${name} is not available for this person.`, isError: true };
  if (input?.__invalid) return { content: 'The tool input was not valid JSON. Try again.', isError: true };
  try {
    const out = await RUN[name](cleanInput(input ?? {}), ctx);
    if (out.pending) return { content: 'Waiting for the person to reply OK. The summary was sent to them.', pending: out.pending };
    const text = typeof out.content === 'string' ? out.content : JSON.stringify(out.content);
    return { content: text.length > RESULT_MAX ? `${text.slice(0, RESULT_MAX)}…` : text, file: out.file ?? null };
  } catch (error) {
    if (error instanceof ToolError || error instanceof TallyError || error instanceof MasterInputError) return { content: error.message, isError: true };
    throw error;
  }
}

