// "How does this app reach Tally?": this PC / office network, or ngrok.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emptyTallyAddress, tallyAddressFrom, tallyAddressPayload, tallyAddressReady } from '../../src/utils/tallyAddress.js';

test('this PC / office network: address and port', () => {
  assert.deepEqual(tallyAddressPayload(emptyTallyAddress()), { host: 'localhost', port: '9000' });
  const a = tallyAddressFrom({ host: '192.168.1.10', port: 9001 });
  assert.equal(a.via, 'local');
  assert.deepEqual(tallyAddressPayload(a), { host: '192.168.1.10', port: '9001' });
});

test('ngrok: one https address; a pasted address without https:// is fixed', () => {
  const saved = tallyAddressFrom({ host: 'abc.ngrok-free.app', port: 443, secure: true });
  assert.deepEqual([saved.via, saved.tunnelUrl], ['ngrok', 'https://abc.ngrok-free.app']);
  assert.deepEqual(tallyAddressPayload(saved), { host: 'https://abc.ngrok-free.app', port: '' });
  assert.deepEqual(tallyAddressPayload({ ...emptyTallyAddress(), via: 'ngrok', tunnelUrl: 'abc.ngrok-free.app/' }), { host: 'https://abc.ngrok-free.app', port: '' });
  assert.equal(tallyAddressFrom({ host: 'https://dev.ngrok-free.app', port: '' }).via, 'ngrok', 'development default from GWT_DEV_TALLY_URL');
});

test('switching keeps both, and an empty ngrok address is not ready', () => {
  const a = { ...emptyTallyAddress(), via: 'ngrok', tunnelUrl: '' };
  assert.equal(tallyAddressReady(a), false);
  a.via = 'local';
  assert.equal(tallyAddressReady(a), true);
});

// ---------------------------------------------------------------- one URL field (License page)
import { isLocalTallyUrl, tallyUrlFrom, tallyUrlPayload } from '../../src/utils/tallyAddress.js';
import { normalizeTallyConfig } from '../../electron/services/tallyApi.js';

test('License page: one URL; a port only for a local address', () => {
  const cases = [
    // [typed URL, typed port, needs a port, what Tally is reached at]
    ['localhost', '', true, { host: 'localhost', port: 9000 }],
    ['192.168.1.10', '9001', true, { host: '192.168.1.10', port: 9001 }],
    ['TALLY-PC', '', true, { host: 'TALLY-PC', port: 9000 }],
    ['https://cee2-103.ngrok-free.app', '', false, { host: 'cee2-103.ngrok-free.app', port: 443, secure: true }],
    ['cee2-103.ngrok-free.app', '9000', false, { host: 'cee2-103.ngrok-free.app', port: 443, secure: true }],
    ['tally.mycompany.com/', '', false, { host: 'tally.mycompany.com', port: 443, secure: true }],
    ['http://192.168.1.10:9000', '', false, { host: '192.168.1.10', port: 9000 }],
    ['http://tally.example.com', '', false, { host: 'tally.example.com', port: 80 }],
  ];
  for (const [url, port, local, reached] of cases) {
    assert.equal(isLocalTallyUrl(url), local, `${url}: port asked`);
    assert.deepEqual(normalizeTallyConfig(tallyUrlPayload({ url, port })), reached, url);
  }
  assert.deepEqual(tallyUrlPayload({ url: '  ', port: '' }), { host: '', port: '' });
});

test('License page: the saved Tally address fills the two fields', () => {
  assert.deepEqual(tallyUrlFrom(null), { url: 'localhost', port: '9000' });
  assert.deepEqual(tallyUrlFrom({ host: '192.168.1.10', port: 9001 }), { url: '192.168.1.10', port: '9001' });
  assert.deepEqual(tallyUrlFrom({ host: 'abc.ngrok-free.app', port: 443, secure: true }), { url: 'https://abc.ngrok-free.app', port: '' });
  assert.deepEqual(tallyUrlFrom({ host: 'abc.ngrok-free.app', port: 8443, secure: true }), { url: 'https://abc.ngrok-free.app:8443', port: '' });
});
