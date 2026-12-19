// Feature 5 - Customer Requests with AI: a registered customer gets a menu on WhatsApp
//   1 – Ledger statement      2 – Sales invoice (bill)
// and answers "1" / "2" or the option's name ("ledger statement", "bill") - the option's
// default period, 12 months, set on the screen - or "1 3 months" (that period). The report
// goes back as text + PDF in the same chat, read from Tally (read-only). Anything else: the
// menu again (every time; nothing else happens until an option is chosen). With "Read
// messages with AI" the customer's own words ("mera kitna baaki hai") are read by the AI (the
// company's OpenAI key) and answered directly; the rules below always decide. A linked group
// works the same way: any message there gets the menu (members checked as set on the screen).
//
// Who is answered: only a number (or, with "Enable groups", a WhatsApp group ID) that is
// written in a party ledger in Tally (Sundry Debtors / Creditors: mobile or phone field;
// several numbers per ledger are fine). The numbers are synced from Tally into the app
// (automatically every 1 / 3 / 6 (default) / 12 / 24 hours or never - set on the screen -,
// when the feature is turned on, and with "Sync now"). A number written in
// more than one ledger gets nothing (it could see another party's data). Everyone else is
// passed on untouched.
//
// Jobs (action queue, nothing is lost while Tally / WhatsApp is not available):
//   cr.sync     numbers / groups from Tally -> cr_contacts
//   cr.request  checks, reads Tally, makes the PDF
//   cr.reply    the answer (PDF + text) on WhatsApp
//
// Registered on the message router AFTER the other features: senders of Voucher with AI /
// Master with AI and Voucher Approval replies stay with those features.
import fs from 'node:fs';
import path from 'node:path';
import { getAccount, getCompany, listCompanies } from '../database.js';
import { appState } from '../appState.js';
import { normalizePhone } from '../voucherApproval/rules.js';
import { approvalForMessage } from '../voucherApproval/store.js';
import { companyNumberId } from '../voucherApproval/companyNumber.js';
import { InlineQueue, PermanentError, WaitError, isConnectionProblem } from '../queue/index.js';
import * as vaiStore from '../voucherAi/store.js';
import * as maiStore from '../masterAi/store.js';
import * as store from './store.js';
import { OPTIONS, menuChoice, statementPeriod } from './parse.js';
import { AI_HINTS, AI_MAX_LENGTH, aiMessages, readAiAnswer } from './ai.js';
import { buildStatement, createCustomerRequestsSource, documentsOf, drCr, money, showDate } from './tallyRequests.js';
import { ledgerVouchersHtml, voucherRegisterHtml } from '../tallyLook.js';
import { crActivity, crTallyLog } from './activity.js';
import { HTML_SCALE, ORIGINAL_PAUSE_MS, tallyLedgerHtml, withTimeout } from '../reportsAi/tallyHtml.js';

const KIND_NAME = ({ ledger: 'Ledger statement', invoice: 'Sales invoices' });

export class CrError extends Error {}

const FEATURE = 'customer-requests';
const GROUP_JID = /^[\d-]+@g\.us$/;
// Automatic sync from Tally: every N hours, chosen on the screen (0 = off, only "Sync now").
export const SYNC_HOURS = Object.freeze([0, 1, 3, 6, 12, 24]);
export const DEFAULT_SYNC_HOURS = 6;
const SYNC_CHECK_MS = 15 * 60_000;
export const HOURLY_LIMIT = 10;
const ALLOWED = { ledger: 'allowLedger', invoice: 'allowInvoice' };
// The start of a period ("all" = from the beginning of the books).
const startText = (from) => (from === '19000101' ? 'the beginning' : showDate(from));
// Messages older than this (received while the app was closed) get no menu.
const OLD_MESSAGE_MS = 60 * 60_000;
// Sales invoices listed in the WhatsApp text (all of them are in the PDF).
const LIST_LINES = 10;
export const MONTH_LIMITS = Object.freeze({ min: 1, max: 120 });
const TRY_LATER = 'Sorry, we could not get it from Tally right now. Please try again later, or contact the office.';

function requireCompany(companyId) {
  const company = typeof companyId === 'string' ? getCompany(companyId) : null;
  if (!company) throw new CrError('Choose a connected company.');
  return company;
}
const safeName = (text) => String(text ?? '').replace(/[\\/:*?"<>|]/g, '-').slice(0, 80);
const accountLabel = (a) => (a?.phoneNumber ? `+${String(a.phoneNumber).replace(/^\+/, '')}` : a?.label || 'WhatsApp number');

export class CustomerRequestsService {
  #tally = null;
  #whatsapp = null;
  #queue = new InlineQueue();
  #renderPdf = null;
  #pdfDir = null;
  #now = () => Date.now();
  #version = 0;
  #timer = null;
  #ai = null; // companySettingsService: get(companyId), chatJson(companyId, messages)
  #originalPausedUntil = new Map(); // companyId -> time (Tally's report page not asked for until then)

  // router: the shared messageRouter (register AFTER the other features). queue: the shared
  // ActionQueue. renderPdf(html, file, opts) + dataDir: the PDFs.
  // ai: the company's OpenAI key / model (Settings) - reads the customer's message.
  init({ tallyClient, getTallyConfig, whatsapp, router, queue, renderPdf, dataDir, now, ai, start = true }) {
    this.#ai = ai ?? null;
    this.#tally = { client: tallyClient, getConfig: getTallyConfig, source: createCustomerRequestsSource(tallyClient) };
    this.#whatsapp = whatsapp;
    this.#queue = queue ?? new InlineQueue();
    this.#renderPdf = renderPdf ?? null;
    this.#pdfDir = dataDir ? path.join(dataDir, 'customer-requests') : null;
    if (now) this.#now = now;
    this.#registerJobs(this.#queue);
    router?.register(FEATURE, (msg) => this.#accept(msg));
    if (start) {
      clearInterval(this.#timer);
      this.#timer = setInterval(() => this.syncDue(), SYNC_CHECK_MS);
      this.#timer.unref?.();
      this.syncDue();
    }
    this.#publish();
  }

  stop() {
    clearInterval(this.#timer);
    this.#timer = null;
  }

  // When the next automatic sync is due (ms), or null when automatic sync is off.
  #nextSyncAt(s) {
    if (!s.syncHours) return null;
    return (s.lastSyncAt ?? 0) + s.syncHours * 3_600_000;
  }

  // Companies that are on and whose automatic sync is due: synced again (checked every 15
  // minutes and when the app starts).
  syncDue() {
    for (const companyId of store.enabledCompanyIds()) {
      const s = store.getSettings(companyId);
      const next = this.#nextSyncAt(s);
      // Also when the party list is empty (synced by an older version that did not keep it).
      const empty = s.syncHours > 0 && !store.listParties(companyId).length;
      if ((next !== null && this.#now() >= next) || empty) this.#queueSync(companyId).catch(() => {});
    }
  }

  #publish() {
    this.#version += 1;
    try {
      appState.update('customerRequests', { version: this.#version });
    } catch {
      // before start-up / in tests
    }
  }

  // ---------------------------------------------------------------- incoming

  // The ledgers the chat belongs to: a group by its ID ("Enable groups"), else the number.
  #ledgersOf({ companyId, isGroup, chatId, senderNumber }, settings) {
    if (isGroup) return settings.groupsEnabled ? store.ledgersFor(companyId, 'group', chatId) : [];
    const number = normalizePhone(senderNumber);
    return number ? store.ledgersFor(companyId, 'number', number) : [];
  }

  async #accept(msg) {
    const text = String(msg.text ?? '').trim();
    if (!text || !msg.companyId || !msg.accountId) return false;
    const settings = store.getSettings(msg.companyId);
    if (!settings.enabled) return false;
    // Voucher Approval replies stay with Voucher Approval.
    if (msg.quotedId && approvalForMessage(msg.quotedId)) return false;
    if (/\bAPR[\s-]?\d/i.test(text)) return false;
    // Unknown numbers / groups: passed on (no menu, never given to the AI).
    if (!this.#ledgersOf(msg, settings).length) return false;
    const choice = menuChoice(text);
    // A linked group works like a registered number: any message gets the menu, "1" / "2" any time.
    let type = choice?.option ? 'choice' : choice?.invalid ? 'invalid' : 'menu';
    // The customer's own words ("mera 6 mahine ka hisaab bhejo"): read by the AI first. A reply
    // that starts with 1 / 2 but was not understood ("1 and statement chaiye 6 month ka") too.
    const lead = type === 'invalid' ? Number(text.match(/^\s*([12])\b/)?.[1]) || null : null;
    const forAi = (type === 'menu' && AI_HINTS.test(text)) || (type === 'invalid' && lead);
    const notUnderstood = type === 'invalid';
    if (forAi && settings.useAi && this.#ai && text.length <= AI_MAX_LENGTH && (await this.#aiReady(msg.companyId))) type = 'ai';
    // Old messages (received while the app was closed) get no menu.
    const who = msg.senderName || (msg.senderNumber ? `+${msg.senderNumber}` : msg.chatId);
    const ledgerNames = this.#ledgersOf(msg, settings).join(', ');
    const from = `${who}${msg.isGroup ? ' (group)' : ''} – ${ledgerNames}`;
    if ((type === 'menu' || type === 'invalid') && msg.sentAt && this.#now() - msg.sentAt > OLD_MESSAGE_MS) {
      crActivity.add({ companyId: msg.companyId, source: 'whatsapp', title: 'Not answered (old message)', detail: `${from}: "${text}"`, status: 'idle', response: text });
      return true;
    }
    const what = { choice: `option ${choice?.option}${choice?.months ? ` (${choice.months} months)` : ''}`, invalid: 'not an option', menu: 'menu', ai: 'message (read by AI)' }[type];
    crActivity.add({ companyId: msg.companyId, source: 'whatsapp', title: 'Message received', detail: `${from}: "${text}" → ${what}${msg.offline ? ' (received while offline)' : ''}`, status: 'ok', response: text });
    this.#queue
      .submit({
        kind: 'cr.request',
        companyId: msg.companyId,
        feature: FEATURE,
        title: `Customer Requests with AI: ${what} for ${who}${msg.offline ? ' (received while offline)' : ''}`,
        payload: {
          companyId: msg.companyId,
          accountId: msg.accountId,
          chatId: msg.chatId,
          isGroup: Boolean(msg.isGroup),
          messageId: msg.messageId ?? null,
          senderNumber: normalizePhone(msg.senderNumber) ?? null,
          senderName: msg.senderName ?? null,
          sentAt: msg.sentAt ?? null,
          text,
          type,
          option: choice?.option ?? null,
          months: choice?.months ?? null,
          ...(type === 'ai' && notUnderstood ? { lead, notUnderstood: true } : {}),
        },
        dedupeKey: msg.messageId ? `cr.request:${msg.accountId}:${msg.messageId}` : null,
      })
      .catch((error) => console.error('[customer-requests] could not queue a request:', error?.message ?? error));
    return true;
  }

  // ---------------------------------------------------------------- jobs

  #registerJobs(queue) {
    queue.register('cr.request', {
      lane: 'tally',
      timeoutMs: 3 * 60_000,
      resources: ({ companyId }) => ({ tally: companyId ?? true }),
      run: (payload) => this.#handle(payload),
    });
    queue.register('cr.sync', {
      lane: 'tally',
      timeoutMs: 3 * 60_000,
      resources: ({ companyId }) => ({ tally: companyId ?? true }),
      run: async (payload) => {
        const started = Date.now();
        const ev = crActivity.add({ companyId: payload.companyId, source: 'sync', title: "Sync customers' numbers from Tally", detail: 'Reading party ledgers…', status: 'running' });
        try {
          const done = await this.#sync(payload);
          crActivity.finish(ev, { detail: done, status: 'ok', ms: Date.now() - started, response: done });
          return done;
        } catch (error) {
          const waiting = isConnectionProblem(error) || error instanceof WaitError;
          crActivity.finish(ev, { detail: error?.message ?? String(error), status: waiting ? 'wait' : 'error', ms: Date.now() - started, response: error?.message ?? String(error) });
          throw error;
        }
      },
    });
    queue.register('cr.reply', {
      priority: 1, // instant: the customer waits for the answer
      lane: 'whatsapp',
      resources: ({ accountId }) => ({ whatsapp: accountId }),
      run: async (payload) => {
        const { companyId = null, logTitle = 'Answer' } = payload;
        try {
          const done = await this.#sendNow(payload);
          crActivity.add({ companyId, source: 'whatsapp', title: `Sent: ${logTitle}`, detail: done === 'PDF sent.' ? `With PDF ${payload.fileName || 'document.pdf'}` : 'Text', status: 'ok', request: payload.text ?? '' });
          return done;
        } catch (error) {
          const waiting = error instanceof WaitError;
          crActivity.add(
            { companyId, source: 'whatsapp', title: `${waiting ? 'Waiting to send' : 'Not sent'}: ${logTitle}`, detail: error?.message ?? String(error), status: waiting ? 'wait' : 'error', request: payload.text ?? '' },
            waiting ? { dedupeKey: `cr.wait:${companyId}:${payload.chatId}`, dedupeMs: 5 * 60_000 } : {},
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
      await socket.sendMessage(chatId, { document: fs.readFileSync(file), mimetype: 'application/pdf', fileName: fileName || 'document.pdf', caption: text });
      return 'PDF sent.';
    }
    await socket.sendMessage(chatId, { text });
    return 'Sent.';
  }

  #queueSync(companyId) {
    const company = getCompany(companyId);
    return this.#queue.submit({
      kind: 'cr.sync',
      companyId,
      feature: FEATURE,
      title: `Customer Requests with AI: read the customers' numbers from Tally (${company?.name ?? companyId})`,
      payload: { companyId },
      dedupeKey: `cr.sync:${companyId}`,
    });
  }

  #reply(req, text, file = null) {
    const name = req.isGroup ? req.senderName || (req.senderNumber ? `+${req.senderNumber}` : '') : '';
    return this.#queue.submit({
      kind: 'cr.reply',
      companyId: req.companyId,
      feature: FEATURE,
      title: `Customer Requests with AI: answer ${req.ledger ?? req.chatId} (${req.code})`,
      payload: { companyId: req.companyId, logTitle: `answer ${req.ledger ?? req.chatId} (${req.code})`, accountId: req.accountId, chatId: req.chatId, text: name ? `👤 ${name}\n${text}` : text, ...(file ?? {}) },
      dedupeKey: `cr.reply:${req.id}`,
    });
  }

  async #deny(req, answer, why) {
    store.updateRequest(req.id, { status: 'denied', result: why }, this.#now());
    crActivity.add({ companyId: req.companyId, source: 'request', title: `${req.code}: not sent`, detail: `${req.ledger ?? req.chatId} · ${KIND_NAME[req.kind] ?? req.kind} – ${why}`, status: 'idle' });
    if (answer) await this.#reply(req, answer);
    this.#publish();
    return `${req.code}: not sent (${why}).`;
  }

  async #handle(p) {
    let req = store.requestByMessage(p.accountId, p.messageId);
    if (req && req.status !== 'queued') return `Already answered (${req.code}).`;
    const settings = store.getSettings(p.companyId);
    if (!settings.enabled) {
      if (req) store.updateRequest(req.id, { status: 'denied', result: 'Customer Requests with AI was turned off.' }, this.#now());
      return 'Skipped: Customer Requests with AI is off for this company.';
    }
    // Checked again: the numbers may have been synced since the message came.
    const ledgers = this.#ledgersOf(p, settings);
    // What is asked for: read before (a retry), an option of the menu, or the AI.
    let request = req?.detail?.kind ? req.detail : null;
    if (!request) {
      let other = null;
      if (p.type === 'choice') request = { kind: OPTIONS[p.option], ...(p.months ? { months: p.months } : {}), by: 'menu' };
      else if (p.type === 'ai') ({ request, other } = await this.#readWithAi(p, settings, ledgers));
      // "1 ..." read by the AI as bills (or "2 ..." as the ledger): the number decides, so not understood.
      if (request && p.lead && request.kind !== OPTIONS[p.lead]) request = null;
      // Not an option / not understood: the menu. A wrong answer: "not understood" + the menu;
      // a report that is not offered ("stock report"): "not available" + the menu.
      if (!request) return this.#sendMenu(p, settings, ledgers, p.type === 'invalid' || (p.notUnderstood && !other) ? 'invalid' : other ? 'unsupported' : 'menu', other);
      request = this.#withPeriod(request, settings);
    }
    const kind = request.kind;
    req ??= store.addRequest(
      {
        companyId: p.companyId,
        accountId: p.accountId,
        chatId: p.chatId,
        isGroup: p.isGroup,
        waMessageId: p.messageId,
        senderNumber: p.senderNumber,
        senderName: p.senderName,
        ledger: ledgers.length === 1 ? ledgers[0] : null,
        kind,
        detail: request,
        text: p.text,
        createdAt: p.sentAt ?? this.#now(),
      },
      this.#now(),
    );
    this.#publish();
    if (!ledgers.length) return this.#deny(req, null, 'The number / group is not in a Tally ledger (any more).');
    if (ledgers.length > 1) {
      return this.#deny(
        req,
        'This number is written in more than one account in our books, so it cannot be sent here. Please contact the office.',
        `Written in ${ledgers.length} ledgers: ${ledgers.join(', ')}.`,
      );
    }
    // In a group: who wrote it. A number written in ANOTHER customer's ledger never gets this
    // ledger's data; with "only the ledger's numbers" (default) the writer's number must be
    // written in this ledger.
    if (p.isGroup) {
      const denied = this.#memberDenied(p, ledgers[0]);
      if (denied) return this.#deny(req, denied.answer, denied.why);
    }
    const options = this.#options(settings);
    if (!settings[ALLOWED[kind]]) {
      return this.#deny(req, options.length ? `Sorry, this option is not available. 🙏\nPlease reply with:\n\n${this.#optionLines(settings)}` : 'Sorry, this cannot be sent on WhatsApp. Please contact the office.', 'Not allowed in the settings.');
    }
    if (store.countSince(p.companyId, p.chatId, p.senderNumber, this.#now() - 3_600_000) > HOURLY_LIMIT) {
      return this.#deny(req, `You have asked ${HOURLY_LIMIT} times in the last hour. Please try again later.`, `More than ${HOURLY_LIMIT} requests in one hour.`);
    }
    const config = this.#tally.getConfig();
    if (!config) throw new WaitError('Waiting for Tally: Tally is not configured.');
    const company = getCompany(p.companyId);
    if (!company) throw new PermanentError('The company was removed from the app.');
    if (!this.#pdfDir || !this.#renderPdf) throw new PermanentError('PDFs cannot be made (no folder / renderer).');
    const started = Date.now();
    const what = `${req.ledger} · ${KIND_NAME[kind] ?? kind}${request.by === 'ai' ? ' (read by AI)' : ''}`;
    const ev = crActivity.add({ companyId: p.companyId, source: 'request', title: `${req.code}: making the report`, detail: what, status: 'running', request: JSON.stringify(request, null, 2) });
    try {
      const done = kind === 'ledger' ? await this.#sendStatement(req, config, company, request) : await this.#sendInvoices(req, config, company, request);
      crActivity.finish(ev, { title: `${req.code}: report ready`, detail: `${what} – ${store.getRequest(req.id)?.result ?? done}`, status: 'ok', ms: Date.now() - started, response: String(done ?? '') });
      return done;
    } catch (error) {
      const waiting = isConnectionProblem(error);
      crActivity.finish(ev, { title: `${req.code}: ${waiting ? 'waiting for Tally' : 'failed'}`, detail: `${what} – ${error?.message ?? error}`, status: waiting ? 'wait' : 'error', ms: Date.now() - started, response: error?.message ?? String(error) });
      if (isConnectionProblem(error)) throw error;
      store.updateRequest(req.id, { status: 'failed', result: error.message }, this.#now());
      await this.#reply(req, TRY_LATER);
      this.#publish();
      return `${req.code}: failed (${error.message}); the customer was told.`;
    }
  }

  // The period of a request: months asked for, own dates or "all" (AI), else the option's
  // default (Settings, 12 months).
  #withPeriod(request, settings) {
    if (request.from || request.all || Number.isInteger(request.months)) return request;
    return { ...request, months: request.kind === 'ledger' ? settings.ledgerMonths : settings.invoiceMonths, default: true };
  }

  // The options that are on: [{ n, kind, label, months }].
  #options(s) {
    return [
      { n: 1, kind: 'ledger', label: 'Ledger statement', months: s.ledgerMonths, on: s.allowLedger },
      { n: 2, kind: 'invoice', label: 'Sales invoice (bill)', months: s.invoiceMonths, on: s.allowInvoice },
    ].filter((o) => o.on);
  }

  // The options as WhatsApp lines (*bold*, _italic_ are WhatsApp formatting).
  #optionLines(s) {
    const months = (n) => (n === 1 ? 'last 1 month' : `last ${n} months`);
    return this.#options(s)
      .map((o) => `*${o.n}* – ${o.label}\n      _${months(o.months)}_`)
      .join('\n');
  }

  // The menu (kind 'menu'), the answer to a reply that is not an option ('invalid') or to a
  // request for a report that is not offered ('unsupported', other = its name).
  menuText(s, ledger, kind = 'menu', companyName = '', other = '') {
    const options = this.#options(s);
    const first = options[0]?.n ?? 1;
    const reply = options.map((o) => `*${o.n}*`).join(' or ');
    const head =
      kind === 'invalid'
        ? `Sorry, we did not understand your reply. 🙏\nPlease choose an option from the menu only:`
        : kind === 'unsupported'
          ? `Sorry, *${other || 'this report'}* is not available on WhatsApp. 🙏\nPlease choose an option from the menu only:`
          : [`Hello *${ledger || 'Customer'}* 👋`, companyName ? `Welcome to *${companyName}*.` : null, '', 'Please reply with an option number:'].filter((l) => l !== null).join('\n');
    return [
      head,
      '',
      this.#optionLines(s),
      '',
      `📅 *Another period:* add the months after the number.`,
      `Example: *${first} 3* → ${first === 1 ? 'ledger statement' : 'sales invoices'} of the last 3 months`,
      '',
      `_Reply ${reply}._`,
    ].join('\n');
  }

  // The menu / "not understood" + menu / "not available" + menu: only to a customer that may
  // get the data. Sent every time the customer writes something that is not an option; when no
  // option is chosen nothing else happens. (When it was sent is kept: in a group "1" / "2" count
  // for 30 minutes after it.)
  async #sendMenu(p, settings, ledgers, kind, other = null) {
    const what = { menu: 'menu', invalid: '"not understood" + menu', unsupported: `"${other} not available" + menu` }[kind];
    if (ledgers.length !== 1) return 'No menu: the chat is not in exactly one ledger.';
    if (p.isGroup && this.#memberDenied(p, ledgers[0])) return 'No menu: this group member may not ask.';
    if (!this.#options(settings).length) return 'No menu: no option is on.';
    store.savePrompt(p.companyId, p.chatId, 'menu', this.#now());
    const text = this.menuText(settings, ledgers[0], kind, getCompany(p.companyId)?.name ?? '', other);
    const name = p.isGroup ? p.senderName || (p.senderNumber ? `+${p.senderNumber}` : '') : '';
    await this.#queue.submit({
      kind: 'cr.reply',
      companyId: p.companyId,
      feature: FEATURE,
      title: `Customer Requests with AI: ${what} to ${ledgers[0]}`,
      payload: { companyId: p.companyId, logTitle: `${what} to ${ledgers[0]}`, accountId: p.accountId, chatId: p.chatId, text: name ? `👤 ${name}\n${text}` : text },
      dedupeKey: p.messageId ? `cr.menu:${p.accountId}:${p.messageId}` : null,
    });
    return `Sent ${what} to ${ledgers[0]}.`;
  }

  // An OpenAI key is saved for the company (Settings).
  async #aiReady(companyId) {
    try {
      return Boolean((await this.#ai?.get(companyId))?.apiKey?.saved);
    } catch {
      return false;
    }
  }

  // The customer's own words read by the AI -> { request: { kind, months? | all? | from?, to?,
  // by: 'ai' } | null, other: a report that is not offered ("stock report") | null }. Not
  // understood / not allowed to ask / no key / OpenAI not reachable: { request: null } (menu).
  async #readWithAi(p, settings, ledgers) {
    const none = { request: null, other: null };
    if (!this.#ai || !settings.useAi || ledgers.length !== 1) return none;
    if (p.isGroup && this.#memberDenied(p, ledgers[0])) return none;
    if (!(await this.#aiReady(p.companyId))) return none;
    const messages = aiMessages(p.text, this.#now());
    const started = Date.now();
    const ev = crActivity.add({ companyId: p.companyId, source: 'ai', title: 'AI reads the message', detail: `"${p.text}"`, status: 'running', request: JSON.stringify(messages, null, 2) });
    try {
      const answer = await this.#ai.chatJson(p.companyId, messages, { maxTokens: 1000, timeoutMs: 30_000 });
      const read = readAiAnswer(answer?.text, this.#now());
      const found = read.request ? `→ ${KIND_NAME[read.request.kind] ?? read.request.kind}` : read.other ? `→ not offered: ${read.other}` : '→ not understood, menu sent';
      crActivity.finish(ev, { title: 'AI read the message', detail: `"${p.text}" ${found}`, status: 'ok', ms: Date.now() - started, response: answer?.text ?? '' });
      if (!read.request) return { request: null, other: read.other ?? null };
      return { request: { ...read.request, by: 'ai', ...(read.reason ? { reason: read.reason } : {}) }, other: null };
    } catch (error) {
      crActivity.finish(ev, { title: 'AI could not read the message', detail: `"${p.text}" – menu sent`, status: 'error', ms: Date.now() - started, response: error?.message ?? String(error) });
      console.warn('[customer-requests] AI could not read the message, menu sent:', error?.message ?? error);
      return none;
    }
  }

  // null = this group member may get `ledger`'s data; else { answer (to the group), why (log) }.
  #memberDenied(p, ledger) {
    const number = normalizePhone(p.senderNumber);
    const own = number ? store.ledgersFor(p.companyId, 'number', number) : [];
    if (own.length && !own.includes(ledger)) {
      return {
        answer: `Sorry, your number is registered with another account in our books, so the details of this account are not sent to you. Please contact the office.`,
        why: `Group member ${number ? `+${number}` : ''} belongs to another ledger (${own.join(', ')}), not ${ledger}.`,
      };
    }
    if (store.groupMembers(p.companyId, p.chatId) === 'all') return null;
    if (!own.includes(ledger)) {
      return {
        answer: `Sorry, your number is not registered in this account (${ledger}). Please ask the office to add it to the account, then ask again.`,
        why: `Group member ${number ? `+${number}` : '(number not known)'} is not written in ${ledger}; this group answers only the ledger's numbers.`,
      };
    }
    return null;
  }

  async #types(config, company) {
    try {
      return await this.#tally.source.voucherTypes(config, company.name);
    } catch (error) {
      if (isConnectionProblem(error)) throw error;
      return [];
    }
  }

  // Option 1: the ledger statement - a summary on WhatsApp and the full statement as PDF.
  // Tally's own Ledger Vouchers page for the customer's ledger as the PDF. -> true when made.
  async #originalStatement(req, config, company, from, to, file) {
    const note = (title, detail, status) => crActivity.add({ companyId: req.companyId, source: 'request', title: `${req.code}: ${title}`, detail, status });
    if ((this.#originalPausedUntil.get(req.companyId) ?? 0) > this.#now()) {
      note("PDF – Tally's page skipped", "Tally was slow to send a report page a short while ago; the app's Tally-style layout is sent.", 'idle');
      return false;
    }
    try {
      const html = await withTimeout(tallyLedgerHtml(this.#tally.client, config, company.name, req.ledger, from, to));
      await this.#renderPdf(html, file, { scale: HTML_SCALE });
      note("PDF – Tally's original report", `Ledger Vouchers of ${req.ledger}, made from the page TallyPrime sent (HTML).`, 'ok');
      return true;
    } catch (error) {
      if (error?.timedOut) this.#originalPausedUntil.set(req.companyId, this.#now() + ORIGINAL_PAUSE_MS);
      note("PDF – Tally's page not used", `${error?.message ?? error}${error?.timedOut ? ' (not asked again for 30 minutes)' : ''}. The app's Tally-style layout is sent.`, 'idle');
      console.warn("[customer-requests] Tally's ledger page not used, Tally-style PDF sent:", error?.message ?? error);
      return false;
    }
  }

  async #sendStatement(req, config, company, request) {
    const src = this.#tally.source;
    const info = await src.ledger(config, company.name, req.ledger);
    const vouchers = await src.vouchers(config, company.name, req.ledger);
    const types = await this.#types(config, company);
    const { from, to } = statementPeriod(request, this.#now());
    const statement = buildStatement({ opening: info?.opening ?? 0, vouchers, from, to, types });
    const file = path.join(this.#pdfDir, `${req.code}.pdf`);
    fs.mkdirSync(this.#pdfDir, { recursive: true });
    // The PDF: Tally's ORIGINAL "Ledger Vouchers" page (only when it shows this customer's
    // ledger); else the app's layout like Tally's Ledger Vouchers - the statement always goes.
    if (!(await this.#originalStatement(req, config, company, from, to, file))) {
      await this.#renderPdf(ledgerVouchersHtml({ companyName: company.name, ledger: req.ledger, statement, tallyClosing: info?.closing ?? null }), file, { scale: 1 });
    }
    const text = [
      `📒 Ledger statement – ${req.ledger}`,
      `${startText(from)} to ${showDate(to)}`,
      `Opening balance: ${drCr(statement.opening)}`,
      `Debit: ${money(statement.debit)} · Credit: ${money(statement.credit)} (${statement.rows.length} entries)`,
      `Closing balance: ${drCr(statement.closing)}`,
      'The full statement is in the PDF.',
    ].join('\n');
    store.updateRequest(req.id, { status: 'sent', result: `Statement ${startText(from)} to ${showDate(to)}: ${statement.rows.length} entries, closing ${drCr(statement.closing)}.` }, this.#now());
    await this.#reply(req, text, { file, fileName: `${safeName(`Ledger ${req.ledger} ${to}`)}.pdf` });
    this.#publish();
    return `${req.code}: statement sent (${statement.rows.length} entries).`;
  }

  // Option 2: the sales invoices (bills) of the period - a list on WhatsApp and as PDF.
  async #sendInvoices(req, config, company, request) {
    const vouchers = await this.#tally.source.vouchers(config, company.name, req.ledger);
    const types = await this.#types(config, company);
    // Only this party's own vouchers (the request already filters on the party; checked again).
    const own = vouchers.filter((v) => v.partyLedger.trim().toLowerCase() === req.ledger.trim().toLowerCase());
    const { from, to } = statementPeriod(request, this.#now());
    const docs = documentsOf(own, 'invoice', types).filter((d) => d.date && d.date >= from && d.date <= to);
    const period = `${startText(from)} to ${showDate(to)}`;
    if (!docs.length) {
      store.updateRequest(req.id, { status: 'sent', result: `No sales invoices ${period}.` }, this.#now());
      await this.#reply(req, `🧾 Sales invoices – ${req.ledger}\n${period}: no bills in this period.`);
      this.#publish();
      return `${req.code}: no sales invoices in the period.`;
    }
    const total = docs.reduce((sum, d) => sum + Math.abs(d.amount || 0), 0);
    const file = path.join(this.#pdfDir, `${req.code}.pdf`);
    fs.mkdirSync(this.#pdfDir, { recursive: true });
    // Laid out like Tally's Voucher Register (oldest first).
    const rows = [...docs]
      .sort((a, b) => (a.date === b.date ? (a.masterId ?? 0) - (b.masterId ?? 0) : a.date.localeCompare(b.date)))
      .map((d) => ({ date: d.date, particulars: req.ledger, voucherType: d.voucherType, voucherNo: d.voucherNo, debit: Math.abs(d.amount || 0), credit: 0 }));
    await this.#renderPdf(voucherRegisterHtml({ companyName: company.name, title: 'Sales Invoices', sub: req.ledger, from, to, rows }), file, { scale: 1 });
    const shown = docs.slice(0, LIST_LINES); // newest first
    const lines = shown.map((d) => `• ${d.voucherNo || '—'} – ${showDate(d.date)} – ${money(d.amount)}`);
    if (docs.length > shown.length) lines.push(`…and ${docs.length - shown.length} more in the PDF`);
    const text = [`🧾 Sales invoices – ${req.ledger}`, `${period}: ${docs.length} ${docs.length === 1 ? 'bill' : 'bills'}`, ...lines, `Total: ${money(total)}`].join('\n');
    store.updateRequest(req.id, { status: 'sent', result: `Sales invoices ${period}: ${docs.length}, total ${money(total)}.` }, this.#now());
    await this.#reply(req, text, { file, fileName: `${safeName(`Sales invoices ${req.ledger} ${to}`)}.pdf` });
    this.#publish();
    return `${req.code}: ${docs.length} sales invoices sent.`;
  }

  async #sync({ companyId }) {
    const company = getCompany(companyId);
    if (!company) return 'Skipped: the company was removed.';
    const config = this.#tally.getConfig();
    if (!config) throw new WaitError('Waiting for Tally: Tally is not configured.');
    let rows;
    let parties;
    try {
      ({ rows, parties } = await this.#tally.source.contacts(config, company.name));
    } catch (error) {
      if (isConnectionProblem(error)) throw error;
      store.saveSettings(companyId, { lastSyncError: error.message }, this.#now());
      this.#publish();
      throw error;
    }
    // The company's own WhatsApp number is never a customer.
    const own = normalizePhone(getAccount(companyNumberId(companyId) ?? '')?.phoneNumber);
    rows = rows.filter((r) => !(r.kind === 'number' && r.target === own));
    store.replaceContacts(companyId, rows, this.#now(), parties);
    store.saveSettings(companyId, { lastSyncAt: this.#now(), lastSyncError: null }, this.#now());
    this.#publish();
    const ledgers = new Set(rows.map((r) => r.ledger)).size;
    return `Synced: ${rows.length} numbers / groups from ${ledgers} ledgers.`;
  }

  // ---------------------------------------------------------------- screen

  getConfig(companyId) {
    const company = requireCompany(companyId);
    const settings = store.getSettings(companyId);
    const links = store.groupLinks(companyId);
    // Groups linked on this screen count like groups written in the ledger in Tally.
    const contacts = [...store.listContacts(companyId), ...links.map((l) => ({ ledger: l.ledger, kind: 'group', target: l.groupId, linked: true, name: l.groupName }))];
    // A number / group written in more than one ledger is not answered.
    const ledgersOf = new Map();
    for (const c of contacts) {
      const key = `${c.kind}:${c.target}`;
      ledgersOf.set(key, (ledgersOf.get(key) ?? new Set()).add(c.ledger));
    }
    const byLedger = new Map();
    for (const c of contacts) {
      const row = byLedger.get(c.ledger) ?? { ledger: c.ledger, numbers: [], groups: [] };
      const conflict = ledgersOf.get(`${c.kind}:${c.target}`).size > 1;
      (c.kind === 'group' ? row.groups : row.numbers).push({ target: c.target, conflict, ...(c.linked ? { linked: true, name: c.name } : {}) });
      byLedger.set(c.ledger, row);
    }
    const rows = [...byLedger.values()];
    const accountId = companyNumberId(companyId);
    const account = accountId ? getAccount(accountId) : null;
    return {
      companyId,
      companyName: company.name,
      settings,
      account: account ? { id: account.id, label: accountLabel(account) } : null,
      contacts: rows.sort((a, b) => a.ledger.localeCompare(b.ledger)),
      links,
      parties: this.#partyNames(companyId),
      counts: {
        ledgers: rows.length,
        numbers: contacts.filter((c) => c.kind === 'number').length,
        groups: contacts.filter((c) => c.kind === 'group').length,
        conflicts: [...ledgersOf.values()].filter((s) => s.size > 1).length,
      },
      syncOptions: SYNC_HOURS,
      defaultSyncHours: DEFAULT_SYNC_HOURS,
      nextSyncAt: settings.enabled ? this.#nextSyncAt(settings) : null,
      hourlyLimit: HOURLY_LIMIT,
      monthLimits: MONTH_LIMITS,
      menuPreview: this.menuText(settings, rows[0]?.ledger ?? 'ABC Traders', 'menu', company.name),
    };
  }

  saveSettings(companyId, input = {}) {
    requireCompany(companyId);
    const before = store.getSettings(companyId);
    const patch = {};
    for (const key of ['enabled', 'groupsEnabled', 'allowLedger', 'allowInvoice', 'useAi']) {
      if (key in input) patch[key] = input[key] === true;
    }
    // Default period of each option (months).
    const labels = { ledgerMonths: 'Ledger statement – default period', invoiceMonths: 'Sales invoice – default period' };
    for (const key of Object.keys(labels)) {
      if (!(key in input)) continue;
      const n = Number(input[key]);
      if (!Number.isInteger(n) || n < MONTH_LIMITS.min || n > MONTH_LIMITS.max) throw new CrError(`${labels[key]}: enter ${MONTH_LIMITS.min} to ${MONTH_LIMITS.max} months.`);
      patch[key] = n;
    }
    if ('syncHours' in input) {
      const hours = Number(input.syncHours);
      if (!SYNC_HOURS.includes(hours)) throw new CrError(`Auto sync: choose ${SYNC_HOURS.filter(Boolean).join(' / ')} hours, or Off.`);
      patch.syncHours = hours;
    }
    if (patch.enabled && !companyNumberId(companyId)) {
      throw new CrError('No WhatsApp number is linked to this company: connect one first (3. Connect WhatsApp).');
    }
    const after = store.saveSettings(companyId, patch, this.#now());
    // Turned on: the numbers are read from Tally now.
    if (after.enabled && !before.enabled) this.#queueSync(companyId).catch(() => {});
    // A shorter time: synced now if it is already due.
    else if (after.enabled && 'syncHours' in patch) this.syncDue();
    this.#publish();
    return this.getConfig(companyId);
  }

  async syncNow(companyId) {
    requireCompany(companyId);
    await this.#queueSync(companyId);
    this.#publish();
    return this.getConfig(companyId);
  }

  // The WhatsApp groups of the company's number, with the ledger each is linked to (and
  // whether another feature already uses it).
  async listGroups(companyId) {
    requireCompany(companyId);
    const accountId = companyNumberId(companyId);
    const account = accountId ? getAccount(accountId) : null;
    if (!account) throw new CrError('No WhatsApp number is linked to this company: connect one first (3. Connect WhatsApp).');
    let socket = null;
    try {
      socket = this.#whatsapp.getSocket(account.id);
    } catch {
      socket = null;
    }
    if (!socket) throw new CrError(`${accountLabel(account)} is not connected, so its WhatsApp groups cannot be read.`);
    const groups = await socket.groupFetchAllParticipating();
    const linked = new Map(store.groupLinks(companyId).map((l) => [l.groupId, l.ledger]));
    return Object.values(groups ?? {})
      .map((g) => ({ id: g.id, name: g.subject || g.id, ledger: linked.get(g.id) ?? null, usedBy: this.#usedBy(companyId, g.id) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  // Every synced party ledger (also the ones known only from their numbers).
  #partyNames(companyId) {
    const names = new Set(store.listParties(companyId));
    for (const c of store.listContacts(companyId)) names.add(c.ledger);
    return [...names].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  }

  // A group that is a Voucher with AI / Master with AI sender: its messages go to that feature.
  #usedBy(companyId, groupId) {
    if (vaiStore.findSender(companyId, 'group', groupId)) return 'Voucher with AI';
    if (maiStore.findSender(companyId, 'group', groupId)) return 'Master with AI';
    return null;
  }

  linkGroup(companyId, input = {}) {
    requireCompany(companyId);
    const groupId = String(input.groupId ?? '').trim();
    if (!GROUP_JID.test(groupId)) throw new CrError('Choose a WhatsApp group.');
    const typed = String(input.ledger ?? '').trim();
    if (!typed) throw new CrError('Choose the ledger (customer) for this group.');
    // Tally's exact name (capital / small letters do not matter when typed).
    const ledger = this.#partyNames(companyId).find((n) => n.toLowerCase() === typed.toLowerCase());
    if (!ledger) {
      throw new CrError(`"${typed}" is not a party ledger (Sundry Debtors / Creditors) in Tally. Choose one from the list; press Sync now if it is new.`);
    }
    const usedBy = this.#usedBy(companyId, groupId);
    if (usedBy) throw new CrError(`This group is a ${usedBy} sender: its messages go to ${usedBy}. Use another group.`);
    const members = input.members === 'all' ? 'all' : 'ledger';
    store.linkGroup(companyId, groupId, String(input.groupName ?? '').trim().slice(0, 120) || null, ledger, this.#now(), members);
    this.#publish();
    return this.getConfig(companyId);
  }

  // Who in a linked group may ask: 'ledger' (only the ledger's numbers) or 'all'.
  setGroupMembers(companyId, groupId, members) {
    requireCompany(companyId);
    if (!['ledger', 'all'].includes(members)) throw new CrError('Choose who in the group may ask.');
    if (!store.setGroupMembers(companyId, String(groupId ?? ''), members)) throw new CrError('This group is not linked.');
    this.#publish();
    return this.getConfig(companyId);
  }

  unlinkGroup(companyId, groupId) {
    requireCompany(companyId);
    store.unlinkGroup(companyId, String(groupId ?? ''));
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

  // One list, newest first: customer messages and answers, AI requests, Tally requests, syncs
  // and each request's result.
  activityLog(companyId) {
    const company = getCompany(companyId);
    const rows = [
      ...crActivity.list(companyId).map((e) => ({ key: `e${e.id}`, ref: { kind: 'event', id: e.id }, at: e.at, source: e.source, title: e.title, detail: e.detail, status: e.status, ms: e.ms, hasBody: e.hasBody })),
      ...crTallyLog.list({ company: company?.name ?? null }).map((e) => ({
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
      const e = crTallyLog.get(ref.id);
      return e ? { request: e.request, response: e.response, url: e.url, company: e.company, filter: e.filter, error: e.error } : null;
    }
    const e = crActivity.get(ref?.id);
    return e ? { request: e.request, response: e.response } : null;
  }

  // Clears the kept log; the requests (in the database) are not changed.
  clearActivity(companyId) {
    crActivity.clear(companyId);
    crTallyLog.clear();
  }

  pruneCompanies() {
    const ids = new Set(listCompanies().map((c) => c.id));
    for (const companyId of store.enabledCompanyIds()) {
      if (!ids.has(companyId)) store.saveSettings(companyId, { enabled: false }, this.#now());
    }
  }
}

export const customerRequestsService = new CustomerRequestsService();
