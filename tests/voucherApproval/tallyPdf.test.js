import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTallyPdf, printRequest, cleanPrintHtml, combinePrintHtml, PRINT_SCALE } from '../../electron/services/voucherApproval/tallyPdf.js';

const cfg = { host: 'localhost', port: 9000 };

// Shape of TallyPrime's real answer (trimmed).
const TALLY_HTML = `<HTML charset="utf-16">
<HEAD>
</HEAD>
<BODY BGCOLOR="#ffffff">
<TABLE CellSpacing="0" CellPadding="0" border="0" Width="1108" bgcolor="#2a67b1" style="color:white;">
<TR><TH ALIGN="LEFT">Accounting Voucher Display</TH></TR></TABLE>
<TABLE><TR><TD>Test</TD><TD>Invoice No.</TD><TD>1</TD></TR>
<TR><TD>Amount Chargeable (in words)</TD><TD>INR Ten Thousand Only</TD></TR>
<TR><TD>Authorised Signatory</TD></TR></TABLE></BODY></HTML>`;

test('request: Tally\'s Printed Invoice for one voucher, as HTML, no TDL needed', () => {
  const xml = printRequest('Test & Co', 7);
  assert.match(xml, /<SVEXPORTFORMAT>\$\$SysName:HTML<\/SVEXPORTFORMAT>/);
  assert.match(xml, /<USE>Printed Invoice<\/USE><OBJECT>Voucher : "ID:7"<\/OBJECT>/);
  assert.match(xml, /<SVCURRENTCOMPANY>Test &amp; Co<\/SVCURRENTCOMPANY>/);
  assert.doesNotMatch(xml, /<USE>Voucher<\/USE>/, 'the plain Voucher report blocks Tally: never used');
  assert.throws(() => printRequest('Test', null), /no MasterID/);
});

test('Tally\'s screen title bar is removed; the invoice content is kept', () => {
  const html = cleanPrintHtml(TALLY_HTML);
  assert.doesNotMatch(html, /Accounting Voucher Display/);
  assert.match(html, /Invoice No\./);
  assert.match(html, /INR Ten Thousand Only/);
  assert.match(html, /@page \{ size: A4/);
});

test('not an invoice print / Tally error -> clear error', () => {
  assert.throws(() => cleanPrintHtml('<ENVELOPE><LINEERROR>Voucher not found</LINEERROR></ENVELOPE>'), /did not return the invoice print: Voucher not found/);
  assert.throws(() => cleanPrintHtml('<HTML><BODY>Something else</BODY></HTML>'), /not an invoice print/);
});

test('export: Tally HTML -> render to the PDF file, scaled to A4', async () => {
  const rendered = [];
  const client = { postXml: async () => TALLY_HTML };
  const pdf = createTallyPdf(client, async (html, file, opts) => rendered.push({ html, file, opts }));
  await pdf.export(cfg, 'Test', { masterId: 1, voucherType: 'Payment' }, 'C:/x/APR-000001.pdf');
  assert.equal(rendered.length, 1);
  assert.equal(rendered[0].file, 'C:/x/APR-000001.pdf');
  assert.equal(rendered[0].opts.scale, PRINT_SCALE);
  assert.match(rendered[0].html, /Authorised Signatory/);
});

test('requests to Tally go one at a time', async () => {
  let active = 0;
  let maxActive = 0;
  const client = {
    postXml: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 50));
      active -= 1;
      return TALLY_HTML;
    },
  };
  const pdf = createTallyPdf(client, async () => {});
  await Promise.all([1, 2, 3].map((n) => pdf.export(cfg, 'Test', { masterId: n }, `f${n}.pdf`)));
  assert.equal(maxActive, 1);
});

test('exportMany: several invoice prints in ONE PDF, one per page; a failed one is left out', async () => {
  const rendered = [];
  const client = {
    postXml: async (_cfg, body) => (body.includes('"ID:2"') ? '<ENVELOPE><LINEERROR>Voucher not found</LINEERROR></ENVELOPE>' : TALLY_HTML.replace('INR Ten', `INR #${body.match(/ID:(\d+)/)[1]}`)),
  };
  const pdf = createTallyPdf(client, async (html, file, opts) => rendered.push({ html, file, opts }));
  const r = await pdf.exportMany(cfg, 'Test', [{ masterId: 1 }, { masterId: 2 }, { masterId: 3 }], 'C:/x/bills.pdf');
  assert.equal(r.file, 'C:/x/bills.pdf');
  assert.deepEqual(r.results.map((x) => x.ok), [true, false, true]);
  assert.match(r.results[1].error, /Voucher not found/);
  assert.equal(rendered.length, 1, 'one PDF');
  assert.match(rendered[0].html, /INR #1[\s\S]*page-break-before: always[\s\S]*INR #3/);
  assert.equal((rendered[0].html.match(/<BODY/gi) ?? []).length, 1, 'one document');
  const none = await pdf.exportMany(cfg, 'Test', [{ masterId: 2 }], 'C:/x/none.pdf');
  assert.equal(none.file, null);
  assert.equal(rendered.length, 1, 'nothing rendered when no print came back');
  assert.match(combinePrintHtml([cleanPrintHtml(TALLY_HTML)]), /@page \{ size: A4/);
});
