import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  changedVouchersRequest,
  createVoucherSource,
  fullVoucherRequest,
  maxAlterIdRequest,
  vouchersByGuidRequest,
} from '../../electron/services/voucherApproval/tallyVouchers.js';

const range = { from: '20260401', to: '20270331' };
const dates = (xml) => [xml.match(/<SVFROMDATE[^>]*>(\d+)</)[1], xml.match(/<SVTODATE[^>]*>(\d+)</)[1]];

test('requests: all dates without a range, the range when set (one side may be open)', () => {
  assert.deepEqual(dates(changedVouchersRequest('ABC', 0)), ['19000101', '20991231']);
  assert.deepEqual(dates(changedVouchersRequest('ABC', 5, { optionalOnly: true, voucherType: 'Sales', range })), ['20260401', '20270331']);
  assert.deepEqual(dates(maxAlterIdRequest('ABC', { range })), ['20260401', '20270331']);
  assert.deepEqual(dates(vouchersByGuidRequest('ABC', ['g1'], { range: { from: '20260401', to: null } })), ['20260401', '20991231']);
  assert.deepEqual(dates(fullVoucherRequest('ABC', 'g1', { range: { from: null, to: '20270331' } })), ['19000101', '20270331']);
  assert.match(changedVouchersRequest('ABC', 0, { range }), /<SVFROMDATE TYPE="Date">/);
});

const voucherXml = (guid) =>
  `<ENVELOPE><DATA><VOUCHER><GUID>${guid}</GUID><ALTERID>3</ALTERID><ISOPTIONAL>Yes</ISOPTIONAL></VOUCHER></DATA></ENVELOPE>`;

// A fake Tally: g-in is dated inside the range, g-out outside it, g-gone does not exist.
function fakeTally() {
  const sent = [];
  const client = {
    postXml: async (_config, xml) => {
      sent.push(xml);
      const inRange = dates(xml)[0] === '20260401';
      const found = ['g-in', 'g-out'].filter((g) => xml.includes(`"${g}"`) && (g === 'g-in' || !inRange));
      return `<ENVELOPE><DATA>${found.map((g) => voucherXml(g).replace(/<\/?ENVELOPE>|<\/?DATA>/g, '')).join('')}</DATA></ENVELOPE>`;
    },
  };
  return { client, sent };
}

test('source: uses the company range only - a voucher outside it is never looked for over all dates', async () => {
  const { client, sent } = fakeTally();
  const source = createVoucherSource(client, { rangeFor: (name) => (name === 'ABC' ? range : null) });
  const found = await source.existing({}, 'ABC', ['g-in', 'g-out', 'g-gone']);
  assert.deepEqual([...found.keys()], ['g-in']);
  assert.equal(sent.length, 1, 'one request, in the range only');
  assert.deepEqual(dates(sent[0]), ['20260401', '20270331']);

  sent.length = 0;
  assert.equal(await source.full({}, 'ABC', 'g-out'), null, 'not in the range: not read again over all dates');
  assert.equal(sent.length, 1);
  sent.length = 0;
  assert.equal((await source.full({}, 'ABC', 'g-in')).guid, 'g-in');
  assert.equal(sent.length, 1, 'found in the range: no second request');
});

test('source: no range set - one request over all dates, as before', async () => {
  const { client, sent } = fakeTally();
  const source = createVoucherSource(client);
  const found = await source.existing({}, 'XYZ', ['g-in', 'g-gone']);
  assert.deepEqual([...found.keys()], ['g-in']);
  assert.equal(sent.length, 1);
  assert.deepEqual(dates(sent[0]), ['19000101', '20991231']);
  assert.equal(await source.full({}, 'XYZ', 'g-gone'), null);
  assert.equal(sent.length, 2);
});

test('source: a voucher type uses its own range, else the company range', async () => {
  const sent = [];
  const client = { postXml: async (_c, xml) => (sent.push(xml), '<ENVELOPE><DATA></DATA></ENVELOPE>') };
  const ranges = { Sales: { from: '20260401', to: '20270331' } };
  const source = createVoucherSource(client, { rangeFor: (_name, type) => ranges[type] ?? { from: '20250101', to: null } });
  await source.changedSince({}, 'ABC', 0, { voucherType: 'Sales' });
  await source.changedSince({}, 'ABC', 0, { voucherType: 'Payment' });
  await source.maxAlterId({}, 'ABC', { voucherType: 'Sales' });
  assert.deepEqual(dates(sent[0]), ['20260401', '20270331']);
  assert.deepEqual(dates(sent[1]), ['20250101', '20991231']);
  assert.deepEqual(dates(sent[2]), ['20260401', '20270331']);
  assert.match(sent[2], /<TYPE>Vouchers : VoucherType<\/TYPE><CHILDOF>"Sales"<\/CHILDOF>/, 'max AlterID of the type only');
});

test('Child Of: a known voucher type reads only that type; the whole company is never read', async () => {
  const req = changedVouchersRequest('ABC', 7, { voucherType: 'Sales' });
  assert.match(req, /<TYPE>Vouchers : VoucherType<\/TYPE><CHILDOF>"Sales"<\/CHILDOF>/);
  assert.doesNotMatch(req, /\$VoucherTypeName/, 'no type test on every voucher any more');
  assert.match(changedVouchersRequest('ABC', 7), /<TYPE>Voucher<\/TYPE>/, 'no type: the whole company as before');

  // g-moved is now a Journal in Tally: not in the Sales list, and the whole company is not read.
  const sent = [];
  const client = {
    postXml: async (_c, xml) => {
      sent.push(xml);
      const inSales = xml.includes('<CHILDOF>"Sales"</CHILDOF>');
      return inSales ? '<ENVELOPE><DATA></DATA></ENVELOPE>' : `<ENVELOPE><DATA>${voucherXml('g-moved').replace(/<\/?ENVELOPE>|<\/?DATA>/g, '')}</DATA></ENVELOPE>`;
    },
  };
  const source = createVoucherSource(client);
  const found = await source.existing({}, 'ABC', ['g-moved'], { voucherType: 'Sales' });
  assert.ok(!found.has('g-moved'));
  assert.equal(await source.full({}, 'ABC', 'g-moved', { voucherType: 'Sales' }), null);
  assert.equal(sent.length, 2, 'one request each, no second read');
  assert.ok(sent.every((x) => x.includes('<CHILDOF>"Sales"</CHILDOF>') && !x.includes('<TYPE>Voucher</TYPE>')));
});

test('PDF voucher read: only its type, in the current year', async () => {
  const { voucherForPrintRequest } = await import('../../electron/services/voucherApproval/voucherPrint.js');
  const req = voucherForPrintRequest('ABC', 245, 'Sales', range);
  assert.deepEqual(dates(req), ['20260401', '20270331']);
  assert.match(req, /<CHILDOF>"Sales"<\/CHILDOF>/);
});

test('Tally invoice print: the current year dates, not 1900-2099', async () => {
  const { printRequest } = await import('../../electron/services/voucherApproval/tallyPdf.js');
  assert.deepEqual(dates(printRequest('ABC', 245, range)), ['20260401', '20270331']);
});
