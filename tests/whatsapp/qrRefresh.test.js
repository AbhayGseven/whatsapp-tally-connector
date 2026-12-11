// QR codes keep renewing while a phone is being linked (4 minutes), then stop.
// Baileys is replaced by a fake socket; the clock is mocked.
import { test, mock, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

const sockets = [];
mock.module('baileys', {
  defaultExport: () => {
    const ev = new EventEmitter();
    const socket = { ev, user: null, end: () => {}, logout: async () => {} };
    sockets.push(socket);
    return socket;
  },
  namedExports: {
    Browsers: { windows: () => ['Windows', 'Desktop', '10'] },
    DisconnectReason: { loggedOut: 401, badSession: 500, multideviceMismatch: 411, forbidden: 403, connectionReplaced: 440, restartRequired: 515, timedOut: 408 },
    fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 1] }),
    fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 2] }),
    jidDecode: (jid) => ({ user: String(jid).split('@')[0] }),
    makeCacheableSignalKeyStore: (keys) => keys,
    proto: { HistorySync: { HistorySyncType: { FULL: 2 } } },
    useMultiFileAuthState: async () => ({ state: { creds: {}, keys: {} }, saveCreds: async () => {} }),
  },
});
mock.module('qrcode', { defaultExport: { toDataURL: async (qr) => `data:image/png;base64,${Buffer.from(qr).toString('base64')}` } });

const { openTempDb, addCompany } = await import('../helpers/tempDb.js');
const { WhatsAppService } = await import('../../electron/services/whatsappService.js');

const sessions = {
  hasSession: () => false, // never linked
  loadAuthState: async () => ({ state: { creds: {}, keys: {} }, saveCreds: async () => {} }),
  deleteSession: async () => {},
};
const tick = () => new Promise((r) => setImmediate(r));
const settle = async () => {
  for (let i = 0; i < 10; i += 1) await tick();
};
const timeout = { error: { output: { statusCode: 408 }, message: 'QR refs attempts ended' } };

let wa;
before(() => {
  openTempDb();
  addCompany('c1', 'Test');
  wa = new WhatsAppService();
  wa.init(sessions);
});
// One WhatsApp number per company: every test links its number to a company without one.
beforeEach(async () => {
  const { getDb } = await import('../../electron/services/database.js');
  getDb().exec('DELETE FROM whatsapp_accounts');
});

test('a fresh QR series is fetched by itself while linking, then it stops after 4 minutes', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
  const view = wa.addAccount({ companyId: 'c1' });
  await settle();
  const get = () => wa.getSocket(view.id); // null until connected
  assert.equal(get(), null);
  const current = () => sockets.at(-1);

  current().ev.emit('connection.update', { qr: 'QR-1' });
  await settle();

  // WhatsApp ends its QR series: the app must open a new socket for new codes.
  const before = sockets.length;
  current().ev.emit('connection.update', { connection: 'close', lastDisconnect: timeout });
  await settle();
  assert.equal(sockets.length, before, 'not at once: at least 5 s after the previous series began');
  t.mock.timers.tick(5_000);
  await settle();
  assert.equal(sockets.length, before + 1, 'new socket = new QR series');
  current().ev.emit('connection.update', { qr: 'QR-2' });
  await settle();

  // 5 minutes later the series ends again: now it stops and asks the user.
  t.mock.timers.setTime(1_000_000 + 5 * 60_000);
  const count = sockets.length;
  current().ev.emit('connection.update', { connection: 'close', lastDisconnect: timeout });
  await settle();
  assert.equal(sockets.length, count, 'no new socket after the 4-minute window');
});

test('the app state shows renewing while linking and a clear message afterwards', async (t) => {
  const { appState } = await import('../../electron/services/appState.js');
  t.mock.timers.enable({ apis: ['Date'], now: 5_000_000 });
  const view = wa.addAccount({ companyId: 'c1' });
  await settle();
  const mine = () => appState.snapshot().whatsapp.accounts.find((a) => a.id === view.id);
  assert.equal(mine().qrRefreshUntil, 5_000_000 + 4 * 60_000);
  sockets.at(-1).ev.emit('connection.update', { qr: 'QR-A' });
  await settle();
  assert.equal(mine().status, 'qr');
  assert.match(mine().qrDataUrl, /^data:image\/png/);

  t.mock.timers.setTime(5_000_000 + 4 * 60_000 + 1);
  sockets.at(-1).ev.emit('connection.update', { connection: 'close', lastDisconnect: timeout });
  await settle();
  assert.equal(mine().status, 'disconnected');
  assert.equal(mine().qrRefreshUntil, null);
  assert.match(mine().lastError, /Link again/);
});

test('Cancel (remove) stops the renewing', async (t) => {
  const { appState } = await import('../../electron/services/appState.js');
  t.mock.timers.enable({ apis: ['Date'], now: 9_000_000 });
  const view = wa.addAccount({ companyId: 'c1' });
  await settle();
  const sock = sockets.at(-1);
  sock.ev.emit('connection.update', { qr: 'QR-X' });
  await settle();
  await wa.removeAccount(view.id);
  const count = sockets.length;
  sock.ev.emit('connection.update', { connection: 'close', lastDisconnect: timeout });
  await settle();
  assert.equal(sockets.length, count, 'no new socket after Cancel');
  assert.equal(appState.snapshot().whatsapp.accounts.some((a) => a.id === view.id), false);
});

test('refused before any QR (e.g. 428 / 405): no retry loop, clear error', async (t) => {
  const { appState } = await import('../../electron/services/appState.js');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 20_000_000 });
  const view = wa.addAccount({ companyId: 'c1' });
  await settle();
  const count = sockets.length;
  const refused = { error: { output: { statusCode: 428 }, message: 'Connection Terminated' } };
  sockets.at(-1).ev.emit('connection.update', { connection: 'close', lastDisconnect: refused });
  await settle();
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(sockets.length, count, 'no new connection attempt');
  const mine = appState.snapshot().whatsapp.accounts.find((a) => a.id === view.id);
  assert.equal(mine.status, 'error');
  assert.equal(mine.qrRefreshUntil, null);
  assert.match(mine.lastError, /refused the connection before showing a QR code \(428 Connection Terminated\)/);
  assert.match(mine.lastError, /"Link again" after \d/);

  // "Link again" before the wait (2 minutes) is over: no new connection, the time is shown.
  t.mock.timers.setTime(20_000_000 + 90_000);
  await wa.connect(view.id);
  await settle();
  assert.equal(sockets.length, count, 'not tried again during the wait');
  const blocked = appState.snapshot().whatsapp.accounts.find((a) => a.id === view.id);
  assert.match(blocked.lastError, /Please wait until/);
  // After the wait: tried again. A second refusal -> a longer wait (5 minutes).
  t.mock.timers.setTime(20_000_000 + 3 * 60_000);
  await wa.connect(view.id);
  await settle();
  assert.equal(sockets.length, count + 1, 'tried again after the wait');
  sockets.at(-1).ev.emit('connection.update', { connection: 'close', lastDisconnect: refused });
  await settle();
  t.mock.timers.setTime(20_000_000 + 3 * 60_000 + 4 * 60_000);
  await wa.connect(view.id);
  await settle();
  assert.equal(sockets.length, count + 1, 'second refusal: still waiting after 4 minutes');
  // A QR code shows again -> WhatsApp accepts links: the wait is cleared.
  t.mock.timers.setTime(20_000_000 + 3 * 60_000 + 6 * 60_000);
  await wa.connect(view.id);
  await settle();
  sockets.at(-1).ev.emit('connection.update', { qr: 'QR-OK' });
  await settle();
  assert.equal(appState.snapshot().whatsapp.accounts.find((a) => a.id === view.id).status, 'qr');
});
