// One sync loop per enabled company; never two cycles at once for a company.
// Each cycle:
//   1. retry POST_FAILED
//   2. per voucher type of the active rules, one after the other: fetch its vouchers
//      with AlterID > that type's last AlterID (a type's first scan: its Optional ones)
//   3. create / cancel approvals and send (edited, deleted, no longer Optional)
//   4. send anything not sent yet, and reminders
//   5. save each type's last AlterID - only when all its vouchers were processed
import { getCompany, listCompanies } from '../database.js';
import * as store from './store.js';
import { STATUS as S, PENDING_STATUSES, levelOf } from './stateMachine.js';
import { ACTIVE_STATUSES } from './flow.js';

const errorText = (error) => (error instanceof Error ? error.message : String(error));

// The voucher types of the active rules (once each, as written in the first rule), A-Z.
export function ruleTypes(rules) {
  const byKey = new Map();
  for (const r of rules) {
    if (r.active === false) continue;
    const key = store.typeKey(r.voucherType);
    if (key && !byKey.has(key)) byKey.set(key, String(r.voucherType).trim());
  }
  return [...byKey.values()].sort((a, b) => a.localeCompare(b));
}

export class Scheduler {
  #timers = new Map(); // companyId -> timeout
  #running = new Map(); // companyId -> promise of the running cycle
  #stopped = true; // timers run only after start()

  // ctx: { flow, source, listOpenCompanies(config), getTallyConfig, onChange, now, queueScan(companyId) }
  constructor(ctx) {
    this.ctx = ctx;
  }

  start() {
    this.#stopped = false;
    for (const company of listCompanies()) this.reschedule(company.id, { soon: true });
  }

  stop() {
    this.#stopped = true;
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
  }

  // (Re)starts a company's timer after its settings changed.
  reschedule(companyId, { soon = false } = {}) {
    clearTimeout(this.#timers.get(companyId));
    this.#timers.delete(companyId);
    const settings = store.getSettings(companyId);
    if (this.#stopped || !settings.enabled) return;
    const delay = soon ? 10_000 : settings.syncIntervalMin * 60_000;
    const timer = setTimeout(() => {
      // With the action queue the scan is a queued Tally job (ctx.queueScan); without, it runs here.
      const run = this.ctx.queueScan ? this.ctx.queueScan(companyId) : this.runCycle(companyId);
      Promise.resolve(run)
        .catch(() => {})
        .finally(() => this.reschedule(companyId));
    }, delay);
    timer.unref?.(); // never keeps the process alive on its own
    this.#timers.set(companyId, timer);
  }

  // Runs a cycle now, or returns the one already running.
  runCycle(companyId) {
    if (this.#running.has(companyId)) return this.#running.get(companyId);
    const run = this.#cycle(companyId)
      .catch((error) => {
        store.saveSyncState(companyId, { lastError: errorText(error) });
        return { ok: false, error: errorText(error) };
      })
      .finally(() => {
        this.#running.delete(companyId);
        this.ctx.onChange?.();
      });
    this.#running.set(companyId, run);
    return run;
  }

  isRunning(companyId) {
    return this.#running.has(companyId);
  }

  async #cycle(companyId) {
    const company = getCompany(companyId);
    const settings = store.getSettings(companyId);
    if (!company || !settings.enabled) return { ok: true, skipped: true };
    const { flow, source } = this.ctx;
    const summary = { ok: true, found: 0, created: 0, cancelled: 0, posted: 0, sent: 0, reminders: 0 };
    let tallyError = null;

    // ---- Tally part (skipped when Tally or the company is not available)
    const config = this.ctx.getTallyConfig();
    let tallyReady = false;
    try {
      if (!config) throw new Error('Tally is not configured.');
      const open = await this.ctx.listOpenCompanies(config);
      tallyReady = open.some((o) => (company.guid && o.guid === company.guid) || o.name.toLowerCase() === company.name.toLowerCase());
      if (!tallyReady) tallyError = `${company.name} is not open in Tally.`;
    } catch (error) {
      tallyError = errorText(error);
    }

    if (tallyReady) {
      // 1. post approved vouchers still waiting (e.g. after a pause) and retry
      //    POST_FAILED that failed only because Tally was unreachable.
      const toPost = store.getSettings(companyId).postingPaused
        ? []
        : store.listByStatus(companyId, [S.APPROVED, S.POST_FAILED]).filter((a) => !a.postBlocked && (a.status === S.APPROVED || a.autoRetry));
      for (const approval of toPost) {
        const result = await flow.queuePost(approval); // via the action queue
        if (result?.result === 'posted') summary.posted += 1;
      }

      // 2. fetch - ONE Tally request per voucher type of the CURRENT active rules, one
      //    after the other, each type from its own last AlterID. Types without a rule are
      //    never asked for, so their Optional vouchers are not sent.
      const state = store.getSyncState(companyId);
      const rules = store.listRules(companyId);
      const types = ruleTypes(rules);
      summary.types = [];
      const seen = new Set();
      let companyMax = state.lastAlterId;
      let allOk = true;
      for (const type of types) {
        const ts = store.getTypeSync(companyId, type);
        const from = ts?.lastAlterId ?? 0;
        const firstScan = !ts || (from === 0 && !ts.lastSyncAt);
        let vouchers;
        let maxAlterId = from;
        try {
          if (firstScan) {
            // A new type: its vouchers that are Optional now, then continue from today's AlterID.
            vouchers = await source.changedSince(config, company.name, 0, { optionalOnly: true, voucherType: type });
            // The type's highest AlterID (in its date range): later changes are always higher.
            maxAlterId = Math.max(maxAlterId, await source.maxAlterId(config, company.name, { voucherType: type }));
          } else {
            vouchers = await source.changedSince(config, company.name, from, { voucherType: type });
          }
        } catch (error) {
          allOk = false;
          tallyError = `${type}: ${errorText(error)}`;
          store.saveTypeSync(companyId, type, { lastError: errorText(error) });
          summary.types.push({ voucherType: type, from, to: from, found: 0, error: errorText(error) });
          continue;
        }

        // 3. create / cancel (with the current rules)
        let typeOk = true;
        let typeError = null;
        for (const voucher of vouchers.sort((a, b) => a.alterId - b.alterId)) {
          seen.add(voucher.guid);
          try {
            const outcome = await flow.processVoucher(company, voucher, rules);
            if (outcome === 'created' || outcome === 'no_rule') summary.created += 1;
            if (outcome === 'cancelled') summary.cancelled += 1;
            maxAlterId = Math.max(maxAlterId, voucher.alterId);
          } catch (error) {
            typeOk = false;
            typeError = `Voucher ${voucher.voucherNo || voucher.guid}: ${errorText(error)}`;
          }
        }
        summary.found += vouchers.length;
        // The type's last AlterID is saved only after all its vouchers were processed.
        if (typeOk) {
          store.saveTypeSync(companyId, type, { lastAlterId: maxAlterId, lastSyncAt: this.#now(), lastFound: vouchers.length, lastError: null });
          companyMax = Math.max(companyMax, maxAlterId);
        } else {
          allOk = false;
          tallyError = typeError;
          store.saveTypeSync(companyId, type, { lastError: typeError });
        }
        summary.types.push({ voucherType: type, from, to: typeOk ? maxAlterId : from, found: vouchers.length, error: typeOk ? null : typeError });
      }

      // Deleted / cancelled / made Regular in Tally: active approvals not read above.
      const active = store.listByStatus(companyId, ACTIVE_STATUSES).filter((a) => !seen.has(a.guid));
      if (active.length) {
        try {
          // One look-up per voucher type, each with that type's date range.
          const existing = new Map();
          const byType = new Map();
          for (const a of active) byType.set(store.typeKey(a.voucherType), [...(byType.get(store.typeKey(a.voucherType)) ?? []), a]);
          for (const list of byType.values()) {
            const found = await source.existing(config, company.name, [...new Set(list.map((a) => a.guid))], { voucherType: list[0].voucherType });
            for (const [guid, v] of found) existing.set(guid, v);
          }
          for (const approval of active) {
            const v = existing.get(approval.guid);
            const reason = !v
              ? 'The voucher was deleted in Tally, or its voucher type or date (current financial year) was changed.'
              : v.isCancelled
                ? 'The voucher was cancelled in Tally.'
                : !v.isOptional && approval.status !== S.POST_FAILED && approval.status !== S.APPROVED
                  ? 'The voucher is no longer Optional in Tally.'
                  : null;
            if (reason && (await flow.cancel(approval, reason, { notify: true }))) summary.cancelled += 1;
          }
        } catch (error) {
          allOk = false;
          tallyError = errorText(error);
        }
      }

      // 5. the company's overall last AlterID / scan time (shown on the screen).
      if (allOk) store.saveSyncState(companyId, { lastAlterId: companyMax, lastSyncAt: this.#now() });
    }

    // ---- WhatsApp part (works even when Tally is closed)
    // Reminder hours come from the approval's rule (company setting only if the rule was deleted).
    const reminderMsOf = (approval) => {
      const rule = approval.ruleId ? store.getRule(approval.ruleId) : null;
      const hours = rule ? rule.reminderHours : settings.reminderHours;
      return hours > 0 ? hours * 3_600_000 : 0;
    };
    for (const approval of store.listByStatus(companyId, PENDING_STATUSES)) {
      const lastSent = store.lastSentAt(approval.id, levelOf(approval.status));
      const reminderMs = reminderMsOf(approval);
      if (!lastSent) {
        if (await flow.queueSend(approval.id)) summary.sent += 1;
      } else if (reminderMs && this.#now() - lastSent >= reminderMs) {
        if (await flow.queueSend(approval.id, { reminder: true })) summary.reminders += 1;
      }
    }

    store.saveSyncState(companyId, { lastError: tallyError, ...(tallyReady ? {} : { lastSyncAt: store.getSyncState(companyId).lastSyncAt }) });
    return { ...summary, ok: !tallyError, error: tallyError };
  }

  #now() {
    return this.ctx.now ? this.ctx.now() : Date.now();
  }
}
