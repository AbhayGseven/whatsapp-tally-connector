import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TallyGuard } from '../../electron/services/tallyGuard.js';
import { createTallyClient, TallyError } from '../../electron/services/tallyApi.js';

const config = { host: 'localhost', port: 9000 };
const fast = { gapMs: 0, pingTimeoutMs: 50 };

test('guard: one request at a time - the second starts after the first answered', async () => {
  const events = [];
  let release;
  const fetch = async (_url, { body }) => {
    events.push(`start ${body}`);
    if (body === 'A') await new Promise((r) => (release = r));
    events.push(`end ${body}`);
    return new Response(`<R>${body}</R>`);
  };
  const client = createTallyClient({ fetch: new TallyGuard(fast).wrapFetch(fetch) });
  const a = client.postXml(config, 'A');
  const b = client.postXml(config, 'B');
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(events, ['start A'], 'B waits');
  release();
  assert.equal(await a, '<R>A</R>');
  assert.equal(await b, '<R>B</R>');
  assert.deepEqual(events, ['start A', 'end A', 'start B', 'end B']);
});

test('guard: after a timeout nothing heavy is sent until Tally answers a light check', async () => {
  const sent = [];
  let tallyBusy = true;
  const fetch = async (_url, options) => {
    sent.push(options.method === 'GET' ? 'GET' : options.body);
    if (tallyBusy) {
      return new Promise((_r, reject) =>
        options.signal.addEventListener('abort', () => reject(Object.assign(new Error('t'), { name: 'TimeoutError' }))),
      );
    }
    return new Response('<R>ok</R>');
  };
  const guard = new TallyGuard(fast);
  const client = createTallyClient({ fetch: guard.wrapFetch(fetch), timeoutMs: 30 });
  await assert.rejects(client.postXml(config, 'BIG-1'), /did not answer/);
  assert.equal(guard.busy, true);
  await assert.rejects(client.postXml(config, 'BIG-2'), (e) => e instanceof TallyError && /still busy/.test(e.message));
  assert.deepEqual(sent, ['BIG-1', 'GET'], 'BIG-2 was never sent to the busy Tally');
  tallyBusy = false;
  assert.equal(await client.postXml(config, 'BIG-3'), '<R>ok</R>');
  assert.deepEqual(sent, ['BIG-1', 'GET', 'GET', 'BIG-3']);
  assert.equal(guard.busy, false);
});

test('guard: a failed request does not block the next one', async () => {
  let n = 0;
  const fetch = async () => {
    n += 1;
    if (n === 1) throw new Error('connection refused');
    return new Response('<R>ok</R>');
  };
  const client = createTallyClient({ fetch: new TallyGuard(fast).wrapFetch(fetch) });
  await assert.rejects(client.postXml(config, 'A'), /Cannot reach Tally/);
  assert.equal(await client.postXml(config, 'B'), '<R>ok</R>');
});

test('speed limit: at most N requests in any 60 s, the rest wait their turn (setting read every time)', async () => {
  let clock = 0;
  const sleeps = [];
  let limit = 3;
  const guard = new TallyGuard({
    gapMs: 0,
    requestsPerMinute: () => limit,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
  });
  const sentAt = [];
  const fetch = guard.wrapFetch(async () => {
    sentAt.push(clock);
    clock += 10;
    return new Response('<ENVELOPE/>');
  });
  for (let i = 0; i < 5; i++) await fetch('http://t', { method: 'POST' });
  assert.deepEqual(sentAt.slice(0, 3), [0, 10, 20], 'the first 3 at once');
  assert.equal(sentAt[3], 60_000, 'the 4th when the 1st is 60 s old');
  assert.equal(sentAt[4], 60_010);

  limit = 100; // a changed setting applies to the next request
  const before = sleeps.length;
  await fetch('http://t', { method: 'POST' });
  assert.equal(sleeps.length, before, 'no wait under the new limit');
});

test('speed limit: the wait does not use up the request time (own timer from sending)', async () => {
  let clock = 0;
  const guard = new TallyGuard({ gapMs: 0, requestsPerMinute: () => 1, requestTimeoutMs: 5_000, now: () => clock, sleep: async (ms) => (clock += ms) });
  const signals = [];
  const fetch = guard.wrapFetch(async (_url, opts) => (signals.push(opts.signal), new Response('ok')));
  const callerSignal = AbortSignal.abort(); // the caller's timer already ran out while waiting
  await fetch('http://t', { method: 'POST' });
  const res = await fetch('http://t', { method: 'POST', signal: callerSignal });
  assert.equal(await res.text(), 'ok', 'sent anyway, with its own timer');
  assert.notEqual(signals[1], callerSignal);
  assert.equal(signals[1].aborted, false);
});

test('speed limit: a batch every N minutes (e.g. 2 every 5 min)', async () => {
  let clock = 0;
  const guard = new TallyGuard({ gapMs: 0, requestsPerMinute: () => 2, requestWindowMinutes: () => 5, now: () => clock, sleep: async (ms) => (clock += ms) });
  const sentAt = [];
  const fetch = guard.wrapFetch(async () => (sentAt.push(clock), new Response('ok')));
  for (let i = 0; i < 3; i++) await fetch('http://t', { method: 'POST' });
  assert.deepEqual(sentAt, [0, 0, 300_000], 'the 3rd waits until the 1st is 5 min old');
});
