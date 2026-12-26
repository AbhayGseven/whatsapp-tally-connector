// Feature 2 - Outstanding Reminders via WhatsApp.
//
// Per company, every `syncIntervalMin` minutes (default 5):
//   1. Sync: read the customers' pending bills from Tally (only when the
//      company is open in Tally) and save them (the preview on the screen).
//   2. Send: each customer whose overdue amount (bills at least
//      `minOverdueDays` past due) is between `minAmount` and `maxAmount` (0 = no max) gets a reminder on
//      the mobile number in its Tally ledger - but only once every
//      `sendIntervalHours` (24 / 36 / 120 ...) per customer, only inside the
//      sending hours, and never from old data (sending always follows a fresh
//      sync in the same run).
// Test mode sends every reminder to the test number instead of the customer.
// Every attempt is written to the reminder log (REM-000001).
// Bill-wise (with "Attach bill PDFs" on): ONE message - a PDF with each overdue bill's
// Tally invoice print (the "Printed Invoice" Voucher Approval uses, one bill per page)
// and the reminder text as its caption. A PDF that cannot be made never stops the
// reminder: it then goes as text only.
import fs from 'node:fs';
import path from 'node:path';
import { getAccount, getCompany, listCompanies } from '../database.js';
import { createTallyPdf } from '../voucherApproval/tallyPdf.js';
import { appState } from '../appState.js';
import { companyNumberId } from '../voucherApproval/companyNumber.js';
import * as store from './store.js';
import { createOutstandingSource } from './tallyBills.js';
import { currentFinancialYear, evaluate, groupFilterOf, groupTree, phoneOf, renderMessage, todayUtc } from './rules.js';
import { InlineQueue, PermanentError, WaitError } from '../queue/index.js';
import { orActivity, orTallyLog } from './activity.js';

// Reminders always go from the company's own WhatsApp number (one number per company);
// it is not chosen on the screen, so a saved choice is not used.
// groupFilter: the chosen Tally groups with their sub-groups (null = all groups).
function settingsOf(companyId) {
  const s = { ...store.getSettings(companyId), senderSessionId: companyNumberId(companyId) };
  return { ...s, groupFilter: groupFilterOf(s.ledgerGroups, store.getDebtorGroups(companyId)) };
}

const PDF_PAUSE_MS = 30 * 60_000;

// "Period 1-Apr-2026 to 31-Mar-2027" for the activity log.
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const ymdText = (ymd) => `${Number(ymd.slice(6, 8))}-${MONTH_NAMES[Number(ymd.slice(4, 6)) - 1]}-${ymd.slice(0, 4)}`;
const periodText = (range) => `Period ${ymdText(range.from)} to ${ymdText(range.to)}`;

export class OrError extends Error {}

export const LIMITS = Object.freeze({
  syncMin: 1,
  syncMax: 1440,
  sendMinHours: 1 / 60, // 1 minute
  sendMaxHours: 720,
  daysMax: 3650,
  templateMax: 1000,
  pdfsPerReminder: 10, // at most this many bills in the reminder's PDF
  captionMax: 1000, // longer reminder texts go as a message just before the PDF
});

const errorText = (error) => (error instanceof Error ? error.message : String(error));
const secs = (ms) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);

// How often a company's run (sync + send due reminders) happens: every sync
// interval, or more often when reminders are set shorter (e.g. sync 5 min,
// reminder every 1 min -> run every minute; each run reads Tally fresh first,
// so a reminder is never sent from old data). Never more than once a minute.
export function runEveryMs(settings) {
  const sendMin = settings.sendIntervalHours * 60;
  return Math.max(1, Math.min(settings.syncIntervalMin, Math.ceil(sendMin - 1e-9))) * 60_000;
}

// Ledger-wise pending entry -> the voucher to print (its Tally print, like a bill).
function ledgerVoucher(b) {
  if (b.voucher || !b.masterId) return b;
  const [type, no] = String(b.ref).split(' #');
  return { ...b, voucher: { masterId: b.masterId, voucherType: type || null, voucherNo: no || null, date: b.billDate, amount: b.entryAmount ?? b.amount, items: [] } };
}

function requireCompany(companyId) {
  const company = typeof companyId === 'string' ? getCompany(companyId) : null;
  if (!company) throw new OrError('Choose a connected company.');
  return company;
}

const sameCompany = (company, open) =>
  (company.guid && open.guid === company.guid) || open.name.toLowerCase() === company.name.toLowerCase();

export class OutstandingReminderService {
  #clock = null; // today's date: { now(), status(), refresh() }
  #pdfPausedUntil = new Map(); // companyId -> time: Tally hung on an invoice print, text only till then
  #ctx = null; // { client, getTallyConfig, whatsapp, source, now, sendGapMs, tallyPdf, pdfDir }
  #timers = new Map();
  #locks = new Map(); // companyId -> promise: one sync/send at a time per company
  #stopped = true; // timers run only after start()
  #shuttingDown = false;
  #version = 0;
  #queue = null; // the action queue (InlineQueue when none is given: runs at once)

  // renderPdf(html, file, { scale }) + dataDir: needed for the bill PDFs (without them
  // reminders go as text only).
  // queue: the shared ActionQueue - each run (Tally sync) and each customer's reminder is a
  // queued job (speed limit, waits for Tally / the WhatsApp number, retries, log).
  // clock: where today's date comes from (a NetClock in the app: the internet's date, so a
  // computer with a wrong date does not pick the wrong financial year); by default `now`.
  init({ tallyClient, getTallyConfig, whatsapp, now, sendGapMs = 6_000, renderPdf, dataDir, tallyPdf, queue, start = true, clock = null }) {
    this.#queue = queue ?? new InlineQueue();
    this.#clock = clock ?? {
      now: () => new Date(this.#now()),
      status: () => ({ source: 'computer', offsetMs: null }),
      refresh: async () => null,
    };
    this.#registerJobs(this.#queue);
    this.#ctx = {
      client: tallyClient,
      getTallyConfig,
      whatsapp,
      source: createOutstandingSource(tallyClient),
      now: now ?? (() => Date.now()),
      sendGapMs,
      // The prints: vouchers of the current financial year (as in Voucher Approval).
      tallyPdf: tallyPdf ?? (renderPdf ? createTallyPdf(tallyClient, renderPdf, { rangeFor: () => this.#range() }) : null),
      pdfDir: dataDir ? path.join(dataDir, 'outstanding-pdf') : null,
    };
    if (start) this.start();
    // Today's date from the internet right away (the screen shows the year and where the date came from).
    if (clock) Promise.resolve(this.#clock.refresh?.()).catch(() => null).then(() => this.#publish());
    this.#publish();
  }

  start() {
    this.#stopped = false;
    this.#shuttingDown = false;
    for (const company of listCompanies()) this.#reschedule(company.id, { soon: true });
  }

  stop() {
    this.#stopped = true;
    this.#shuttingDown = true;
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
  }

  #now() {
    return this.#ctx.now();
  }

  // The financial year every Tally request is for: always the current one (by the
  // internet's date), whatever period is open in Tally. 1 April: the next year, by itself.
  #range() {
    return currentFinancialYear(this.#clock.now());
  }

  // Today (bill due dates / days overdue), by the same date.
  #today() {
    return todayUtc(this.#clock.now().getTime());
  }

  #publish() {
    this.#version += 1;
    try {
      appState.update('outstanding', { version: this.#version });
    } catch {
      // before start-up
    }
  }

  #reschedule(companyId, { soon = false } = {}) {
    clearTimeout(this.#timers.get(companyId));
    this.#timers.delete(companyId);
    const settings = settingsOf(companyId);
    if (this.#stopped || !settings.enabled) return;
    const timer = setTimeout(
      () => {
        const run = this.#queue.inline ? this.runCycle(companyId) : this.#queueCycle(companyId);
        Promise.resolve(run)
          .catch(() => {})
          .finally(() => this.#reschedule(companyId));
      },
      soon ? 15_000 : runEveryMs(settings),
    );
    timer.unref?.();
    this.#timers.set(companyId, timer);
  }

  // Runs fn after anything already running for this company (never two at once).
  #exclusive(companyId, fn) {
    const previous = this.#locks.get(companyId) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(fn);
    const tail = run.catch(() => {}).finally(() => {
      if (this.#locks.get(companyId) === tail) this.#locks.delete(companyId);
    });
    this.#locks.set(companyId, tail);
    return run;
  }

  // ---------------------------------------------------------------- sync

  // Reads the outstanding from Tally and saves it. Throws when Tally or the
  // company is not available (nothing is changed then).
  // why: shown in the activity log ('Scheduled sync', 'Sync now', 'Sync before Send now').
  async #sync(company, { why = 'Scheduled sync' } = {}) {
    const started = Date.now();
    const event = orActivity.add({ companyId: company.id, source: 'sync', title: why, detail: 'Reading customers\u2019 pending bills from Tally…', status: 'running' });
    try {
      const config = this.#ctx.getTallyConfig();
      if (!config) throw new OrError('Tally is not configured.');
      await this.#clock.refresh?.().catch(() => null); // today's date from the internet (when old)
      const range = this.#range();
      const open = await this.#ctx.client.listOpenCompanies(config);
      // Never ask Tally about a company that is not open: Tally can block on it.
      if (!open.some((o) => sameCompany(company, o))) throw new OrError(`${company.name} is not open in Tally.`);
      // 1. The groups under Sundry Debtors (one light request), FIRST: with "only selected
      //    groups" the bills are then asked only for those groups' customers. Not available ->
      //    the groups known from earlier syncs are used; the sync goes on either way.
      let groups = null;
      try {
        groups = typeof this.#ctx.source.debtorGroups === 'function' ? await this.#ctx.source.debtorGroups(config, company.name) : null;
      } catch {
        groups = null;
      }
      if (groups) store.saveDebtorGroups(company.id, groupTree(groups).map(({ name, parent }) => ({ name, parent })));
      const settings = settingsOf(company.id);
      // 2. The customers and their bills - only for the chosen groups.
      const stats = {};
      const customers = await this.#ctx.source.fetch(config, company.name, {
        ledgerWise: settings.mode === 'ledger',
        onlyGroups: settings.groupFilter,
        groupNames: settings.groupFilter ? settings.ledgerGroups : null,
        stats,
        range,
        // During a long sync (one request per customer) the company may be closed or changed in
        // Tally: checked again now and then; closed -> the sync stops at once (nothing is
        // saved, the last good list stays) and no request names a closed company.
        stillOpen: async () => {
          const now = await this.#ctx.client.listOpenCompanies(config);
          if (!now.some((o) => sameCompany(company, o))) throw new OrError(`${company.name} was closed in Tally during the sync: the sync stopped (nothing changed).`);
        },
      });
      // Groups seen on customers but not in the list (the list was not available).
      store.saveDebtorGroups(company.id, groupTree(store.getDebtorGroups(company.id), customers.map((c) => c.group)).map(({ name, parent }) => ({ name, parent })));
      const today = this.#today();
      const evaluations = customers.map((c) => evaluate(c, settings, today));
      store.replaceParties(company.id, evaluations, this.#now());
      store.saveSyncState(company.id, { lastSyncAt: this.#now(), lastError: null });
      const matching = evaluations.filter((e) => e.qualifies).length;
      orActivity.finish(event, {
        status: 'ok',
        ms: Date.now() - started,
        detail: `${periodText(range)} · ${customers.length} customer(s) with outstanding · ${matching} match the settings${stats.otherGroups ? ` · ${stats.otherGroups} in other groups not read (only selected groups)` : ''}${stats.groupWise ? ` · read group-wise from Tally (${settings.ledgerGroups.length} group(s)${stats.groupBills ? ', bills in one request per group' : ''})` : ''}${stats.allBills ? ' · all groups: the bills in one request' : ''}${stats.allEntries ? ' · ledger-wise: the entries of all customers month by month' : ''}`,
      });
      return { customers, evaluations };
    } catch (error) {
      orActivity.finish(event, { status: 'error', ms: Date.now() - started, detail: errorText(error) });
      throw error;
    }
  }

  // A plain note in the activity log; the same note is not repeated for 30 minutes.
  #note(companyId, title, detail, status = 'idle') {
    orActivity.add({ companyId, source: 'reminder', title, detail, status }, { dedupeKey: `note:${companyId}:${title}:${detail}`, dedupeMs: 30 * 60_000 });
  }

  // One scheduled run: sync, then send the reminders that are due.
  runCycle(companyId, { send = true } = {}) {
    return this.#exclusive(companyId, async () => {
      const company = getCompany(companyId);
      if (!company) return { ok: false, error: 'Company not found.' };
      const settings = settingsOf(companyId);
      let synced;
      try {
        synced = await this.#sync(company, { why: send ? 'Scheduled sync' : 'Sync now' });
      } catch (error) {
        store.saveSyncState(companyId, { lastError: errorText(error) });
        this.#publish();
        return { ok: false, error: errorText(error) };
      }
      const result = { ok: true, customers: synced.customers.length, sent: 0, failed: 0 };
      if (send && settings.enabled) {
        Object.assign(result, await this.#sendDue(company, synced.customers));
        const note = store.getSyncState(companyId).sendNote;
        if (note && !result.queued) this.#note(companyId, 'Reminders', note);
      }
      this.#publish();
      return result;
    });
  }

  // ---------------------------------------------------------------- sending

  #socket(settings) {
    if (!settings.senderSessionId) return null;
    try {
      return this.#ctx.whatsapp.getSocket(settings.senderSessionId);
    } catch {
      return null;
    }
  }

  #inSendingHours(settings) {
    const hour = new Date(this.#now()).getHours();
    return hour >= settings.sendFromHour && hour < settings.sendToHour;
  }

  async #sendDue(company, customers) {
    const settings = settingsOf(company.id);
    const note = (text) => store.saveSyncState(company.id, { sendNote: text });
    if (!this.#inSendingHours(settings)) {
      note(`Not sending now: outside sending hours (${settings.sendFromHour}:00 - ${settings.sendToHour}:00).`);
      return { sent: 0, failed: 0 };
    }
    if (settings.testMode && !phoneOf(settings.testNumber)) {
      note('Not sending: test mode is on but no test number is set.');
      return { sent: 0, failed: 0 };
    }
    if (!this.#queue.inline) return this.#queueDue(company, customers, settings);
    const socket = this.#socket(settings);
    if (!socket) {
      note('Not sending: the sending WhatsApp number is not connected.');
      return { sent: 0, failed: 0 };
    }
    const today = this.#today();
    const skip = store.skippedLedgers(company.id);
    const intervalMs = settings.sendIntervalHours * 3_600_000;
    let sent = 0;
    let failed = 0;
    for (const customer of customers) {
      if (this.#shuttingDown) break; // app is closing: the rest go at the next run
      const e = evaluate(customer, settings, today);
      if (!e.qualifies || skip.has(e.ledger)) continue;
      const last = store.lastAttemptAt(company.id, e.ledger, settings.testMode);
      if (last && this.#now() - last < intervalMs) continue;
      if (sent + failed > 0 && this.#ctx.sendGapMs > 0) await new Promise((r) => setTimeout(r, this.#ctx.sendGapMs).unref?.());
      const entry = await this.#sendOne(company, e, settings, socket, 'auto');
      if (entry.status === 'SENT') sent += 1;
      else failed += 1;
    }
    note(sent || failed ? `Last run: ${sent} sent, ${failed} failed.` : 'No reminder due right now.');
    if (sent) store.saveSyncState(company.id, { lastSendAt: this.#now() });
    return { sent, failed };
  }

  // ---------------------------------------------------------------- action queue

  // send: false = "Sync now" (reads Tally only). A run of this company already waiting or
  // running in the queue is used instead of a second one.
  #cycleJob(companyId, { send = true } = {}) {
    const company = getCompany(companyId);
    return {
      kind: 'or.cycle',
      companyId,
      feature: 'outstanding',
      title: `${send ? 'Read outstanding from Tally' : 'Sync now: read outstanding from Tally'} - ${company?.name ?? companyId}`,
      payload: { companyId, send },
      dedupeKey: `or.cycle:${companyId}`,
    };
  }

  #queueCycle(companyId) {
    return this.#queue.submit(this.#cycleJob(companyId));
  }

  // After a fresh sync: one queued job per customer who is due. A customer already
  // waiting in the queue gets the newest data instead of a second job.
  #queueDue(company, customers, settings) {
    if (!settings.senderSessionId) {
      store.saveSyncState(company.id, { sendNote: 'Not sending: no WhatsApp number is linked to this company.' });
      return { sent: 0, failed: 0, queued: 0 };
    }
    const today = this.#today();
    const skip = store.skippedLedgers(company.id);
    const intervalMs = settings.sendIntervalHours * 3_600_000;
    let queued = 0;
    const due = new Set();
    for (const customer of customers) {
      const e = evaluate(customer, settings, today);
      if (!e.qualifies || skip.has(e.ledger)) continue;
      const last = store.lastAttemptAt(company.id, e.ledger, settings.testMode);
      if (last && this.#now() - last < intervalMs) continue;
      this.#queue.enqueue({
        kind: 'or.send',
        companyId: company.id,
        feature: 'outstanding',
        title: `Reminder to ${e.ledger}${settings.testMode ? ' (test)' : ''}`,
        payload: { companyId: company.id, ledger: e.ledger, customer, syncedAt: this.#now() },
        dedupeKey: `or.send:${company.id}:${e.ledger}`,
        replace: true,
      });
      due.add(e.ledger);
      queued += 1;
    }
    // Waiting reminders of customers who are no longer due (paid, skipped, sent by hand).
    for (const job of this.#queue.list({ status: 'pending', companyId: company.id, feature: 'outstanding' })) {
      if (job.kind === 'or.send' && !due.has(job.payload?.ledger)) {
        try {
          this.#queue.cancel(job.id, 'Not due any more after the latest Tally sync (paid, skipped or already sent).');
        } catch {
          // finished meanwhile
        }
      }
    }
    store.saveSyncState(company.id, {
      sendNote: queued ? `Last run: ${queued} reminder(s) put in the action queue.` : 'No reminder due right now.',
    });
    if (queued) {
      const names = [...due];
      orActivity.add({ companyId: company.id, source: 'reminder', title: `${queued} reminder(s) queued`, detail: names.slice(0, 15).join(', ') + (names.length > 15 ? ` and ${names.length - 15} more` : ''), status: 'ok' });
    }
    return { sent: 0, failed: 0, queued };
  }

  #registerJobs(queue) {
    // One run: read the outstanding from Tally (waits until the company is open), then
    // queue the reminders that are due.
    queue.register('or.cycle', {
      lane: 'tally',
      // Each Tally request waits for its turn (Action Queue "Tally requests" limit), so a
      // company with many customers takes longer: up to an hour.
      timeoutMs: 60 * 60_000,
      resources: ({ companyId }) => ({ tally: companyId }),
      run: async ({ companyId, send = true }) => {
        const r = await this.runCycle(companyId, { send: send !== false });
        if (!r.ok) throw new Error(r.error);
        return `${r.customers} customers read from Tally, ${r.queued ?? 0} reminder(s) queued.`;
      },
    });

    // Only the group names (the settings screen; no customers, no bills, no reminder).
    queue.register('or.groups', {
      priority: 1, // the user waits on the screen
      lane: 'tally',
      timeoutMs: 2 * 60_000,
      resources: ({ companyId }) => ({ tally: companyId }),
      run: async ({ companyId }) => {
        const n = await this.#readGroups(companyId);
        return `${n} customer group(s) read from Tally.`;
      },
    });

    // One customer's reminder. Checked again just before sending (still due, not sent
    // meanwhile, inside the sending hours), so a job that waited never sends old news.
    queue.register('or.send', {
      priority: 3, // bulk: reminder batches; moved up after 30 minutes
      lane: 'whatsapp',
      timeoutMs: 5 * 60_000,
      resources: ({ companyId }) => {
        const settings = settingsOf(companyId);
        // Bill-wise reads the invoices from Tally: wait for Tally too.
        // Bill-wise reads the invoices, ledger-wise with PDF the ledger statement: wait for Tally too.
        return { whatsapp: settings.senderSessionId, tally: settings.mode === 'billwise' || settings.attachPdf ? companyId : null };
      },
      run: async (payload, job) => {
        try {
          const result = await this.#runSend(payload, job);
          if (typeof result === 'string' && result.startsWith('Skipped')) this.#note(payload.companyId, `Reminder skipped: ${payload.ledger}`, result.replace(/^Skipped: /, ''));
          return result;
        } catch (error) {
          if (error instanceof WaitError) this.#note(payload.companyId, `Reminder waiting: ${payload.ledger}`, error.message, 'wait');
          else if (error instanceof PermanentError) this.#note(payload.companyId, `Reminder not sent: ${payload.ledger}`, error.message, 'error');
          throw error;
        }
      },
    });
  }

  // One queued customer's reminder (see 'or.send' above).
  async #runSend({ companyId, ledger, customer, syncedAt }, job) {
    const company = getCompany(companyId);
    if (!company) return 'Skipped: the company was removed.';
    const settings = settingsOf(companyId);
    if (!settings.enabled) return 'Skipped: Outstanding Reminders is off.';
    if (!settings.senderSessionId) throw new PermanentError('No WhatsApp number is linked to this company.');
    if (!getAccount(settings.senderSessionId)) {
      throw new PermanentError('The WhatsApp number that sends reminders was removed from the app. Connect a WhatsApp number for this company.');
    }
    if (!this.#inSendingHours(settings)) {
      return `Skipped: outside sending hours (${settings.sendFromHour}:00 - ${settings.sendToHour}:00). It is queued again at the next run inside the hours.`;
    }
    if (settings.testMode && !phoneOf(settings.testNumber)) throw new PermanentError('Test mode is on but no test number is set.');
    const staleMs = Math.max(2 * runEveryMs(settings), 30 * 60_000);
    if (this.#now() - (syncedAt ?? 0) > staleMs) return 'Skipped: the Tally data is old. It is queued again after the next sync.';
    const e = evaluate(customer, settings, this.#today());
    if (!e.qualifies || store.skippedLedgers(companyId).has(e.ledger)) return 'Skipped: no longer due.';
    const last = store.lastAttempt(companyId, ledger, settings.testMode);
    // This job's own earlier failed try (e.g. WhatsApp dropped while sending) may be tried again.
    const ownFailedTry = last?.status === 'FAILED' && last.at >= job.createdAt;
    if (last && !ownFailedTry && this.#now() - last.at < settings.sendIntervalHours * 3_600_000) {
      return 'Skipped: already sent within the sending interval.';
    }
    const socket = this.#socket(settings);
    if (!socket) throw new WaitError('Waiting for WhatsApp: the sending number is not connected.');
    const entry = await this.#exclusive(companyId, () => this.#sendOne(company, e, settings, socket, 'auto'));
    if (entry.status === 'SENT') store.saveSyncState(companyId, { lastSendAt: this.#now() });
    this.#publish();
    // Not sent: the queue decides - a connection problem waits, a real error (e.g. not on
    // WhatsApp, no mobile number) is tried up to "Tries before Failed" times.
    if (entry.status !== 'SENT') throw new Error(`${entry.code ?? ''} not sent: ${entry.error ?? 'unknown error'}`.trim());
    return `${entry.code ?? 'Reminder'} sent to +${entry.sentTo}.`;
  }

  // Bill-wise: adds the voucher behind each overdue bill (type, number, date,
  // items) - read from Tally for this one customer, only when sending.
  async #withVoucherDetails(company, e, settings) {
    if (settings.mode !== 'billwise' || e.overdueBills.length === 0) return e;
    const config = this.#ctx.getTallyConfig();
    if (!config || typeof this.#ctx.source.voucherDetails !== 'function') return e;
    try {
      const details = await this.#ctx.source.voucherDetails(config, company.name, e.ledger, this.#range());
      return { ...e, overdueBills: e.overdueBills.map((b) => (details.has(b.ref) ? { ...b, voucher: details.get(b.ref) } : b)) };
    } catch {
      return e; // the reminder still goes, with the bill lines only
    }
  }

  async #sendOne(company, evaluation, settings, socket, trigger) {
    const started = Date.now();
    const steps = []; // "Tally details 0.8 s", "Number check 0.3 s", "PDF 3.1 s", "WhatsApp 1.2 s"
    const test = settings.testMode ? ' (test)' : '';
    const manual = trigger === 'manual' ? ' · Send now' : '';
    // Shown at once (live), then updated after each step and finished as sent / failed.
    const event = orActivity.add({
      companyId: company.id,
      source: 'reminder',
      title: `Sending reminder${test}${manual}`,
      detail: `${evaluation.ledger}\nStarted…`,
      status: 'running',
    });
    const step = async (name, fn) => {
      const t = Date.now();
      orActivity.finish(event, { detail: [evaluation.ledger, steps.join(' · '), `${name}…`].filter(Boolean).join('\n'), ms: t - started });
      try {
        return await fn();
      } finally {
        steps.push(`${name} ${secs(Date.now() - t)}`);
      }
    };
    const e = settings.mode === 'billwise' && evaluation.overdueBills.length
      ? await step('Tally details', () => this.#withVoucherDetails(company, evaluation, settings))
      : evaluation;
    const entry = await this.#sendSteps(company, e, settings, socket, trigger, step);
    const ok = entry.status === 'SENT';
    const pdfBills = (entry.bills ?? []).filter((b) => b.pdf === 'sent').length;
    const pdfFailed = (entry.bills ?? []).filter((b) => b.pdf === 'failed').length;
    const pdfNames = (entry.bills ?? []).filter((b) => b.pdf === 'sent').map((b) => b.ref).slice(0, 10).join(', ');
    orActivity.finish(event, {
      title: `${ok ? 'Reminder sent' : 'Reminder failed'}${test}${manual}`,
      detail: [
        [entry.code, entry.ledger].filter(Boolean).join(' · ') + (entry.sentTo ? ` → +${entry.sentTo}` : ''),
        ok ? null : entry.error,
        pdfBills || pdfFailed ? `PDF: ${pdfBills} bill(s)${pdfNames ? ` (${pdfNames})` : ''}${pdfFailed ? `, ${pdfFailed} not printed` : ''}` : null,
        steps.length ? steps.join(' · ') : null,
      ].filter(Boolean).join('\n'),
      status: ok ? 'ok' : 'error',
      ms: Date.now() - started,
      response: entry.message ?? '',
    });
    return entry;
  }

  async #sendSteps(company, e, settings, socket, trigger, step) {
    const target = settings.testMode ? phoneOf(settings.testNumber) : e.phone;
    let message = renderMessage(settings.messageTemplate, { party: e.ledger, company: company.name, mode: settings.mode, evaluation: e });
    if (settings.testMode) message = `[TEST - would go to ${e.ledger}${e.phone ? ` (+${e.phone})` : ''}]\n\n${message}`;
    // The WhatsApp number it goes from (kept in the log, also when sending fails).
    const senderPhone = getAccount(settings.senderSessionId ?? '')?.phoneNumber;
    const entry = {
      companyId: company.id,
      senderSessionId: settings.senderSessionId ?? null,
      senderNumber: senderPhone ? String(senderPhone).replace(/^\+/, '') : null,
      ledger: e.ledger,
      phone: e.phone,
      sentTo: target,
      test: settings.testMode,
      mode: settings.mode,
      amount: e.overdueAmount,
      total: e.total,
      overdueDays: e.maxOverdueDays,
      bills: settings.mode === 'billwise' || settings.mode === 'ledger' ? e.overdueBills : [],
      message,
      trigger,
    };
    try {
      if (!target) throw new Error('No mobile number in the ledger.');
      const [found] = (await step('Number check', () => socket.onWhatsApp(target))) ?? [];
      if (!found?.exists) throw new Error(`+${target} is not on WhatsApp.`);
      // Bill-wise with "Attach bill PDFs": ONE message - the PDF of the due bills with
      // the reminder text under it (like Voucher Approval). No PDF possible -> text only.
      let pdf = null;
      // Ledger-wise works the same: only the overdue pending entries (FIFO, after the
      // rules), each as its Tally print - a fully paid entry is never sent.
      if ((settings.mode === 'billwise' || settings.mode === 'ledger') && settings.attachPdf && entry.bills.length) {
        const bills = settings.mode === 'ledger' ? entry.bills.map(ledgerVoucher) : entry.bills;
        pdf = await step('PDF', () => this.#billsPdf(company, bills));
        entry.bills = pdf.bills;
      }
      const docName = 'Pending bills';
      let result;
      try {
        await step('WhatsApp', async () => {
          if (pdf?.file) {
            const safe = String(e.ledger).replace(/[\\/:*?"<>|]/g, '-').trim();
            const doc = { document: fs.readFileSync(pdf.file), mimetype: 'application/pdf', fileName: `${docName} - ${safe}.pdf` };
            if (message.length <= LIMITS.captionMax) {
              result = await socket.sendMessage(found.jid, { ...doc, caption: message });
            } else {
              // Too long for a WhatsApp caption: the text, then the PDF right after it.
              result = await socket.sendMessage(found.jid, { text: message });
              await socket.sendMessage(found.jid, { ...doc, caption: `${docName} - ${e.ledger}` });
            }
          } else {
            result = await socket.sendMessage(found.jid, { text: message });
          }
        });
      } finally {
        if (pdf?.file) {
          try {
            fs.rmSync(pdf.file, { force: true }); // the PDF is not kept
          } catch {
            // best effort
          }
        }
      }
      return store.addReminder({ ...entry, status: 'SENT', waMessageId: result?.key?.id ?? null }, this.#now());
    } catch (error) {
      return store.addReminder({ ...entry, status: 'FAILED', error: errorText(error) }, this.#now());
    }
  }

  // Bill-wise: ONE PDF with the invoice print of each overdue bill (one per page),
  // read from Tally. Returns { file (null = no PDF), bills } - each bill marked with
  // pdf: 'sent' (in the PDF) | 'failed' | 'none' (no invoice in Tally), pdfError.
  async #billsPdf(company, bills) {
    const config = this.#ctx.getTallyConfig();
    const marked = bills.map((b) => ({ ...b }));
    const wanted = [];
    for (const b of marked) {
      if (!b.voucher?.masterId) {
        Object.assign(b, { pdf: 'none', pdfError: 'No invoice found in Tally for this bill (e.g. an opening balance).' });
      } else if (wanted.length >= LIMITS.pdfsPerReminder) {
        Object.assign(b, { pdf: 'failed', pdfError: `Only the first ${LIMITS.pdfsPerReminder} bills are put in the PDF.` });
      } else if (!this.#ctx.tallyPdf || !this.#ctx.pdfDir || !config) {
        Object.assign(b, { pdf: 'failed', pdfError: 'PDFs cannot be made here.' });
      } else {
        wanted.push(b);
      }
    }
    if (wanted.length === 0) return { file: null, bills: marked };
    // Tally did not answer an invoice print a short while ago (e.g. an error box such as
    // "Error in TDL" is open on Tally's screen): no more prints till the pause ends.
    const pausedUntil = this.#pdfPausedUntil.get(company.id) ?? 0;
    if (pausedUntil > this.#now()) {
      const till = new Date(pausedUntil).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
      for (const b of wanted) Object.assign(b, { pdf: 'failed', pdfError: `PDF paused till ${till}: Tally did not answer the last invoice print. Check Tally's screen for an error box and press OK.` });
      return { file: null, bills: marked };
    }
    const file = path.join(this.#ctx.pdfDir, `${company.id}-${Date.now()}.pdf`);
    try {
      fs.mkdirSync(this.#ctx.pdfDir, { recursive: true });
      const { file: made, results } = await this.#ctx.tallyPdf.exportMany(config, company.name, wanted.map((b) => b.voucher), file);
      wanted.forEach((b, n) => Object.assign(b, results[n]?.ok ? { pdf: 'sent' } : { pdf: 'failed', pdfError: results[n]?.error ?? 'Not printed.' }));
      this.#pausePdfIfHung(company, results.map((r) => r?.error));
      return { file: made, bills: marked };
    } catch (error) {
      for (const b of wanted) Object.assign(b, { pdf: 'failed', pdfError: errorText(error) });
      this.#pausePdfIfHung(company, [errorText(error)]);
      return { file: null, bills: marked };
    }
  }

  // An invoice print Tally did not answer (it waits on an error box such as "Error in TDL",
  // or is busy): PDFs for this company stop for 30 minutes so Tally is not asked again and
  // again; reminders still go, as text.
  #pausePdfIfHung(company, errors) {
    if (!errors.some((e) => /did not answer|still busy/i.test(String(e ?? '')))) return;
    const until = this.#now() + PDF_PAUSE_MS;
    this.#pdfPausedUntil.set(company.id, until);
    const till = new Date(until).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
    this.#note(
      company.id,
      'Invoice PDF paused',
      `Tally did not answer an invoice print. Look at Tally's screen: if an error box is open (e.g. "Error in TDL"), press OK. Reminders go as text (no PDF) till ${till}.`,
      'error',
    );
  }

  // ---------------------------------------------------------------- settings

  getSettings(companyId) {
    requireCompany(companyId);
    const { groupFilter, ...settings } = settingsOf(companyId);
    const fy = this.#range();
    const dateClock = this.#clock.status();
    return {
      ...settings,
      groups: this.#groupsOf(companyId),
      syncState: store.getSyncState(companyId),
      // The period read from Tally (always the current financial year) and where today's date came from.
      period: { dateFrom: fy.from, dateTo: fy.to, source: dateClock.source, offsetMs: dateClock.offsetMs },
    };
  }

  // The company's debtor groups (tree order) with how many customers owe in each (last sync).
  #groupsOf(companyId) {
    const parties = store.listParties(companyId);
    const count = new Map();
    for (const p of parties) count.set(p.group ?? '', (count.get(p.group ?? '') ?? 0) + 1);
    return groupTree(store.getDebtorGroups(companyId), parties.map((p) => p.group)).map((g) => ({ ...g, customers: count.get(g.name) ?? 0 }));
  }

  saveSettings(companyId, input = {}) {
    requireCompany(companyId);
    const patch = {};
    const int = (key, min, max, label) => {
      const n = Number(input[key]);
      if (!Number.isInteger(n) || n < min || n > max) throw new OrError(`${label} must be a whole number from ${min} to ${max}.`);
      patch[key] = n;
    };
    if ('enabled' in input) patch.enabled = input.enabled === true;
    if ('syncIntervalMin' in input) int('syncIntervalMin', LIMITS.syncMin, LIMITS.syncMax, 'Sync interval (minutes)');
    if ('sendIntervalHours' in input) {
      const n = Number(input.sendIntervalHours);
      // A tiny margin so "1 minute" (1/60 h, rounded on the way) is accepted.
      if (!Number.isFinite(n) || n < LIMITS.sendMinHours - 1e-9 || n > LIMITS.sendMaxHours) {
        throw new OrError(`Sending interval must be from 1 minute to ${LIMITS.sendMaxHours} hours.`);
      }
      patch.sendIntervalHours = n;
    }
    if ('minAmount' in input) {
      const n = Number(input.minAmount || 0); // empty = no minimum
      if (!Number.isFinite(n) || n < 0) throw new OrError('Minimum overdue amount must be 0 or more.');
      patch.minAmount = Math.round(n * 100) / 100;
    }
    if ('maxAmount' in input) {
      const n = Number(input.maxAmount || 0); // empty = no upper limit
      if (!Number.isFinite(n) || n < 0) throw new OrError('Maximum overdue amount must be 0 or more (0 = no limit).');
      patch.maxAmount = Math.round(n * 100) / 100;
    }
    if ('minOverdueDays' in input) int('minOverdueDays', 0, LIMITS.daysMax, 'Days overdue');
    if ('mode' in input) {
      const mode = input.mode === 'total' ? 'ledger' : input.mode; // 'total' = the old name
      if (!['billwise', 'ledger'].includes(mode)) throw new OrError('Choose bill-wise or ledger-wise only.');
      patch.mode = mode;
    }
    // senderSessionId is not taken from the screen: always the company's own number.
    if ('messageTemplate' in input) {
      const text = typeof input.messageTemplate === 'string' ? input.messageTemplate.trim() : '';
      if (text.length > LIMITS.templateMax) throw new OrError(`Message: at most ${LIMITS.templateMax} characters.`);
      patch.messageTemplate = text || null;
    }
    if ('testMode' in input) patch.testMode = input.testMode === true;
    if ('attachPdf' in input) patch.attachPdf = input.attachPdf !== false;
    if ('testNumber' in input) {
      const raw = typeof input.testNumber === 'string' ? input.testNumber.trim() : '';
      const phone = raw ? phoneOf(raw) : null;
      if (raw && !phone) throw new OrError('Test number is not a valid mobile number.');
      patch.testNumber = phone;
    }
    if ('ledgerGroups' in input) {
      const list = input.ledgerGroups;
      if (list === null || list === undefined || (Array.isArray(list) && list.length === 0)) patch.ledgerGroups = null; // all groups
      else if (!Array.isArray(list) || list.length > 500 || list.some((g) => typeof g !== 'string' || !g.trim() || g.length > 200)) {
        throw new OrError('Groups: choose the groups again.');
      } else patch.ledgerGroups = [...new Set(list.map((g) => g.trim()))];
    }
    if ('sendFromHour' in input) int('sendFromHour', 0, 23, 'Sending starts at (hour)');
    if ('sendToHour' in input) int('sendToHour', 1, 24, 'Sending ends at (hour)');
    const next = { ...settingsOf(companyId), ...patch };
    if (next.maxAmount > 0 && next.maxAmount < next.minAmount) throw new OrError('Overdue amount: the maximum must be the minimum or more (0 = no maximum).');
    if (next.sendFromHour >= next.sendToHour) throw new OrError('Sending hours: the start must be before the end.');
    // (A number logged out when the company was removed no longer counts.)
    if (next.enabled && !next.senderSessionId) throw new OrError('No WhatsApp number is linked to this company: connect one before turning this on.');
    if (next.enabled && next.testMode && !next.testNumber) throw new OrError('Test mode is on: enter the test number that receives the reminders.');
    store.saveSettings(companyId, patch);
    this.#reschedule(companyId, { soon: true });
    this.#publish();
    return this.getSettings(companyId);
  }

  // ---------------------------------------------------------------- screens

  // The customers from the last sync, checked against the current settings.
  preview(companyId) {
    requireCompany(companyId);
    const settings = settingsOf(companyId);
    const today = this.#today();
    const skip = store.skippedLedgers(companyId);
    const intervalMs = settings.sendIntervalHours * 3_600_000;
    const rows = store.listParties(companyId).map((customer) => {
      const e = evaluate(customer, settings, today);
      const lastAttempt = store.lastAttemptAt(companyId, e.ledger, settings.testMode);
      const skipped = skip.has(e.ledger);
      let nextAt = null;
      if (e.qualifies && !skipped) nextAt = lastAttempt ? Math.max(lastAttempt + intervalMs, this.#now()) : this.#now();
      return {
        ledger: e.ledger,
        group: e.group,
        mobile: e.mobileRaw,
        phone: e.phone,
        total: e.total,
        overdueAmount: e.overdueAmount,
        maxOverdueDays: e.maxOverdueDays,
        bills: e.bills,
        qualifies: e.qualifies,
        reason: e.reason,
        skipped,
        lastSentAt: store.lastSentAt(companyId, e.ledger),
        nextAt,
      };
    });
    const sum = (key, list = rows) => list.reduce((s, r) => s + r[key], 0);
    const due = rows.filter((r) => r.qualifies && !r.skipped);
    return {
      syncState: store.getSyncState(companyId),
      rows,
      summary: {
        customers: rows.length,
        total: sum('total'),
        qualifying: due.length,
        qualifyingAmount: sum('overdueAmount', due),
        noMobile: rows.filter((r) => !r.phone).length,
      },
    };
  }

  // ---------------------------------------------------------------- groups only

  // The groups under Sundry Debtors from Tally - ONLY the group names (no customers, no
  // bills, no reminder), so they can be chosen before the first sync, also when the company
  // is OFF and on a new system. Tally must be running with the company open.
  async #readGroups(companyId) {
    const company = requireCompany(companyId);
    const config = this.#ctx.getTallyConfig();
    if (!config) throw new OrError('Tally is not configured.');
    const open = await this.#ctx.client.listOpenCompanies(config);
    // Never ask Tally about a company that is not open: Tally can block on it.
    if (!open.some((o) => sameCompany(company, o))) throw new OrError(`${company.name} is not open in Tally.`);
    if (typeof this.#ctx.source.debtorGroups !== 'function') throw new OrError('This Tally cannot list the groups.');
    const groups = await this.#ctx.source.debtorGroups(config, company.name);
    store.saveDebtorGroups(company.id, groupTree(groups).map(({ name, parent }) => ({ name, parent })));
    return groups.length;
  }

  // "Load the groups" (the settings screen): through the Action Queue like the sync (never at
  // the same time as another Tally job of this company). -> { groups, error }: the groups
  // (from Tally, else the ones known from earlier) and why Tally could not give them.
  async loadGroups(companyId) {
    requireCompany(companyId);
    let error = null;
    try {
      if (!this.#queue.inline && this.#queue.started) {
        const company = getCompany(companyId);
        const outcome = await this.#queue.run(
          { kind: 'or.groups', companyId, feature: 'outstanding', title: `Read customer groups from Tally - ${company?.name ?? companyId}`, payload: { companyId }, dedupeKey: `or.groups:${companyId}` },
          { timeoutMs: 20_000 },
        );
        if (outcome.status !== 'done') {
          error = outcome.status === 'pending' ? 'Tally is busy with another job (see Action Queue): the groups are loaded when it is done.' : outcome.error || `Reading the groups is ${outcome.status}.`;
        }
      } else {
        await this.#readGroups(companyId);
      }
    } catch (e) {
      error = errorText(e);
    }
    this.#publish();
    return { groups: this.#groupsOf(companyId), error };
  }

  // "Sync now": reads Tally (no sending), also when the feature is off.
  async syncNow(companyId) {
    requireCompany(companyId);
    // Through the Action Queue like the timed sync (its Tally limits apply; never two syncs of
    // one company at once). A timed sync already waiting / running is used instead.
    if (!this.#queue.inline && this.#queue.started) {
      const outcome = await this.#queue.run(this.#cycleJob(companyId, { send: false }), { timeoutMs: 20 * 60_000 });
      if (outcome.status !== 'done') {
        throw new OrError(outcome.status === 'pending' ? 'The sync is still waiting in the Action Queue (see Action Queue). The list updates when it is done.' : outcome.error || `The sync is ${outcome.status} in the Action Queue.`);
      }
      return this.preview(companyId);
    }
    const result = await this.runCycle(companyId, { send: false });
    if (!result.ok) throw new OrError(result.error);
    return this.preview(companyId);
  }

  // "Send now" for one customer: fresh sync first, then send regardless of
  // the interval and the sending hours (the user asked for it).
  sendNow(companyId, ledger) {
    const company = requireCompany(companyId);
    if (typeof ledger !== 'string' || !ledger) throw new OrError('Choose a customer.');
    return this.#exclusive(companyId, async () => {
      const settings = settingsOf(companyId);
      const socket = this.#socket(settings);
      if (!settings.senderSessionId) throw new OrError('No WhatsApp number is linked to this company: connect one first.');
      if (!socket) throw new OrError('The sending WhatsApp number is not connected.');
      if (settings.testMode && !phoneOf(settings.testNumber)) throw new OrError('Test mode is on: enter and save the test number first.');
      let synced;
      try {
        synced = await this.#sync(company, { why: `Sync before Send now (${ledger})` });
      } catch (error) {
        store.saveSyncState(companyId, { lastError: errorText(error) });
        this.#publish();
        throw new OrError(`Not sent - Tally could not be read: ${errorText(error)}`);
      }
      const customer = synced.customers.find((c) => c.ledger === ledger);
      if (!customer) throw new OrError(`${ledger} has nothing outstanding in Tally now. Not sent.`);
      const today = this.#today();
      // Manual: the amount limit does not apply; list the overdue bills, or all
      // pending bills when none is overdue yet.
      let e = evaluate(customer, { ...settings, minAmount: 0, maxAmount: 0, groupFilter: null }, today);
      if (e.overdueBills.length === 0) {
        const all = customer.bills.filter((b) => b.amount > 0).map((b) => ({ ...b, overdueDays: b.dueDate === null ? null : Math.round((today - b.dueDate) / 86_400_000) }));
        e = { ...e, overdueBills: all, overdueAmount: Math.min(customer.total, all.reduce((s, b) => s + b.amount, 0)) };
      }
      if (!settings.testMode && !e.phone) throw new OrError(`${ledger} has no valid mobile number in its Tally ledger.`);
      const entry = await this.#sendOne(company, e, settings, socket, 'manual');
      if (entry.status === 'SENT') store.saveSyncState(companyId, { lastSendAt: this.#now() });
      this.#publish();
      return entry;
    });
  }

  setSkip(companyId, ledger, skip) {
    requireCompany(companyId);
    if (typeof ledger !== 'string' || !ledger) throw new OrError('Choose a customer.');
    store.setSkip(companyId, ledger, skip === true);
    this.#publish();
    return this.preview(companyId);
  }

  listReminders(companyId, filters = {}) {
    requireCompany(companyId);
    return store.listReminders(companyId, filters);
  }

  getReminder(companyId, id) {
    requireCompany(companyId);
    const r = store.getReminder(id);
    if (!r || r.companyId !== companyId) throw new OrError('Reminder not found.');
    return r;
  }

  // ---------------------------------------------------------------- activity log

  // One list, newest first: syncs, reminders (sent / failed / skipped / waiting) and the
  // requests sent to Tally for this company.
  activityLog(companyId) {
    const company = requireCompany(companyId);
    const rows = [
      ...orActivity.list(companyId).map((e) => ({ key: `e${e.id}`, ref: { kind: 'event', id: e.id }, at: e.at, source: e.source, title: e.title, detail: e.detail, status: e.status, ms: e.ms, hasBody: e.hasBody })),
      // Reminders from the reminder log (database): still there after the app restarted.
      // A reminder that also has its live row (with the step times) is shown once.
      ...this.#savedReminderRows(companyId, orActivity.list(companyId)),
      ...orTallyLog.list({ company: company.name }).map((e) => ({
        key: `t${e.id}`,
        ref: { kind: 'tally', id: e.id },
        at: e.at,
        source: 'tally',
        title: e.name,
        detail: [e.kind, e.requestId].filter(Boolean).join(' · '),
        result: e.error || e.summary,
        status: e.status,
        ms: e.ms,
        bytes: e.bytes,
        hasBody: true,
      })),
    ];
    return rows.sort((a, b) => b.at - a.at).slice(0, 600);
  }

  #savedReminderRows(companyId, events) {
    const live = new Set();
    for (const e of events) for (const code of String(e.detail ?? '').match(/REM-\d+/g) ?? []) live.add(code);
    return store
      .listReminders(companyId, { limit: 300 })
      .filter((r) => !live.has(r.code))
      .map((r) => {
        const ok = r.status === 'SENT';
        const pdf = (r.bills ?? []).filter((b) => b.pdf === 'sent');
        const notPrinted = (r.bills ?? []).filter((b) => b.pdf === 'failed').length;
        return {
          key: `r${r.id}`,
          ref: { kind: 'reminder', id: r.id },
          at: r.createdAt,
          source: 'reminder',
          title: `${ok ? 'Reminder sent' : 'Reminder failed'}${r.test ? ' (test)' : ''}${r.trigger === 'manual' ? ' · Send now' : ''}`,
          detail: [
            `${r.code} · ${r.ledger}${r.sentTo ? ` → +${r.sentTo}` : ''}${r.senderNumber ? ` (from +${r.senderNumber})` : ''}`,
            ok ? null : r.error,
            pdf.length || notPrinted ? `PDF: ${pdf.length} bill(s)${pdf.length ? ` (${pdf.slice(0, 10).map((b) => b.ref).join(', ')})` : ''}${notPrinted ? `, ${notPrinted} not printed` : ''}` : 'Text only (no PDF)',
          ].filter(Boolean).join('\n'),
          status: ok ? 'ok' : 'error',
          ms: null,
          hasBody: Boolean(r.message),
        };
      });
  }

  // A row's full texts: the reminder message, or the Tally request / answer XML.
  activityEntry(ref) {
    if (ref?.kind === 'reminder') {
      const r = store.getReminder(ref.id);
      return r ? { request: '', response: r.message ?? '' } : null;
    }
    if (ref?.kind === 'tally') {
      const e = orTallyLog.get(ref.id);
      return e ? { request: e.request, response: e.response, url: e.url, company: e.company, filter: e.filter, error: e.error } : null;
    }
    const e = orActivity.get(ref?.id);
    return e ? { request: e.request, response: e.response } : null;
  }

  // Clears the kept events and Tally requests (the reminder log in the database stays).
  clearActivity(companyId) {
    requireCompany(companyId);
    orActivity.clear(companyId);
    orTallyLog.clear();
  }

  // Removed companies: turned off only. Settings, parties, skip list and log are kept and
  // come back if the same company is added again.
  pruneCompanies() {
    const ids = new Set(listCompanies().map((c) => c.id));
    for (const companyId of store.configuredCompanyIds()) {
      if (!ids.has(companyId)) {
        store.disableCompany(companyId);
        clearTimeout(this.#timers.get(companyId));
        this.#timers.delete(companyId);
      }
    }
    // Newly added companies get a timer when they are enabled (saveSettings).
  }
}

export const outstandingReminderService = new OutstandingReminderService();
