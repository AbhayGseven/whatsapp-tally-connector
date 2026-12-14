// Licensing service against a fake license server that checks request
// signatures and signs licenses like the ERPNext app does.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { LicenseService, LicenseError } from '../../electron/services/license/licenseService.js';
import { hashMachineId, requestMessage } from '../../electron/services/license/crypto.js';
import { DAY, payload, serverEnvelope, serverKeys, signToken } from './helpers.js';

const KEY = 'GSV-ABCD-EFGH-JKLM-NPQR';
const SERIAL = '712345678';
let tallySerial; // what the fake Tally answers (null: Tally closed, '': no serial)
let tallyAddresses = [];
const RAW_MACHINE = '11111111-2222-3333-4444-555555555555';

function fakeServer({ privateKey }, clock) {
  const server = {
    license: { status: 'Active', expiresInDays: 30 },
    devices: new Map(), // id -> {publicKey, machineId, revoked}
    requests: new Map(), // activation codes
    apiConfig: null, // WhatsApp API settings managed in ERPNext
    calls: [],
    down: false,
    reject: null, // { error, message } for the next call
    envelope: serverEnvelope(privateKey), // encrypted transport
    wire: [], // what was really sent (encrypted)
    keyFetches: 0,
    tamper: false, // change the next reply on the way
  };
  const reply = (message, status = 200) => ({ status, json: async () => ({ message }) });
  const token = (device) =>
    signToken(
      privateKey,
      payload({
        now: Math.floor(clock.now / 1000),
        status: server.license.status,
        expires_at: Math.floor(clock.now / 1000) + server.license.expiresInDays * DAY,
        machine_id: device.machineId,
        device_id: device.id,
        tally_serial: device.tallySerial ?? null,
      }),
    );
  const ok = (device) => ({
    api_config: server.apiConfig,
    ok: true,
    device_id: device.id,
    license: token(device),
    server_time: Math.floor(clock.now / 1000),
    next_sync_seconds: 900,
    accounts_over_limit: false,
    sales_contact: { phone: '+91 99999 00000', whatsapp: '919999900000', email: 'sales@example.com', message: 'Call us' },
  });
  const verify = (publicKey, path, init) => {
    const h = init.headers;
    const key = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey }, format: 'jwk' });
    const msg = requestMessage(path, h['X-GWT-Timestamp'], h['X-GWT-Nonce'], init.body);
    return crypto.verify(null, msg, key, Buffer.from(h['X-GWT-Signature'], 'base64url'));
  };

  // The real transport: the key is published signed; requests and replies are encrypted.
  server.fetch = async (url, init) => {
    if (server.down) throw new TypeError('fetch failed');
    const path = url.split('.').pop();
    if (path === 'encryption_key') {
      server.keyFetches += 1;
      return reply(server.envelope.published);
    }
    const wire = JSON.parse(init.body);
    server.wire.push({ path, body: wire });
    let opened;
    try {
      opened = server.envelope.open(wire, path);
    } catch {
      return reply({ ok: false, error: 'not_encrypted', message: 'old connector' }, 400);
    }
    const res = await server.handle(url, { ...init, body: opened.plain });
    const { message } = await res.json();
    let sealed = server.envelope.seal(opened.replyKey, path, message);
    if (server.tamper) {
      server.tamper = false;
      const ct = Buffer.from(sealed.ct, 'base64url');
      ct[0] ^= 1;
      sealed = { ...sealed, ct: ct.toString('base64url') };
    }
    return { status: res.status, json: async () => ({ message: sealed }) };
  };

  server.handle = async (url, init) => {
    const path = url.split('.').pop();
    const body = JSON.parse(init.body.toString());
    server.calls.push({ url, path, body, headers: init.headers });
    if (server.down) throw new TypeError('fetch failed');
    if (server.reject) {
      const r = server.reject;
      server.reject = null;
      return reply({ ok: false, ...r }, 400);
    }
    if (path === 'request_code') {
      if (!verify(body.public_key, 'request_code', init)) return reply({ ok: false, error: 'bad_signature' }, 401);
      if (body.tally_serial !== SERIAL) return reply({ ok: false, error: 'serial_not_registered', message: 'This Tally serial number is not registered with us.' }, 404);
      const id = `act_${server.requests.size + 1}`;
      server.requests.set(id, { publicKey: body.public_key, machineId: body.machine_id, code: '482913', status: 'Pending' });
      return reply({ ok: true, request_id: id, sent_to: ['WhatsApp ********3210', 'E-mail r***@example.com'], expires_in: 600, resend_after: 60 });
    }
    if (path === 'verify_code') {
      const req = server.requests.get(body.request_id);
      if (!req) return reply({ ok: false, error: 'request_not_found', message: 'Request a new code.' }, 404);
      if (!verify(req.publicKey, 'verify_code', init)) return reply({ ok: false, error: 'bad_signature' }, 401);
      if (req.status !== 'Pending') return reply({ ok: false, error: 'code_used', message: 'Request a new code.' }, 410);
      if (body.code !== req.code) return reply({ ok: false, error: 'wrong_code', message: 'The code is not right. 4 tries left.' }, 401);
      req.status = 'Used';
      const device = { id: `dev${server.devices.size + 1}`, publicKey: req.publicKey, machineId: req.machineId, tallySerial: SERIAL };
      server.devices.set(device.id, device);
      return reply(ok(device));
    }
    if (path === 'activate_serial') {
      if (!verify(body.public_key, 'activate_serial', init)) return reply({ ok: false, error: 'bad_signature' }, 401);
      if (body.tally_serial !== SERIAL) return reply({ ok: false, error: 'serial_not_registered', message: 'This Tally serial number is not registered with us.' }, 404);
      const device = { id: `dev${server.devices.size + 1}`, publicKey: body.public_key, machineId: body.machine_id, tallySerial: SERIAL };
      server.devices.set(device.id, device);
      return reply(ok(device));
    }
    if (path === 'activate') {
      if (!verify(body.public_key, 'activate', init)) return reply({ ok: false, error: 'bad_signature' }, 401);
      if (body.license_key !== KEY) return reply({ ok: false, error: 'invalid_license', message: 'Key not valid.' }, 404);
      const device = { id: `dev${server.devices.size + 1}`, publicKey: body.public_key, machineId: body.machine_id };
      server.devices.set(device.id, device);
      return reply(ok(device));
    }
    const device = server.devices.get(init.headers['X-GWT-Device']);
    if (!device) return reply({ ok: false, error: 'unknown_device', message: 'Not activated.' }, 401);
    if (!verify(device.publicKey, 'sync', init)) return reply({ ok: false, error: 'bad_signature' }, 401);
    if (device.revoked) return reply({ ok: false, error: 'device_revoked', message: 'PC removed.' }, 403);
    return reply(ok(device));
  };
  return server;
}

let svc;
let server;
let clock;
let store;
let changes;
const keys = serverKeys();

function makeService({ config } = {}) {
  const s = new LicenseService();
  s.init({
    config: config ?? { configured: true, serverUrl: 'https://erp.example.com', publicKey: keys.publicKey, devBypass: false },
    store: {
      get: (k) => (store.has(k) ? structuredClone(store.get(k)) : null),
      set: (k, v) => store.set(k, structuredClone(v)),
      delete: (k) => store.delete(k),
    },
    encrypt: async (t) => `enc:${Buffer.from(t).toString('base64')}`,
    decrypt: async (c) => Buffer.from(c.slice(4), 'base64').toString(),
    readMachineId: async () => RAW_MACHINE,
    readTallySerial: async (address) => {
      tallyAddresses.push(address);
      if (tallySerial === null) throw new Error('Cannot reach Tally at http://192.168.1.10:9000. Check that Tally is open.');
      return tallySerial;
    },
    fetch: (...a) => server.fetch(...a),
    now: () => clock.now,
    appInfo: { version: '0.3.0', pcName: 'OFFICE-PC', os: 'Windows_NT 10' },
    getAccounts: () => [{ id: 'a1', label: 'Sales', phoneNumber: '919800000001', status: 'connected' }],
  });
  s.on('change', (v) => changes.push(v));
  return s;
}

beforeEach(() => {
  tallySerial = SERIAL;
  tallyAddresses = [];
  clock = { now: 1_800_000_000_000 };
  store = new Map();
  changes = [];
  server = fakeServer(keys, clock);
  svc = makeService();
});
afterEach(() => svc.stop());

test('not activated at first: locked, nothing sent', async () => {
  await svc.start();
  assert.equal(svc.isUsable(), false);
  assert.equal(svc.view().state, 'not_activated');
  assert.equal(server.calls.length, 0);
});

test('activate with a loosely typed key: usable, key stored encrypted, PC info sent', async () => {
  await svc.start();
  const view = await svc.activate('gsv abcd efgh jklm npqr');
  assert.equal(view.state, 'active');
  assert.equal(view.usable, true);
  assert.equal(view.customerName, 'Test Traders');
  assert.equal(view.licenseKey, 'GSV-ABCD-••••-••••-NPQR');
  assert.equal(view.salesContact.email, 'sales@example.com');
  assert.equal(svc.maxWhatsappAccounts(), 2);
  const call = server.calls[0];
  assert.equal(call.body.license_key, KEY);
  assert.equal(call.body.machine_id, hashMachineId(RAW_MACHINE), 'only the hash leaves the PC');
  assert.equal(call.body.pc_name, 'OFFICE-PC');
  assert.equal(call.body.accounts[0].phone, '919800000001');
  assert.match(store.get('license.device_key'), /^enc:/, 'private key stored encrypted');
  assert.ok(changes.some((v) => v.usable));
});

test('wrong key: clear error, still locked', async () => {
  await svc.start();
  await assert.rejects(svc.activate('GSV-AAAA-BBBB-CCCC-DDDD'), (e) => e instanceof LicenseError && /not valid/.test(e.message));
  await assert.rejects(svc.activate('hello'), LicenseError);
  assert.equal(svc.isUsable(), false);
});

test('restart: stored license is used offline, and a check refreshes it', async () => {
  await svc.start();
  await svc.activate(KEY);
  svc.stop();

  server.down = true;
  svc = makeService();
  await svc.start();
  assert.equal(svc.isUsable(), true, 'works offline from the signed license');

  server.down = false;
  await svc.checkNow();
  assert.equal(server.calls.at(-1).path, 'sync');
  assert.equal(server.calls.at(-1).headers['X-GWT-Device'], 'dev1');
  assert.equal(svc.view().lastError, null);
});

test('expiry from the server locks; renewal unlocks', async () => {
  await svc.start();
  await svc.activate(KEY);

  server.license.status = 'Expired';
  await svc.checkNow();
  assert.equal(svc.view().state, 'expired');
  assert.equal(svc.isUsable(), false);

  server.license.status = 'Active';
  await svc.checkNow();
  assert.equal(svc.isUsable(), true);
});

test('suspended', async () => {
  await svc.start();
  await svc.activate(KEY);
  server.license.status = 'Suspended';
  await svc.checkNow();
  assert.equal(svc.view().state, 'suspended');
});

test('offline too long locks; coming back online unlocks', async () => {
  await svc.start();
  await svc.activate(KEY);
  server.down = true;
  clock.now += 4 * DAY * 1000; // grace is 3 days
  await svc.checkNow();
  assert.equal(svc.view().state, 'offline');
  assert.match(svc.view().lastError, /Cannot reach/);
  server.down = false;
  await svc.checkNow();
  assert.equal(svc.isUsable(), true);
});

test('clock set back locks until a check succeeds', async () => {
  await svc.start();
  await svc.activate(KEY);
  server.down = true;
  clock.now -= 2 * 3600 * 1000;
  await svc.checkNow().catch(() => {});
  assert.equal(svc.view().state, 'clock_error');
  server.down = false;
  await svc.checkNow();
  assert.equal(svc.isUsable(), true, 'server accepted the time: clock is fine again');
});

test('PC removed by sales: license forgotten, activation needed', async () => {
  await svc.start();
  await svc.activate(KEY);
  server.devices.get('dev1').revoked = true;
  await svc.checkNow();
  assert.equal(svc.view().state, 'not_activated');
  assert.equal(svc.view().lastError, 'PC removed.');
  assert.equal(store.has('license.device_key'), false);
});

test('a reply signed with another key is not accepted', async () => {
  await svc.start();
  await svc.activate(KEY);
  const before = store.get('license.token');
  const realFetch = server.fetch;
  const impostor = fakeServer(serverKeys(), clock);
  impostor.devices = server.devices;
  impostor.envelope = server.envelope; // even with the encryption key, the license signature gives it away
  server.fetch = impostor.fetch;
  await svc.checkNow();
  assert.equal(store.get('license.token'), before, 'forged license ignored');
  assert.match(svc.view().lastError, /could not be verified/);
  server.fetch = realFetch;
});

test('a license copied to another PC is invalid', async () => {
  await svc.start();
  await svc.activate(KEY);
  svc.stop();
  const other = new LicenseService();
  other.init({ ...svcDeps(), readMachineId: async () => 'another-machine' });
  await other.start();
  assert.equal(other.view().state, 'invalid');
  other.stop();
});

test('development build without settings: unlocked, no server calls', async () => {
  svc = makeService({ config: { configured: false, serverUrl: null, publicKey: null, devBypass: true } });
  await svc.start();
  assert.equal(svc.view().state, 'dev');
  assert.equal(svc.isUsable(), true);
  await assert.rejects(svc.activate(KEY), LicenseError);
  assert.equal(server.calls.length, 0);
});

test('packaged build without settings: locked', async () => {
  svc = makeService({ config: { configured: false, serverUrl: null, publicKey: null, devBypass: false } });
  await svc.start();
  assert.equal(svc.view().state, 'not_configured');
  assert.equal(svc.isUsable(), false);
});

function svcDeps() {
  return {
    config: { configured: true, serverUrl: 'https://erp.example.com', publicKey: keys.publicKey, devBypass: false },
    store: { get: (k) => store.get(k) ?? null, set: (k, v) => store.set(k, v), delete: (k) => store.delete(k) },
    encrypt: async (t) => t,
    decrypt: async (c) => c,
    fetch: (...a) => server.fetch(...a),
    now: () => clock.now,
  };
}

// ------------------------------------------------------------------ Tally serial

test('activation by Tally serial: code to the owner, then a license bound to that serial', async () => {
  await svc.start();
  assert.equal(await svc.detectTallySerial(), SERIAL);
  const sent = await svc.requestCode('7123-45678');
  assert.deepEqual(sent.pendingCode.sentTo, ['WhatsApp ********3210', 'E-mail r***@example.com']);
  assert.equal(sent.usable, false);
  await assert.rejects(svc.verifyCode('111111'), /not right/);
  const view = await svc.verifyCode('482 913');
  assert.equal(view.state, 'active');
  assert.equal(view.tallySerial, SERIAL);
  assert.equal(view.pendingCode, null);
  assert.match(store.get('license.device_key'), /^enc:/);
  const call = server.calls.find((c) => c.path === 'request_code');
  assert.equal(call.body.tally_serial, SERIAL);
  assert.equal(call.body.machine_id, hashMachineId(RAW_MACHINE));
});

test('unknown serial: clear message, nothing pending', async () => {
  await svc.start();
  await assert.rejects(svc.requestCode('799999999'), /not registered/);
  assert.equal(svc.view().pendingCode, null);
  await assert.rejects(svc.verifyCode('482913'), /Request an activation code first/);
  await assert.rejects(svc.requestCode('12ab'), LicenseError);
});

test('a different Tally locks the license; a closed Tally does not', async () => {
  await svc.start();
  await svc.requestCode(SERIAL);
  await svc.verifyCode('482913');

  tallySerial = null; // Tally closed
  await svc.checkNow();
  assert.equal(svc.isUsable(), true, 'Tally not reachable: keeps working');

  tallySerial = '799999999'; // another Tally
  await svc.checkNow();
  assert.equal(svc.view().state, 'tally_mismatch');
  assert.equal(svc.isUsable(), false);
  assert.equal(server.calls.at(-1).body.tally_serial, '799999999', 'the server is told which Tally this PC sees');

  tallySerial = SERIAL;
  await svc.checkNow();
  assert.equal(svc.isUsable(), true);
});

test('read from Tally at the address typed on the License page; failures say why', async () => {
  await svc.start();
  assert.equal(await svc.detectTallySerial({ host: '192.168.1.10', port: '9000' }), SERIAL);
  assert.deepEqual(tallyAddresses.at(-1), { host: '192.168.1.10', port: '9000' });
  assert.equal(svc.view().tallySerialSeen, SERIAL);

  tallySerial = null;
  await assert.rejects(svc.detectTallySerial({ host: '192.168.1.10', port: '9000' }), (e) => e instanceof LicenseError && /Cannot reach Tally/.test(e.message));
  tallySerial = '';
  await assert.rejects(svc.detectTallySerial(null), /no serial number/);
  assert.equal(svc.view().tallySerialSeen, SERIAL, 'a failed read keeps the last serial seen');
});

test('WhatsApp API settings managed in ERPNext arrive with the license', async () => {
  await svc.start();
  const seen = [];
  svc.on('api-config', (c) => seen.push(c));
  server.apiConfig = { managed: true, port: 3000, publicMode: 'cloudflare' };
  await svc.activate(KEY);
  server.apiConfig = null;
  await svc.checkNow();
  assert.deepEqual(seen, [{ managed: true, port: 3000, publicMode: 'cloudflare' }, null]);
});

// ------------------------------------------------- activation by Tally serial alone

test('the Tally serial alone activates this PC', async () => {
  await svc.start();
  const view = await svc.activateSerial('7123-45678');
  assert.equal(view.state, 'active');
  assert.equal(view.usable, true);
  assert.equal(view.tallySerial, SERIAL);
  const call = server.calls.find((c) => c.path === 'activate_serial');
  assert.equal(call.body.tally_serial, SERIAL);
  assert.equal(call.body.machine_id, hashMachineId(RAW_MACHINE), 'only the hash leaves the PC');
  assert.ok(!server.calls.some((c) => ['request_code', 'verify_code', 'activate'].includes(c.path)), 'no code, no key');
  await svc.checkNow();
  assert.equal(server.calls.at(-1).path, 'sync');
});

test('a serial that is not registered says so, and nothing is saved', async () => {
  await svc.start();
  await assert.rejects(svc.activateSerial('799999999'), (e) => e instanceof LicenseError && /not registered/.test(e.message));
  await assert.rejects(svc.activateSerial('abc'), /digits only/);
  assert.equal(svc.view().state, 'not_activated');
  assert.equal(store.get('license.device_id'), undefined);
});

// ----------------------------------------------------------- encrypted transport

test('requests and replies are encrypted on the wire', async () => {
  await svc.start();
  await svc.activateSerial(SERIAL);
  await svc.checkNow();
  assert.equal(server.keyFetches, 1, 'the server key is fetched once');
  for (const { body } of server.wire) {
    assert.deepEqual(Object.keys(body).sort(), ['ct', 'epk', 'iv', 'v']);
    const text = JSON.stringify(body);
    assert.ok(!text.includes(SERIAL) && !text.includes(hashMachineId(RAW_MACHINE)), 'nothing readable is sent');
  }
  assert.notEqual(server.wire[0].body.epk, server.wire[1].body.epk, 'a new key for every request');
});

test('a reply changed on the way is refused', async () => {
  await svc.start();
  server.tamper = true;
  await assert.rejects(svc.activateSerial(SERIAL), (e) => e instanceof LicenseError && /could not be verified/.test(e.message));
  assert.equal(svc.view().state, 'not_activated');
});

test('a server key not signed by our license server is refused', async () => {
  const impostor = serverKeys();
  server.envelope = serverEnvelope(impostor.privateKey);
  await svc.start();
  await assert.rejects(svc.activateSerial(SERIAL), (e) => e instanceof LicenseError && /could not be verified/.test(e.message));
  assert.equal(server.wire.length, 0, 'nothing is sent to an unverified server');
});

test('a request the server cannot read: the key is fetched again next time', async () => {
  await svc.start();
  await svc.activateSerial(SERIAL);
  server.envelope = serverEnvelope(keys.privateKey); // the server's encryption key changed
  await svc.checkNow();
  assert.match(svc.view().lastError, /could not read/);
  await svc.checkNow();
  assert.equal(svc.view().lastError, null);
  assert.equal(server.keyFetches, 2);
});
