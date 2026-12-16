// Licensing service against a fake Firestore REST API that applies the same rules as
// firebase/firestore.rules (read one document, never list; a PC place is created once,
// only on an Active serial and only up to max_pcs; nothing else can be written).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { LicenseService, LicenseError } from '../../electron/services/license/licenseService.js';
import { hashMachineId } from '../../electron/services/license/crypto.js';

const SERIAL = '712345678';
const RAW_MACHINE = '11111111-2222-3333-4444-555555555555';
const DAY_MS = 86_400_000;
const PROJECT = 'gseventallysync';
const DOCS = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;

let tallySerial; // what the fake Tally answers (null: Tally closed, '': no serial)
let tallyAddresses = [];
let clock;
let firestore;
let svc;
const services = [];

// ------------------------------------------------------------ fake Firestore

function toValue(v) {
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (Number.isInteger(v)) return { integerValue: String(v) };
  if (v === null) return { nullValue: null };
  return { stringValue: String(v) };
}
const fromValue = (v) => ('integerValue' in v ? Number(v.integerValue) : 'stringValue' in v ? v.stringValue : 'booleanValue' in v ? v.booleanValue : null);

function fakeFirestore() {
  const fs = {
    docs: new Map(), // path -> data
    calls: [],
    down: false,
    writes: [],
  };
  const reply = (status, json) => ({ status, headers: { get: (h) => (h.toLowerCase() === 'date' ? new Date(clock.now).toUTCString() : null) }, json: async () => json });
  const denied = () => reply(403, { error: { code: 403, status: 'PERMISSION_DENIED' } });

  // The rules (firebase/firestore.rules), for one new PC place.
  function mayCreatePlace(path, data, transforms) {
    const m = /^serials\/(\d+)\/pcs\/([^/]+)$/.exec(path);
    if (!m) return false;
    const serial = fs.docs.get(`serials/${m[1]}`);
    if (!serial || !/^[1-9][0-9]?$/.test(m[2])) return false;
    if (Number(m[2]) > (serial.max_pcs ?? 1)) return false;
    if ((serial.status ?? '') !== 'Active') return false;
    const keys = [...Object.keys(data), ...transforms.map((t) => t.fieldPath)];
    if (!keys.every((k) => ['machine', 'pc_name', 'app_version', 'activated_at'].includes(k))) return false;
    if (!/^[0-9a-f]{64}$/.test(data.machine ?? '')) return false;
    if (String(data.pc_name ?? '').length > 100 || String(data.app_version ?? '').length > 40) return false;
    return transforms.some((t) => t.fieldPath === 'activated_at' && t.setToServerValue === 'REQUEST_TIME');
  }

  // trials/<serial>: once, only for a serial not in serials/, while trials are on.
  function mayCreateTrial(path, data, transforms) {
    const m = /^trials\/(\d{6,20})$/.exec(path);
    if (!m || fs.docs.has(`serials/${m[1]}`)) return false;
    if (fs.docs.get('public/settings')?.trials_enabled === false) return false;
    const keys = [...Object.keys(data), ...transforms.map((t) => t.fieldPath)];
    if (!keys.every((k) => ['machine', 'pc_name', 'app_version', 'started_at'].includes(k))) return false;
    if (!/^[0-9a-f]{64}$/.test(data.machine ?? '')) return false;
    return transforms.some((t) => t.fieldPath === 'started_at' && t.setToServerValue === 'REQUEST_TIME');
  }

  fs.fetch = async (url, init = {}) => {
    fs.calls.push({ url, method: init.method });
    if (fs.down) throw new TypeError('fetch failed');
    const clean = url.split('?')[0];
    if (init.method === 'POST' && clean.endsWith('/documents:commit')) {
      const [write] = JSON.parse(init.body).writes;
      const path = decodeURIComponent(write.update.name.split('/documents/')[1]);
      const data = Object.fromEntries(Object.entries(write.update.fields).map(([k, v]) => [k, fromValue(v)]));
      if (write.currentDocument?.exists !== false) return denied(); // only "create" is allowed
      const transforms = write.updateTransforms ?? [];
      const isTrial = path.startsWith('trials/');
      if (!(isTrial ? mayCreateTrial(path, data, transforms) : mayCreatePlace(path, data, transforms))) return denied();
      if (fs.docs.has(path)) return reply(409, { error: { code: 409, status: 'ALREADY_EXISTS' } });
      fs.docs.set(path, { ...data, [isTrial ? 'started_at' : 'activated_at']: new Date(clock.now) });
      fs.writes.push(path);
      return reply(200, { writeResults: [{}] });
    }
    if (init.method !== 'GET' || !clean.startsWith(`${DOCS}/`)) return denied();
    const path = decodeURIComponent(clean.slice(DOCS.length + 1));
    const parts = path.split('/');
    if (parts.length % 2 !== 0) return denied(); // listing a collection: never allowed
    const readable = /^serials\/\d+$/.test(path) || /^serials\/\d+\/pcs\/[^/]+$/.test(path) || /^trials\/\d+$/.test(path) || path === 'public/settings';
    if (!readable) return denied();
    const data = fs.docs.get(path);
    if (!data) return reply(404, { error: { code: 404, status: 'NOT_FOUND' } });
    return reply(200, { name: path, fields: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, toValue(v)])) });
  };
  return fs;
}

const serial = () => firestore.docs.get(`serials/${SERIAL}`);
const editSerial = (patch) => firestore.docs.set(`serials/${SERIAL}`, { ...serial(), ...patch });

// ------------------------------------------------------------------- PCs

function makeService({ machine = RAW_MACHINE, store = new Map(), config, foreignKeys = false } = {}) {
  const s = new LicenseService();
  s.store = store;
  s.init({
    config: config ?? { configured: true, projectId: PROJECT, apiKey: 'AIzaSyExampleExampleExample12345', untrustedCertificates: false, devBypass: false },
    store: {
      get: (k) => (store.has(k) ? structuredClone(store.get(k)) : null),
      set: (k, v) => store.set(k, structuredClone(v)),
      delete: (k) => store.delete(k),
    },
    // like safeStorage: only this PC can decrypt what it encrypted
    encrypt: async (t) => `enc:${machine}:${Buffer.from(t).toString('base64')}`,
    decrypt: async (c) => {
      const [, owner, data] = c.split(':');
      if (owner !== machine || foreignKeys) throw new Error('cannot decrypt');
      return Buffer.from(data, 'base64').toString();
    },
    readMachineId: async () => machine,
    readTallySerial: async (address) => {
      tallyAddresses.push(address);
      if (tallySerial === null) throw new Error('Cannot reach Tally at http://192.168.1.10:9000. Check that Tally is open.');
      return tallySerial;
    },
    fetch: (...a) => firestore.fetch(...a),
    now: () => clock.now,
    appInfo: { version: '0.3.0', pcName: `PC-${machine.slice(0, 4)}`, os: 'Windows_NT 10' },
    getAccounts: () => [
      { id: 'a1', status: 'connected' },
      { id: 'a2', status: 'connected' },
      { id: 'a3', status: 'connected' },
    ],
  });
  services.push(s);
  return s;
}

beforeEach(() => {
  tallySerial = SERIAL;
  tallyAddresses = [];
  clock = { now: Date.UTC(2027, 0, 15, 6, 0, 0) }; // 2027-01-15 11:30 India
  firestore = fakeFirestore();
  firestore.docs.set(`serials/${SERIAL}`, {
    status: 'Active', customer_name: 'Test Traders', plan: 'Yearly', plan_start_date: '2026-12-12', plan_end_date: '2027-12-11',
    max_pcs: 1, max_whatsapp_accounts: 2, api_enabled: true, daily_message_limit: 500,
  });
  firestore.docs.set('public/settings', { sales_phone: '+91 99999 00000', sales_email: 'sales@example.com', sales_message: 'Call us to renew.' });
  svc = makeService();
});
afterEach(() => {
  for (const s of services.splice(0)) s.stop();
});

// ---------------------------------------------------------------- activation

test('not activated at first: locked, nothing sent', async () => {
  await svc.start();
  assert.equal(svc.isUsable(), false);
  assert.equal(svc.view().state, 'not_activated');
  assert.equal(firestore.calls.length, 0);
});

test('a registered serial with a current plan activates this PC from Tally', async () => {
  await svc.start();
  const view = await svc.activateFromTally({ host: '192.168.1.10', port: '9000' });
  assert.equal(view.state, 'active');
  assert.equal(view.usable, true);
  assert.equal(view.customerName, 'Test Traders');
  assert.equal(view.plan, 'Yearly');
  assert.equal(view.licenseKey, SERIAL);
  assert.equal(view.expiryDate, '2027-12-11');
  assert.equal(svc.maxWhatsappAccounts(), 2);
  assert.equal(svc.apiEnabled(), true);
  assert.equal(svc.dailyMessageLimit(), 500);
  assert.equal(view.salesContact.phone, '+91 99999 00000');
  assert.equal(view.accountsOverLimit, true, '3 connected numbers, plan allows 2');
  assert.deepEqual(tallyAddresses.at(-1), { host: '192.168.1.10', port: '9000' }, 'read from the Tally at that address');
  const place = firestore.docs.get(`serials/${SERIAL}/pcs/1`);
  assert.equal(place.machine, hashMachineId(RAW_MACHINE), 'only the hash of the machine id leaves the PC');
  assert.equal(place.pc_name, 'PC-1111');
  assert.ok(place.activated_at instanceof Date);
  assert.match(svc.store.get('license.record'), /^enc:/, 'the record is kept encrypted');
});

test('restart: the saved record is used offline', async () => {
  await svc.start();
  await svc.activateSerial(SERIAL);
  svc.stop();
  firestore.down = true;
  const again = makeService({ store: svc.store });
  await again.start();
  assert.equal(again.view().state, 'active');
});

test('trials turned off: an unregistered serial is refused and nothing is saved', async () => {
  firestore.docs.set('public/settings', { ...firestore.docs.get('public/settings'), trials_enabled: false });
  await svc.start();
  tallySerial = '799999999';
  await assert.rejects(svc.activateFromTally(null), /not registered with us\. Please contact our sales team \(\+91 99999 00000\)/);
  assert.equal(svc.view().state, 'not_activated');
  assert.equal(firestore.writes.length, 0);
  assert.equal(svc.store.has('license.record'), false);
});

test('blocked, no end date, not started, expired: refused with the reason', async () => {
  await svc.start();
  editSerial({ status: 'Blocked' });
  await assert.rejects(svc.activateSerial(SERIAL), /blocked/);
  editSerial({ status: 'Active', plan_end_date: null });
  await assert.rejects(svc.activateSerial(SERIAL), /no active subscription/);
  editSerial({ plan_end_date: '2027-12-11', plan_start_date: '2027-02-01' });
  await assert.rejects(svc.activateSerial(SERIAL), /no active subscription/);
  editSerial({ plan_start_date: '2026-01-01', plan_end_date: '2027-01-14' });
  await assert.rejects(svc.activateSerial(SERIAL), /This subscription has expired\. Call us to renew\./);
  assert.equal(firestore.writes.length, 0, 'no PC place was taken');
});

test('only status, plan dates and daily limit are needed; the rest has defaults', async () => {
  firestore.docs.set(`serials/${SERIAL}`, { status: 'Active', plan_start_date: '2026-12-12', plan_end_date: '2027-12-11', daily_message_limit: 100 });
  await svc.start();
  const view = await svc.activateSerial(SERIAL);
  assert.equal(view.state, 'active');
  assert.equal(view.customerName, null);
  assert.equal(view.plan, null);
  assert.equal(svc.maxWhatsappAccounts(), 1);
  assert.equal(svc.apiEnabled(), true);
  assert.equal(svc.dailyMessageLimit(), 100);
  const second = makeService({ machine: '22222222-0000' });
  await second.start();
  await assert.rejects(second.activateSerial(SERIAL), /already used on 1 PC/);
});

test('a serial without status is not active', async () => {
  firestore.docs.set(`serials/${SERIAL}`, { plan_start_date: '2026-12-12', plan_end_date: '2027-12-11', daily_message_limit: 0 });
  await svc.start();
  await assert.rejects(svc.activateSerial(SERIAL), /not active/);
});

test('api_enabled false turns the WhatsApp API off', async () => {
  editSerial({ api_enabled: false });
  await svc.start();
  await svc.activateSerial(SERIAL);
  assert.equal(svc.apiEnabled(), false);
});

test('dates picked in the Firebase console (timestamps) work', async () => {
  editSerial({ plan_end_date: new Date('2027-12-10T18:30:00Z') }); // 2027-12-11 00:00 India
  await svc.start();
  assert.equal((await svc.activateSerial(SERIAL)).expiryDate, '2027-12-11');
});

test('Max PCs: a second PC is refused, the same PC again keeps its place, more PCs allow it', async () => {
  await svc.start();
  await svc.activateSerial(SERIAL);
  const second = makeService({ machine: '22222222-0000' });
  await second.start();
  await assert.rejects(second.activateSerial(SERIAL), /already used on 1 PC\(s\)\. Ask sales to reset it/);
  const reinstall = makeService(); // same PC, fresh install
  await reinstall.start();
  assert.equal((await reinstall.activateSerial(SERIAL)).state, 'active');
  assert.equal(firestore.writes.length, 1, 'the PC kept its place');
  editSerial({ max_pcs: 2 });
  assert.equal((await second.activateSerial(SERIAL)).state, 'active');
  assert.equal(firestore.docs.get(`serials/${SERIAL}/pcs/2`).machine, hashMachineId('22222222-0000'));
});

test('the rules stop tricks: places above Max PCs, overwriting a place, listing serials', async () => {
  const create = (path, fields, transforms = [{ fieldPath: 'activated_at', setToServerValue: 'REQUEST_TIME' }]) =>
    firestore.fetch(`${DOCS}:commit`, {
      method: 'POST',
      body: JSON.stringify({ writes: [{ update: { name: `projects/${PROJECT}/databases/(default)/documents/${path}`, fields }, currentDocument: { exists: false }, updateTransforms: transforms }] }),
    });
  const machine = { stringValue: 'a'.repeat(64) };
  assert.equal((await create(`serials/${SERIAL}/pcs/2`, { machine })).status, 403, 'above max_pcs');
  assert.equal((await create(`serials/${SERIAL}/pcs/1`, { machine })).status, 200);
  assert.equal((await create(`serials/${SERIAL}/pcs/1`, { machine })).status, 409, 'a place is never overwritten');
  assert.equal((await create(`serials/${SERIAL}/pcs/9`, { machine, max_pcs: { integerValue: '9' } })).status, 403);
  assert.equal((await create(`serials/999`, { machine })).status, 403, 'serials cannot be written');
  assert.equal((await firestore.fetch(`${DOCS}/serials`, { method: 'GET' })).status, 403, 'serials cannot be listed');
  assert.equal((await firestore.fetch(`${DOCS}/serials/${SERIAL}/pcs`, { method: 'GET' })).status, 403);
});

// ------------------------------------------------------------------- checks

test('end date passed: locked; a renewal (new end date) unlocks at the next check', async () => {
  await svc.start();
  await svc.activateSerial(SERIAL);
  editSerial({ plan_end_date: '2027-01-14' });
  assert.equal((await svc.checkNow()).state, 'expired');
  assert.match(svc.view().lastError, /expired/);
  editSerial({ plan_end_date: '2028-01-14' });
  const view = await svc.checkNow();
  assert.equal(view.state, 'active');
  assert.equal(view.expiryDate, '2028-01-14');
  assert.equal(view.lastError, null);
});

test('the plan ends at the end of its end date even without a check', async () => {
  editSerial({ plan_end_date: '2027-01-16' });
  await svc.start();
  await svc.activateSerial(SERIAL);
  firestore.down = true;
  clock.now = Date.UTC(2027, 0, 16, 18, 29); // 23:59 India
  svc.stop();
  const later = makeService({ store: svc.store });
  await later.start();
  assert.equal(later.view().state, 'active');
  clock.now = Date.UTC(2027, 0, 16, 18, 30);
  later.stop();
  const after = makeService({ store: svc.store });
  await after.start();
  assert.equal(after.view().state, 'expired');
});

test('blocked while in use: suspended; unblocked: active', async () => {
  await svc.start();
  await svc.activateSerial(SERIAL);
  editSerial({ status: 'Blocked' });
  assert.equal((await svc.checkNow()).state, 'suspended');
  editSerial({ status: 'Active' });
  assert.equal((await svc.checkNow()).state, 'active');
});

test('PC reset (its place deleted in the console): the PC forgets and can activate again', async () => {
  await svc.start();
  await svc.activateSerial(SERIAL);
  firestore.docs.delete(`serials/${SERIAL}/pcs/1`);
  const view = await svc.checkNow();
  assert.equal(view.state, 'not_activated');
  assert.match(view.lastError, /removed from the license/);
  assert.equal((await svc.activateSerial(SERIAL)).state, 'active');
});

test('the place given to another PC, or the serial deleted: this PC is removed', async () => {
  await svc.start();
  await svc.activateSerial(SERIAL);
  firestore.docs.set(`serials/${SERIAL}/pcs/1`, { machine: 'b'.repeat(64) });
  assert.equal((await svc.checkNow()).state, 'not_activated');
  firestore.docs.delete(`serials/${SERIAL}/pcs/1`);
  await svc.activateSerial(SERIAL);
  firestore.docs.delete(`serials/${SERIAL}`);
  assert.equal((await svc.checkNow()).state, 'not_activated');
});

test('offline longer than 3 days locks; coming back online unlocks', async () => {
  await svc.start();
  await svc.activateSerial(SERIAL);
  firestore.down = true;
  clock.now += 3 * DAY_MS - 60_000;
  await svc.checkNow();
  assert.equal(svc.view().state, 'active');
  assert.match(svc.view().lastError, /internet/);
  clock.now += 120_000;
  await svc.checkNow();
  assert.equal(svc.view().state, 'offline');
  firestore.down = false;
  assert.equal((await svc.checkNow()).state, 'active');
});

test('clock set back: locked until a check gets the real time', async () => {
  await svc.start();
  await svc.activateSerial(SERIAL);
  const real = clock.now;
  clock.now = real - 2 * 3600_000;
  svc.stop();
  const s = makeService({ store: svc.store });
  await s.start();
  assert.equal(s.view().state, 'clock_error');
  clock.now = real;
  assert.equal((await s.checkNow()).state, 'active');
});

test('a license copied to another PC does not work there', async () => {
  await svc.start();
  await svc.activateSerial(SERIAL);
  const copy = makeService({ machine: '33333333-0000', store: new Map(svc.store) });
  firestore.down = true;
  await copy.start();
  assert.equal(copy.view().state, 'invalid');
  assert.equal(copy.isUsable(), false);
});

// ------------------------------------------------------------------ Tally serial

test('a different Tally locks the license; a closed Tally does not', async () => {
  await svc.start();
  await svc.activateSerial(SERIAL);
  tallySerial = null;
  await svc.checkNow();
  assert.equal(svc.isUsable(), true, 'Tally not reachable: keeps working');
  tallySerial = '799999999';
  await svc.checkNow();
  assert.equal(svc.view().state, 'tally_mismatch');
  tallySerial = SERIAL;
  await svc.checkNow();
  assert.equal(svc.isUsable(), true);
});

test('read from Tally at the address typed on the License page; failures say why', async () => {
  await svc.start();
  assert.equal(await svc.detectTallySerial({ host: '192.168.1.10', port: '9000' }), SERIAL);
  assert.equal(svc.view().tallySerialSeen, SERIAL);
  tallySerial = null;
  await assert.rejects(svc.detectTallySerial({ host: '192.168.1.10', port: '9000' }), (e) => e instanceof LicenseError && /Cannot reach Tally/.test(e.message));
  tallySerial = '';
  await assert.rejects(svc.detectTallySerial(null), /no serial number/);
  assert.equal(svc.view().tallySerialSeen, SERIAL, 'a failed read keeps the last serial seen');
});

test('Tally cannot be read: nothing is sent and the PC stays not activated', async () => {
  await svc.start();
  tallySerial = null;
  await assert.rejects(svc.activateFromTally(null), /Cannot reach Tally/);
  assert.equal(firestore.calls.length, 0, 'Firestore is not asked');
  assert.equal(svc.view().state, 'not_activated');
});

test('a project that is not set up (requests refused) is not mistaken for "not registered"', async () => {
  await svc.start();
  const real = firestore.fetch;
  firestore.fetch = async () => ({ status: 403, headers: { get: () => null }, json: async () => ({ error: { status: 'PERMISSION_DENIED' } }) });
  await assert.rejects(svc.activateSerial(SERIAL), /not available right now/);
  firestore.fetch = real;
});

test('Firestore unreachable during activation: says so, not activated', async () => {
  await svc.start();
  firestore.down = true;
  await assert.rejects(svc.activateSerial(SERIAL), /Cannot reach the license server/);
  assert.equal(svc.view().state, 'not_activated');
});

// ------------------------------------------------------------------ builds

test('development build without settings: unlocked, nothing sent', async () => {
  const dev = makeService({ config: { configured: false, projectId: null, apiKey: null, untrustedCertificates: false, devBypass: true } });
  await dev.start();
  assert.equal(dev.isUsable(), true);
  assert.equal(dev.view().state, 'dev');
  assert.equal(firestore.calls.length, 0);
});

test('packaged build without settings, or trusting extra certificates: locked', async () => {
  const none = makeService({ config: { configured: false, projectId: null, apiKey: null, untrustedCertificates: false, devBypass: false } });
  await none.start();
  assert.equal(none.view().state, 'not_configured');
  const mitm = makeService({ config: { configured: true, projectId: PROJECT, apiKey: null, untrustedCertificates: true, devBypass: false } });
  await mitm.start();
  assert.equal(mitm.view().state, 'invalid');
  await assert.rejects(mitm.activateSerial(SERIAL), /extra certificates/);
});

test('the old ERPNext license data is removed on start', async () => {
  svc.store.set('license.token', 'x');
  svc.store.set('license.device_key', 'y');
  await svc.start();
  assert.equal(svc.store.has('license.token'), false);
  assert.equal(svc.store.has('license.device_key'), false);
});

// ------------------------------------------------------------------ free trial

const NEW_SERIAL = '799999999';

test('a new Tally serial gets a 7-day free trial on its first activation', async () => {
  await svc.start();
  tallySerial = NEW_SERIAL;
  const view = await svc.activateFromTally(null);
  assert.equal(view.state, 'trial');
  assert.equal(view.usable, true);
  assert.equal(view.plan, '7-day free trial');
  assert.equal(view.licenseKey, NEW_SERIAL);
  assert.equal(view.expiryDate, '2027-01-21', '15 Jan + 6 days: valid through the 7th day');
  assert.equal(view.daysLeft, 7);
  assert.equal(view.warning, true, 'the days left always show for a trial');
  const trial = firestore.docs.get(`trials/${NEW_SERIAL}`);
  assert.equal(trial.machine, hashMachineId(RAW_MACHINE));
  assert.ok(trial.started_at instanceof Date, "Google's time");
  assert.equal(firestore.docs.has(`serials/${NEW_SERIAL}`), false, 'the trial never registers the serial');
});

test('the trial uses its settings: length and limits', async () => {
  firestore.docs.set('public/settings', { trial_days: 14, trial_daily_message_limit: 50, trial_max_whatsapp_accounts: 2, trial_api_enabled: false });
  await svc.start();
  tallySerial = NEW_SERIAL;
  const view = await svc.activateFromTally(null);
  assert.equal(view.plan, '14-day free trial');
  assert.equal(view.expiryDate, '2027-01-28');
  assert.equal(svc.dailyMessageLimit(), 50);
  assert.equal(svc.maxWhatsappAccounts(), 2);
  assert.equal(svc.apiEnabled(), false);
});

test('a trial extended by Gseven (its own trial_days) runs longer, at the next check', async () => {
  firestore.docs.set('public/settings', { trial_days: 14 });
  await svc.start();
  tallySerial = NEW_SERIAL;
  await svc.activateFromTally(null);
  clock.now = Date.UTC(2027, 0, 29, 6, 0); // 29 Jan: the 14-day trial ended yesterday
  assert.equal((await svc.checkNow()).state, 'expired');
  firestore.docs.get(`trials/${NEW_SERIAL}`).trial_days = 30; // edited in ERPNext
  const view = await svc.checkNow();
  assert.equal(view.state, 'trial');
  assert.equal(view.plan, '30-day free trial');
  assert.equal(view.expiryDate, '2027-02-13');
});

test('the trial ends after 7 days and cannot be started again (reinstall)', async () => {
  await svc.start();
  tallySerial = NEW_SERIAL;
  await svc.activateFromTally(null);
  clock.now = Date.UTC(2027, 0, 21, 18, 29); // 21 Jan 23:59 India: last minute
  assert.equal((await svc.checkNow()).state, 'trial');
  clock.now = Date.UTC(2027, 0, 21, 18, 31);
  const ended = await svc.checkNow();
  assert.equal(ended.state, 'expired');
  assert.equal(ended.usable, false);
  assert.match(ended.lastError, /7-day free trial ended on 2027-01-21\. To keep using the connector, buy a subscription\. Please contact our sales team \(\+91 99999 00000\)/);
  // a reinstall on the same PC: the same ended trial, no new one
  const again = makeService();
  await again.start();
  await assert.rejects(again.activateSerial(NEW_SERIAL), /free trial ended/);
});

test('one trial per serial: another PC is refused', async () => {
  await svc.start();
  tallySerial = NEW_SERIAL;
  await svc.activateFromTally(null);
  const other = makeService({ machine: '44444444-0000' });
  await other.start();
  await assert.rejects(other.activateSerial(NEW_SERIAL), /already used on another PC/);
});

test('bought during the trial: the paid plan takes over at the next check', async () => {
  await svc.start();
  tallySerial = NEW_SERIAL;
  await svc.activateFromTally(null);
  firestore.docs.set(`serials/${NEW_SERIAL}`, {
    status: 'Active', customer_name: 'New Customer', plan: 'Yearly', plan_start_date: '2027-01-15', plan_end_date: '2028-01-14', daily_message_limit: 1000,
  });
  const view = await svc.checkNow();
  assert.equal(view.state, 'active');
  assert.equal(view.plan, 'Yearly');
  assert.equal(view.expiryDate, '2028-01-14');
  assert.equal(firestore.docs.get(`serials/${NEW_SERIAL}/pcs/1`).machine, hashMachineId(RAW_MACHINE), 'took a PC place');
});

test('a blocked or removed trial stops the PC', async () => {
  await svc.start();
  tallySerial = NEW_SERIAL;
  await svc.activateFromTally(null);
  firestore.docs.set(`trials/${NEW_SERIAL}`, { ...firestore.docs.get(`trials/${NEW_SERIAL}`), status: 'Blocked' });
  assert.equal((await svc.checkNow()).state, 'suspended');
  firestore.docs.delete(`trials/${NEW_SERIAL}`);
  assert.equal((await svc.checkNow()).state, 'not_activated');
});

test('the rules: no trial for a registered serial, a faked start time, or extra fields', async () => {
  const create = (path, fields, transforms = [{ fieldPath: 'started_at', setToServerValue: 'REQUEST_TIME' }]) =>
    firestore.fetch(`${DOCS}:commit`, {
      method: 'POST',
      body: JSON.stringify({ writes: [{ update: { name: `projects/${PROJECT}/databases/(default)/documents/${path}`, fields }, currentDocument: { exists: false }, updateTransforms: transforms }] }),
    });
  const machine = { stringValue: 'a'.repeat(64) };
  assert.equal((await create(`trials/${SERIAL}`, { machine })).status, 403, 'registered serial: no trial');
  assert.equal((await create(`trials/${NEW_SERIAL}`, { machine, started_at: { timestampValue: '2030-01-01T00:00:00Z' } }, [])).status, 403, 'start time cannot be faked');
  assert.equal((await create(`trials/${NEW_SERIAL}`, { machine, trial_days: { integerValue: '365' } })).status, 403, 'no extra fields');
  assert.equal((await create(`trials/${NEW_SERIAL}`, { machine })).status, 200);
  assert.equal((await create(`trials/${NEW_SERIAL}`, { machine })).status, 409, 'once only');
  assert.equal((await firestore.fetch(`${DOCS}/trials`, { method: 'GET' })).status, 403, 'trials cannot be listed');
});
