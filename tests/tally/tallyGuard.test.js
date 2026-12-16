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
