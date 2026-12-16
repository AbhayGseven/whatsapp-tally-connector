// The Tally license (serial number) read with an inline TDL report.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LICENSE_REQUEST, createTallyClient, parseLicense } from '../../electron/services/tallyApi.js';

test('reads the serial number from Tally', async () => {
  const sent = [];
  const client = createTallyClient({
    fetch: async (url, init) => {
      sent.push(init.body);
      return { ok: true, arrayBuffer: async () => new TextEncoder().encode('<ENVELOPE><SERIALNUMBER>712345678</SERIALNUMBER><ACCOUNTID>acc@x.com</ACCOUNTID></ENVELOPE>') };
    },
  });
  assert.deepEqual(await client.readLicense({ host: 'localhost', port: 9000 }), { serial: '712345678', accountId: 'acc@x.com' });
  assert.equal(sent[0], LICENSE_REQUEST);
  assert.match(LICENSE_REQUEST, /\$\$LicenseInfo:SerialNumber/);
});

test('educational / unlicensed Tally has no serial', () => {
  assert.equal(parseLicense('<ENVELOPE><SERIALNUMBER>0</SERIALNUMBER></ENVELOPE>').serial, null);
  assert.equal(parseLicense('<ENVELOPE><SERIALNUMBER></SERIALNUMBER></ENVELOPE>').serial, null);
  assert.equal(parseLicense('<ENVELOPE></ENVELOPE>').serial, null);
  assert.equal(parseLicense('<ENVELOPE><SERIALNUMBER> 712 345 678 </SERIALNUMBER></ENVELOPE>').serial, '712345678');
});

test('parseLicense reads the collection reply TallyPrime sends', () => {
  const xml = `<ENVELOPE><BODY><DATA><COLLECTION>
    <WATCLICENSEINFO NAME="WATCLicenseInfo">
     <ACCOUNTID TYPE="String">owner@example.com</ACCOUNTID>
     <SERIALNUMBER TYPE="Number"> 784525671</SERIALNUMBER>
    </WATCLICENSEINFO></COLLECTION></DATA></BODY></ENVELOPE>`;
  assert.deepEqual(parseLicense(xml), { serial: '784525671', accountId: 'owner@example.com' });
});

test('parseLicense: with a company open, the <CMPINFO> counts (SERIALNUMBER 0) are not the license', () => {
  const xml = `<ENVELOPE><HEADER><VERSION>1</VERSION><STATUS>1</STATUS></HEADER><BODY>
    <DESC><CMPINFO><COMPANY>0</COMPANY><LEDGER>0</LEDGER><SERIALNUMBER>0</SERIALNUMBER><VOUCHER>0</VOUCHER></CMPINFO></DESC>
    <DATA><COLLECTION>
    <WATCLICENSEINFO NAME="WATCLicenseInfo">
     <ACCOUNTID TYPE="String">owner@example.com</ACCOUNTID>
     <SERIALNUMBER TYPE="Number">784525671 </SERIALNUMBER>
    </WATCLICENSEINFO></COLLECTION></DATA></BODY></ENVELOPE>`;
  assert.deepEqual(parseLicense(xml), { serial: '784525671', accountId: 'owner@example.com' });
  // educational mode with a company open: still no serial
  assert.equal(parseLicense(xml.replace('784525671 ', '0')).serial, null);
});
