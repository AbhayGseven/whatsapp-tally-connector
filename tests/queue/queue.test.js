// Action queue: waiting for WhatsApp / Tally, speed limits, retries, dedupe, restart, log.
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { openTempDb } from '../helpers/tempDb.js';
import { getDb } from '../../electron/services/database.js';
import { ActionQueue, PermanentError, WaitError } from '../../electron/services/queue/index.js';
import * as qstore from '../../electron/services/queue/store.js';

let clock = 1_000_000;
const advance = (ms) => (clock += ms);
const ready = { wa: new Set(['acc1']), tally: new Set(['c1']) };

function makeQueue() {
  const q = new ActionQueue();
  q.init({
    now: () => clock,
    start: false, // tests call tick() themselves
    whatsappReady: (id) => (ready.wa.has(id) ? null : `Waiting for WhatsApp: ${id} is not connected.`),
    tallyReady: (companyId) => (ready.tally.has(companyId) ? null : 'Waiting for Tally: it is not connected.'),
  });
  return q;
}

before(() => openTempDb());
beforeEach(() => {
  getDb().exec('DELETE FROM action_queue');
  qstore.saveSettings({ ...qstore.DEFAULT_SETTINGS });
  ready.wa = new Set(['acc1']);
  ready.tally = new Set(['c1']);
});

test('a message waits while its WhatsApp number is not connected, then goes by itself', async () => {
  const q = makeQueue();
  const sent = [];
  q.register('t.msg', { lane: 'whatsapp', resources: (p) => ({ whatsapp: p.acc }), run: (p) => sent.push(p.text) });
  ready.wa.delete('acc1');
  const job = q.enqueue({ kind: 't.msg', title: 'Hello', payload: { acc: 'acc1', text: 'hi' } });
  await q.tick();
  advance(61_000);
  await q.tick(); // still not connected: still waiting, logged once
  let j = q.get(job.id);
  assert.equal(j.status, 'pending');
  assert.match(j.waitReason, /not connected/);
  assert.equal(j.attempts, 0, 'waiting never uses up a try');
  assert.equal(j.log.filter((l) => l.event === 'waiting').length, 1);
  assert.deepEqual(sent, []);

  ready.wa.add('acc1');
  advance(61_000);
  await q.tick();
  j = q.get(job.id);
  assert.equal(j.status, 'done');
  assert.deepEqual(sent, ['hi']);
  assert.deepEqual(j.log.map((l) => l.event), ['queued', 'waiting', 'started', 'done']);
});

test('Tally actions wait while Tally / the company is not available; WhatsApp actions still run', async () => {
  const q = makeQueue();
  const done = [];
  q.register('t.post', { lane: 'tally', resources: () => ({ tally: 'c1' }), run: () => done.push('post') });
  q.register('t.msg', { lane: 'whatsapp', resources: () => ({ whatsapp: 'acc1' }), run: () => done.push('msg') });
  ready.tally.clear();
  q.enqueue({ kind: 't.post', title: 'Post', payload: {} });
  q.enqueue({ kind: 't.msg', title: 'Msg', payload: {} });
  await q.tick();
  assert.deepEqual(done, ['msg']);
  assert.equal(q.overview().counts.waiting, 1);
  ready.tally.add('c1');
  advance(61_000);
  await q.tick();
  assert.deepEqual(done, ['msg', 'post']);
});

test('speed limit: at most N messages a minute per WhatsApp number', async () => {
  const q = makeQueue();
  q.saveSettings({ whatsappPerMinute: 3 });
  const sent = [];
  q.register('t.msg', { lane: 'whatsapp', resources: (p) => ({ whatsapp: p.acc }), run: (p) => sent.push(p.n) });
  for (let n = 1; n <= 5; n += 1) q.enqueue({ kind: 't.msg', title: `m${n}`, payload: { acc: 'acc1', n } });
  ready.wa.add('acc2');
  q.enqueue({ kind: 't.msg', title: 'other number', payload: { acc: 'acc2', n: 99 } });
  await q.tick();
  // each number in its own order; numbers may interleave (fair order is per number)
  assert.deepEqual(sent.filter((n) => n !== 99), [1, 2, 3], 'at most 3 for acc1, in order');
  assert.ok(sent.includes(99), 'another number has its own limit');
  const waiting = q.list({ status: 'waiting' });
  assert.equal(waiting.length, 2);
  assert.match(waiting[0].waitReason, /Speed limit: 3 messages every minute/);
  advance(30_000);
  await q.tick();
  assert.equal(sent.length, 4, 'not before the minute is over');
  advance(31_000);
  await q.tick();
  assert.deepEqual(sent.filter((n) => n !== 99), [1, 2, 3, 4, 5], 'in order');
});

test('frequency: a batch of N messages every M minutes (here 2 every 5 min)', async () => {
  const q = makeQueue();
  q.saveSettings({ whatsappPerMinute: 2, whatsappEveryMin: 5 });
  const sent = [];
  q.register('t.msg', { lane: 'whatsapp', resources: (p) => ({ whatsapp: p.acc }), run: (p) => sent.push(p.n) });
  for (let n = 1; n <= 5; n += 1) q.enqueue({ kind: 't.msg', title: `m${n}`, payload: { acc: 'acc1', n } });
  await q.tick();
  assert.deepEqual(sent, [1, 2]);
  assert.match(q.list({ status: 'waiting' })[0].waitReason, /2 messages every 5 minutes/);
  advance(2 * 60_000);
  await q.tick();
  assert.deepEqual(sent, [1, 2], 'not after 1 or 2 minutes');
  advance(3 * 60_000 + 1_000);
  await q.tick();
  assert.deepEqual(sent, [1, 2, 3, 4], 'the next batch after 5 minutes');
  advance(5 * 60_000 + 1_000);
  await q.tick();
  assert.deepEqual(sent, [1, 2, 3, 4, 5]);
  assert.throws(() => q.saveSettings({ whatsappEveryMin: 0 }), /from 1 to 60/);
  assert.throws(() => q.saveSettings({ tallyEveryMin: 1.5 }), /whole number/);
  q.saveSettings({ whatsappPerMinute: 10, whatsappEveryMin: 1 });
});

test('a failing action is retried later (growing gaps), then Failed; Retry starts it again', async () => {
  const q = makeQueue();
  let calls = 0;
  let fail = true;
  q.register('t.flaky', {
    lane: 'tally',
    run: () => {
      calls += 1;
      if (fail) throw new Error('Tally busy');
      return 'ok now';
    },
  });
  const job = q.enqueue({ kind: 't.flaky', title: 'Flaky', payload: {} });
  await q.tick();
  assert.equal(calls, 1);
  let j = q.get(job.id);
  assert.equal(j.status, 'pending');
  assert.equal(j.nextAttemptAt, clock + 30_000);
  await q.tick();
  assert.equal(calls, 1, 'not before the retry time');
  advance(30_000);
  await q.tick();
  assert.equal(q.get(job.id).nextAttemptAt, clock + 60_000, 'gap doubles');
  advance(60_000);
  await q.tick();
  j = q.get(job.id);
  assert.equal(calls, 3);
  assert.equal(j.status, 'failed');
  assert.equal(j.lastError, 'Tally busy');

  fail = false;
  q.retry(job.id);
  await q.tick();
  j = q.get(job.id);
  assert.equal(j.status, 'done');
  assert.equal(j.result, 'ok now');
});

test('PermanentError fails at once; WaitError waits without using a try', async () => {
  const q = makeQueue();
  let waitOnce = true;
  q.register('t.perm', { lane: 'whatsapp', run: () => { throw new PermanentError('No number'); } });
  q.register('t.wait', {
    lane: 'whatsapp',
    run: () => {
      if (waitOnce) {
        waitOnce = false;
        throw new WaitError('Disconnected just now');
      }
      return 'sent';
    },
  });
  const a = q.enqueue({ kind: 't.perm', title: 'perm', payload: {} });
  const b = q.enqueue({ kind: 't.wait', title: 'wait', payload: {} });
  await q.tick();
  assert.equal(q.get(a.id).status, 'failed');
  let jb = q.get(b.id);
  assert.equal(jb.status, 'pending');
  assert.equal(jb.attempts, 0);
  assert.equal(jb.waitReason, 'Disconnected just now');
  advance(61_000);
  await q.tick();
  jb = q.get(b.id);
  assert.equal(jb.status, 'done');
  assert.equal(jb.attempts, 1);
});

test('the same action is never queued twice; replace keeps the newest data', async () => {
  const q = makeQueue();
  const seen = [];
  q.register('t.rem', { lane: 'whatsapp', run: (p) => seen.push(p.amount) });
  const a = q.enqueue({ kind: 't.rem', title: 'r', payload: { amount: 100 }, dedupeKey: 'rem:A' });
  const b = q.enqueue({ kind: 't.rem', title: 'r', payload: { amount: 150 }, dedupeKey: 'rem:A', replace: true });
  assert.equal(a.id, b.id);
  await q.tick();
  assert.deepEqual(seen, [150]);
  const c = q.enqueue({ kind: 't.rem', title: 'r', payload: { amount: 200 }, dedupeKey: 'rem:A' });
  assert.notEqual(c.id, a.id, 'after it finished, a new one may be queued');
});

test('pause: nothing runs, but actions are kept and run after resume', async () => {
  const q = makeQueue();
  const sent = [];
  q.register('t.msg', { lane: 'whatsapp', run: () => sent.push(1) });
  q.saveSettings({ paused: true });
  q.enqueue({ kind: 't.msg', title: 'm', payload: {} });
  await q.tick();
  assert.deepEqual(sent, []);
  q.saveSettings({ paused: false });
  await q.tick();
  assert.deepEqual(sent, [1]);
});

test('after a crash, jobs left running run again; cancel stops a waiting job', async () => {
  const q1 = makeQueue();
  q1.register('t.x', { lane: 'tally', run: () => 'ok' });
  const job = q1.enqueue({ kind: 't.x', title: 'x', payload: {} });
  qstore.updateJob(job.id, { status: 'running', attempts: 1 }, clock); // the app died here
  const q2 = makeQueue(); // start-up
  q2.register('t.x', { lane: 'tally', run: () => 'ok' });
  assert.equal(q2.get(job.id).status, 'pending');
  assert.ok(q2.get(job.id).log.some((l) => l.event === 'restarted'));
  await q2.tick();
  assert.equal(q2.get(job.id).status, 'done');

  ready.tally.clear();
  q2.register('t.p', { lane: 'tally', resources: () => ({ tally: 'c1' }), run: () => 'posted' });
  const p = q2.enqueue({ kind: 't.p', title: 'p', payload: {} });
  await q2.tick();
  q2.cancel(p.id);
  ready.tally.add('c1');
  advance(61_000);
  await q2.tick();
  assert.equal(q2.get(p.id).status, 'cancelled');
});

test('a job that hangs is stopped after its time limit and waits (not Failed); the lane goes on', async () => {
  const q = makeQueue();
  const done = [];
  q.register('t.hang', { lane: 'tally', timeoutMs: 30, run: () => new Promise(() => {}) });
  q.register('t.next', { lane: 'tally', run: () => done.push('next') });
  const h = q.enqueue({ kind: 't.hang', title: 'hang', payload: {} });
  q.enqueue({ kind: 't.next', title: 'next', payload: {} });
  await q.tick();
  const j = q.get(h.id);
  assert.equal(j.status, 'pending');
  assert.match(j.waitReason, /Connection problem: No result after/);
  assert.equal(j.attempts, 0);
  assert.deepEqual(done, ['next']);
});

test('real errors (Tally rejects the XML) fail after 3 tries; connection problems never fail', async () => {
  const q = makeQueue();
  assert.equal(q.getSettings().maxAttempts, 3, 'default: 3 tries');
  let ledgerCalls = 0;
  q.register('t.ledger', {
    lane: 'tally',
    run: () => {
      ledgerCalls += 1;
      throw new Error('Tally: Ledger "ABC Traders" does not exist!');
    },
  });
  let tallyCalls = 0;
  q.register('t.down', {
    lane: 'tally',
    run: () => {
      tallyCalls += 1;
      throw new Error('Cannot reach Tally at http://localhost:9000. Check that Tally is open.');
    },
  });
  const bad = q.enqueue({ kind: 't.ledger', title: 'ledger', payload: {} });
  const down = q.enqueue({ kind: 't.down', title: 'down', payload: {} });
  for (let i = 0; i < 12; i += 1) {
    await q.tick();
    advance(31 * 60_000); // past any retry gap
  }
  assert.equal(ledgerCalls, 3);
  assert.equal(q.get(bad.id).status, 'failed');
  assert.match(q.get(bad.id).lastError, /does not exist/);
  assert.ok(tallyCalls >= 12, 'tried again and again');
  const d = q.get(down.id);
  assert.equal(d.status, 'pending', 'never Failed');
  assert.equal(d.attempts, 0, 'no try counted');
  assert.match(d.waitReason, /Connection problem: Cannot reach Tally/);
  assert.equal(d.log.filter((l) => l.event === 'waiting').length, 1, 'logged once, not every time');
  assert.equal(d.nextAttemptAt - clock, -31 * 60_000 + 60_000, 'tried again every 1 minute (the setting)');
});

test('the retry gap for connection problems is a setting', async () => {
  const q = makeQueue();
  q.saveSettings({ waitRetryMinutes: 5 });
  q.register('t.wa', { lane: 'whatsapp', run: () => { throw new Error('Connection Closed'); } });
  const j = q.enqueue({ kind: 't.wa', title: 'wa', payload: {} });
  await q.tick();
  assert.equal(q.get(j.id).nextAttemptAt, clock + 5 * 60_000);
  assert.throws(() => q.saveSettings({ waitRetryMinutes: 0 }), /from 1 to 60/);
  assert.throws(() => q.saveSettings({ waitRetryMinutes: 1.5 }), /whole number/);
});

test('an action that Failed is not added again by automatic repeats (skipIfFailed)', async () => {
  const q = makeQueue();
  q.register('t.bad', { lane: 'tally', run: () => { throw new PermanentError('Number not on WhatsApp'); } });
  const a = q.enqueue({ kind: 't.bad', title: 'a', payload: {}, dedupeKey: 'k1', skipIfFailed: true });
  await q.tick();
  assert.equal(q.get(a.id).status, 'failed');
  const again = q.enqueue({ kind: 't.bad', title: 'a', payload: {}, dedupeKey: 'k1', skipIfFailed: true });
  assert.equal(again.id, a.id, 'no new job');
  const forced = q.enqueue({ kind: 't.bad', title: 'a', payload: {}, dedupeKey: 'k1' });
  assert.notEqual(forced.id, a.id, 'a deliberate action (e.g. rule edited) does add one');
});

test('settings are checked', () => {
  const q = makeQueue();
  assert.throws(() => q.saveSettings({ whatsappPerMinute: 0 }), /whole number from 1/);
  assert.equal(q.saveSettings({ whatsappPerMinute: 100, tallyPerMinute: 500 }).whatsappPerMinute, 100, 'a batch above 60 is allowed');
  q.saveSettings({ whatsappPerMinute: 10 });
  assert.throws(() => q.saveSettings({ maxAttempts: 2.5 }), /whole number/);
  assert.equal(q.saveSettings({ tallyPerMinute: 5 }).tallyPerMinute, 5);
});

test('old finished jobs are deleted after "keep days"', () => {
  const q = makeQueue();
  q.register('t.x', { lane: 'tally', run: () => 'ok' });
  const job = q.enqueue({ kind: 't.x', title: 'x', payload: {} });
  qstore.updateJob(job.id, { status: 'done', finishedAt: clock - 20 * 86_400_000 }, clock);
  makeQueue(); // start-up cleans
  assert.equal(qstore.getJob(job.id), null);
});

test('jobs are listed 10 per page, newest first, with the total', () => {
  const q = makeQueue();
  q.register('t.x', { lane: 'tally', run: () => 'ok' });
  for (let n = 1; n <= 23; n += 1) q.enqueue({ kind: 't.x', title: `job ${n}`, payload: {} });
  const p1 = q.page({ page: 1, pageSize: 10 });
  assert.equal(p1.total, 23);
  assert.equal(p1.pages, 3);
  assert.deepEqual(p1.jobs.map((j) => j.title).slice(0, 2), ['job 23', 'job 22']);
  const p3 = q.page({ page: 3, pageSize: 10 });
  assert.equal(p3.jobs.length, 3);
  assert.equal(p3.jobs.at(-1).title, 'job 1');
  assert.equal(q.page({ page: 9 }).page, 3, 'past the end -> the last page');
  assert.equal(q.page({ search: 'job 2' }).total, 5, 'filters apply to the total (job 2, 20-23)');
});

test('"Retry all failed" and "Try waiting now"', async () => {
  const q = makeQueue();
  let fail = true;
  q.register('t.f', { lane: 'tally', run: () => { if (fail) throw new PermanentError('bad'); return 'ok'; } });
  const a = q.enqueue({ kind: 't.f', title: 'a', payload: {} });
  const b = q.enqueue({ kind: 't.f', title: 'b', payload: {} });
  await q.tick();
  assert.equal(q.overview().counts.failed, 2);
  fail = false;
  assert.deepEqual(q.retryFailed(), { retried: 2, skipped: 0 });
  await q.tick();
  assert.equal(q.get(a.id).status, 'done');
  assert.equal(q.get(b.id).status, 'done');

  q.saveSettings({ waitRetryMinutes: 30 });
  q.register('t.w', { lane: 'whatsapp', resources: () => ({ whatsapp: 'acc9' }), run: () => 'sent' });
  const w = q.enqueue({ kind: 't.w', title: 'w', payload: {} });
  await q.tick();
  assert.equal(q.get(w.id).status, 'pending');
  ready.wa.add('acc9'); // connected again - no need to wait 30 minutes
  assert.deepEqual(q.runWaitingNow(), { checked: 1 });
  await q.tick();
  assert.equal(q.get(w.id).status, 'done');
});

test('settings: Tally requests per minute (default 30, 1 to 600)', () => {
  const q = new ActionQueue();
  assert.equal(q.getSettings().tallyRequestsPerMinute, 30);
  assert.equal(q.saveSettings({ tallyRequestsPerMinute: 10 }).tallyRequestsPerMinute, 10);
  assert.throws(() => q.saveSettings({ tallyRequestsPerMinute: 0 }), /Tally requests per minute/);
  assert.throws(() => q.saveSettings({ tallyRequestsPerMinute: 601 }), /Tally requests per minute/);
  q.saveSettings({ tallyRequestsPerMinute: 30 });
});

test('settings: Tally requests every N minutes (default 1, 1 to 60)', () => {
  const q = new ActionQueue();
  assert.equal(q.getSettings().tallyRequestsEveryMin, 1);
  assert.equal(q.saveSettings({ tallyRequestsEveryMin: 5 }).tallyRequestsEveryMin, 5);
  assert.throws(() => q.saveSettings({ tallyRequestsEveryMin: 61 }), /Tally requests: every/);
  q.saveSettings({ tallyRequestsEveryMin: 1 });
});

test('WaitError with retryAt: tried again at that time; without it after "waitRetryMinutes" (unchanged)', async () => {
  const q = makeQueue();
  const runs = { exact: 0, plain: 0 };
  let readyAt = null;
  q.register('t.exact', {
    lane: 'incoming',
    run: () => {
      runs.exact += 1;
      if (clock < readyAt) throw new WaitError('Not yet', { retryAt: readyAt });
      return 'read';
    },
  });
  q.register('t.plain', {
    lane: 'incoming',
    run: () => {
      runs.plain += 1;
      if (runs.plain === 1) throw new WaitError('Not yet');
      return 'ok';
    },
  });
  readyAt = clock + 5_000;
  const exact = q.enqueue({ kind: 't.exact', title: 'exact', payload: {} });
  const plain = q.enqueue({ kind: 't.plain', title: 'plain', payload: {} });
  await q.tick();
  assert.equal(q.get(exact.id).nextAttemptAt, readyAt);
  advance(5_000);
  await q.tick();
  assert.equal(q.get(exact.id).status, 'done', 'run at retryAt, not after a minute');
  assert.equal(q.get(plain.id).status, 'pending', 'no retryAt: still the usual 1 minute');
  advance(56_000);
  await q.tick();
  assert.equal(q.get(plain.id).status, 'done');
});

test('runBy: the same waiting action is moved up, never later', async () => {
  const q = makeQueue();
  let readyAt = clock + 30_000;
  q.register('t.read', { lane: 'incoming', run: () => { if (clock < readyAt) throw new WaitError('Not yet', { retryAt: readyAt }); return 'read'; } });
  const job = q.enqueue({ kind: 't.read', title: 'read', payload: {}, dedupeKey: 'k' });
  await q.tick();
  assert.equal(q.get(job.id).nextAttemptAt, readyAt);
  q.enqueue({ kind: 't.read', title: 'read', payload: {}, dedupeKey: 'k', runBy: clock + 60_000 });
  assert.equal(q.get(job.id).nextAttemptAt, readyAt, 'not moved later');
  readyAt = clock + 5_000;
  const again = q.enqueue({ kind: 't.read', title: 'read', payload: {}, dedupeKey: 'k', runBy: readyAt });
  assert.equal(again.id, job.id, 'still one job');
  assert.equal(q.get(job.id).nextAttemptAt, readyAt);
  advance(5_000);
  await q.tick();
  assert.equal(q.get(job.id).status, 'done');
});
