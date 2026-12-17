// Action queue: every WhatsApp message and every Tally action of the features
// (Voucher Approval, Outstanding Reminders) runs through here, one at a time per lane.
//
//   lanes     whatsapp  - messages (speed limit per WhatsApp number)
//             tally     - Tally reads / changes (one speed limit for Tally)
//             incoming  - received replies (saved first, then handled; no limit)
//   waiting   a job whose WhatsApp number or Tally company is not available stays
//             Pending ("Waiting: ...") and runs by itself once it is - nothing is lost,
//             also not across a restart (jobs are in the database).
//   errors    two kinds:
//             - connection problems (WhatsApp offline, Tally not running / not answering,
//               company not open, network): NEVER Failed - the job waits and is tried
//               again every "waitRetryMinutes" minutes until it works. No try is counted.
//             - real errors (Tally rejects the XML: ledger / item not found, number not on
//               WhatsApp ...): tried again after 30 s, 1 min ... up to "maxAttempts"
//               (default 3) times, then Failed (Retry on the screen).
//   log       every step of every job is kept (Action Queue screen).
//   order     per lane: priority first - 1 instant (someone waits in the chat: AI replies,
//             approvals), 2 normal (WhatsApp API, sends), 3 bulk (reminders) - then normal
//             jobs take turns between their keys (each API key, each feature; see
//             store.js "order"), then oldest first. A new instant job is run next, also
//             while a long pass is going on. Bulk jobs waiting over 30 minutes become
//             normal. One speed limit per WhatsApp number covers all priorities, and it
//             is rebuilt from the database after a restart (no extra burst).
//
// A job handler: register(kind, { lane, priority?, timeoutMs, resources(payload), run(payload, job) })
//   priority  -> 1 instant, 2 normal (default), 3 bulk
//   resources -> { whatsapp: accountId | null, tally: companyId | true | null }
//   run       -> a short result text (or anything); throw to fail/retry:
//                WaitError     - not available after all: wait, no attempt counted
//                PermanentError - never retried
//
// The queue never throws into the app and never stops: every job is guarded.
import { EventEmitter } from 'node:events';
import * as store from './store.js';

const minutes = (n) => (n === 1 ? 'minute' : `${n} minutes`);

// retryAt (optional): try again at this time instead of after "waitRetryMinutes".
export class WaitError extends Error {
  constructor(message, { retryAt = null } = {}) {
    super(message);
    this.retryAt = Number.isFinite(retryAt) ? retryAt : null;
  }
}
export class PermanentError extends Error {}
export class QueueError extends Error {}

export const LANES = Object.freeze(['incoming', 'tally', 'whatsapp']);
export const LIMITS = Object.freeze({
  waitRetryMin: 1, // minutes
  waitRetryMax: 60,
  perMinuteMin: 1,
  perMinuteMax: 100_000, // batch size: no practical upper limit (the user decides)
  requestsMin: 1, // Tally requests per minute
  requestsMax: 600,
  everyMin: 1, // frequency (minutes) of a batch
  everyMax: 60,
  attemptsMin: 1,
  attemptsMax: 50,
  keepDaysMin: 1,
  keepDaysMax: 365,
});

const TICK_MS = 1_000;
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 30 * 60_000;
const DEFAULT_TIMEOUT_MS = 3 * 60_000;
const PRUNE_EVERY_MS = 6 * 3_600_000;
const MINUTE_MS = 60_000;
const AGE_AFTER_MS = 30 * MINUTE_MS; // a bulk job waiting this long becomes normal
const AGE_EVERY_MS = MINUTE_MS;
export const PRIORITY = Object.freeze({ instant: 1, normal: 2, bulk: 3 });

const errorText = (error) => (error instanceof Error ? error.message : String(error ?? 'Unknown error'));
const resultText = (value) => {
  if (value === undefined || value === null || value === true) return 'Done.';
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && typeof value.message === 'string') return value.message;
  try {
    return JSON.stringify(value).slice(0, 500);
  } catch {
    return String(value);
  }
};

// Problems with the connection, not with the action itself: never a reason to fail a job.
const CONNECTION_PROBLEMS = [
  /cannot reach tally/i,
  /tally did not answer/i,
  /tally could not be reached/i,
  /tally returned http 5\d\d/i,
  /tally is not (configured|connected|set up)/i,
  /is not open in tally/i,
  /waiting for (tally|whatsapp)/i,
  /\bnot connected\b/i,
  /connection (closed|terminated|lost|failure|reset)/i,
  /\btimed? ?out\b/i,
  /no result after/i,
  /econnrefused|econnreset|etimedout|enotfound|ehostunreach|enetunreach|eai_again|socket hang up/i,
  /network/i,
  /stream errored/i,
];
export function isConnectionProblem(error) {
  if (error instanceof WaitError) return true;
  if (error instanceof PermanentError) return false;
  const text = errorText(error);
  return CONNECTION_PROBLEMS.some((re) => re.test(text));
}

const inSeconds = (ms) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.max(1, Math.round(ms / 1000))} s`);

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`No result after ${inSeconds(ms)} - stopped waiting.`)), ms);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

export class ActionQueue extends EventEmitter {
  inline = false;
  #handlers = new Map();
  #deps = { whatsappReady: () => null, tallyReady: () => null, now: () => Date.now() };
  #timer = null;
  #busy = new Set(); // lanes running a job now
  #windows = new Map(); // rate key -> start times inside its window (batch every N minutes)
  #waiters = new Map(); // jobId -> [resolve]
  #urgent = new Set(); // lanes that got an instant job while running a pass
  #lastPrune = 0;
  #lastAging = 0;
  #started = false;

  // True while the queue runs jobs by itself (in the app; tests drive tick() themselves).
  get started() {
    return this.#started;
  }

  // whatsappReady(accountId) / tallyReady(companyId | null) -> null when available, else the reason.
  init({ whatsappReady, tallyReady, now, tickMs = TICK_MS, start = true } = {}) {
    if (whatsappReady) this.#deps.whatsappReady = whatsappReady;
    if (tallyReady) this.#deps.tallyReady = tallyReady;
    if (now) this.#deps.now = now;
    // Jobs that were running when the app closed (or crashed) start again.
    for (const id of store.resetRunning(this.#now())) {
      store.addLog(id, 'restarted', 'The app was closed while this was running. It runs again.', this.#now());
    }
    this.#rebuildWindows();
    this.#prune();
    if (start) {
      this.#started = true;
      this.#timer = setInterval(() => this.tick(), tickMs);
      this.#timer.unref?.();
    }
    return this;
  }

  stop() {
    this.#started = false;
    clearInterval(this.#timer);
    this.#timer = null;
  }

  #now() {
    return this.#deps.now();
  }

  #changed() {
    try {
      this.emit('changed');
    } catch {
      // screen refresh only
    }
  }

  register(kind, def) {
    if (!LANES.includes(def?.lane)) throw new QueueError(`Unknown lane for ${kind}.`);
    if (typeof def.run !== 'function') throw new QueueError(`No run() for ${kind}.`);
    if (def.priority !== undefined && ![1, 2, 3].includes(def.priority)) throw new QueueError(`Bad priority for ${kind}.`);
    this.#handlers.set(kind, def);
  }

  // The resource a job uses for its lane's speed limit: 'wa:<accountId>', 'tally' or null.
  #resourceOf(lane, needs) {
    if (lane === 'whatsapp') return needs.whatsapp ? `wa:${needs.whatsapp}` : null;
    if (lane === 'tally') return 'tally';
    return null;
  }

  #needsOf(def, payload) {
    try {
      return (def.resources ? def.resources(payload ?? {}) : {}) ?? {};
    } catch {
      return {};
    }
  }

  // ---------------------------------------------------------------- adding jobs

  // Adds a job. If the same action (dedupeKey) is already waiting, that one is kept
  // (with replace: its payload is updated to the newest data) - never queued twice.
  // skipIfFailed: an automatic repeat (e.g. every scan) does not add the same action
  // again after it Failed - the user presses Retry (or fixes the cause) instead.
  // fairKey: whose turn it is among normal jobs (the WhatsApp API passes 'key:<api key id>';
  // default: the feature).
  // runBy (optional): the same action already waiting is moved up to run no later than this.
  enqueue({ kind, companyId = null, feature = null, title, payload = {}, dedupeKey = null, replace = false, skipIfFailed = false, fairKey = null, runBy = null }) {
    const def = this.#handlers.get(kind);
    if (!def) throw new QueueError(`Unknown action: ${kind}.`);
    const now = this.#now();
    const existing = store.activeByKey(dedupeKey);
    if (existing) {
      if (replace && existing.status === 'pending') store.replacePayload(existing.id, payload, title ?? existing.title, now);
      if (Number.isFinite(runBy) && existing.status === 'pending' && existing.nextAttemptAt && existing.nextAttemptAt > runBy) {
        store.updateJob(existing.id, { nextAttemptAt: Math.max(runBy, now) }, now);
        this.#changed();
      }
      return existing;
    }
    if (skipIfFailed && dedupeKey) {
      const last = store.lastByKey(dedupeKey);
      if (last?.status === 'failed') return last;
    }
    const priority = def.priority ?? PRIORITY.normal;
    const resource = this.#resourceOf(def.lane, this.#needsOf(def, payload));
    const key = fairKey ?? `feature:${feature ?? kind}`;
    const fairRank = priority === PRIORITY.normal ? store.nextFairRank(resource, key) : 0;
    const job = store.insertJob(
      { kind, lane: def.lane, companyId, feature, title: title || kind, payload, dedupeKey, priority, resource, fairKey: key, fairRank },
      now,
    );
    store.addLog(job.id, 'queued', null, now);
    if (priority === PRIORITY.instant) this.#urgent.add(def.lane);
    this.#changed();
    this.kick();
    return job;
  }

  // Features call this: queued, returns { queued: true, jobId }. (The inline queue runs it now.)
  async submit(spec) {
    const job = this.enqueue(spec);
    return { queued: true, jobId: job.id };
  }

  // Adds a job and waits for its end: { status, result, error }.
  run(spec, { timeoutMs = 5 * 60_000 } = {}) {
    const job = this.enqueue(spec);
    return this.waitFor(job.id, { timeoutMs });
  }

  waitFor(jobId, { timeoutMs = 5 * 60_000 } = {}) {
    const current = store.getJob(jobId);
    if (current && !['pending', 'running'].includes(current.status)) return Promise.resolve(this.#outcome(current));
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#dropWaiter(jobId, done);
        resolve({ status: 'pending', jobId, error: 'Still in the queue.' });
      }, timeoutMs);
      timer.unref?.();
      const done = (outcome) => {
        clearTimeout(timer);
        resolve(outcome);
      };
      this.#waiters.set(jobId, [...(this.#waiters.get(jobId) ?? []), done]);
    });
  }

  #dropWaiter(jobId, fn) {
    const list = (this.#waiters.get(jobId) ?? []).filter((f) => f !== fn);
    if (list.length) this.#waiters.set(jobId, list);
    else this.#waiters.delete(jobId);
  }

  #outcome(job) {
    return { status: job.status, jobId: job.id, result: job.result, error: job.lastError };
  }

  #finish(job) {
    const list = this.#waiters.get(job.id);
    this.#waiters.delete(job.id);
    for (const fn of list ?? []) {
      try {
        fn(this.#outcome(job));
      } catch {
        // a waiter's problem never stops the queue
      }
    }
  }

  kick() {
    if (!this.#started) return;
    setImmediate(() => this.tick());
  }

  // ---------------------------------------------------------------- running

  // One pass over every lane (also called by tests).
  async tick() {
    try {
      if (this.#now() - this.#lastPrune > PRUNE_EVERY_MS) this.#prune();
      if (this.#now() - this.#lastAging >= AGE_EVERY_MS) this.#ageBulk();
      if (store.getSettings().paused) return;
      await Promise.all(LANES.map((lane) => this.#runLane(lane)));
    } catch (error) {
      console.error('[queue] tick failed:', errorText(error));
    }
  }

  // Runs the due jobs of one lane in queue order, one after another. An instant job added
  // meanwhile starts the pass again after the current job, so it runs next.
  async #runLane(lane) {
    if (this.#busy.has(lane)) return;
    this.#busy.add(lane);
    try {
      let again = true;
      while (again) {
        again = false;
        this.#urgent.delete(lane);
        for (const job of store.dueJobs(lane, this.#now())) {
          if (store.getSettings().paused) break;
          const fresh = store.getJob(job.id);
          if (fresh?.status !== 'pending') continue; // cancelled meanwhile
          try {
            await this.#tryJob(fresh);
          } catch (error) {
            console.error(`[queue] job ${job.id} failed:`, errorText(error));
          }
          if (this.#urgent.has(lane)) {
            again = true;
            break;
          }
        }
      }
    } finally {
      this.#busy.delete(lane);
    }
  }

  async #tryJob(job) {
    const now = this.#now();
    const def = this.#handlers.get(job.kind);
    if (!def) {
      this.#fail(job, 'This action is not known to this version of the app.', { permanent: true });
      return;
    }
    let needs = {};
    try {
      needs = (def.resources ? def.resources(job.payload ?? {}) : {}) ?? {};
    } catch (error) {
      needs = {};
      store.addLog(job.id, 'note', `Could not check what it needs: ${errorText(error)}`, now);
    }
    job.resourceNow = this.#resourceOf(def.lane, needs);

    // 1. Is the WhatsApp number / Tally company there?
    const reason = this.#notReady(needs);
    if (reason) {
      this.#wait(job, reason, now + this.#waitMs());
      return;
    }
    // 2. Speed limit.
    const settings = store.getSettings();
    const rate = this.#rateKey(def.lane, needs, settings);
    if (rate) {
      const used = this.#window(rate, now);
      if (used.length >= rate.limit) {
        this.#wait(job, rate.text, used[0] + rate.windowMs);
        return;
      }
    }
    // 3. Run it.
    await this.#execute(job, def, settings, rate);
  }

  #notReady(needs) {
    try {
      if (needs.whatsapp) {
        const r = this.#deps.whatsappReady(needs.whatsapp);
        if (r) return r;
      }
      if (needs.tally) {
        const r = this.#deps.tallyReady(needs.tally === true ? null : needs.tally);
        if (r) return r;
      }
    } catch (error) {
      return errorText(error);
    }
    return null;
  }

  #waitMs() {
    return store.getSettings().waitRetryMinutes * 60_000;
  }

  #rateKey(lane, needs, settings) {
    if (lane === 'whatsapp') {
      const limit = settings.whatsappPerMinute;
      const every = settings.whatsappEveryMin ?? 1;
      return { key: needs.whatsapp ? `wa:${needs.whatsapp}` : 'wa:-', limit, windowMs: every * MINUTE_MS, text: `Speed limit: ${limit} messages every ${minutes(every)} per WhatsApp number.` };
    }
    if (lane === 'tally') {
      const limit = settings.tallyPerMinute;
      const every = settings.tallyEveryMin ?? 1;
      return { key: 'tally', limit, windowMs: every * MINUTE_MS, text: `Speed limit: ${limit} Tally actions every ${minutes(every)}.` };
    }
    return null;
  }

  #window(rate, now) {
    const list = (this.#windows.get(rate.key) ?? []).filter((t) => now - t < rate.windowMs);
    this.#windows.set(rate.key, list);
    return list;
  }

  // After a restart the speed limit counts what already ran in the current window.
  #rebuildWindows() {
    try {
      const settings = store.getSettings();
      const now = this.#now();
      for (const [lane, every] of [['whatsapp', settings.whatsappEveryMin ?? 1], ['tally', settings.tallyEveryMin ?? 1]]) {
        for (const { resource, startedAt } of store.recentStarts(lane, now - every * MINUTE_MS)) {
          this.#windows.set(resource, [...(this.#windows.get(resource) ?? []), startedAt]);
        }
      }
    } catch (error) {
      console.error('[queue] speed limit rebuild failed:', errorText(error));
    }
  }

  #ageBulk() {
    this.#lastAging = this.#now();
    try {
      const now = this.#now();
      const ids = store.ageBulk(now - AGE_AFTER_MS, now);
      for (const id of ids) store.addLog(id, 'note', 'Waited over 30 minutes: moved up from bulk to normal.', now);
      if (ids.length) this.#changed();
    } catch (error) {
      console.error('[queue] moving up waiting jobs failed:', errorText(error));
    }
  }

  // Waiting for something: logged once per reason, no attempt counted.
  #wait(job, reason, until) {
    const now = this.#now();
    if (job.waitReason !== reason) store.addLog(job.id, 'waiting', reason, now);
    store.updateJob(job.id, { waitReason: reason, nextAttemptAt: Math.max(until, now + 500) }, now);
    if (job.waitReason !== reason) this.#changed();
  }

  async #execute(job, def, settings, rate) {
    const start = this.#now();
    const attempts = job.attempts + 1;
    store.updateJob(job.id, { status: 'running', attempts, waitReason: null }, start);
    // While a connection problem lasts the job is tried every few seconds: "started" is
    // logged only for the first try, not hundreds of times.
    const retryingConnection = String(job.waitReason ?? '').startsWith('Connection problem');
    if (!retryingConnection) store.addLog(job.id, 'started', attempts > 1 ? `Attempt ${attempts} of ${settings.maxAttempts}` : null, start);
    if (rate) this.#window(rate, start).push(start);
    store.markStarted(job.id, { startedAt: start, resource: job.resourceNow ?? null });
    this.#changed();

    let result;
    try {
      result = await withTimeout(Promise.resolve().then(() => def.run(job.payload ?? {}, job)), def.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    } catch (error) {
      const latest = store.getJob(job.id);
      if (latest?.status === 'cancelled') return;
      // Connection problem: not the action's fault - wait and try again, no try counted.
      if (isConnectionProblem(error)) {
        store.updateJob(job.id, { status: 'pending', attempts: job.attempts }, this.#now());
        const text = errorText(error);
        // Same reason as before -> not logged again.
        const until = error instanceof WaitError && error.retryAt !== null ? error.retryAt : this.#now() + this.#waitMs();
        this.#wait({ ...latest, waitReason: job.waitReason }, error instanceof WaitError ? text : `Connection problem: ${text}`, until);
        return;
      }
      this.#fail({ ...latest, attempts }, errorText(error), {
        permanent: error instanceof PermanentError || attempts >= settings.maxAttempts,
      });
      return;
    }
    const now = this.#now();
    if (store.getJob(job.id)?.status === 'cancelled') return;
    const text = resultText(result);
    const done = store.updateJob(job.id, { status: 'done', result: text, lastError: null, finishedAt: now }, now);
    store.addLog(job.id, 'done', text, now);
    this.#finish(done);
    this.#changed();
  }

  #fail(job, message, { permanent }) {
    const now = this.#now();
    if (permanent) {
      const failed = store.updateJob(job.id, { status: 'failed', lastError: message, waitReason: null, finishedAt: now }, now);
      store.addLog(job.id, 'failed', message, now);
      this.#finish(failed);
    } else {
      const delay = Math.min(RETRY_BASE_MS * 2 ** Math.max(0, (job.attempts ?? 1) - 1), RETRY_MAX_MS);
      store.updateJob(job.id, { status: 'pending', lastError: message, waitReason: null, nextAttemptAt: now + delay }, now);
      store.addLog(job.id, 'error', `${message} - tried again in ${inSeconds(delay)}.`, now);
    }
    this.#changed();
  }

  #prune() {
    this.#lastPrune = this.#now();
    try {
      const { keepDays } = store.getSettings();
      store.prune(this.#now() - keepDays * 86_400_000);
    } catch (error) {
      console.error('[queue] clean-up failed:', errorText(error));
    }
  }

  // ---------------------------------------------------------------- screen

  getSettings() {
    return store.getSettings();
  }

  saveSettings(input = {}) {
    const patch = {};
    const whole = (key, min, max, label) => {
      if (!(key in input)) return;
      const n = Number(input[key]);
      if (!Number.isInteger(n) || n < min || n > max) throw new QueueError(`${label} must be a whole number from ${min} to ${max}.`);
      patch[key] = n;
    };
    whole('whatsappPerMinute', LIMITS.perMinuteMin, LIMITS.perMinuteMax, 'WhatsApp messages per minute');
    whole('tallyPerMinute', LIMITS.perMinuteMin, LIMITS.perMinuteMax, 'Tally actions per minute');
    whole('whatsappEveryMin', LIMITS.everyMin, LIMITS.everyMax, 'WhatsApp messages: every (minutes)');
    whole('tallyEveryMin', LIMITS.everyMin, LIMITS.everyMax, 'Tally actions: every (minutes)');
    whole('tallyRequestsPerMinute', LIMITS.requestsMin, LIMITS.requestsMax, 'Tally requests per minute');
    whole('tallyRequestsEveryMin', LIMITS.everyMin, LIMITS.everyMax, 'Tally requests: every (minutes)');
    whole('maxAttempts', LIMITS.attemptsMin, LIMITS.attemptsMax, 'Tries before Failed');
    whole('keepDays', LIMITS.keepDaysMin, LIMITS.keepDaysMax, 'Keep finished jobs (days)');
    whole('waitRetryMinutes', LIMITS.waitRetryMin, LIMITS.waitRetryMax, 'Retry when WhatsApp / Tally is not available (minutes)');
    if ('paused' in input) patch.paused = input.paused === true;
    const saved = store.saveSettings(patch);
    this.#changed();
    if (!saved.paused) this.kick();
    return saved;
  }

  overview() {
    return { settings: store.getSettings(), counts: store.counts() };
  }

  // Waiting / running jobs on a WhatsApp number (optionally of one feature / key).
  countWaiting({ accountId, feature = null, fairKey = null }) {
    return store.countWaiting(`wa:${accountId}`, { feature, fairKey });
  }

  // A feature's waiting jobs per WhatsApp number (accountId) and fair key.
  waitingGroups(feature) {
    return store.waitingGroups(feature).map((g) => ({ ...g, accountId: g.resource?.startsWith('wa:') ? g.resource.slice(3) : null }));
  }

  // Where a job is: { ahead, estimatedAt (ms, an estimate) | null, waitingReason }.
  // estimatedAt is null while the job cannot run (WhatsApp disconnected, paused, ...).
  position(jobId) {
    const job = store.getJob(Number(jobId));
    if (!job || !['pending', 'running'].includes(job.status)) return null;
    const now = this.#now();
    if (job.status === 'running') return { ahead: 0, estimatedAt: now, waitingReason: null };
    const ahead = store.jobsAhead(job);
    const settings = store.getSettings();
    if (settings.paused) return { ahead, estimatedAt: null, waitingReason: 'The queue is paused on this PC.' };
    const def = this.#handlers.get(job.kind);
    const needs = def ? this.#needsOf(def, job.payload) : {};
    const reason = this.#notReady(needs);
    if (reason) return { ahead, estimatedAt: null, waitingReason: reason };
    const rate = def ? this.#rateKey(def.lane, needs, settings) : null;
    let at = Math.max(now, job.nextAttemptAt ?? 0);
    if (rate) {
      const used = this.#window(rate, now);
      const free = Math.max(0, rate.limit - used.length);
      if (ahead >= free) {
        // the free places now go to the jobs ahead; this one needs a later window
        const later = ahead - free;
        const nextWindow = (used.length ? used[0] : now) + rate.windowMs;
        at = Math.max(at, nextWindow + Math.floor(later / rate.limit) * rate.windowMs);
      }
    }
    return { ahead, estimatedAt: at, waitingReason: null };
  }

  // Time (ms) until `n` more jobs on this WhatsApp number can have run (an estimate).
  drainMs(n) {
    const s = store.getSettings();
    return Math.ceil(Math.max(0, n) / Math.max(1, s.whatsappPerMinute)) * (s.whatsappEveryMin ?? 1) * MINUTE_MS;
  }

  list(filters = {}) {
    return store.listJobs(filters);
  }

  // One page of jobs for the screen: { jobs, total, page, pageSize, pages }.
  page({ page = 1, pageSize = 10, ...filters } = {}) {
    const size = Math.min(Math.max(Math.trunc(Number(pageSize)) || 10, 1), 100);
    const total = store.countJobs(filters);
    const pages = Math.max(1, Math.ceil(total / size));
    const current = Math.min(Math.max(Math.trunc(Number(page)) || 1, 1), pages);
    const jobs = store.listJobs({ ...filters, limit: size, offset: (current - 1) * size });
    return { jobs, total, page: current, pageSize: size, pages };
  }

  get(id) {
    const job = store.getJob(Number(id));
    if (!job) throw new QueueError('Job not found.');
    return { ...job, log: store.listLog(job.id) };
  }

  // Failed / cancelled -> pending again (counts from attempt 1); a waiting job is tried now.
  retry(id) {
    const job = store.getJob(Number(id));
    if (!job) throw new QueueError('Job not found.');
    if (job.status === 'running' || job.status === 'done') throw new QueueError(`This job is ${job.status}: nothing to retry.`);
    if (job.status !== 'pending' && store.activeByKey(job.dedupeKey)) {
      throw new QueueError('The same action is already waiting in the queue.');
    }
    const now = this.#now();
    store.updateJob(job.id, { status: 'pending', attempts: 0, nextAttemptAt: 0, waitReason: null, finishedAt: null }, now);
    store.addLog(job.id, 'retry', 'Tried again by the user.', now);
    this.#changed();
    this.kick();
    return this.get(job.id);
  }

  // reason: shown in the job's log (default: cancelled by the user).
  // "Retry all failed": every Failed job runs again (one already queued again is skipped).
  retryFailed() {
    let retried = 0;
    let skipped = 0;
    for (const id of store.idsByStatus('failed')) {
      try {
        this.retry(id);
        retried += 1;
      } catch {
        skipped += 1;
      }
    }
    return { retried, skipped };
  }

  // "Try waiting now": waiting jobs are checked now instead of at their next try. Still
  // not available -> they simply wait again (no try is counted).
  runWaitingNow() {
    const now = this.#now();
    const ids = store.waitingIds(now);
    for (const id of ids) {
      store.updateJob(id, { nextAttemptAt: 0 }, now);
      store.addLog(id, 'retry', 'Checked now by the user (Try waiting now).', now);
    }
    if (ids.length) {
      this.#changed();
      this.kick();
    }
    return { checked: ids.length };
  }

  cancel(id, reason = null) {
    const job = store.getJob(Number(id));
    if (!job) throw new QueueError('Job not found.');
    if (job.status !== 'pending' && job.status !== 'running') throw new QueueError(`This job is ${job.status}: it cannot be cancelled.`);
    const now = this.#now();
    const cancelled = store.updateJob(job.id, { status: 'cancelled', waitReason: null, finishedAt: now }, now);
    store.addLog(job.id, 'cancelled', reason ?? (job.status === 'running' ? 'Cancelled by the user while running (it may still finish).' : 'Cancelled by the user.'), now);
    this.#finish(cancelled);
    this.#changed();
    return this.get(job.id);
  }
}

// For tests and for code that has no queue: runs every action at once, in place.
export class InlineQueue {
  inline = true;
  #handlers = new Map();

  register(kind, def) {
    this.#handlers.set(kind, def);
  }

  async submit(spec) {
    const def = this.#handlers.get(spec.kind);
    if (!def) throw new QueueError(`Unknown action: ${spec.kind}.`);
    return def.run(spec.payload ?? {}, { id: null, createdAt: Date.now() - 1, attempts: 1, inline: true });
  }

  async run(spec) {
    try {
      return { status: 'done', result: await this.submit(spec) };
    } catch (error) {
      return { status: 'failed', error: errorText(error) };
    }
  }
}

export const actionQueue = new ActionQueue();
