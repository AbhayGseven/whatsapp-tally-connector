// Configure Tally: local http addresses and https tunnel addresses (e.g. ngrok).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTallyClient, normalizeTallyConfig, tallyBaseUrl } from '../../electron/services/tallyApi.js';

const NGROK = 'https://21c7-103-193-198-241.ngrok-free.app';

test('local addresses keep working as before', () => {
  assert.deepEqual(normalizeTallyConfig({ host: 'localhost', port: '9000' }), { host: 'localhost', port: 9000 });
  assert.deepEqual(normalizeTallyConfig({ host: 'http://192.168.1.10:9001', port: '' }), { host: '192.168.1.10', port: 9001 });
  assert.equal(tallyBaseUrl({ host: 'localhost', port: 9000 }), 'http://localhost:9000');
});

test('an https tunnel address uses https on 443, whatever the Port field says', () => {
  const config = normalizeTallyConfig({ host: NGROK, port: '9000' });
  assert.deepEqual(config, { host: '21c7-103-193-198-241.ngrok-free.app', port: 443, secure: true });
  assert.equal(tallyBaseUrl(config), NGROK);
  assert.deepEqual(normalizeTallyConfig({ host: `${NGROK}/`, port: '' }).port, 443);
  const custom = normalizeTallyConfig({ host: 'https://tally.example.com:8443', port: '' });
  assert.equal(tallyBaseUrl(custom), 'https://tally.example.com:8443');
});

test('requests go to the tunnel over https with the ngrok header; localhost still uses IPv4', async () => {
  const calls = [];
  const client = createTallyClient({
    fetch: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, arrayBuffer: async () => new TextEncoder().encode('<RESPONSE>TallyPrime Server is Running</RESPONSE>') };
    },
  });
  await client.testConnection(normalizeTallyConfig({ host: NGROK }));
  assert.equal(calls[0].url, NGROK);
  assert.equal(calls[0].init.headers['ngrok-skip-browser-warning'], 'true');

  await client.testConnection(normalizeTallyConfig({ host: 'localhost', port: '9000' }));
  assert.equal(calls[1].url, 'http://127.0.0.1:9000');
  assert.equal(calls[1].init.headers['ngrok-skip-browser-warning'], undefined);
});

test('tunnel down: the message points at the tunnel', async () => {
  const client = createTallyClient({
    fetch: async () => {
      throw new TypeError('fetch failed');
    },
  });
  await assert.rejects(client.testConnection(normalizeTallyConfig({ host: NGROK })), /tunnel \(e\.g\. ngrok\) is running/);
});
