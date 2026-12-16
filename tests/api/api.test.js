// WhatsApp API served by the app, over real HTTP: API keys, the subscription check,
// jobs through the action queue, limits, files, groups, webhooks and the tunnel.
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { openTempDb, addCompany } from '../helpers/tempDb.js';
import { getDb, getAccount, insertAccount, deleteSetting } from '../../electron/services/database.js';
import { ActionQueue } from '../../electron/services/queue/index.js';
import * as qstore from '../../electron/services/queue/store.js';
import * as store from '../../electron/services/api/store.js';
import { ApiService } from '../../electron/services/api/index.js';

const PORT = 38_000 + Math.floor(Math.random() * 2000);
const BASE = `http://127.0.0.1:${PORT}/v1`;
const GID = '120363000000000001@g.us';

let dir;
let license;
let socket;
let connected;
let queue;
let api;
let wa;
let tapped;
let receiver;
let received;
let ngrokCalls;

function fakeSocket() {
  const s = {
    user: { id: '919800000001:3@s.whatsapp.net' },
    sent: [],
    notOnWhatsApp: new Set(),
    async onWhatsApp(...phones) {
      return phones.map((p) => ({ exists: !s.notOnWhatsApp.has(p), jid: `${p}@s.whatsapp.net` }));
    },
    async sendMessage(jid, content) {
      s.sent.push({ jid, content });
      return { key: { id: `WA${s.sent.length}` } };
    },
    async groupFetchAllParticipating() {
      return {
        [GID]: { id: GID, subject: 'Dealers', participants: [{ id: '919800000001@s.whatsapp.net', admin: 'superadmin' }, { id: '919111111111@s.whatsapp.net' }] },
        '120363000000000002@g.us': { id: '120363000000000002@g.us', subject: 'Family', participants: [{ id: '919800000001@s.whatsapp.net' }] },
      };
    },
    async groupMetadata(gid) {
      return (await s.groupFetchAllParticipating())[gid];
    },
    async groupParticipantsUpdate(gid, jids) {
      return jids.map((jid) => ({ jid, status: '200' }));
    },
  };
  return s;
}

async function call(method, route, { key, body, headers = {} } = {}) {
  const response = await fetch(`${BASE}${route}`, {
    method,
    headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json() };
}

before(async () => {
  dir = openTempDb();
  addCompany('c1', 'Test');
  insertAccount({ id: 'acc1', label: 'Sales', companyId: 'c1' });
  getDb().prepare("UPDATE whatsapp_accounts SET phone_number = '919800000001' WHERE id = 'acc1'").run();

  // a local webhook receiver
  received = [];
  receiver = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({ headers: req.headers, raw: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200).end('ok');
    });
  });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));

  license = Object.assign(new EventEmitter(), {
    usable: true,
    inPlan: true,
    checkedAt: Date.now(),
    limit: 0,
    isUsable: () => license.usable,
    apiEnabled: () => license.inPlan,
    lastCheckAt: () => license.checkedAt,
    dailyMessageLimit: () => license.limit,
    view: () => ({ warning: false }),
  });
  connected = new Set(['acc1']);
  socket = fakeSocket();
  wa = Object.assign(new EventEmitter(), { getSocket: (id) => (connected.has(id) ? socket : null) });
  queue = new ActionQueue();
  queue.init({ start: false, whatsappReady: (id) => (connected.has(id) ? null : `Waiting for WhatsApp: ${id} is not connected.`), tallyReady: () => null });
  ngrokCalls = [];
  store.saveSettings({ ...store.DEFAULT_SETTINGS, port: PORT, publicMode: 'off' });

  api = new ApiService();
  api.init({
    license,
    queue,
    whatsapp: wa,
    router: { tap: (fn) => (tapped = fn) },
    getAccount,
    getAccounts: () => [{ ...getAccount('acc1'), status: connected.has('acc1') ? 'connected' : 'disconnected' }],
    encrypt: async (t) => `enc:${t}`,
    decrypt: async (c) => c.slice(4),
    dataDir: dir,
    sleep: async () => {},
    loadNgrok: async () => ({
      forward: async (options) => {
        ngrokCalls.push(options);
        return { url: () => 'https://abc123.ngrok-free.app', close: async () => {} };
      },
    }),
  });
  await api.start();
});

after(async () => {
  await api.stop();
  receiver.close();
});

beforeEach(() => {
  getDb().exec('DELETE FROM api_jobs; DELETE FROM action_queue; DELETE FROM api_webhooks; DELETE FROM api_deliveries; DELETE FROM api_keys;');
  qstore.saveSettings({ ...qstore.DEFAULT_SETTINGS, whatsappPerMinute: 1000 });
  deleteSetting(store.DEFAULT_ACCOUNT_KEY);
  Object.assign(license, { usable: true, inPlan: true, checkedAt: Date.now(), limit: 0 });
  connected = new Set(['acc1']);
  socket = fakeSocket();
  received.length = 0;
});

const newKey = (account) => api.createKey({ label: 'Test', account }).key;

// ------------------------------------------------------------------ access

test('no anonymous use: a valid key is required; health needs none', async () => {
  assert.equal((await call('GET', '/health')).status, 200);
  assert.equal((await call('GET', '/accounts')).status, 401);
  assert.equal((await call('GET', '/accounts', { key: `gwt_${'A'.repeat(40)}` })).body.error, 'invalid_key');
  const key = newKey();
  const ok = await call('GET', '/accounts', { key });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.accounts[0].phone, '919800000001');
  assert.equal((await fetch(`${BASE}/accounts`, { headers: { 'X-API-Key': key } })).status, 200, 'X-API-Key works too');
  api.deleteKey(store.listKeys().find((k) => k.prefix === key.slice(0, 12)).id);
  assert.equal((await call('GET', '/accounts', { key })).status, 401, 'a deleted key stops at once');
});

test('only with a paid, confirmed subscription', async () => {
  const key = newKey();
  license.usable = false;
  assert.deepEqual([(await call('GET', '/accounts', { key })).status, (await call('GET', '/accounts', { key })).body.error], [402, 'subscription_inactive']);
  license.usable = true;
  license.inPlan = false;
  assert.equal((await call('GET', '/accounts', { key })).body.error, 'api_not_in_plan');
  license.inPlan = true;
  license.checkedAt = Date.now() - 61 * 60_000;
  const stale = await call('GET', '/accounts', { key });
  assert.deepEqual([stale.status, stale.body.error], [503, 'license_unverified']);
  license.checkedAt = Date.now();
  assert.equal((await call('GET', '/accounts', { key })).status, 200);
});

// ------------------------------------------------------------------ messages

test('send text: queued, sent through the action queue, job status and job.completed webhook', async () => {
  const key = newKey();
  const hook = await api.webhooks.add({ url: `http://127.0.0.1:${receiver.address().port}/hook`, events: ['job.completed'] });
  const r = await call('POST', '/messages/text', { key, body: { to: '+91 98765 43210', text: 'Hello' } });
  assert.equal(r.status, 202);
  assert.equal(r.body.status, 'queued');
  assert.equal(queue.list({ feature: 'whatsapp_api' }).length, 1, 'on the Action Queue screen');
  await queue.tick();
  assert.deepEqual(socket.sent[0], { jid: '919876543210@s.whatsapp.net', content: { text: 'Hello' } });
  const job = await call('GET', `/jobs/${r.body.job_id}`, { key });
  assert.deepEqual([job.body.status, job.body.wa_message_id, job.body.from], ['sent', 'WA1', '919800000001']);

  await api.webhooks.deliverDue();
  const [delivery] = received;
  const body = JSON.parse(delivery.raw);
  assert.equal(body.event, 'job.completed');
  assert.equal(body.data.job_id, r.body.job_id);
  assert.equal(body.data.account.phone, '919800000001');
  const expected = `sha256=${crypto.createHmac('sha256', hook.secret).update(`${delivery.headers['x-gwt-timestamp']}.`).update(delivery.raw).digest('hex')}`;
  assert.equal(delivery.headers['x-gwt-signature'], expected);
});

test('wait: the answer comes in the same reply when WhatsApp is quick', async () => {
  const key = newKey();
  const [r] = await Promise.all([
    call('POST', '/numbers/check', { key, body: { phone: '919876543210', wait: 3 } }),
    new Promise((resolve) => setTimeout(resolve, 100)).then(() => queue.tick()),
  ]);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.result, { exists: true, jid: '919876543210@s.whatsapp.net' });
});

test('idempotency, validation and the daily limit', async () => {
  const key = newKey();
  const first = await call('POST', '/messages/text', { key, body: { to: '919876543210', text: 'x' }, headers: { 'Idempotency-Key': 'inv-1' } });
  const again = await call('POST', '/messages/text', { key, body: { to: '919876543210', text: 'x' }, headers: { 'Idempotency-Key': 'inv-1' } });
  assert.equal(again.body.job_id, first.body.job_id);
  assert.equal(again.body.duplicate, true);
  assert.equal((await call('POST', '/messages/text', { key, body: { to: '12', text: 'x' } })).body.error, 'validation_error');
  assert.equal((await call('POST', '/messages/text', { key, body: { to: '919876543210' } })).status, 422);
  license.limit = 2;
  await call('POST', '/messages/text', { key, body: { to: '919876543210', text: 'y' } });
  const over = await call('POST', '/messages/text', { key, body: { to: '919876543210', text: 'z' } });
  assert.deepEqual([over.status, over.body.error], [429, 'daily_limit_reached']);
});

test('requests per minute per key', async () => {
  const key = newKey();
  store.saveSettings({ ...store.getSettings(), requestsPerMinute: 3 });
  for (let i = 0; i < 3; i += 1) assert.equal((await call('GET', '/accounts', { key })).status, 200);
  assert.equal((await call('GET', '/accounts', { key })).body.error, 'rate_limited');
  assert.equal((await call('GET', '/accounts', { key: newKey() })).status, 200, 'other keys are not affected');
  store.saveSettings({ ...store.getSettings(), requestsPerMinute: 60 });
});

test('a key limited to one number', async () => {
  const key = newKey('Sales');
  assert.equal((await call('POST', '/messages/text', { key, body: { to: '919876543210', text: 'x' } })).status, 202);
  assert.equal((await call('POST', '/messages/text', { key, body: { from: '919811111111', to: '919876543210', text: 'x' } })).body.error, 'forbidden_account');
});

test('file upload: saved, sent as a document, then deleted', async () => {
  const key = newKey();
  const r = await call('POST', '/messages/media', { key, body: { to: '919876543210', filename: 'invoice.pdf', caption: 'Invoice', base64: Buffer.from('%PDF-1.4').toString('base64') } });
  assert.equal(r.status, 202);
  const file = store.getJob(r.body.job_id).mediaFile;
  assert.ok(fs.existsSync(file));
  await queue.tick();
  const { content } = socket.sent[0];
  assert.deepEqual([content.document.toString(), content.fileName, content.mimetype, content.caption], ['%PDF-1.4', 'invoice.pdf', 'application/pdf', 'Invoice']);
  assert.equal(fs.existsSync(file), false, 'the upload is not kept');
  store.saveSettings({ ...store.getSettings(), maxMediaMb: 1 });
  const big = await call('POST', '/messages/media', { key, body: { to: '919876543210', base64: Buffer.alloc(1024 * 1024 + 1).toString('base64') } });
  assert.equal(big.status, 413);
  store.saveSettings({ ...store.getSettings(), maxMediaMb: 16 });
});

// ------------------------------------------------------------------ groups

test('groups: listed live; changes need admin; create is limited per hour', async () => {
  const key = newKey();
  const list = await call('GET', '/groups', { key });
  assert.deepEqual(list.body.groups.map((g) => [g.name, g.i_am_admin]), [['Dealers', true], ['Family', false]]);
  const detail = await call('GET', `/groups/${encodeURIComponent(GID)}`, { key });
  assert.equal(detail.body.members.length, 2);
  assert.equal((await call('POST', '/groups/120363000000000002@g.us/members', { key, body: { add: ['919222222222'] } })).body.error, 'not_group_admin');
  const members = await call('POST', `/groups/${GID}/members`, { key, body: { add: ['919222222222'] } });
  assert.equal(members.status, 202);
  await queue.tick();
  assert.deepEqual(store.getJob(members.body.job_id).result.added, ['919222222222']);

  store.saveSettings({ ...store.getSettings(), groupsPerHour: 1 });
  assert.equal((await call('POST', '/groups', { key, body: { name: 'New', members: ['919333333333'] } })).status, 202);
  assert.equal((await call('POST', '/groups', { key, body: { name: 'New 2', members: ['919333333333'] } })).body.error, 'group_limit_reached');
  store.saveSettings({ ...store.getSettings(), groupsPerHour: 5 });
});

// ------------------------------------------------------------------ webhooks

test('incoming messages and delivery receipts reach the webhook', async () => {
  const key = newKey();
  await api.webhooks.add({ url: `http://127.0.0.1:${receiver.address().port}/hook`, events: ['message.received', 'message.status'] });
  tapped({ accountId: 'acc1', messageId: 'M1', chatId: '919876543210@s.whatsapp.net', isGroup: false, senderNumber: '919876543210', senderName: 'Ravi', text: 'Hi', media: null });
  const r = await call('POST', '/messages/text', { key, body: { to: '919876543210', text: 'Hello' } });
  await queue.tick();
  wa.emit('updates', { accountId: 'acc1', updates: [{ key: { id: 'WA1', fromMe: true }, update: { status: 4 } }] });
  await api.webhooks.deliverDue();
  const events = received.map((d) => JSON.parse(d.raw));
  assert.deepEqual(events.map((e) => e.event).sort(), ['message.received', 'message.status']);
  assert.equal(events.find((e) => e.event === 'message.received').data.text, 'Hi');
  assert.equal(events.find((e) => e.event === 'message.status').data.status, 'read');
  assert.equal((await call('GET', `/jobs/${r.body.job_id}`, { key })).body.delivery.status, 'read');
});

test('webhook management through the API, and the test ping', async () => {
  const key = newKey();
  const added = await call('POST', '/webhooks', { key, body: { url: `http://127.0.0.1:${receiver.address().port}/x` } });
  assert.equal(added.status, 201);
  assert.match(added.body.secret, /^whsec_/);
  const ping = await call('POST', `/webhooks/${added.body.webhook_id}/test`, { key });
  assert.deepEqual([ping.body.delivered, ping.body.status_code], [true, 200]);
  assert.equal(JSON.parse(received.at(-1).raw).event, 'ping');
  assert.equal((await call('POST', '/webhooks', { key, body: { url: 'ftp://x' } })).status, 422);
  assert.equal((await call('DELETE', `/webhooks/${added.body.webhook_id}`, { key })).body.removed, true);
});

// ------------------------------------------------------------------ public access

test('ngrok: needs a token, then opens the tunnel to the API port', async () => {
  await api.saveSettings({ publicMode: 'ngrok' });
  assert.equal((await api.overview()).tunnel.state, 'needs_token');
  await api.setNgrokToken('2abcDEFghiJKLmnoPQRstuVWX_yz012345');
  const o = await api.overview();
  assert.equal(o.tunnel.state, 'online');
  assert.equal(o.tunnel.apiUrl, 'https://abc123.ngrok-free.app/v1');
  assert.deepEqual(ngrokCalls.at(-1), { addr: `127.0.0.1:${PORT}`, authtoken: '2abcDEFghiJKLmnoPQRstuVWX_yz012345' });
  await api.saveSettings({ publicMode: 'custom', customUrl: 'https://wa.example.com' });
  assert.equal((await api.overview()).tunnel.apiUrl, 'https://wa.example.com/v1');
  await api.saveSettings({ publicMode: 'off' });
  assert.equal((await api.overview()).tunnel.state, 'off');
});

test('the server stops when the plan loses the API, and comes back', async () => {
  license.inPlan = false;
  await api.apply();
  await assert.rejects(fetch(`${BASE}/health`));
  license.inPlan = true;
  await api.apply();
  assert.equal((await call('GET', '/health')).status, 200);
});

test('the API documents itself without a key', async () => {
  const spec = await (await fetch(`${BASE}/openapi.json`)).json();
  assert.equal(spec.openapi, '3.1.0');
  assert.equal(spec.servers[0].url, `http://127.0.0.1:${PORT}/v1`);
  assert.ok(spec.paths['/messages/text'].post);
  const docs = await fetch(`${BASE}/docs`, { headers: { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'abc.ngrok-free.app' } });
  assert.match(docs.headers.get('content-type'), /text\/html/);
  assert.match(docs.headers.get('content-security-policy'), /default-src 'none'/);
  const html = await docs.text();
  assert.match(html, /https:\/\/abc\.ngrok-free\.app\/v1\/messages\/text/);
  assert.doesNotMatch(html, /<script/i);
});

test('settings managed by the provider: applied, read-only, tokens encrypted', async () => {
  const token = Buffer.from(JSON.stringify({ a: 'acct', t: 'tid', s: 'sec' })).toString('base64');
  const config = {
    managed: true,
    port: PORT,
    allowLan: false,
    requestsPerMinute: 120,
    publicMode: 'cloudflare',
    cloudflareHostname: 'https://abhishek3000.tallycustomization.co.in',
    customUrl: '',
    ngrokDomain: '',
    cloudflareToken: token,
    ngrokToken: null,
  };
  await api.applyManaged(config);
  const s = store.getSettings();
  assert.deepEqual([s.managed, s.port, s.requestsPerMinute, s.publicMode, s.cloudflareHostname], [true, PORT, 120, 'cloudflare', 'https://abhishek3000.tallycustomization.co.in']);
  const { getSetting } = await import('../../electron/services/database.js');
  assert.equal(getSetting(store.CLOUDFLARE_TOKEN_KEY), `enc:${token}`, 'stored encrypted');
  const o = await api.overview();
  assert.equal(o.cloudflareTokenSet, true);
  await assert.rejects(api.saveSettings({ port: 4000 }), /managed by your provider/);
  await assert.rejects(api.setCloudflareToken(token), /managed by your provider/);
  await api.saveSettings({ enabled: true }); // turning the API on / off stays with the customer

  await api.applyManaged(config); // same again: nothing to do
  await api.applyManaged(null); // no longer managed: the page controls it again
  assert.equal(store.getSettings().managed, false);
  await api.saveSettings({ publicMode: 'off' });
  assert.equal((await call('GET', '/health')).status, 200, 'still serving on its port');
});

test('the default API port is 3000', () => {
  assert.equal(store.DEFAULT_SETTINGS.port, 3000);
});

test('a number stored as "+91…" (as WhatsApp gives it) still matches keys and "from"', async () => {
  getDb().prepare("UPDATE whatsapp_accounts SET phone_number = '+919800000001' WHERE id = 'acc1'").run();
  try {
    const key = newKey('+919800000001');
    assert.equal((await call('GET', '/accounts', { key })).body.accounts[0].phone, '919800000001');
    assert.equal((await call('POST', '/messages/text', { key, body: { to: '919876543210', text: 'x' } })).status, 202);
    const open = newKey();
    assert.equal((await call('POST', '/messages/text', { key: open, body: { from: '919800000001', to: '919876543210', text: 'x' } })).status, 202);
  } finally {
    getDb().prepare("UPDATE whatsapp_accounts SET phone_number = '919800000001' WHERE id = 'acc1'").run();
  }
});

test('queue caps: per API key and per WhatsApp number -> 429 queue_full with Retry-After; position in replies', async () => {
  await api.saveSettings({ maxQueuedPerNumber: 10, maxQueuedPerKey: 8 });
  qstore.saveSettings({ whatsappPerMinute: 2 });
  const a = newKey();
  const b = newKey();
  const send = (key, n) => call('POST', '/messages/text', { key, body: { to: '919876543210', text: `m${n}` } });

  const first = await send(a, 1);
  assert.equal(first.status, 202);
  assert.deepEqual(Object.keys(first.body.queue).sort(), ['ahead', 'estimate', 'estimated_send_at', 'waiting_reason']);
  assert.equal(first.body.queue.ahead, 0);
  assert.equal(first.body.queue.estimate, true);
  let lastOfA = null;
  for (let n = 2; n <= 8; n += 1) {
    lastOfA = await send(a, n);
    assert.equal(lastOfA.status, 202);
  }
  // fair turns: key B's first message goes right after A's current one, not after all 8
  const bFirst = await call('GET', `/jobs/${(await send(b, 'b0')).body.job_id}`, { key: b });
  assert.equal(bFirst.body.queue.ahead, 1);
  const aLast = await call('GET', `/jobs/${lastOfA.body.job_id}`, { key: a });
  assert.equal(aLast.body.queue.ahead, 8, "A's 7 earlier ones and B's one");
  const bAt = Date.parse(bFirst.body.queue.estimated_send_at);
  const aAt = Date.parse(aLast.body.queue.estimated_send_at);
  assert.ok(aAt - bAt >= 3 * 60_000, '2 a minute: A\'s last is minutes after B\'s first');

  // key A is at its own cap (8)
  const res = await fetch(`${BASE}/messages/text`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${a}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ to: '919876543210', text: 'too many' }),
  });
  const full = await res.json();
  assert.equal(res.status, 429);
  assert.deepEqual([full.error, full.scope, full.limit, full.waiting], ['queue_full', 'key', 8, 8]);
  assert.ok(Number(res.headers.get('retry-after')) >= 5);
  assert.equal(String(full.retry_after_seconds), res.headers.get('retry-after'));

  // the number is at its cap (8 of A + 2 of B = 10): key B is refused for the number
  assert.equal((await send(b, 'b1')).status, 202);
  const number = await send(b, 'b2');
  assert.deepEqual([number.status, number.body.error, number.body.scope], [429, 'queue_full', 'number']);
  assert.match(number.body.message, /\+919800000001/);

  // after sending, there is room again
  qstore.saveSettings({ whatsappPerMinute: 1000 });
  await queue.tick();
  assert.equal((await send(b, 'b3')).status, 202);
  await assert.rejects(api.saveSettings({ maxQueuedPerNumber: 5 }), /between 10 and 10000/);
  await api.saveSettings({ maxQueuedPerNumber: 500, maxQueuedPerKey: 300 });
});

test('the API waits for a WhatsApp number that is offline: no send time, the reason instead', async () => {
  const key = newKey();
  connected.delete('acc1');
  const r = await call('POST', '/messages/text', { key, body: { to: '919876543210', text: 'later' } });
  if (r.status === 202) {
    assert.equal(r.body.queue.estimated_send_at, null);
    assert.match(r.body.queue.waiting_reason, /not connected/);
  } else {
    assert.equal(r.body.error, 'account_not_connected'); // refused before queuing: also fine
  }
});
