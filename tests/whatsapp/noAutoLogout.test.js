// A linked WhatsApp number is never logged out by the app on its own: only
// "Log out" in the app or a logout from the phone (401) ends the session.
// Baileys is replaced by a fake socket; the clock is mocked.
import { test, mock, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

const sockets = [];
mock.module('baileys', {
  defaultExport: () => {
    const ev = new EventEmitter();
    const socket = { ev, user: null, queries: [], end: () => {}, query: async (node) => { socket.queries.push(node); return {}; }, logout: async () => { socket.loggedOut = true; } };
    sockets.push(socket);
    return socket;
  },
  namedExports: {
    Browsers: { windows: () => ['Windows', 'Desktop', '10'] },
    DisconnectReason: { loggedOut: 401, badSession: 500, multideviceMismatch: 411, forbidden: 403, connectionReplaced: 440, restartRequired: 515, timedOut: 408 },
    fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 1] }),
    fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 2] }),
    jidDecode: (jid) => ({ user: String(jid).split('@')[0].split(':')[0] }),
    makeCacheableSignalKeyStore: (keys) => keys,
    proto: { HistorySync: { HistorySyncType: { FULL: 2 } } },
    useMultiFileAuthState: async () => ({ state: { creds: {}, keys: {} }, saveCreds: async () => {} }),
  },
});
mock.module('qrcode', { defaultExport: { toDataURL: async () => 'data:image/png;base64,' } });

const { openTempDb, addCompany } = await import('../helpers/tempDb.js');
const { WhatsAppService } = await import('../../electron/services/whatsappService.js');
const { appState } = await import('../../electron/services/appState.js');

// Every account here has a saved (linked) session until deleteSession is called.
const deleted = new Set();
const sessions = {
  hasSession: (id) => !deleted.has(id),
  loadAuthState: async () => ({ state: { creds: {}, keys: {} }, saveCreds: async () => {} }),
  deleteSession: async (id) => { deleted.add(id); },
};
const tick = () => new Promise((r) => setImmediate(r));
const settle = async () => {
  for (let i = 0; i < 10; i += 1) await tick();
};
const close = (code, message = 'closed') => ({ connection: 'close', lastDisconnect: { error: { output: { statusCode: code }, message } } });

let wa;
let phone = 919800000000;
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

async function linkedNumber() {
  const view = wa.addAccount({ companyId: 'c1' });
  await settle();
  const sock = sockets.at(-1);
  sock.user = { id: `${(phone += 1)}@s.whatsapp.net` };
  sock.ev.emit('connection.update', { connection: 'open' });
  await settle();
  const mine = () => appState.snapshot().whatsapp.accounts.find((a) => a.id === view.id);
  assert.equal(mine().status, 'connected');
  return { id: view.id, mine };
}

for (const [code, name] of [[500, 'session error'], [411, 'multi-device mismatch'], [428, 'connection closed'], [408, 'timed out']]) {
  test(`${code} (${name}): session kept, reconnects by itself`, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000_000 });
    const { id, mine } = await linkedNumber();
    const count = sockets.length;
    sockets.at(-1).ev.emit('connection.update', close(code));
    await settle();
    assert.equal(deleted.has(id), false, 'session not deleted');
    assert.equal(mine().status, 'reconnecting');
    t.mock.timers.tick(2_000);
    await settle();
    assert.equal(sockets.length, count + 1, 'a new connection was opened');
  });
}

for (const code of [440, 403]) {
  test(`${code}: session kept, reconnects after a minute (no fight with another copy)`, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 2_000_000 });
    const { id, mine } = await linkedNumber();
    const count = sockets.length;
    sockets.at(-1).ev.emit('connection.update', close(code));
    await settle();
    assert.equal(deleted.has(id), false);
    assert.equal(mine().status, 'reconnecting');
    t.mock.timers.tick(30_000);
    await settle();
    assert.equal(sockets.length, count, 'not yet');
    t.mock.timers.tick(31_000);
    await settle();
    assert.equal(sockets.length, count + 1);
  });
}

test('401 (logged out from the phone): session deleted, number stays listed as Logged out', async () => {
  const { id, mine } = await linkedNumber();
  sockets.at(-1).ev.emit('connection.update', close(401, 'Connection Failure'));
  await settle();
  assert.equal(deleted.has(id), true);
  assert.equal(mine().status, 'logged_out');
  assert.match(mine().lastError, /logged out from the phone/);
});

test('same number scanned for a second company: clear message, never a raw file error', async () => {
  addCompany('c2', 'Pvt Test002');
  const first = await linkedNumber(); // linked to "Test"
  const number = appState.snapshot().whatsapp.accounts.find((a) => a.id === first.id).phoneNumber;

  // Windows refuses the first delete: files are still being written.
  const realDelete = sessions.deleteSession;
  let calls = 0;
  sessions.deleteSession = async (id) => {
    calls += 1;
    if (calls === 1) throw Object.assign(new Error(`ENOTEMPTY: directory not empty, rmdir '${id}'`), { code: 'ENOTEMPTY' });
    return realDelete(id);
  };
  try {
    const view = wa.addAccount({ companyId: 'c2' });
    await settle();
    const sock = sockets.at(-1);
    sock.user = { id: `${number.slice(1)}@s.whatsapp.net` };
    sock.ev.emit('connection.update', { connection: 'open' });
    await settle();
    const mine = appState.snapshot().whatsapp.accounts.find((a) => a.id === view.id);
    assert.equal(mine.status, 'error');
    assert.match(mine.lastError, /already connected to Test/);
    assert.doesNotMatch(mine.lastError, /ENOTEMPTY/);
    assert.equal(sock.queries.at(-1)?.content?.[0]?.tag, 'remove-companion-device', 'unlink request waited for WhatsApp');
    assert.equal(sock.loggedOut, true, 'the second link was undone on the phone');
    assert.equal(deleted.has(first.id), false, 'the first company keeps its WhatsApp');
  } finally {
    sessions.deleteSession = realDelete;
  }
});

test('Log out in the app: WhatsApp is told, session deleted, number removed', async () => {
  const { id } = await linkedNumber();
  const sock = sockets.at(-1);
  await wa.removeAccount(id);
  assert.equal(sock.queries.at(-1)?.content?.[0]?.tag, 'remove-companion-device');
  assert.equal(sock.loggedOut, true, 'phone told to remove the linked device');
  assert.equal(deleted.has(id), true);
  assert.equal(appState.snapshot().whatsapp.accounts.some((a) => a.id === id), false);
});

test('one WhatsApp number per company: a second one is refused with a clear message', async () => {
  await linkedNumber();
  assert.throws(() => wa.addAccount({ companyId: 'c1' }), /already has a WhatsApp number .*Only one number per company/);
});

test('a linked number that keeps failing: tries slow down to every 5 minutes (WhatsApp blocks frequent connects)', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 3_000_000 });
  const { mine } = await linkedNumber();
  const delays = [];
  for (let i = 0; i < 11; i += 1) {
    sockets.at(-1).ev.emit('connection.update', close(500));
    await settle();
    const delay = mine().nextRetryAt - Date.now();
    delays.push(delay);
    t.mock.timers.tick(delay + 1);
    await settle();
  }
  assert.ok(delays[0] < 3_000, 'first retry quickly');
  assert.ok(delays[9] <= 61_000, 'up to a minute while it is new');
  assert.ok(delays[10] >= 5 * 60_000, 'after 10 failures in a row: every 5 minutes');
});
