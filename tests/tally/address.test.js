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
