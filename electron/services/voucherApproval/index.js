// Feature 1 - Voucher Approval via WhatsApp: start-up wiring and what the screens call.
// Settings and rules are per company. The engine: scheduler.js (scan loop),
// flow.js (approvals, sending, replies, posting), tallyVouchers.js (Tally XML).
import fs from 'node:fs';
import path from 'node:path';
import { getAccount, getCompany, listAccounts, listCompanies } from '../database.js';
import { appState } from '../appState.js';
import * as store from './store.js';
import { validateRule, withRanges, RuleError, templateProblem } from './rules.js';
import { createVoucherSource } from './tallyVouchers.js';
import { createTallyPdf } from './tallyPdf.js';
import { ApprovalFlow, isOwnMessage } from './flow.js';
import { parseReply } from './replyParser.js';
import { InlineQueue, PermanentError, WaitError } from '../queue/index.js';
import { Scheduler, ruleTypes } from './scheduler.js';
import { companyNumberId } from './companyNumber.js';
import { computerClock } from '../netClock.js';
import { STATUS as S, PENDING_STATUSES, levelOf } from './stateMachine.js';

export class VaError extends Error {}

export const LIMITS = Object.freeze({
  intervalMin: 1,
  intervalMax: 1440,
  reminderMax: 168,
  templateMax: 1000,
});

// "2026-04-01" / "20260401" / "" -> "20260401" / null; anything else -> undefined (invalid).
function ymd(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const m = text.match(/^(\d{4})-?(\d{2})-?(\d{2})$/);
  if (!m) return undefined;
  const [, y, mo, d] = m.map(Number);
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d || y < 1900 || y > 2099) return undefined;
  return `${m[1]}${m[2]}${m[3]}`;
}

// The date range set on the screen (company by its name in Tally), for the requests:
// the voucher type's own range when it has one, else the company's.
// The current Indian financial year (1 April - 31 March) on the day asked: the date range of
// every request. It moves on by itself on 1 April (2026-27, then 2027-28, ...).
export function currentFinancialYear(now = new Date()) {
  const start = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
  return { from: `${start}0401`, to: `${start + 1}0331` };
}

// Where today's date comes from: the internet (NetClock, set in init) so a computer with a
// wrong date does not pick the wrong year; this computer's date when there is no internet.
let clock = computerClock;

// The date range of the requests, the same for every voucher type and company: always the
// current financial year (it cannot be changed on the screen), by the internet's date.
function rangeForCompany() {
  return currentFinancialYear(clock.now());
}

// Before a scan: today's date from the internet when the last check is old (never throws).
const refreshClock = () => clock.refresh().catch(() => null);

// From / To of the screen checked: { from, to } as YYYYMMDD or null.
function checkRange(dateFrom, dateTo) {
  const from = ymd(dateFrom);
  const to = ymd(dateTo);
  if (from === undefined) throw new VaError('Date range: "From" is not a valid date.');
  if (to === undefined) throw new VaError('Date range: "To" is not a valid date.');
  if (from && to && from > to) throw new VaError('Date range: "From" must be on or before "To".');
  return { from, to };
}

function requireCompany(companyId) {
  const company = typeof companyId === 'string' ? getCompany(companyId) : null;
  if (!company) throw new VaError('Choose a connected company.');
  return company;
}

export class VoucherApprovalService {
  #tally = null; // { client, getConfig }
  #whatsapp = null; // whatsappService
  #flow = null;
  #scheduler = null;
  #source = null;
  #tallyPdf = null;
  #rechecks = new Map(); // companyId -> running re-check (never two at once)
  #queue = null; // the action queue (InlineQueue when none is given: runs at once)
  #version = 0;

  // router: the shared messageRouter; renderPdf(html, file); dataDir: userData.
  // queue: the shared ActionQueue (messages, Tally posting, scans and received replies go
  // through it); without one every action runs at once (tests).
  // clock: where today's date comes from (NetClock in the app; this computer's date by default).
  init({ tallyClient, getTallyConfig, whatsapp, router, renderPdf, dataDir, queue, start = true, clock: dateClock = computerClock }) {
    clock = dateClock;
    refreshClock().then(() => this.#publish());
    this.#tally = { client: tallyClient, getConfig: getTallyConfig };
    this.#queue = queue ?? new InlineQueue();
    this.#whatsapp = whatsapp;
    const source = createVoucherSource(tallyClient, { rangeFor: rangeForCompany });
    this.#source = source;
    const tallyPdf = createTallyPdf(tallyClient, renderPdf, { rangeFor: rangeForCompany });
    this.#tallyPdf = tallyPdf;
    const onChange = () => this.#publish();
    this.#flow = new ApprovalFlow({
      source,
      getTallyConfig,
      whatsapp,
      tallyPdf,
      pdfDir: path.join(dataDir, 'voucher-approval'),
      queue: this.#queue,
      onChange,
    });
    this.#scheduler = new Scheduler({
      flow: this.#flow,
      source,
      getTallyConfig,
      listOpenCompanies: (config) => tallyClient.listOpenCompanies(config),
      onChange,
      queueScan: this.#queue.inline ? null : (companyId) => this.#queueScan(companyId),
    });
    this.#registerJobs(this.#queue);
    router?.register('voucher-approval', (msg) => (this.#queue.inline ? this.#flow.handleReply(msg) : this.#acceptReply(msg)));
    if (start) this.#scheduler.start();
    this.#publish();
  }

  stop() {
    this.#scheduler?.stop();
  }

  // ---- action queue jobs

  #scanJob(companyId) {
    const company = getCompany(companyId);
    return {
      kind: 'va.scan',
      companyId,
      feature: 'voucher-approval',
      title: `Scan Tally for new vouchers - ${company?.name ?? companyId}`,
      payload: { companyId },
      dedupeKey: `va.scan:${companyId}`,
    };
  }

  #queueScan(companyId) {
    return this.#queue.submit(this.#scanJob(companyId));
  }

  // A received message that may be an approval reply: saved in the queue first (so it is
  // never lost), then handled in order. The app's own texts and ordinary chat are skipped.
  #acceptReply(msg) {
    if (isOwnMessage(msg.text) || !parseReply(msg.text)) return false;
    const { reply, ...fields } = msg;
    this.#queue.enqueue({
      kind: 'va.incoming',
      companyId: msg.companyId ?? null,
      feature: 'voucher-approval',
      title: `Reply from ${msg.senderNumber ? `+${msg.senderNumber}` : msg.chatId}${msg.offline ? ' (received while offline)' : ''}: ${String(msg.text).slice(0, 60)}`,
      payload: fields,
      dedupeKey: msg.messageId ? `va.in:${msg.accountId}:${msg.messageId}` : null,
    });
    return true;
  }

  #registerJobs(queue) {
    const flow = this.#flow;
    const feature = 'voucher-approval';
    const sendText = async ({ accountId, chatId, text, quoted }) => {
      if (!accountId) throw new PermanentError('No WhatsApp number to send from.');
      let socket = null;
      try {
        socket = this.#whatsapp.getSocket(accountId);
      } catch {
        throw new PermanentError('The WhatsApp number no longer exists in the app.');
      }
      if (!socket) throw new WaitError('Waiting for WhatsApp: the number is not connected.');
      await socket.sendMessage(chatId, { text }, quoted ? { quoted } : undefined);
      return 'Sent.';
    };

    // The approval message (PDF + caption) to the Checker / Approver, or a reminder.
    queue.register('va.send', {
      priority: 1, // instant: the approver / sender is in the chat
      lane: 'whatsapp',
      timeoutMs: 4 * 60_000,
      resources: ({ approvalId }) => ({ whatsapp: flow.senderOf(store.getApproval(approvalId)) }),
      run: async ({ approvalId, reminder = false, force = false, level }, job) => {
        const approval = store.getApproval(approvalId);
        if (!approval) return job.inline ? false : 'Skipped: the approval no longer exists.';
        if (!job.inline) {
          if (!PENDING_STATUSES.includes(approval.status) || levelOf(approval.status) !== level) {
            return `Skipped: ${approval.code} is ${approval.status} now.`;
          }
          const last = store.lastSentAt(approvalId, level);
          if (last && last >= job.createdAt) return 'Skipped: already sent meanwhile.';
          if (last && !reminder && !force) return 'Skipped: already sent.';
          // A number removed from the app never comes back: say so instead of waiting forever.
          const senderId = flow.senderOf(approval);
          if (!senderId) throw new PermanentError(`No "Send approvals from" number in the rule of ${approval.code}.`);
          if (!getAccount(senderId)) {
            const msg = `The rule's "Send approvals from" number was removed from the app. Choose a connected number in the rule.`;
            store.setError(approvalId, `Not sent: ${msg}`);
            throw new PermanentError(msg);
          }
        }
        const ok = await flow.trySend(approvalId, { reminder });
        if (job.inline) return ok;
        if (!ok) throw new Error(store.getApproval(approvalId)?.error ?? 'Not sent.');
        return `${approval.code} ${reminder ? 'reminder ' : ''}sent.`;
      },
    });

    // Approved by all: make the Optional voucher Regular in Tally.
    queue.register('va.post', {
      lane: 'tally',
      resources: ({ approvalId }) => ({ tally: store.getApproval(approvalId)?.companyId ?? true }),
      run: async ({ approvalId }, job) => {
        const approval = store.getApproval(approvalId);
        if (job.inline) return flow.post(approval);
        if (!approval) return 'Skipped: the approval no longer exists.';
        if (![S.APPROVED, S.POST_FAILED].includes(approval.status)) return `Skipped: ${approval.code} is ${approval.status} now.`;
        const result = await flow.post(approval);
        if (result.result === 'failed' && store.getApproval(approvalId)?.autoRetry) throw new Error(result.message);
        if (result.result === 'failed') throw new PermanentError(result.message);
        return result.message;
      },
    });

    // Rejected: the rejection line in the voucher's narration (it stays Optional).
    queue.register('va.note', {
      lane: 'tally',
      resources: ({ approvalId }) => ({ tally: store.getApproval(approvalId)?.companyId ?? true }),
      run: async ({ approvalId }) => {
        const approval = store.getApproval(approvalId);
        if (!approval) return 'Skipped: the approval no longer exists.';
        if (approval.status !== S.REJECTED) return `Skipped: ${approval.code} is ${approval.status} now.`;
        return flow.writeRejectNote(approval);
      },
    });

    // The scan: new / changed vouchers from Tally, then sends and reminders (queued).
    queue.register('va.scan', {
      lane: 'tally',
      timeoutMs: 20 * 60_000,
      run: async ({ companyId }) => {
        await refreshClock();
        const r = await this.#scheduler.runCycle(companyId);
        if (r?.skipped) return 'Skipped: Voucher Approval is off for this company.';
        const perType = (r?.types ?? []).map((t) => `${t.voucherType}: ${t.found} (AlterID ${t.from} -> ${t.to})${t.error ? ' ERROR' : ''}`);
        const text = `Found ${r?.found ?? 0}, new ${r?.created ?? 0}, cancelled ${r?.cancelled ?? 0}.${
          perType.length ? ` ${perType.join('; ')}.` : r?.types ? ' No approval rules: no voucher type scanned.' : ''
        }`;
        return r?.ok === false && r.error ? `${text} Tally: ${r.error}` : text;
      },
    });

    // A received reply (YES / NO ...).
    queue.register('va.incoming', {
      lane: 'incoming',
      run: async (fields) => {
        const msg = {
          ...fields,
          reply: (text) =>
            queue.submit({
              kind: 'va.reply',
              companyId: fields.companyId ?? null,
              feature,
              title: `Answer ${fields.senderNumber ? `+${fields.senderNumber}` : fields.chatId}: ${String(text).split('\n')[0].slice(0, 60)}`,
              payload: { accountId: fields.accountId, chatId: fields.chatId, text, quoted: fields.quoted ?? null },
            }),
        };
        const handled = await flow.handleReply(msg);
        return handled ? 'Handled.' : 'Not an approval reply.';
      },
    });

    // Texts: answers to replies, and "APR-... is cancelled" notices.
    queue.register('va.reply', {
      priority: 1, // instant: the approver / sender is in the chat
      lane: 'whatsapp',
      resources: ({ accountId }) => ({ whatsapp: accountId }),
      run: (payload) => sendText(payload),
    });
    queue.register('va.text', {
      priority: 1, // instant: the approver / sender is in the chat
      lane: 'whatsapp',
      resources: ({ accountId }) => ({ whatsapp: accountId }),
      run: (payload) => sendText(payload),
    });
  }

  get flow() {
    return this.#flow;
  }

  // Tells the screens something changed (they reload the log).
  #publish() {
    this.#version += 1;
    try {
      appState.update('voucherApproval', { version: this.#version });
    } catch {
      // before start-up
    }
  }

  // ---- settings

  getSettings(companyId) {
    requireCompany(companyId);
    // Scan progress per voucher type: the types of the current active rules.
    const types = new Set(ruleTypes(store.listRules(companyId)).map(store.typeKey));
    const typeSync = store.listTypeSync(companyId).filter((t) => types.has(store.typeKey(t.voucherType)));
    for (const key of types) {
      if (!typeSync.some((t) => store.typeKey(t.voucherType) === key)) {
        const name = ruleTypes(store.listRules(companyId)).find((n) => store.typeKey(n) === key);
        typeSync.push({ voucherType: name, lastAlterId: 0, lastSyncAt: null, lastFound: 0, lastError: null, dateFrom: null, dateTo: null });
      }
    }
    typeSync.sort((a, b) => a.voucherType.localeCompare(b.voucherType));
    const fy = currentFinancialYear(clock.now());
    const dateClock = clock.status();
    return {
      ...store.getSettings(companyId),
      syncState: store.getSyncState(companyId),
      typeSync,
      defaultRange: { dateFrom: fy.from, dateTo: fy.to, source: dateClock.source, offsetMs: dateClock.offsetMs },
    };
  }

  saveSettings(companyId, input = {}) {
    requireCompany(companyId);
    const patch = {};
    if ('enabled' in input) patch.enabled = input.enabled === true;
    if ('syncIntervalMin' in input) {
      const n = Number(input.syncIntervalMin);
      if (!Number.isInteger(n) || n < LIMITS.intervalMin || n > LIMITS.intervalMax) {
        throw new VaError(`Scan interval must be a whole number of minutes from ${LIMITS.intervalMin} to ${LIMITS.intervalMax}.`);
      }
      patch.syncIntervalMin = n;
    }
    if ('reminderHours' in input) {
      const n = Number(input.reminderHours);
      if (!Number.isFinite(n) || n < 0 || n > LIMITS.reminderMax) {
        throw new VaError(`Reminder must be 0 (off) to ${LIMITS.reminderMax} hours.`);
      }
      patch.reminderHours = n;
    }
    if ('dateFrom' in input || 'dateTo' in input) {
      const current = store.getSettings(companyId);
      const { from, to } = checkRange(
        'dateFrom' in input ? input.dateFrom : current.dateFrom,
        'dateTo' in input ? input.dateTo : current.dateTo,
      );
      patch.dateFrom = from;
      patch.dateTo = to;
    }
    if ('senderSessionId' in input) {
      const id = input.senderSessionId || null;
      if (id && getAccount(id)?.companyId !== companyId) throw new VaError('Choose a WhatsApp number of this company.');
      patch.senderSessionId = id;
    }
    if ('messageTemplate' in input) {
      const text = typeof input.messageTemplate === 'string' ? input.messageTemplate.trim() : '';
      if (text.length > LIMITS.templateMax) throw new VaError(`Message template: at most ${LIMITS.templateMax} characters.`);
      const problem = templateProblem(text);
      if (problem) throw new VaError(`Message template: ${problem}`);
      patch.messageTemplate = text || null;
    }
    const next = { ...store.getSettings(companyId), ...patch };
    if (next.enabled && !companyNumberId(companyId)) {
      // Approvals are sent from the company's WhatsApp number (one per company).
      throw new VaError('Connect a WhatsApp number to this company first: approvals are sent from it.');
    }
    store.saveSettings(companyId, patch);
    this.#scheduler?.reschedule(companyId, { soon: true });
    return this.getSettings(companyId);
  }

  // The approvals' activity of a company, newest first (see store.listCompanyLog).
  activityLog(companyId) {
    requireCompany(companyId);
    return store.listCompanyLog(companyId, { limit: 300 });
  }

  // ---- rules

  listRules(companyId) {
    requireCompany(companyId);
    return withRanges(store.listRules(companyId));
  }

  saveRule(companyId, input = {}) {
    requireCompany(companyId);
    const existing = store.listRules(companyId);
    if (input.id && !existing.some((r) => r.id === input.id)) throw new VaError('Rule not found.');
    let fields;
    try {
      fields = validateRule(input, existing);
    } catch (error) {
      if (error instanceof RuleError) throw new VaError(error.message);
      throw error;
    }
    // "Send approvals from" is automatic: the company's one WhatsApp number.
    fields.senderSessionId = companyNumberId(companyId);
    if (!fields.senderSessionId && fields.active) {
      throw new VaError('Connect a WhatsApp number to this company first: approvals are sent from it.');
    }
    // The sending number cannot be the Checker's or Approver's own number: it would send
    // the approval to itself.
    const senderPhone = String(getAccount(fields.senderSessionId ?? '')?.phoneNumber ?? '').replace(/\D/g, '');
    for (const [type, value, label] of [
      [fields.checkerType, fields.checkerValue, 'Checker'],
      [fields.approverType, fields.approverValue, 'Approver'],
    ]) {
      if (senderPhone && type === 'number' && value === senderPhone) {
        throw new VaError(`The ${label} is this company's own WhatsApp number (approvals are sent from it). Enter another number for the ${label}.`);
      }
    }
    const saved = store.saveRule(companyId, input.id || null, fields);
    // Remember the Checker / Approver numbers with their names (suggested in the form later).
    if (saved.checkerType === 'number') store.saveContact(companyId, saved.checkerName, saved.checkerValue);
    if (saved.approverType === 'number') store.saveContact(companyId, saved.approverName, saved.approverValue);
    // Waiting approvals of this rule take its new Checker / Approver / number (in the background).
    if (input.id) this.#flow?.applyRuleChange(saved).catch(() => {});
    // Vouchers that had no rule may match now: check them again in the background.
    this.recheckNoRule(companyId).catch(() => {});
    return this.listRules(companyId);
  }

  deleteRule(companyId, ruleId) {
    requireCompany(companyId);
    if (store.getRule(ruleId)?.companyId !== companyId) throw new VaError('Rule not found.');
    store.deleteRule(ruleId);
    return this.listRules(companyId);
  }

  // ---- lookups for the screens

  // Saved contacts (name + number) to suggest in the rule form.
  listContacts(companyId) {
    requireCompany(companyId);
    return store.listContacts(companyId);
  }

  async listVoucherTypes(companyId) {
    const company = requireCompany(companyId);
    const config = this.#tally.getConfig();
    if (!config) throw new VaError('Connect to Tally first (License page: Tally URL).');
    return this.#tally.client.listVoucherTypes(config, company.name);
  }

  // Groups of the sending number. With senderSessionId (the rule's "Send approvals
  // from"): only that number's groups - a number can send only to groups it is in.
  // Without it: any connected number of the company.
  async listGroups(companyId, senderSessionId = null) {
    requireCompany(companyId);
    if (senderSessionId) {
      const account = getAccount(senderSessionId);
      if (account?.companyId !== companyId) throw new VaError('Choose a WhatsApp number of this company.');
      let socket = null;
      try {
        socket = this.#whatsapp.getSocket(senderSessionId);
      } catch {
        socket = null;
      }
      const label = account.phoneNumber ? `+${account.phoneNumber}` : account.label;
      if (!socket) throw new VaError(`${label} is not connected, so its WhatsApp groups cannot be read.`);
      const groups = await socket.groupFetchAllParticipating();
      return Object.values(groups ?? {})
        .map((g) => ({ id: g.id, name: g.subject || g.id }))
        .sort((a, b) => a.name.localeCompare(b.name));
    }
    const preferred = companyNumberId(companyId);
    const accounts = listAccounts().filter((a) => a.companyId === companyId);
    accounts.sort((a, b) => (a.id === preferred ? -1 : b.id === preferred ? 1 : 0));
    for (const account of accounts) {
      let socket = null;
      try {
        socket = this.#whatsapp.getSocket(account.id);
      } catch {
        socket = null;
      }
      if (!socket) continue;
      const groups = await socket.groupFetchAllParticipating();
      return Object.values(groups ?? {})
        .map((g) => ({ id: g.id, name: g.subject || g.id }))
        .sort((a, b) => a.name.localeCompare(b.name));
    }
    throw new VaError('No WhatsApp number of this company is connected, so its groups cannot be read.');
  }

  // ---- scan and approval log

  // After Tally's setting is fixed (and any extra voucher deleted): posting
  // starts again; approved vouchers and the blocked failed ones are posted at
  // the next scan.
  resumePosting(companyId) {
    requireCompany(companyId);
    store.saveSettings(companyId, { postingPaused: false, postingPausedReason: null });
    const unblocked = store.unblockFailedPosts(companyId);
    this.#scheduler?.reschedule(companyId, { soon: true });
    this.#publish();
    return { ...this.getSettings(companyId), unblocked };
  }

  // Vouchers logged as "No rule" are matched against the current rules again.
  // Each one is read fresh from Tally: only vouchers still Optional are sent.
  recheckNoRule(companyId) {
    requireCompany(companyId);
    if (this.#rechecks.has(companyId)) return this.#rechecks.get(companyId);
    const run = this.#recheck(companyId).finally(() => this.#rechecks.delete(companyId));
    this.#rechecks.set(companyId, run);
    return run;
  }

  async #recheck(companyId) {
    const company = requireCompany(companyId);
    const latest = new Map();
    for (const a of store.listByStatus(companyId, [S.NO_RULE])) {
      const newest = store.latestForGuid(companyId, a.guid);
      if (newest?.id === a.id) latest.set(a.guid, a);
    }
    const result = { checked: latest.size, sent: 0, stillNoRule: 0, notOptional: 0, error: null };
    if (latest.size === 0) return result;
    const config = this.#tally.getConfig();
    if (!config) throw new VaError('Connect to Tally first (License page: Tally URL).');
    const rules = store.listRules(companyId);
    for (const approval of latest.values()) {
      let voucher;
      try {
        voucher = await this.#source.full(config, company.name, approval.guid, { voucherType: approval.voucherType });
      } catch (error) {
        result.error = error.message;
        break;
      }
      if (!voucher || !voucher.isOptional || voucher.isCancelled) {
        result.notOptional += 1;
        continue;
      }
      const outcome = await this.#flow.processVoucher(company, voucher, rules, { recheck: true });
      if (outcome === 'created') result.sent += 1;
      else result.stillNoRule += 1;
    }
    this.#publish();
    return result;
  }

  // Add-on: move one voucher type's scan position ("Scanned up to AlterID"). The next scan
  // reads that type's vouchers with a HIGHER AlterID. Vouchers that already have an approval
  // are skipped by the scan as always (no second message); an Optional voucher that has none
  // gets one. Not while a scan runs: it would save its own position over this one.
  setScanFrom(companyId, voucherType, alterId) {
    requireCompany(companyId);
    const n = Number(alterId);
    if (!Number.isInteger(n) || n < 1 || n > 999_999_999) throw new VaError('AlterID must be a whole number of 1 or more.');
    const type = ruleTypes(store.listRules(companyId)).find((t) => store.typeKey(t) === store.typeKey(voucherType));
    if (!type) throw new VaError('This voucher type is not in the approval rules.');
    if (this.#scheduler?.isRunning(companyId)) throw new VaError('A scan is running now. Try again when it has finished.');
    store.setTypeAlterId(companyId, type, n);
    this.#publish();
    return this.getSettings(companyId);
  }

  async scanNow(companyId) {
    requireCompany(companyId);
    if (!store.getSettings(companyId).enabled) throw new VaError('Turn Voucher Approval on for this company first.');
    // Through the Action Queue like every scan (its Tally speed limits apply); a scan of this
    // company already waiting / running is used instead of a second one.
    if (!this.#queue.inline && this.#queue.started) {
      const outcome = await this.#queue.run(this.#scanJob(companyId), { timeoutMs: 20 * 60_000 });
      return {
        ok: outcome.status === 'done',
        queued: true,
        status: outcome.status,
        message: outcome.result ?? null,
        error: outcome.status === 'done' ? null : outcome.error || `The scan is ${outcome.status} in the Action Queue.`,
        syncState: store.getSyncState(companyId),
      };
    }
    await refreshClock();
    const result = await this.#scheduler.runCycle(companyId);
    return { ...result, syncState: store.getSyncState(companyId) };
  }

  listApprovals(companyId, filters = {}) {
    requireCompany(companyId);
    return store.listApprovals(companyId, filters).map((a) => ({ ...a, ...this.#whoWhen(a), replacedBy: this.#replacedBy(a) }));
  }

  // The voucher's newest round, when this approval is an older one.
  #replacedBy(approval) {
    const latest = store.latestForGuid(approval.companyId, approval.guid);
    return latest && latest.id !== approval.id ? { code: latest.code, status: latest.status } : null;
  }

  // Checker / Approver answer (who and when) for the log table.
  #whoWhen(approval) {
    const log = store.listLog(approval.id);
    const answer = (level) => {
      const entry = log.filter((l) => l.level === level && (l.action === 'YES' || l.action === 'NO')).at(-1);
      return entry ? { action: entry.action, number: entry.actorNumber, at: entry.createdAt } : null;
    };
    return { checkerAnswer: answer('checker'), approverAnswer: answer('approver') };
  }

  getApproval(companyId, approvalId) {
    requireCompany(companyId);
    const approval = store.getApproval(approvalId);
    if (!approval || approval.companyId !== companyId) throw new VaError('Approval not found.');
    return {
      ...approval,
      ...this.#whoWhen(approval),
      replacedBy: this.#replacedBy(approval),
      hasPdf: Boolean(approval.pdfPath && fs.existsSync(approval.pdfPath)),
      log: store.listLog(approval.id),
      rounds: approval.voucherUid ? store.approvalsForVoucher(approval.voucherUid).map((a) => ({ id: a.id, code: a.code, status: a.status })) : [],
    };
  }

  #own(companyId, approvalId) {
    const approval = store.getApproval(approvalId);
    if (!approval || approval.companyId !== companyId) throw new VaError('Approval not found.');
    return approval;
  }

  async resend(companyId, approvalId) {
    requireCompany(companyId);
    const approval = this.#own(companyId, approvalId);
    if (!PENDING_STATUSES.includes(approval.status)) throw new VaError(`${approval.code} is ${approval.status}; only waiting approvals can be sent again.`);
    try {
      await this.#flow.send(approval, { reminder: true });
    } catch (error) {
      throw new VaError(error.message);
    }
    return this.getApproval(companyId, approvalId);
  }

  async retryPost(companyId, approvalId) {
    requireCompany(companyId);
    const approval = this.#own(companyId, approvalId);
    if (approval.status !== S.APPROVED && approval.status !== S.POST_FAILED) {
      throw new VaError(`${approval.code} is ${approval.status}; only approved vouchers can be posted.`);
    }
    if (approval.postBlocked) {
      throw new VaError(`${approval.code}: posting is stopped for this voucher because Tally did not change it last time (${approval.error}). Make it regular in Tally yourself.`);
    }
    const result = await this.#flow.post(approval);
    return { ...this.getApproval(companyId, approvalId), message: result.message };
  }

  // Sends the same voucher again as a new approval round (e.g. for testing):
  // only when its latest round is finished and it is still Optional in Tally.
  async sendAgain(companyId, approvalId) {
    const company = requireCompany(companyId);
    const approval = this.#own(companyId, approvalId);
    if (![S.REJECTED, S.CANCELLED, S.NO_RULE].includes(approval.status)) {
      throw new VaError(`${approval.code} is ${approval.status}. Cancel it first, then send the voucher again.`);
    }
    if (store.latestForGuid(companyId, approval.guid)?.id !== approval.id) {
      throw new VaError('This voucher already has a newer approval. Use that one.');
    }
    const config = this.#tally.getConfig();
    if (!config) throw new VaError('Connect to Tally first (License page: Tally URL).');
    let voucher;
    try {
      voucher = await this.#source.full(config, company.name, approval.guid, { voucherType: approval.voucherType });
    } catch (error) {
      throw new VaError(`Could not read the voucher from Tally: ${error.message}`);
    }
    if (!voucher) throw new VaError('The voucher no longer exists in Tally.');
    if (!voucher.isOptional || voucher.isCancelled) throw new VaError('The voucher is no longer Optional in Tally, so it cannot be sent for approval.');
    const outcome = await this.#flow.processVoucher(company, voucher, store.listRules(companyId), { restart: true });
    if (outcome === 'still_no_rule') throw new VaError(`No rule covers ${voucher.voucherType} for this amount. Add or change a rule first.`);
    this.#publish();
    const fresh = store.latestForGuid(companyId, approval.guid);
    return { code: fresh.code, status: fresh.status, error: fresh.error };
  }

  async cancel(companyId, approvalId) {
    requireCompany(companyId);
    const approval = this.#own(companyId, approvalId);
    const ok = await this.#flow.cancel(approval, 'Cancelled from the app.', { notify: true });
    if (!ok) throw new VaError(`${approval.code} is ${approval.status} and cannot be cancelled.`);
    return this.getApproval(companyId, approvalId);
  }

  pdfPath(companyId, approvalId) {
    requireCompany(companyId);
    const approval = this.#own(companyId, approvalId);
    if (!approval.pdfPath || !fs.existsSync(approval.pdfPath)) throw new VaError('No PDF for this approval yet.');
    return approval.pdfPath;
  }

  // Companies that were removed: turned off only. Their settings, rules, approvals and
  // log are kept and come back if the same company is added again.
  pruneCompanies() {
    const ids = new Set(listCompanies().map((c) => c.id));
    for (const companyId of store.enabledCompanyIds()) {
      if (!ids.has(companyId)) {
        store.disableCompany(companyId);
        this.#scheduler?.reschedule(companyId); // stops its timer
      }
    }
  }
}

export const voucherApprovalService = new VoucherApprovalService();
