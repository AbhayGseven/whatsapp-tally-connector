// Email sender account: settings, the encrypted password, and real logins / sends against
// a local SMTP server (smtp-server, with its self-signed certificate) - nothing leaves the PC.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { SMTPServer } from 'smtp-server';
import { openTempDb } from '../helpers/tempDb.js';
import { getSetting } from '../../electron/services/database.js';
import { EmailError, EmailService } from '../../electron/services/email/index.js';

const USER = 'sender@example.com';
const PASS = 'abcdefghijklmnop';
let servers = [];
let received = [];
let authCalls = 0;

// encrypt / decrypt like safeStorage (reversible here, never the plain text in the database)
const encrypt = async (t) => `enc:${Buffer.from(t).toString('base64')}`;
const decrypt = async (c) => {
  if (!c.startsWith('enc:')) throw new Error('cannot decrypt');
  return Buffer.from(c.slice(4), 'base64').toString();
};

function smtp({ secure, starttls = true }) {
  return new Promise((resolve) => {
    const server = new SMTPServer({
      secure,
      disabledCommands: starttls ? [] : ['STARTTLS'],
      authMethods: ['PLAIN', 'LOGIN'],
      allowInsecureAuth: !starttls, // lets the client try (it must refuse by itself)
      logger: false,
      onAuth(auth, _session, cb) {
        authCalls += 1;
        if (auth.username === USER && auth.password === PASS) cb(null, { user: USER });
        else cb(Object.assign(new Error('535 5.7.8 Username and Password not accepted'), { responseCode: 535 }));
      },
      onData(stream, session, cb) {
        const chunks = [];
        stream.on('data', (c) => chunks.push(c));
        stream.on('end', () => {
          received.push({ from: session.envelope.mailFrom.address, to: session.envelope.rcptTo.map((r) => r.address), raw: Buffer.concat(chunks).toString() });
          cb();
        });
      },
    });
    server.on('error', () => {}); // a client hanging up on purpose (refused certificate) is expected here
    server.listen(0, '127.0.0.1', () => {
      servers.push(server);
      resolve(server.server.address().port);
    });
  });
}

// tls: trust the test server's self-signed certificate (only where a test says so)
const service = ({ trustSelfSigned = true } = {}) =>
  new EmailService().init({ encrypt, decrypt, tls: trustSelfSigned ? { rejectUnauthorized: false } : {} });

async function configured(port, security, opts) {
  const s = service(opts);
  await s.saveSettings({ provider: 'other', fromName: 'Gseven Accounts', fromEmail: USER, host: '127.0.0.1', port, security, replyTo: 'sales@example.com' });
  await s.setPassword(PASS);
  return s;
}

before(() => openTempDb());
after(() => servers.forEach((s) => s.close()));
beforeEach(async () => {
  received = [];
  authCalls = 0;
  await service().clear();
});

test('defaults to Gmail; presets set the server, which only "Other" may change', async () => {
  const s = service();
  let v = await s.get();
  assert.deepEqual([v.settings.provider, v.settings.host, v.settings.port, v.settings.security], ['gmail', 'smtp.gmail.com', 465, 'ssl']);
  assert.equal(v.ready, false);
  v = await s.saveSettings({ provider: 'outlook', host: 'evil.example.com', port: 25 });
  assert.deepEqual([v.settings.host, v.settings.port, v.settings.security], ['smtp.office365.com', 587, 'starttls'], 'a preset keeps its server');
  v = await s.saveSettings({ provider: 'other', host: 'SMTP.My-Company.com', port: 2525, security: 'ssl' });
  assert.deepEqual([v.settings.host, v.settings.port, v.settings.security], ['smtp.my-company.com', 2525, 'ssl']);
});

test('bad input is refused: e-mail, header injection, server, port, unencrypted', async () => {
  const s = service();
  await assert.rejects(s.saveSettings({ fromEmail: 'not-an-email' }), EmailError);
  await assert.rejects(s.saveSettings({ fromName: 'Evil\r\nBcc: victim@example.com' }), /one line/);
  await assert.rejects(s.saveSettings({ replyTo: 'x@y' }), /reply-to/);
  await assert.rejects(s.saveSettings({ provider: 'other', host: 'smtp server' }), /SMTP server/);
  await assert.rejects(s.saveSettings({ provider: 'other', port: 0 }), /port/);
  await assert.rejects(s.saveSettings({ provider: 'other', security: 'none' }), /unencrypted is not allowed/);
  await assert.rejects(s.saveSettings({ provider: 'aol' }), /provider/);
});

test('the password is stored encrypted and never given back; app-password spaces are dropped', async () => {
  const s = service();
  await s.saveSettings({ provider: 'gmail', fromEmail: USER });
  const v = await s.setPassword(' abcd efgh ijkl mnop ');
  assert.equal(v.passwordSaved, true);
  assert.equal(v.ready, true);
  assert.ok(!JSON.stringify(v).includes('abcd'), 'not in what the page gets');
  const stored = getSetting('email.password');
  assert.ok(!stored.includes('abcd'), 'not in plain text in the database');
  assert.equal(await decrypt(stored), PASS, 'spaces of the Gmail app password removed');
  await s.saveSettings({ provider: 'other', host: 'smtp.example.com' });
  await s.setPassword('pass with spaces');
  assert.equal(await decrypt(getSetting('email.password')), 'pass with spaces', 'other providers keep spaces');
});

test('SSL/TLS (465 style): test connection logs in; the result is remembered', async () => {
  const port = await smtp({ secure: true });
  const s = await configured(port, 'ssl');
  const r = await s.testConnection();
  assert.equal(r.ok, true);
  assert.equal(received.length, 0, 'testing sends nothing');
  const v = await s.get();
  assert.equal(v.settings.lastTest.ok, true);
  assert.equal(v.settings.lastTest.kind, 'connection');
});

test('STARTTLS (587 style): send a test e-mail with sender name and reply-to', async () => {
  const port = await smtp({ secure: false });
  const s = await configured(port, 'starttls');
  const r = await s.sendTest('owner@example.com');
  assert.match(r.message, /sent to owner@example.com/);
  assert.equal(received.length, 1);
  assert.equal(received[0].from, USER);
  assert.deepEqual(received[0].to, ['owner@example.com']);
  assert.match(received[0].raw, /From: Gseven Accounts <sender@example.com>/);
  assert.match(received[0].raw, /Reply-To: sales@example.com/);
  assert.match(received[0].raw, /Subject: Test e-mail from WhatsApp Tally Connector/);
});

test('a wrong password: a clear message, remembered as failed', async () => {
  const port = await smtp({ secure: true });
  const s = await configured(port, 'ssl');
  await s.setPassword('wrong-password');
  await assert.rejects(s.testConnection(), (e) => e instanceof EmailError && /refused the e-mail address or password/.test(e.message));
  const v = await s.get();
  assert.equal(v.settings.lastTest.ok, false);
});

test('a typed password can be tested before it is saved', async () => {
  const port = await smtp({ secure: true });
  const s = await configured(port, 'ssl');
  await s.setPassword('old-wrong');
  assert.equal((await s.testConnection({ password: PASS })).ok, true);
  assert.equal(await decrypt(getSetting('email.password')), 'old-wrong', 'testing does not save it');
});

test('a server without encryption is refused before the password is sent', async () => {
  const port = await smtp({ secure: false, starttls: false });
  const s = await configured(port, 'starttls');
  await assert.rejects(s.testConnection(), (e) => /encrypted connection/.test(e.message));
  assert.equal(authCalls, 0, 'the password never went over an unencrypted connection');
});

test('an untrusted certificate is refused (the connection would not be safe)', async () => {
  const port = await smtp({ secure: true });
  const s = await configured(port, 'ssl', { trustSelfSigned: false });
  await assert.rejects(s.testConnection(), (e) => /certificate/.test(e.message));
  assert.equal(authCalls, 0);
});

test('an unreachable server says so', async () => {
  const s = await configured(1, 'ssl');
  await assert.rejects(s.testConnection(), (e) => /Cannot reach the mail server 127.0.0.1:1/.test(e.message));
});

test('a password copied from another computer cannot be read: enter it again', async () => {
  const s = service();
  await s.saveSettings({ fromEmail: USER });
  await s.setPassword(PASS);
  const other = new EmailService().init({ encrypt, decrypt: async () => { throw new Error('other user'); } });
  const v = await other.get();
  assert.equal(v.passwordUnreadable, true);
  assert.equal(v.ready, false);
  await assert.rejects(other.testConnection(), /cannot be read on this computer/);
});

test('test e-mail needs a valid address; remove deletes sender and password', async () => {
  const port = await smtp({ secure: true });
  const s = await configured(port, 'ssl');
  await assert.rejects(s.sendTest('nobody'), /address to send the test/);
  const v = await s.clear();
  assert.equal(v.passwordSaved, false);
  assert.equal(v.settings.fromEmail, '');
  assert.equal(getSetting('email.password'), null);
});
