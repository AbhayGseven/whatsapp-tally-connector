import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TallyLog, describeRequest, MAX_ENTRIES } from '../../electron/services/voucherApproval/tallyLog.js';
import { approveXml, changedVouchersRequest } from '../../electron/services/voucherApproval/tallyVouchers.js';
import { createTallyClient } from '../../electron/services/tallyApi.js';

const config = { host: 'localhost', port: 9000 };
const answer = (text, status = 200) => async () => new Response(text, { status });

test('describeRequest: plain words, voucher type, dates and filter', () => {
  const scan = describeRequest(changedVouchersRequest('ABC & Co', 10, { optionalOnly: true, voucherType: 'Sales', range: { from: '20260401', to: '20270331' } }));
  assert.equal(scan.name, 'Scan: Optional vouchers (first scan)');
  assert.equal(scan.requestId, 'WATCVaChanged');
  assert.equal(scan.company, 'ABC & Co');
  assert.equal(scan.voucherType, 'Sales');
  assert.equal(scan.dates, '01-04-2026 to 31-03-2027');
  assert.match(scan.filter, /\$AlterID > 10 AND \$IsOptional/);
  assert.equal(describeRequest(changedVouchersRequest('ABC', 0)).dates, 'All dates');
  const approve = describeRequest(approveXml('ABC', { masterId: 5, date: '20260402', voucherType: 'Sales' }));
  assert.equal(approve.name, 'Approve: make voucher Regular');
  assert.equal(approve.voucherType, 'Sales');
});

test('log: an answer with vouchers is OK; the client still gets the same answer', async () => {
  const log = new TallyLog();
  const xml = '<ENVELOPE><DATA><VOUCHER><GUID>g1</GUID></VOUCHER><VOUCHER><GUID>g2</GUID></VOUCHER></DATA></ENVELOPE>';
  const client = createTallyClient({ fetch: log.wrapFetch(answer(xml)) });
  assert.equal(await client.postXml(config, changedVouchersRequest('ABC', 0, { voucherType: 'Sales' })), xml);
  const [entry] = log.list();
  assert.equal(entry.status, 'ok');
  assert.equal(entry.summary, '2 voucher(s)');
  assert.equal(entry.voucherType, 'Sales');
  assert.ok(entry.ms >= 0 && entry.bytes === xml.length);
  assert.equal(entry.request, undefined, 'the list has no XML');
  const full = log.get(entry.id);
  assert.match(full.request, /WATCVaChanged/);
  assert.equal(full.response, xml);
});

test('log: Tally error, HTTP error and no answer are marked', async () => {
  const log = new TallyLog();
  await createTallyClient({ fetch: log.wrapFetch(answer('<ENVELOPE><LINEERROR>Could not find Company</LINEERROR></ENVELOPE>')) }).postXml(config, '<ENVELOPE/>');
  await assert.rejects(createTallyClient({ fetch: log.wrapFetch(answer('x', 500)) }).postXml(config, '<ENVELOPE/>'));
  const slow = async (_url, { signal }) =>
    new Promise((_r, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('t'), { name: 'TimeoutError' }))));
  await assert.rejects(createTallyClient({ fetch: log.wrapFetch(slow), timeoutMs: 20 }).postXml(config, '<ENVELOPE/>'));
  const [timeout, http, tally] = log.list();
  assert.equal(tally.status, 'tally-error');
  assert.equal(tally.error, 'Could not find Company');
  assert.equal(http.status, 'error');
  assert.equal(timeout.status, 'timeout');
});

test('log: per company, newest first, at most MAX_ENTRIES, clear', async () => {
  const log = new TallyLog();
  const fetch = log.wrapFetch(answer('<ENVELOPE></ENVELOPE>'));
  await fetch('http://x', { method: 'POST', body: changedVouchersRequest('ABC', 0) });
  await fetch('http://x', { method: 'POST', body: changedVouchersRequest('XYZ', 0) });
  await fetch('http://x', { method: 'GET' });
  assert.deepEqual(log.list({ company: 'abc' }).map((e) => e.company), ['', 'ABC'], "own company's and those without one");
  for (let i = 0; i < MAX_ENTRIES + 5; i += 1) await fetch('http://x', { method: 'GET' });
  assert.equal(log.list().length, MAX_ENTRIES);
  log.clear();
  assert.equal(log.list().length, 0);
});
