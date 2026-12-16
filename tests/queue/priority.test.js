// Action queue order (migration 50): priorities, fair turns between API keys, an instant
// job jumping a running pass, one speed limit per number across priorities and restarts,
// bulk jobs moving up after 30 minutes, position / estimate, and speed with 20,000 jobs.
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { openTempDb } from '../helpers/tempDb.js';
import { getDb } from '../../electron/services/database.js';
import { ActionQueue } from '../../electron/services/queue/index.js';
import * as qstore from '../../electron/services/queue/store.js';

let clock = 1_000_000;
const advance = (ms) => (clock += ms);
const ready = { wa: new Set() };
let sent;

function makeQueue() {
  const q = new ActionQueue();
  q.init({
    now: () => clock,
    start: false,
    whatsappReady: (id) => (ready.wa.has(id) ? null : `Waiting for WhatsApp: ${id} is not connected.`),
  });
  const run = (p) => {
    sent.push(p.n);
    return p.during?.();
  };
  const res = (p) => ({ whatsapp: p.acc ?? 'acc1' });
  q.register('t.instant', { lane: 'whatsapp', priority: 1, resources: res, run });
  q.register('t.normal', { lane: 'whatsapp', priority: 2, resources: res, run });
  q.register('t.bulk', { lane: 'whatsapp', priority: 3, resources: res, run });
  return q;
}
const add = (q, kind, n, extra = {}) => q.enqueue({ kind: `t.${kind}`, title: String(n), payload: { n, acc: extra.acc }, fairKey: extra.key ?? null });

before(() => openTempDb());
beforeEach(() => {
  getDb().exec('DELETE FROM action_queue');
  qstore.saveSettings({ ...qstore.DEFAULT_SETTINGS, whatsappPerMinute: 1000 });
  ready.wa = new Set(['acc1', 'acc2']);
  sent = [];
  clock += 3_600_000;
});

test('instant before normal before bulk; first in, first out inside a level', async () => {
  const q = makeQueue();
  add(q, 'bulk', 'b1');
  add(q, 'normal', 'n1');
  add(q, 'bulk', 'b2');
  add(q, 'instant', 'i1');
  add(q, 'normal', 'n2');
  add(q, 'instant', 'i2');
  await q.tick();
  assert.deepEqual(sent, ['i1', 'i2', 'n1', 'n2', 'b1', 'b2']);
});

test('API keys take turns: a later key does not wait for a big backlog', async () => {
  const q = makeQueue();
  for (let i = 1; i <= 5; i += 1) add(q, 'normal', `A${i}`, { key: 'key:A' });
  add(q, 'normal', 'B1', { key: 'key:B' });
  add(q, 'normal', 'B2', { key: 'key:B' });
  await q.tick();
  assert.deepEqual(sent, ['A1', 'B1', 'A2', 'B2', 'A3', 'A4', 'A5'], 'each key keeps its own order');
});

test('a key sending all the time does not starve a key with a backlog', async () => {
  const q = makeQueue();
  qstore.saveSettings({ whatsappPerMinute: 1 });
  for (let i = 1; i <= 4; i += 1) add(q, 'normal', `A${i}`, { key: 'key:A' });
  for (let round = 1; round <= 8; round += 1) {
    add(q, 'normal', `B${round}`, { key: 'key:B' }); // B adds one every minute
    await q.tick();
    advance(61_000);
  }
  const a = sent.filter((n) => n.startsWith('A'));
  assert.deepEqual(a, ['A1', 'A2', 'A3', 'A4'], 'A still got every other turn, in order');
  assert.equal(sent.length, 8);
});

test('an instant job added during a long pass runs next, not after the pass', async () => {
  const q = makeQueue();
  let added = false;
  q.enqueue({
    kind: 't.normal',
    title: 'n1',
    payload: { n: 'n1' },
    fairKey: 'key:A',
  });
  for (let i = 2; i <= 20; i += 1) add(q, 'normal', `n${i}`, { key: 'key:A' });
  // n1 adds an AI reply while it is being sent
  q.register('t.normal', {
    lane: 'whatsapp',
    priority: 2,
    resources: () => ({ whatsapp: 'acc1' }),
    run: (p) => {
      sent.push(p.n);
      if (!added) {
        added = true;
        add(q, 'instant', 'reply');
      }
    },
  });
  await q.tick();
  assert.equal(sent[0], 'n1');
  assert.equal(sent[1], 'reply', 'the reply jumped the 19 waiting API messages');
  assert.equal(sent.length, 21);
});

test('one speed limit per number covers all priorities', async () => {
  const q = makeQueue();
  qstore.saveSettings({ whatsappPerMinute: 3 });
  add(q, 'bulk', 'b1');
  add(q, 'bulk', 'b2');
  add(q, 'normal', 'n1');
  add(q, 'normal', 'n2');
  add(q, 'instant', 'i1');
  add(q, 'instant', 'i2');
  await q.tick();
  assert.deepEqual(sent, ['i1', 'i2', 'n1'], 'three in the minute, whatever their priority');
  advance(30_000);
  await q.tick();
  assert.equal(sent.length, 3);
  advance(31_000);
  await q.tick();
  assert.deepEqual(sent, ['i1', 'i2', 'n1', 'n2', 'b1', 'b2']);
});

test('after a restart the speed limit still counts what was sent this minute', async () => {
  qstore.saveSettings({ whatsappPerMinute: 3 });
  const first = makeQueue();
  for (let i = 1; i <= 4; i += 1) add(first, 'normal', `n${i}`);
  await first.tick();
  assert.equal(sent.length, 3);
  first.stop();
  const second = makeQueue(); // the app started again
  add(second, 'instant', 'reply');
  await second.tick();
  assert.equal(sent.length, 3, 'no extra burst after the restart');
  advance(61_000);
  await second.tick();
  assert.deepEqual(sent.slice(3), ['reply', 'n4']);
});

test('a bulk job waiting over 30 minutes moves up to normal, never above instant', async () => {
  const q = makeQueue();
  qstore.saveSettings({ whatsappPerMinute: 1 });
  add(q, 'bulk', 'old-reminder');
  ready.wa.delete('acc1'); // nothing can be sent for a while
  await q.tick();
  advance(31 * 60_000);
  ready.wa.add('acc1');
  add(q, 'normal', 'api', { key: 'key:A' });
  add(q, 'instant', 'reply');
  qstore.saveSettings({ whatsappPerMinute: 10 });
  getDb().exec('UPDATE action_queue SET next_attempt_at = 0');
  await q.tick();
  assert.deepEqual(sent, ['reply', 'old-reminder', 'api']);
  const moved = q.list({}).find((j) => j.title === 'old-reminder');
  assert.equal(moved.priority, 2);
  assert.equal(moved.aged, true);
  assert.ok(q.get(moved.id).log.some((l) => /moved up/.test(l.detail ?? '')));
});

test('a flood on one number does not delay another number', async () => {
  const q = makeQueue();
  qstore.saveSettings({ whatsappPerMinute: 2 });
  for (let i = 1; i <= 10; i += 1) add(q, 'normal', `a${i}`, { key: 'key:A' });
  add(q, 'normal', 'other', { acc: 'acc2', key: 'key:A' });
  await q.tick();
  assert.ok(sent.includes('other'));
  assert.equal(sent.filter((n) => n.startsWith('a')).length, 2);
});

test('position: jobs ahead on the number (all priorities) and an estimated send time', async () => {
  const q = makeQueue();
  qstore.saveSettings({ whatsappPerMinute: 2 });
  const jobs = [];
  for (let i = 1; i <= 5; i += 1) jobs.push(add(q, 'normal', `n${i}`, { key: 'key:A' }));
  add(q, 'instant', 'reply');
  add(q, 'normal', 'elsewhere', { acc: 'acc2', key: 'key:A' });
  const p = q.position(jobs[4].id);
  assert.equal(p.ahead, 5, '4 normal + 1 instant on the same number');
  // 2 now, 2 in the next minute, 2 in the one after: n5 is in the third minute
  assert.equal(p.estimatedAt, clock + 120_000);
  assert.equal(p.waitingReason, null);
  ready.wa.delete('acc1');
  const off = q.position(jobs[4].id);
  assert.equal(off.estimatedAt, null, 'no time while the number cannot send');
  assert.match(off.waitingReason, /not connected/);
  assert.equal(q.countWaiting({ accountId: 'acc1' }), 6);
  assert.equal(q.countWaiting({ accountId: 'acc1', fairKey: 'key:A' }), 5);
});

test('speed with 20,000 waiting jobs', () => {
  const q = makeQueue();
  const db = getDb();
  db.exec('BEGIN');
  for (let i = 0; i < 20_000; i += 1) {
    qstore.insertJob(
      { kind: 't.normal', lane: 'whatsapp', feature: 'whatsapp_api', title: 'x', payload: { n: i }, priority: 2, resource: 'wa:acc1', fairKey: `key:K${i % 3}`, fairRank: Math.floor(i / 3) + 1 },
      clock,
    );
  }
  db.exec('COMMIT');
  db.exec(`UPDATE action_queue SET next_attempt_at = ${clock + 60_000} WHERE id % 2 = 0`); // half waiting on the limit
  // median of the runs: other test files run at the same time and slow single runs down
  const time = (fn, runs = 21) => {
    const ms = [];
    for (let i = 0; i < runs; i += 1) {
      const start = process.hrtime.bigint();
      fn();
      ms.push(Number(process.hrtime.bigint() - start) / 1e6);
    }
    return ms.sort((a, b) => a - b)[Math.floor(runs / 2)];
  };
  const pick = time(() => qstore.dueJobs('whatsapp', clock));
  const enqueue = time(() => add(q, 'normal', 'new', { key: 'key:K1' }));
  const count = time(() => q.countWaiting({ accountId: 'acc1', feature: 'whatsapp_api', fairKey: 'key:K1' }));
  const last = qstore.listJobs({ limit: 1 })[0];
  const position = time(() => q.position(last.id));
  console.log(`20,000 jobs: next job ${pick.toFixed(2)} ms, add ${enqueue.toFixed(2)} ms, count ${count.toFixed(2)} ms, position ${position.toFixed(2)} ms`);
  // Alone these take about 6 / 2 / 0.6 / 12 ms; a missing index would take hundreds.
  assert.ok(pick < 40, `picking the next jobs took ${pick} ms`);
  assert.ok(enqueue < 15, `adding a job took ${enqueue} ms`);
  assert.ok(count < 15, `counting took ${count} ms`);
  assert.ok(position < 50, `position took ${position} ms`);
});
