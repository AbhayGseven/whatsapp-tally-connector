import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NetClock, computerClock } from '../../electron/services/netClock.js';
import { currentFinancialYear } from '../../electron/services/voucherApproval/index.js';

const answer = (date) => async () => ({ headers: { get: (name) => (name.toLowerCase() === 'date' ? date : null) } });

test('internet date: a computer set to a wrong year still gets the right financial year', async () => {
  const urls = [];
  const clock = new NetClock({ urls: ['https://a.example'], fetch: async (url, opts) => (urls.push([url, opts.method]), answer('Wed, 16 Dec 2026 09:30:00 GMT')()) });
  await clock.refresh();
  assert.equal(clock.status().source, 'internet');
  assert.deepEqual(urls, [['https://a.example', 'HEAD']]);
  const now = clock.now();
  assert.ok(Math.abs(now.getTime() - Date.parse('2026-12-16T09:30:00Z')) < 5000);
  assert.deepEqual(currentFinancialYear(now), { from: '20260401', to: '20270331' });
});

test('internet date: the next site is tried; no internet -> this computer date', async () => {
  let calls = 0;
  const clock = new NetClock({
    urls: ['https://down.example', 'https://ok.example'],
    fetch: async (url) => {
      calls += 1;
      if (url.includes('down')) throw new Error('offline');
      return answer('Sat, 01 Apr 2028 06:00:00 GMT')();
    },
  });
  await clock.refresh();
  assert.equal(calls, 2);
  assert.deepEqual(currentFinancialYear(clock.now()), { from: '20280401', to: '20290331' });

  const offline = new NetClock({ urls: ['https://x.example'], fetch: async () => { throw new Error('offline'); } });
  await offline.refresh();
  assert.equal(offline.status().source, 'computer');
  assert.ok(Math.abs(offline.now().getTime() - Date.now()) < 1000);
});

test('internet date: a missing or silly Date header is not used; the answer is kept for hours', async () => {
  const bad = new NetClock({ urls: ['https://x.example'], fetch: answer('Thu, 01 Jan 1970 00:00:00 GMT') });
  await bad.refresh();
  assert.equal(bad.status().source, 'computer');

  let calls = 0;
  const clock = new NetClock({ urls: ['https://x.example'], fetch: async () => (calls++, answer('Wed, 16 Dec 2026 09:30:00 GMT')()) });
  await clock.refresh();
  await clock.refresh();
  await Promise.all([clock.refresh({ force: true }), clock.refresh({ force: true })]);
  assert.equal(calls, 2, 'cached, and two at once ask only once');
});

test('computer clock: this computer date, no request', async () => {
  assert.equal((await computerClock.refresh()).source, 'computer');
  assert.ok(Math.abs(computerClock.now().getTime() - Date.now()) < 1000);
});
