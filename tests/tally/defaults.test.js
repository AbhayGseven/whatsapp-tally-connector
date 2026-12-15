// The Tally address shown until one is saved: localhost:9000, or GWT_DEV_TALLY_URL in development.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultTallyAddress } from '../../electron/services/tallyDefaults.js';

test('installed app: always the Tally on this PC', () => {
  const env = { GWT_DEV_TALLY_URL: 'https://dev-tunnel.ngrok-free.app' };
  assert.deepEqual(defaultTallyAddress({ isPackaged: true, env }), { host: 'localhost', port: '9000' });
});

test('development: GWT_DEV_TALLY_URL as tunnel, host:port, host, or nothing', () => {
  const d = (v) => defaultTallyAddress({ isPackaged: false, env: { GWT_DEV_TALLY_URL: v } });
  assert.deepEqual(d('https://21c7.ngrok-free.app/'), { host: 'https://21c7.ngrok-free.app', port: '' });
  assert.deepEqual(d('192.168.1.10:9001'), { host: '192.168.1.10', port: '9001' });
  assert.deepEqual(d('tally-pc'), { host: 'tally-pc', port: '9000' });
  assert.deepEqual(d(''), { host: 'localhost', port: '9000' });
  assert.deepEqual(d('not a host!'), { host: 'localhost', port: '9000' });
});
