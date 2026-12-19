// Feature 6 - Reports with AI: the owners and salespeople listed on the screen get a menu on
// WhatsApp
//   1 – Profit & Loss   2 – Balance Sheet   3 – Stock level   4 – Sales bills   5 – Customer ledger
// and answer "1" (P&L of the default period, 12 months, set on the screen), "1 3" (last 3
// months), "2", "3" (all items, godown-wise: opening / in / out / closing of the default period), "3 cement" (items matching "cement"), "3 3 months", "4" (the
// bill-wise list of the default period), "4 3 months", "4 245" (bill no. 245), "5 sharma" (the ledger statement of
// the party matching "sharma", default period), "5 sharma 3 months" - or the report's name ("p&l", "balance sheet",
// "stock cement", "bill 245", "ledger sharma").
// With "Read messages with AI" the person's own words are read by the AI, which only says
// WHICH preset report is wanted (and the period / item / bill no.). The data always comes
// from TallyPrime (read-only), as text + PDF in the same chat. Each person gets only the
// reports ticked for them on the screen (default: owner all, salesperson Stock + Bill).
//
// Who is answered: only a number listed on the screen (personal chat, not groups). Everyone
// else is passed on untouched (Customer Requests etc. still get it).
//
// Jobs (action queue, nothing is lost while Tally / WhatsApp is not available):
//   rai.request  checks, reads Tally, makes the PDF
//   rai.reply    the answer (PDF + text) on WhatsApp
//
// Registered on the message router AFTER Voucher with AI / Master with AI / Voucher Approval
// and BEFORE Customer Requests.
import fs from 'node:fs';
import path from 'node:path';
import { getAccount, getCompany, listCompanies } from '../database.js';
import { appState } from '../appState.js';
import { normalizePhone } from '../voucherApproval/rules.js';
import { approvalForMessage } from '../voucherApproval/store.js';
import { companyNumberId } from '../voucherApproval/companyNumber.js';
import { createTallyPdf } from '../voucherApproval/tallyPdf.js';
import { balanceSheetHtml, ledgerVouchersHtml, profitLossHtml, stockSummaryHtml, voucherRegisterHtml } from '../tallyLook.js';
import { baseTypeOf } from '../voucherApproval/voucherPrint.js';
import { parseVoucherTypes, voucherTypesRequest } from '../tallyApi.js';
import { InlineQueue, PermanentError, WaitError, isConnectionProblem } from '../queue/index.js';
import * as vaiStore from '../voucherAi/store.js';
import * as maiStore from '../masterAi/store.js';
import * as store from './store.js';
import { OPTIONS, dayBefore, findParty, fyStart, matchItems, menuChoice, periodRange, ymd } from './parse.js';
import { AI_HINTS, AI_MAX_LENGTH, aiMessages, readAiAnswer } from './ai.js';
import { bsHtml, createReportsSource, money, pickBill, plHtml, qtyText, showDate, stockHtml, summariseBs, summarisePl } from './tallyReports.js';
import { buildStatement, createCustomerRequestsSource, drCr } from '../customerRequests/tallyRequests.js';
import { raiActivity, raiTallyLog } from './activity.js';
import { HTML_SCALE, ORIGINAL_PAUSE_MS, tallyReportHtml, withTimeout } from './tallyHtml.js';

export class RaiError extends Error {}

const FEATURE = 'reports-ai';
export const HOURLY_LIMIT = 20;
export const MONTH_LIMITS = Object.freeze({ min: 1, max: 120 });
// Messages older than this (received while the app was closed) get no menu.
const OLD_MESSAGE_MS = 60 * 60_000;
// Stock: lines in the WhatsApp text (all of them are in the PDF); godown-wise quantities are
// read for at most this many items; one item asked for: at most this many matches.
const LIST_LINES = 15;
const GODOWN_ITEMS = 60;
const MATCH_LIMIT = 10;
const TRY_LATER = 'Sorry, the report could not be read from Tally right now. Please try again later.';

export const LABELS = Object.freeze({ pl: 'Profit & Loss', bs: 'Balance Sheet', stock: 'Stock level', bill: 'Sales bills', ledger: 'Customer ledger' });
const NUMBER_OF = { pl: 1, bs: 2, stock: 3, bill: 4, ledger: 5 };

function requireCompany(companyId) {
  const company = typeof companyId === 'string' ? getCompany(companyId) : null;
  if (!company) throw new RaiError('Choose a connected company.');
  return company;
}
const safeName = (text) => String(text ?? '').replace(/[\\/:*?"<>|]/g, '-').slice(0, 80);
const accountLabel = (a) => (a?.phoneNumber ? `+${String(a.phoneNumber).replace(/^\+/, '')}` : a?.label || 'WhatsApp number');
const side = (amount) => `${money(amount)} ${amount < 0 ? 'Dr' : 'Cr'}`;

export class ReportsAiService {
  #tally = null;
  #whatsapp = null;
  #queue = new InlineQueue();
  #renderPdf = null;
  #tallyPdf = null;
  #pdfDir = null;
  #now = () => Date.now();
  #version = 0;
  #ai = null;
  #originalPausedUntil = new Map(); // companyId -> time (Tally's report page not asked for until then)

  // router: the shared messageRouter (register before Customer Requests). queue: the shared
  // ActionQueue. renderPdf + dataDir: the PDFs. ai: the company's OpenAI key / model.
  init({ tallyClient, getTallyConfig, whatsapp, router, queue, renderPdf, dataDir, now, ai, tallyPdf }) {
    this.#ai = ai ?? null;
    // ledgers: the party ledgers and their vouchers (read as in Customer Requests).
    this.#tally = { client: tallyClient, getConfig: getTallyConfig, source: createReportsSource(tallyClient), ledgers: createCustomerRequestsSource(tallyClient) };
    this.#whatsapp = whatsapp;
    this.#queue = queue ?? new InlineQueue();
    this.#renderPdf = renderPdf ?? null;
    this.#tallyPdf = tallyPdf ?? (renderPdf && tallyClient ? createTallyPdf(tallyClient, renderPdf) : null);
    this.#pdfDir = dataDir ? path.join(dataDir, 'reports-ai') : null;
    if (now) this.#now = now;
    this.#registerJobs(this.#queue);
    router?.register(FEATURE, (msg) => this.#accept(msg));
    this.#publish();
  }

  stop() {}

  #publish() {
    this.#version += 1;
    try {
      appState.update('reportsAi', { version: this.#version });
    } catch {
      // before start-up / in tests
    }
  }

  // ---------------------------------------------------------------- incoming

  async #accept(msg) {
    const text = String(msg.text ?? '').trim();
    if (!text || !msg.companyId || !msg.accountId || msg.isGroup) return false;
    const settings = store.getSettings(msg.companyId);
    if (!settings.enabled) return false;
    // Voucher Approval replies stay with Voucher Approval.
    if (msg.quotedId && approvalForMessage(msg.quotedId)) return false;
    if (/\bAPR[\s-]?\d/i.test(text)) return false;
    // Only the numbers listed on the screen.
    const number = normalizePhone(msg.senderNumber);
    const user = store.userByNumber(msg.companyId, number);
    if (!user || !user.enabled) return false;
    const choice = menuChoice(text);
    let type = choice?.option ? 'choice' : choice?.invalid ? 'invalid' : 'menu';
    // Own words ("is saal ka profit kitna hua", "cement ka stock"): read by the AI. A reply
    // that starts with 1-4 but was not understood ("1 march se june") too.
    const forAi = (type === 'menu' && AI_HINTS.test(text)) || type === 'invalid';
    const notUnderstood = type === 'invalid';
    if (forAi && settings.useAi && this.#ai && text.length <= AI_MAX_LENGTH && (await this.#aiReady(msg.companyId))) type = 'ai';
    if ((type === 'menu' || type === 'invalid') && msg.sentAt && this.#now() - msg.sentAt > OLD_MESSAGE_MS) {
      raiActivity.add({ companyId: msg.companyId, source: 'whatsapp', title: 'Not answered (old message)', detail: `${user.name} (+${number}): "${text}"`, status: 'idle', response: text });
      return true;
    }
    const what = { choice: `option ${choice?.option}`, invalid: 'not an option', menu: 'menu', ai: 'message (read by AI)' }[type];
    raiActivity.add({ companyId: msg.companyId, source: 'whatsapp', title: 'Message received', detail: `${user.name} (+${number}): "${text}" → ${what}${msg.offline ? ' (received while offline)' : ''}`, status: 'ok', response: text });
    this.#queue
      .submit({
        kind: 'rai.request',
        companyId: msg.companyId,
        feature: FEATURE,
        title: `Reports with AI: ${what} for ${user.name}${msg.offline ? ' (received while offline)' : ''}`,
        payload: {
          companyId: msg.companyId,
          accountId: msg.accountId,
          chatId: msg.chatId,
          messageId: msg.messageId ?? null,
          senderNumber: number,
          sentAt: msg.sentAt ?? null,
          text,
          type,
          choice: choice?.option ? choice : null,
          ...(type === 'ai' && notUnderstood ? { lead: choice.lead, notUnderstood: true } : {}),
        },
        dedupeKey: msg.messageId ? `rai.request:${msg.accountId}:${msg.messageId}` : null,
      })
      .catch((error) => console.error('[reports-ai] could not queue a request:', error?.message ?? error));
    return true;
  }

  // ---------------------------------------------------------------- jobs

  #registerJobs(queue) {
    queue.register('rai.request', {
      lane: 'tally',
      timeoutMs: 4 * 60_000,
      resources: ({ companyId }) => ({ tally: companyId ?? true }),
      run: (payload) => this.#handle(payload),
    });
    queue.register('rai.reply', {
      priority: 1, // instant: the person waits for the report
      lane: 'whatsapp',
      resources: ({ accountId }) => ({ whatsapp: accountId }),
      run: async (payload) => {
        const { companyId = null, logTitle = 'Answer' } = payload;
        try {
          const done = await this.#sendNow(payload);
          raiActivity.add({ companyId, source: 'whatsapp', title: `Sent: ${logTitle}`, detail: done === 'PDF sent.' ? `With PDF ${payload.fileName || 'report.pdf'}` : 'Text', status: 'ok', request: payload.text ?? '' });
          return done;
        } catch (error) {
          const waiting = error instanceof WaitError;
          raiActivity.add(
            { companyId, source: 'whatsapp', title: `${waiting ? 'Waiting to send' : 'Not sent'}: ${logTitle}`, detail: error?.message ?? String(error), status: waiting ? 'wait' : 'error', request: payload.text ?? '' },
            waiting ? { dedupeKey: `rai.wait:${companyId}:${payload.chatId}`, dedupeMs: 5 * 60_000 } : {},
          );
          throw error;
        }
      },
    });
  }

  // Sends one answer on WhatsApp (the reply job; logged by the caller).
  async #sendNow({ accountId, chatId, text, file, fileName }) {
    if (!accountId) throw new PermanentError('No WhatsApp number to send from.');
    if (!getAccount(accountId)) throw new PermanentError('The WhatsApp number no longer exists in the app.');
    let socket = null;
    try {
      socket = this.#whatsapp.getSocket(accountId);
    } catch {
      socket = null;
    }
    if (!socket) throw new WaitError('Waiting for WhatsApp: the number is not connected.');
    if (file && fs.existsSync(file)) {
      await socket.sendMessage(chatId, { document: fs.readFileSync(file), mimetype: 'application/pdf', fileName: fileName || 'report.pdf', caption: text });
      return 'PDF sent.';
    }
    await socket.sendMessage(chatId, { text });
    return 'Sent.';
  }

  #send(p, title, text, dedupeKey, file = null) {
    return this.#queue.submit({
      kind: 'rai.reply',
      companyId: p.companyId,
      feature: FEATURE,
      title: `Reports with AI: ${title}`,
      payload: { companyId: p.companyId, logTitle: title, accountId: p.accountId, chatId: p.chatId, text, ...(file ?? {}) },
      dedupeKey,
    });
  }

  #reply(req, text, file = null) {
    return this.#send(req, `answer ${req.userName} (${req.code})`, text, `rai.reply:${req.id}`, file);
  }

  async #deny(req, answer, why) {
    store.updateRequest(req.id, { status: 'denied', result: why }, this.#now());
    raiActivity.add({ companyId: req.companyId, source: 'request', title: `${req.code}: not sent`, detail: `${req.userName} · ${LABELS[req.kind] ?? req.kind} – ${why}`, status: 'idle' });
    if (answer) await this.#reply(req, answer);
    this.#publish();
    return `${req.code}: not sent (${why}).`;
  }

  async #handle(p) {
    const req0 = store.requestByMessage(p.accountId, p.messageId);
    if (req0 && req0.status !== 'queued') return `Already answered (${req0.code}).`;
    const settings = store.getSettings(p.companyId);
    if (!settings.enabled) return 'Skipped: Reports with AI is off for this company.';
    const user = store.userByNumber(p.companyId, p.senderNumber);
    if (!user || !user.enabled) return 'Skipped: the number is not in the list any more.';
    let request = req0?.detail?.kind ? req0.detail : null;
    if (!request) {
      let other = null;
      if (p.type === 'choice') {
        const c = p.choice;
        request = { kind: OPTIONS[c.option], by: 'menu', ...(c.months ? { months: c.months } : {}), ...(c.item ? { item: c.item } : {}), ...(c.billNo ? { billNo: c.billNo } : {}), ...(c.party ? { party: c.party } : {}) };
      } else if (p.type === 'ai') ({ request, other } = await this.#readWithAi(p, settings));
      // "1 ..." read as another report: the number decides, so not understood.
      if (request && p.lead && request.kind !== OPTIONS[p.lead]) request = null;
      if (!request) return this.#sendMenu(p, settings, user, p.type === 'invalid' || (p.notUnderstood && !other) ? 'invalid' : other ? 'unsupported' : 'menu', other);
      // No period said: the report's default (Profit & Loss / Stock / the bill-wise list / Customer ledger).
      const defaults = { pl: settings.plMonths, stock: settings.stockMonths, bill: request.billNo ? null : settings.billMonths, ledger: settings.ledgerMonths };
      if (defaults[request.kind] && !request.from && !request.fy && !Number.isInteger(request.months)) request = { ...request, months: defaults[request.kind], default: true };
    }
    const req =
      req0 ??
      store.addRequest(
        {
          companyId: p.companyId,
          accountId: p.accountId,
          chatId: p.chatId,
          waMessageId: p.messageId,
          senderNumber: p.senderNumber,
          userName: user.name,
          kind: request.kind,
          detail: request,
          text: p.text,
          createdAt: p.sentAt ?? this.#now(),
        },
        this.#now(),
      );
    this.#publish();
    if (!user.reports.includes(request.kind)) {
      return this.#deny(req, `Sorry, *${LABELS[request.kind]}* is not available for you. 🙏\nPlease reply with:\n\n${this.#optionLines(settings, user)}`, 'Not allowed for this person.');
    }
    if (store.countSince(p.companyId, p.senderNumber, this.#now() - 3_600_000) > HOURLY_LIMIT) {
      return this.#deny(req, `You have asked ${HOURLY_LIMIT} times in the last hour. Please try again later.`, `More than ${HOURLY_LIMIT} requests in one hour.`);
    }
    const config = this.#tally.getConfig();
    if (!config) throw new WaitError('Waiting for Tally: Tally is not configured.');
    const company = getCompany(p.companyId);
    if (!company) throw new PermanentError('The company was removed from the app.');
    if (!this.#pdfDir || !this.#renderPdf) throw new PermanentError('PDFs cannot be made (no folder / renderer).');
    fs.mkdirSync(this.#pdfDir, { recursive: true });
    const started = Date.now();
    const what = `${req.userName} · ${LABELS[request.kind] ?? request.kind}${request.by === 'ai' ? ' (read by AI)' : ''}`;
    const ev = raiActivity.add({ companyId: p.companyId, source: 'request', title: `${req.code}: making the report`, detail: what, status: 'running', request: JSON.stringify(request, null, 2) });
    try {
      let done;
      if (request.kind === 'pl') done = await this.#sendPl(req, config, company, request);
      else if (request.kind === 'bs') done = await this.#sendBs(req, config, company, request);
      else if (request.kind === 'stock') done = await this.#sendStock(req, config, company, request, user);
      else if (request.kind === 'ledger') done = await this.#sendLedger(req, config, company, request);
      else done = await this.#sendBill(req, config, company, request);
      raiActivity.finish(ev, { title: `${req.code}: report ready`, detail: `${what} – ${store.getRequest(req.id)?.result ?? done}`, status: 'ok', ms: Date.now() - started, response: String(done ?? '') });
      return done;
    } catch (error) {
      const waiting = isConnectionProblem(error);
      raiActivity.finish(ev, { title: `${req.code}: ${waiting ? 'waiting for Tally' : 'failed'}`, detail: `${what} – ${error?.message ?? error}`, status: waiting ? 'wait' : 'error', ms: Date.now() - started, response: error?.message ?? String(error) });
      if (isConnectionProblem(error)) throw error;
      store.updateRequest(req.id, { status: 'failed', result: error.message }, this.#now());
      await this.#reply(req, TRY_LATER);
      this.#publish();
      return `${req.code}: failed (${error.message}); the person was told.`;
    }
  }

  // ---------------------------------------------------------------- the menu

  // The person's options: [{ n, kind, label, note }].
  #options(s, user) {
    const last = (n) => (n === 1 ? 'last 1 month' : `last ${n} months`);
    const notes = {
      pl: last(s.plMonths),
      bs: 'as on today',
      stock: last(s.stockMonths),
      bill: last(s.billMonths),
      ledger: last(s.ledgerMonths),
    };
    return ['pl', 'bs', 'stock', 'bill', 'ledger'].filter((k) => user.reports.includes(k)).map((k) => ({ n: NUMBER_OF[k], kind: k, label: LABELS[k], note: notes[k] }));
  }

  #optionLines(s, user) {
    return this.#options(s, user)
      .map((o) => `*${o.n}* – ${o.label} _(${o.note})_`)
      .join('\n');
  }

  // kind: 'menu' | 'invalid' (not understood) | 'unsupported' (other = the report's name).
  menuText(s, user, kind = 'menu', companyName = '', other = '') {
    const options = this.#options(s, user);
    const has = (k) => options.some((o) => o.kind === k);
    const head =
      kind === 'invalid'
        ? 'Sorry, we did not understand your reply. 🙏\nPlease choose an option from the menu only:'
        : kind === 'unsupported'
          ? `Sorry, *${other || 'this report'}* is not available on WhatsApp. 🙏\nPlease choose an option from the menu only:`
          : [`Hello *${user.name}* 👋`, companyName ? `*${companyName}* – Reports` : null, '', 'Reply with a number:'].filter((l) => l !== null).join('\n');
    const hints = [
      has('pl') ? '• *1 3* – Profit & Loss, last 3 months' : null,
      has('stock') ? '• *3 cement* – stock of one item, godown-wise' : null,
      has('stock') ? '• *3 3 months* – stock in/out of 3 months' : null,
      has('bill') ? '• *4 245* – bill no. 245 (Tally print)' : null,
      has('ledger') ? '• *5 sharma* – ledger of Sharma' : null,
    ].filter(Boolean);
    const reply = options.map((o) => `*${o.n}*`);
    return [head, '', this.#optionLines(s, user), '', ...(hints.length ? ['💡 *Examples*', ...hints, ''] : []), `_Reply ${reply.length > 1 ? `${reply.slice(0, -1).join(', ')} or ${reply.at(-1)}` : reply[0]}._`].join('\n');
  }

  async #sendMenu(p, settings, user, kind, other = null) {
    if (!this.#options(settings, user).length) return 'No menu: no report is ticked for this person.';
    const what = { menu: 'menu', invalid: '"not understood" + menu', unsupported: `"${other} not available" + menu` }[kind];
    const text = this.menuText(settings, user, kind, getCompany(p.companyId)?.name ?? '', other);
    await this.#send(p, `${what} to ${user.name}`, text, p.messageId ? `rai.menu:${p.accountId}:${p.messageId}` : null);
    return `Sent ${what} to ${user.name}.`;
  }

  async #aiReady(companyId) {
    try {
      return Boolean((await this.#ai?.get(companyId))?.apiKey?.saved);
    } catch {
      return false;
    }
  }

  async #readWithAi(p, settings) {
    const none = { request: null, other: null };
    if (!this.#ai || !settings.useAi || !(await this.#aiReady(p.companyId))) return none;
    const messages = aiMessages(p.text, this.#now());
    const started = Date.now();
    const ev = raiActivity.add({ companyId: p.companyId, source: 'ai', title: 'AI reads the message', detail: `"${p.text}"`, status: 'running', request: JSON.stringify(messages, null, 2) });
    try {
      const answer = await this.#ai.chatJson(p.companyId, messages, { maxTokens: 800, timeoutMs: 30_000 });
      const read = readAiAnswer(answer?.text, this.#now());
      const found = read.request ? `→ ${LABELS[read.request.kind] ?? read.request.kind}` : read.other ? `→ not on the menu: ${read.other}` : '→ not understood, menu sent';
      raiActivity.finish(ev, { title: 'AI read the message', detail: `"${p.text}" ${found}`, status: 'ok', ms: Date.now() - started, response: answer?.text ?? '' });
      if (!read.request) return { request: null, other: read.other ?? null };
      return { request: { ...read.request, by: 'ai', ...(read.reason ? { reason: read.reason } : {}) }, other: null };
    } catch (error) {
      raiActivity.finish(ev, { title: 'AI could not read the message', detail: `"${p.text}" – menu sent`, status: 'error', ms: Date.now() - started, response: error?.message ?? String(error) });
      console.warn('[reports-ai] AI could not read the message, menu sent:', error?.message ?? error);
      return none;
    }
  }

  // ---------------------------------------------------------------- the reports

  #file(req) {
    return path.join(this.#pdfDir, `${req.code}.pdf`);
  }

  // The PDF, the first that works of:
  //  1. original: Tally's ORIGINAL report page (HTML from TallyPrime) - when given;
  //  2. tallyHtml: the app's layout like Tally's report (from Tally's report XML);
  //  3. appHtml: the app's simple PDF - so a report is always sent.
  // -> 'original' | 'tally' | 'app'
  async #reportPdf(file, tallyHtml, appHtml, original = null, req = null) {
    const note = (title, detail, status) => req && raiActivity.add({ companyId: req.companyId, source: 'request', title: `${req.code}: ${title}`, detail, status });
    if (original) {
      const pausedUntil = this.#originalPausedUntil.get(req?.companyId) ?? 0;
      if (pausedUntil > this.#now()) {
        note("PDF – Tally's page skipped", "Tally was slow to send a report page a short while ago; the app's Tally-style layout is sent.", 'idle');
      } else {
        try {
          const html = await withTimeout(original());
          await this.#renderPdf(html, file, { scale: HTML_SCALE });
          note("PDF – Tally's original report", 'Made from the report page TallyPrime sent (HTML).', 'ok');
          return 'original';
        } catch (error) {
          if (error?.timedOut) this.#originalPausedUntil.set(req?.companyId, this.#now() + ORIGINAL_PAUSE_MS);
          note("PDF – Tally's page not used", `${error?.message ?? error}${error?.timedOut ? ' (not asked again for 30 minutes)' : ''}. The app's Tally-style layout is sent.`, 'idle');
          console.warn("[reports-ai] Tally's report page not used, Tally-style PDF sent:", error?.message ?? error);
        }
      }
    }
    try {
      await this.#renderPdf(await tallyHtml(), file, { scale: 1 });
      return 'tally';
    } catch (error) {
      if (isConnectionProblem(error)) throw error;
      console.warn('[reports-ai] Tally-style PDF not made, simple PDF sent:', error?.message ?? error);
    }
    await this.#renderPdf(await appHtml(), file, { scale: 1 });
    return 'app';
  }

  async #sendPl(req, config, company, request) {
    const { from, to } = periodRange(request, this.#now());
    const pl = summarisePl(await this.#tally.source.report(config, company.name, 'pl', from, to));
    const file = this.#file(req);
    await this.#reportPdf(
      file,
      async () => profitLossHtml({ companyName: company.name, from, to, lines: await this.#tally.source.tallyLines(config, company.name, 'pl', from, to) }),
      () => plHtml({ companyName: company.name, from, to, pl }),
      () => tallyReportHtml(this.#tally.client, config, company.name, 'pl', from, to),
      req,
    );
    const text = [
      `📊 *Profit & Loss* – ${company.name}`,
      `${showDate(from)} to ${showDate(to)}`,
      '',
      ...pl.groups.map((l) => `${l.name}: ${side(l.amount)}`),
      '',
      ...(pl.gross === null ? [] : [`${pl.gross >= 0 ? 'Gross profit' : 'Gross loss'}: ${money(pl.gross)}`]),
      `*${pl.net >= 0 ? 'Net profit' : 'Net loss'}: ${money(pl.net)}*`,
      'The full report is in the PDF.',
    ].join('\n');
    store.updateRequest(req.id, { status: 'sent', result: `${showDate(from)} to ${showDate(to)}: ${pl.net >= 0 ? 'net profit' : 'net loss'} ${money(pl.net)}.` }, this.#now());
    await this.#reply(req, text, { file, fileName: `${safeName(`Profit and Loss ${to}`)}.pdf` });
    this.#publish();
    return `${req.code}: Profit & Loss sent.`;
  }

  async #sendBs(req, config, company, request) {
    const asOn = request.asOn ?? ymd(new Date(this.#now()));
    const asOnMs = Date.UTC(Number(asOn.slice(0, 4)), Number(asOn.slice(4, 6)) - 1, Number(asOn.slice(6, 8)));
    const bs = summariseBs(await this.#tally.source.report(config, company.name, 'bs', fyStart(asOnMs), asOn));
    const file = this.#file(req);
    await this.#reportPdf(
      file,
      async () => balanceSheetHtml({ companyName: company.name, asOn, lines: await this.#tally.source.tallyLines(config, company.name, 'bs', fyStart(asOnMs), asOn) }),
      () => bsHtml({ companyName: company.name, asOn, bs }),
      () => tallyReportHtml(this.#tally.client, config, company.name, 'bs', fyStart(asOnMs), asOn),
      req,
    );
    const text = [
      `📘 *Balance Sheet* – ${company.name}`,
      `as at ${showDate(asOn)}`,
      '',
      '*Liabilities*',
      ...bs.liabilities.map((l) => `${l.name}: ${money(l.amount)}`),
      `Total: ${money(bs.totalLiabilities)}`,
      '',
      '*Assets*',
      ...bs.assets.map((l) => `${l.name}: ${money(l.amount)}`),
      `Total: ${money(bs.totalAssets)}`,
      '',
      'The full report is in the PDF.',
    ].join('\n');
    store.updateRequest(req.id, { status: 'sent', result: `As at ${showDate(asOn)}: total ${money(bs.totalAssets)}.` }, this.#now());
    await this.#reply(req, text, { file, fileName: `${safeName(`Balance Sheet ${asOn}`)}.pdf` });
    this.#publish();
    return `${req.code}: Balance Sheet sent.`;
  }

  // Godown-wise quantities of the items (an item Tally cannot answer for: without them).
  async #withGodowns(config, company, items, from, to) {
    const out = [];
    for (const [i, item] of items.entries()) {
      let godowns = null;
      if (i < GODOWN_ITEMS) {
        try {
          godowns = await this.#tally.source.godowns(config, company.name, item.name, from, to);
        } catch (error) {
          if (isConnectionProblem(error)) throw error;
          godowns = null;
        }
      }
      out.push({ ...item, godowns });
    }
    return out;
  }

  // Stock of the period, like Tally's Stock Summary: opening (closing of the day before), inward,
  // outward (when Tally sends them) and closing, with the godown-wise closing quantity.
  async #sendStock(req, config, company, request, user) {
    const { from, to } = periodRange(request, this.#now());
    const all = await this.#tally.source.stockItems(config, company.name, from, to);
    const before = dayBefore(from);
    let openings = null;
    try {
      openings = new Map((await this.#tally.source.stockItems(config, company.name, before, before)).map((i) => [i.name, i.qty]));
    } catch (error) {
      if (isConnectionProblem(error)) throw error;
    }
    for (const i of all) i.opening = openings ? (openings.get(i.name) ?? 0) : null;
    const showValue = user.showValue;
    const period = `${showDate(from)} to ${showDate(to)}`;
    const valueText = (v) => (showValue ? ` · ${money(v)}` : '');
    const moveText = (i) =>
      [i.opening !== null ? `Opening ${qtyText(i.opening, i.unit)}` : null, i.inward !== null ? `In ${qtyText(i.inward, i.unit)}` : null, i.outward !== null ? `Out ${qtyText(i.outward, i.unit)}` : null]
        .filter(Boolean)
        .join(' · ');
    // The PDF: Tally's own Stock Summary laid out like Tally (only these items when some were
    // asked for; rates / values only for people who may see them). Tally cannot give it: the
    // app's simple PDF (with the godown-wise closing).
    // Tally's original Stock Summary page shows every item with its value: only for all items,
    // and only to people who may see the value.
    const pdf = async (items, name, { original = false } = {}) => {
      const file = this.#file(req);
      const wanted = new Set(items.map((i) => i.name.toLowerCase()));
      await this.#reportPdf(
        file,
        async () => {
          const rows = (await this.#tally.source.stockSummary(config, company.name, from, to)).filter((r) => wanted.has(r.name.toLowerCase()));
          if (!rows.length) throw new Error('the items are not in Tally\'s Stock Summary');
          return stockSummaryHtml({ companyName: company.name, from, to, rows, showValue });
        },
        async () => stockHtml({ companyName: company.name, from, to, items: items[0]?.godowns === undefined ? await this.#withGodowns(config, company, items, from, to) : items, showValue }),
        original && showValue ? () => tallyReportHtml(this.#tally.client, config, company.name, 'stock', from, to) : null,
        req,
      );
      return { file, fileName: `${safeName(name)}.pdf` };
    };
    const done = async (text, result, file = null) => {
      store.updateRequest(req.id, { status: 'sent', result }, this.#now());
      await this.#reply(req, text, file);
      this.#publish();
      return `${req.code}: ${result}`;
    };
    // One item (or a few that match what was typed).
    if (request.item) {
      const names = matchItems(all.map((i) => i.name), request.item);
      if (!names.length) return done(`📦 No stock item matches *${request.item}* in Tally.\nSend *3* for all items.`, `No item matches "${request.item}".`);
      if (names.length > MATCH_LIMIT) {
        return done(
          `📦 ${names.length} items match *${request.item}*:\n${names.slice(0, MATCH_LIMIT).map((n) => `• ${n}`).join('\n')}\n…\nPlease send more of the name, for example *3 ${names[0]}*.`,
          `${names.length} items match "${request.item}".`,
        );
      }
      const items = await this.#withGodowns(config, company, all.filter((i) => names.includes(i.name)), from, to);
      const block = (i) =>
        [
          `*${i.name}*: ${qtyText(i.qty, i.unit)}${valueText(i.value)}`,
          ...(moveText(i) ? [`   ${moveText(i)}`] : []),
          ...(i.godowns?.length ? i.godowns.map((g) => `   • ${g.godown}: ${qtyText(g.qty, i.unit)}`) : []),
        ].join('\n');
      const text = [`📦 *Stock level* – ${period}`, '', ...items.map(block)].join('\n');
      if (items.length <= 3) return done(text, `Stock of ${items.length} item(s) sent.`);
      return done(text, `Stock of ${items.length} items sent.`, await pdf(items, `Stock ${request.item} ${to}`));
    }
    // All items with stock or a movement in the period.
    const moved = (i) => Math.abs(i.qty) > 0.0005 || Math.abs(i.opening ?? 0) > 0.0005 || (i.inward ?? 0) > 0 || (i.outward ?? 0) > 0;
    const items = all.filter(moved);
    if (!items.length) return done(`📦 *Stock level* – ${company.name}\n${period}: no item has stock in Tally.`, 'No item in stock.');
    const total = items.reduce((s, i) => s + i.value, 0);
    const text = [
      `📦 *Stock level* – ${company.name}`,
      `${period}: ${items.length} item(s)`,
      '',
      ...items.slice(0, LIST_LINES).map((i) => `• ${i.name} – ${qtyText(i.qty, i.unit)}${i.opening !== null ? ` (opening ${qtyText(i.opening, i.unit)})` : ''}`),
      ...(items.length > LIST_LINES ? [`…and ${items.length - LIST_LINES} more in the PDF`] : []),
      ...(showValue ? ['', `Closing value: ${money(total)}`] : []),
      'Opening, inwards, outwards and closing are in the PDF.',
    ].join('\n');
    return done(text, `Stock of ${items.length} items sent.`, await pdf(items, `Stock ${to}`, { original: true }));
  }

  // The bill-wise list of the period's sales bills: text (newest first) + PDF.
  async #sendBillList(req, config, company, request, types) {
    const { from, to } = periodRange(request, this.#now());
    const all = await this.#tally.source.periodBills(config, company.name, from, to);
    const bills = all
      .filter((b) => !b.optional && !b.cancelled && b.date >= from && b.date <= to && baseTypeOf(b.voucherType, types).toLowerCase() === 'sales')
      .sort((a, b) => (b.date === a.date ? (b.masterId ?? 0) - (a.masterId ?? 0) : b.date.localeCompare(a.date)));
    const period = `${showDate(from)} to ${showDate(to)}`;
    if (!bills.length) {
      store.updateRequest(req.id, { status: 'sent', result: `No sales bills ${period}.` }, this.#now());
      await this.#reply(req, `🧾 *Sales bills* – ${company.name}\n${period}: no bills in this period.`);
      this.#publish();
      return `${req.code}: no sales bills in the period.`;
    }
    const total = bills.reduce((sum, b) => sum + b.amount, 0);
    const file = this.#file(req);
    const rows = [...bills]
      .sort((a, b) => (a.date === b.date ? (a.masterId ?? 0) - (b.masterId ?? 0) : a.date.localeCompare(b.date)))
      .map((b) => ({ date: b.date, particulars: b.party, voucherType: b.voucherType, voucherNo: b.voucherNo, debit: b.amount, credit: 0 }));
    await this.#renderPdf(voucherRegisterHtml({ companyName: company.name, title: 'Sales Register', from, to, rows }), file, { scale: 1 });
    const text = [
      `🧾 *Sales bills* – ${company.name}`,
      `${period}: ${bills.length} bill(s)`,
      '',
      ...bills.slice(0, LIST_LINES).map((b) => `• ${b.voucherNo || '—'} – ${showDate(b.date)} – ${b.party || '—'} – ${money(b.amount)}`),
      ...(bills.length > LIST_LINES ? [`…and ${bills.length - LIST_LINES} more in the PDF`] : []),
      '',
      `*Total: ${money(total)}*`,
      'For one bill\'s print send *4* and its number, for example *4 245*.',
    ].join('\n');
    store.updateRequest(req.id, { status: 'sent', result: `${bills.length} sales bills ${period}, total ${money(total)}.` }, this.#now());
    await this.#reply(req, text, { file, fileName: `${safeName(`Sales bills ${to}`)}.pdf` });
    this.#publish();
    return `${req.code}: ${bills.length} sales bills sent.`;
  }

  async #sendBill(req, config, company, request) {
    let types = [];
    try {
      types = parseVoucherTypes(await this.#tally.client.postXml(config, voucherTypesRequest(company.name)));
    } catch (error) {
      if (isConnectionProblem(error)) throw error;
      types = [];
    }
    if (!request.billNo) return this.#sendBillList(req, config, company, request, types);
    const bills = await this.#tally.source.bills(config, company.name, request.billNo);
    const sales = bills.filter((b) => !b.optional && !b.cancelled && b.masterId && baseTypeOf(b.voucherType, types).toLowerCase() === 'sales');
    const bill = pickBill(sales, request.billNo);
    if (!bill) {
      store.updateRequest(req.id, { status: 'sent', result: `No sales bill no. ${request.billNo}.` }, this.#now());
      await this.#reply(req, `🧾 No sales bill with number *${request.billNo}* was found in Tally.`);
      this.#publish();
      return `${req.code}: bill ${request.billNo} not found.`;
    }
    const text = [`🧾 *Sales bill ${bill.voucherNo}* – ${showDate(bill.date)}`, `Party: ${bill.party || '—'}`, `Amount: ${money(bill.amount)}`, `Type: ${bill.voucherType}`].join('\n');
    let file = null;
    if (this.#tallyPdf) {
      try {
        file = await this.#tallyPdf.export(config, company.name, bill, this.#file(req));
      } catch (error) {
        if (isConnectionProblem(error)) throw error;
        file = null;
      }
    }
    store.updateRequest(req.id, { status: 'sent', result: `Bill ${bill.voucherNo} (${showDate(bill.date)}, ${money(bill.amount)})${file ? ' with Tally print' : ', print not available'}.` }, this.#now());
    await this.#reply(req, file ? text : `${text}\n(The print could not be made in Tally.)`, file ? { file, fileName: `${safeName(`Bill ${bill.voucherNo}`)}.pdf` } : null);
    this.#publish();
    return `${req.code}: bill ${bill.voucherNo} sent.`;
  }

  // Option 5: one party's ledger statement of the period (as in Customer Requests): opening,
  // debit, credit and closing on WhatsApp, every entry in the PDF. The party is found by name;
  // no name / several matches: the person is asked (nothing is guessed).
  async #sendLedger(req, config, company, request) {
    const done = async (text, result, file = null) => {
      store.updateRequest(req.id, { status: 'sent', result }, this.#now());
      await this.#reply(req, text, file);
      this.#publish();
      return `${req.code}: ${result}`;
    };
    const typed = String(request.party ?? '').trim();
    if (!typed) return done('📒 *Customer ledger*\nPlease send *5* and the customer\'s name, for example *5 Sharma*.\nFor another period: *5 Sharma 3 months*.', 'Asked for the customer name.');
    const src = this.#tally.ledgers;
    const { parties } = await src.contacts(config, company.name);
    const names = findParty(parties, typed);
    if (!names.length) return done(`📒 No customer or party matches *${typed}* in Tally.\nPlease send *5* with the name as in Tally, for example *5 ${parties[0] ?? 'Sharma'}*.`, `No party matches "${typed}".`);
    if (names.length > 1) {
      const shown = [...names].sort().slice(0, MATCH_LIMIT);
      return done(
        [`📒 ${names.length} parties match *${typed}*:`, ...shown.map((n) => `• ${n}`), ...(names.length > MATCH_LIMIT ? ['…'] : []), '', `Please send *5* with the full name, for example *5 ${shown[0]}*.`].join('\n'),
        `${names.length} parties match "${typed}".`,
      );
    }
    const ledger = names[0];
    const { from, to } = periodRange(request, this.#now());
    const info = await src.ledger(config, company.name, ledger);
    const vouchers = await src.vouchers(config, company.name, ledger);
    let types = [];
    try {
      types = await src.voucherTypes(config, company.name);
    } catch (error) {
      if (isConnectionProblem(error)) throw error;
      types = [];
    }
    const statement = buildStatement({ opening: info?.opening ?? 0, vouchers, from, to, types });
    const file = this.#file(req);
    await this.#renderPdf(ledgerVouchersHtml({ companyName: company.name, ledger, statement, tallyClosing: info?.closing ?? null }), file, { scale: 1 });
    const period = `${showDate(from)} to ${showDate(to)}`;
    const text = [
      `📒 *Ledger – ${ledger}*`,
      period,
      '',
      `Opening balance: ${drCr(statement.opening)}`,
      `Debit: ${money(statement.debit)} · Credit: ${money(statement.credit)} (${statement.rows.length} entries)`,
      `*Closing balance: ${drCr(statement.closing)}*`,
      '',
      'The full statement is in the PDF.',
    ].join('\n');
    return done(text, `Ledger ${ledger}, ${period}: ${statement.rows.length} entries, closing ${drCr(statement.closing)}.`, { file, fileName: `${safeName(`Ledger ${ledger} ${to}`)}.pdf` });
  }

  // ---------------------------------------------------------------- screen

  // The feature an authorised number is already used by (its messages go there first).
  #usedBy(companyId, number) {
    if (vaiStore.findSender(companyId, 'number', number)) return 'Voucher with AI';
    if (maiStore.findSender(companyId, 'number', number)) return 'Master with AI';
    return null;
  }

  getConfig(companyId) {
    const company = requireCompany(companyId);
    const settings = store.getSettings(companyId);
    const accountId = companyNumberId(companyId);
    const account = accountId ? getAccount(accountId) : null;
    const users = store.listUsers(companyId).map((u) => ({ ...u, usedBy: this.#usedBy(companyId, u.number) }));
    const sample = users.find((u) => u.role === 'owner') ?? { name: 'Owner', reports: [...store.ROLE_DEFAULTS.owner.reports] };
    return {
      companyId,
      companyName: company.name,
      settings,
      account: account ? { id: account.id, label: accountLabel(account) } : null,
      users,
      labels: LABELS,
      roleDefaults: store.ROLE_DEFAULTS,
      hourlyLimit: HOURLY_LIMIT,
      monthLimits: MONTH_LIMITS,
      menuPreview: this.menuText(settings, sample, 'menu', company.name),
      salesPreview: this.menuText(settings, { name: 'Salesperson', reports: [...store.ROLE_DEFAULTS.sales.reports] }, 'menu', company.name),
      stats: store.requestStats(companyId, new Date(this.#now()).setHours(0, 0, 0, 0)),
    };
  }

  saveSettings(companyId, input = {}) {
    requireCompany(companyId);
    const patch = {};
    for (const key of ['enabled', 'useAi']) if (key in input) patch[key] = input[key] === true;
    const periods = { plMonths: 'Profit & Loss', stockMonths: 'Stock level', billMonths: 'Sales bills', ledgerMonths: 'Customer ledger' };
    for (const [key, name] of Object.entries(periods)) {
      if (!(key in input)) continue;
      const n = Number(input[key]);
      if (!Number.isInteger(n) || n < MONTH_LIMITS.min || n > MONTH_LIMITS.max) throw new RaiError(`${name} – default period: enter ${MONTH_LIMITS.min} to ${MONTH_LIMITS.max} months.`);
      patch[key] = n;
    }
    if (patch.enabled && !companyNumberId(companyId)) throw new RaiError('No WhatsApp number is linked to this company: connect one first (3. Connect WhatsApp).');
    store.saveSettings(companyId, patch, this.#now());
    this.#publish();
    return this.getConfig(companyId);
  }

  saveUser(companyId, input = {}) {
    requireCompany(companyId);
    const name = String(input.name ?? '').trim().slice(0, 60);
    if (!name) throw new RaiError('Enter the person\'s name.');
    const number = normalizePhone(input.number);
    if (!number) throw new RaiError('Enter a valid WhatsApp number, for example 98765 43210.');
    const own = normalizePhone(getAccount(companyNumberId(companyId) ?? '')?.phoneNumber);
    if (own && number === own) throw new RaiError('This is the company\'s own WhatsApp number (it sends the reports). Enter the person\'s own number.');
    const role = input.role === 'owner' ? 'owner' : input.role === 'sales' ? 'sales' : null;
    if (!role) throw new RaiError('Choose Owner or Salesperson.');
    const reports = store.REPORTS.filter((k) => Array.isArray(input.reports) && input.reports.includes(k));
    if (!reports.length) throw new RaiError('Tick at least one report this person may get.');
    const id = Number.isInteger(input.id) && input.id > 0 ? input.id : null;
    const same = store.userByNumber(companyId, number);
    if (same && same.id !== id) throw new RaiError(`+${number} is already in the list (${same.name}).`);
    if (id && store.getUser(id)?.companyId !== companyId) throw new RaiError('This person is not in the list any more.');
    store.saveUser(companyId, id, { name, number, role, reports, showValue: input.showValue === true, enabled: input.enabled !== false }, this.#now());
    this.#publish();
    return this.getConfig(companyId);
  }

  deleteUser(companyId, id) {
    requireCompany(companyId);
    store.deleteUser(companyId, Number(id));
    this.#publish();
    return this.getConfig(companyId);
  }

  listRequests(companyId, { page = 1, pageSize = 20, status = '' } = {}) {
    requireCompany(companyId);
    const size = Math.min(Math.max(Number(pageSize) || 20, 1), 100);
    const p = Math.max(Number(page) || 1, 1);
    const st = ['queued', 'sent', 'denied', 'failed'].includes(status) ? status : '';
    const { total, rows } = store.listRequests(companyId, { limit: size, offset: (p - 1) * size, status: st });
    return { total, page: p, pageSize: size, rows };
  }

  // A company removed from the app: turned off (its rows stay).
  // ---------------------------------------------------------------- activity log

  // One list, newest first: WhatsApp messages and answers, AI requests, Tally requests and
  // each report request's result.
  activityLog(companyId) {
    const company = getCompany(companyId);
    const rows = [
      ...raiActivity.list(companyId).map((e) => ({ key: `e${e.id}`, ref: { kind: 'event', id: e.id }, at: e.at, source: e.source, title: e.title, detail: e.detail, status: e.status, ms: e.ms, hasBody: e.hasBody })),
      ...raiTallyLog.list({ company: company?.name ?? null }).map((e) => ({
        key: `t${e.id}`,
        ref: { kind: 'tally', id: e.id },
        at: e.at,
        source: 'tally',
        title: e.name,
        detail: [e.kind, e.requestId, e.dates].filter(Boolean).join(' · '),
        result: e.error || e.summary,
        status: e.status,
        ms: e.ms,
        bytes: e.bytes,
        hasBody: true,
      })),
    ];
    return rows.sort((x, y) => y.at - x.at).slice(0, 600);
  }

  // A row's full texts: the AI request / answer, the Tally request / answer XML, the message.
  activityEntry(ref) {
    if (ref?.kind === 'tally') {
      const e = raiTallyLog.get(ref.id);
      return e ? { request: e.request, response: e.response, url: e.url, company: e.company, filter: e.filter, error: e.error } : null;
    }
    const e = raiActivity.get(ref?.id);
    return e ? { request: e.request, response: e.response } : null;
  }

  // Clears the kept log; the requests (in the database) are not changed.
  clearActivity(companyId) {
    raiActivity.clear(companyId);
    raiTallyLog.clear();
  }

  pruneCompanies() {
    const ids = new Set(listCompanies().map((c) => c.id));
    for (const companyId of store.enabledCompanyIds()) {
      if (!ids.has(companyId)) store.saveSettings(companyId, { enabled: false }, this.#now());
    }
  }
}

export const reportsAiService = new ReportsAiService();
