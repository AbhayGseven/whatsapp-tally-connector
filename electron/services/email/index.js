// Email: one sender account for the whole app (Email page). Sending through it by the
// features comes later; for now the account is set up and tested here.
//
//   settings   provider preset (Gmail, Outlook, Zoho, Yahoo, Other), sender name and
//              e-mail, SMTP server / port / security, optional reply-to
//   password   the account's (app) password, encrypted by the operating system
//              (Windows DPAPI / Ubuntu keyring) - never sent to the page or a log
//   security   only encrypted connections: SSL/TLS (port 465) or STARTTLS (587), with
//              TLS 1.2+ and a valid certificate; a server without TLS is refused
//
// testConnection() logs in without sending; sendTest(to) sends one test e-mail. Errors
// come back as EmailError with a message that says what to do.
import nodemailer from 'nodemailer';
import { deleteSetting, getSetting, setSetting } from '../database.js';

export class EmailError extends Error {}

export const PROVIDERS = Object.freeze({
  gmail: { label: 'Gmail / Google Workspace', host: 'smtp.gmail.com', port: 465, security: 'ssl', appPassword: true },
  outlook: { label: 'Outlook / Microsoft 365', host: 'smtp.office365.com', port: 587, security: 'starttls', appPassword: true },
  zoho: { label: 'Zoho Mail (India)', host: 'smtp.zoho.in', port: 465, security: 'ssl', appPassword: true },
  yahoo: { label: 'Yahoo Mail', host: 'smtp.mail.yahoo.com', port: 465, security: 'ssl', appPassword: true },
  other: { label: 'Other (enter the server)', host: '', port: 587, security: 'starttls', appPassword: false },
});

export const DEFAULT_SETTINGS = Object.freeze({
  provider: 'gmail',
  fromName: '',
  fromEmail: '',
  host: PROVIDERS.gmail.host,
  port: PROVIDERS.gmail.port,
  security: PROVIDERS.gmail.security, // ssl | starttls
  replyTo: '',
  lastTest: null, // { ok, at, kind: 'connection' | 'send', message }
});

const SETTINGS_KEY = 'email.settings';
const PASSWORD_KEY = 'email.password'; // encrypted
const EMAIL = /^[^\s@<>()",;:\\[\]]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const HOST = /^(?=.{1,253}$)[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const CONTROL = /[\r\n\t\0]/;

const isEmail = (v) => typeof v === 'string' && v.length <= 254 && EMAIL.test(v);

export class EmailService {
  #deps = null;

  // deps: { encrypt, decrypt, createTransport?, tls? (tests only: e.g. a self-signed server), now? }
  init(deps) {
    this.#deps = { createTransport: nodemailer.createTransport, now: () => Date.now(), ...deps };
    return this;
  }

  // ---------------------------------------------------------------- reading

  #settings() {
    const saved = getSetting(SETTINGS_KEY, null);
    return { ...DEFAULT_SETTINGS, ...(saved && typeof saved === 'object' ? saved : {}) };
  }

  // What the page shows: never the password.
  async get() {
    const settings = this.#settings();
    const encrypted = getSetting(PASSWORD_KEY, null);
    let passwordUnreadable = false;
    if (encrypted) {
      try {
        await this.#deps.decrypt(encrypted);
      } catch {
        passwordUnreadable = true; // e.g. the database was copied from another PC / user
      }
    }
    return {
      settings,
      passwordSaved: Boolean(encrypted),
      passwordUnreadable,
      ready: Boolean(settings.fromEmail && settings.host && encrypted && !passwordUnreadable),
      providers: Object.entries(PROVIDERS).map(([id, p]) => ({ id, ...p })),
    };
  }

  // ---------------------------------------------------------------- changing

  async saveSettings(patch = {}) {
    const next = { ...this.#settings() };
    if (patch.provider !== undefined) {
      const preset = PROVIDERS[patch.provider];
      if (!preset) throw new EmailError('Choose the e-mail provider.');
      next.provider = patch.provider;
      if (patch.provider !== 'other') Object.assign(next, { host: preset.host, port: preset.port, security: preset.security });
    }
    if (patch.fromName !== undefined) {
      const name = String(patch.fromName).trim();
      if (name.length > 100 || CONTROL.test(name)) throw new EmailError('The sender name must be one line of at most 100 characters.');
      next.fromName = name;
    }
    if (patch.fromEmail !== undefined) {
      const email = String(patch.fromEmail).trim().toLowerCase();
      if (!isEmail(email)) throw new EmailError('Enter the sender e-mail address, e.g. accounts@your-company.com.');
      next.fromEmail = email;
    }
    if (patch.replyTo !== undefined) {
      const email = String(patch.replyTo).trim().toLowerCase();
      if (email && !isEmail(email)) throw new EmailError('The reply-to address is not a valid e-mail address.');
      next.replyTo = email;
    }
    // The server can be changed only for "Other"; the presets keep their own.
    if (next.provider === 'other') {
      if (patch.host !== undefined) {
        const host = String(patch.host).trim().toLowerCase();
        if (!HOST.test(host)) throw new EmailError('Enter the SMTP server, e.g. smtp.your-company.com.');
        next.host = host;
      }
      if (patch.port !== undefined) {
        const port = Number(patch.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new EmailError('The port must be a number, usually 465 or 587.');
        next.port = port;
      }
      if (patch.security !== undefined) {
        if (!['ssl', 'starttls'].includes(patch.security)) throw new EmailError('Choose SSL/TLS or STARTTLS (unencrypted is not allowed).');
        next.security = patch.security;
      }
    }
    const serverChanged = ['provider', 'fromEmail', 'host', 'port', 'security'].some((k) => patch[k] !== undefined);
    if (serverChanged) next.lastTest = null; // an old test result no longer applies
    setSetting(SETTINGS_KEY, next);
    return this.get();
  }

  async setPassword(password) {
    const value = this.#cleanPassword(password);
    if (!value) throw new EmailError('Enter the password.');
    setSetting(PASSWORD_KEY, await this.#deps.encrypt(value));
    setSetting(SETTINGS_KEY, { ...this.#settings(), lastTest: null });
    return this.get();
  }

  // Removes the whole account (settings and password).
  async clear() {
    deleteSetting(PASSWORD_KEY);
    deleteSetting(SETTINGS_KEY);
    return this.get();
  }

  // ---------------------------------------------------------------- testing

  // Logs in to the server without sending anything. `password`: a typed one not saved
  // yet (optional; else the saved one).
  async testConnection({ password = null } = {}) {
    const transport = await this.#transport(password);
    try {
      await transport.verify();
      return this.#remember({ ok: true, kind: 'connection', message: 'Logged in to the mail server.' });
    } catch (error) {
      this.#remember({ ok: false, kind: 'connection', message: explain(error, this.#settings()) });
      throw new EmailError(explain(error, this.#settings()));
    } finally {
      transport.close?.();
    }
  }

  async sendTest(to, { password = null } = {}) {
    const address = String(to ?? '').trim();
    if (!isEmail(address)) throw new EmailError('Enter the address to send the test e-mail to.');
    const s = this.#settings();
    const transport = await this.#transport(password);
    try {
      const info = await transport.sendMail({
        from: { name: s.fromName || 'WhatsApp Tally Connector', address: s.fromEmail },
        to: address,
        replyTo: s.replyTo || undefined,
        subject: 'Test e-mail from WhatsApp Tally Connector',
        text:
          `This is a test e-mail from WhatsApp Tally Connector.\n\n` +
          `Sender: ${s.fromEmail} via ${s.host}:${s.port} (${s.security === 'ssl' ? 'SSL/TLS' : 'STARTTLS'}).\n` +
          `If you can read this, the e-mail account is set up correctly.`,
      });
      const accepted = (info.accepted ?? []).map(String);
      if (!accepted.length) throw Object.assign(new Error('The server did not accept the recipient.'), { code: 'EENVELOPE' });
      return this.#remember({ ok: true, kind: 'send', message: `Test e-mail sent to ${address}.`, messageId: info.messageId ?? null });
    } catch (error) {
      this.#remember({ ok: false, kind: 'send', message: explain(error, s) });
      throw new EmailError(explain(error, s));
    } finally {
      transport.close?.();
    }
  }

  // ---------------------------------------------------------------- helpers

  #cleanPassword(password) {
    if (typeof password !== 'string') return '';
    const value = password.trim();
    if (value.length > 200) throw new EmailError('The password is too long.');
    // Google / Microsoft / Yahoo / Zoho show app passwords in groups ("abcd efgh ijkl mnop"):
    // the spaces are not part of it.
    return PROVIDERS[this.#settings().provider]?.appPassword ? value.replace(/\s+/g, '') : value;
  }

  async #transport(typedPassword) {
    const s = this.#settings();
    if (!s.fromEmail) throw new EmailError('Save the sender e-mail address first.');
    if (!s.host) throw new EmailError('Enter the SMTP server first.');
    let password = this.#cleanPassword(typedPassword ?? '');
    if (!password) {
      const encrypted = getSetting(PASSWORD_KEY, null);
      if (!encrypted) throw new EmailError('Enter and save the password first.');
      try {
        password = await this.#deps.decrypt(encrypted);
      } catch {
        throw new EmailError('The saved password cannot be read on this computer. Enter it again.');
      }
    }
    return this.#deps.createTransport({
      host: s.host,
      port: s.port,
      secure: s.security === 'ssl', // SSL/TLS from the start (465)
      requireTLS: s.security === 'starttls', // upgrade to TLS or stop (587)
      auth: { user: s.fromEmail, pass: password },
      tls: { minVersion: 'TLSv1.2', servername: s.host, ...(this.#deps.tls ?? {}) },
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 30_000,
      disableFileAccess: true,
      disableUrlAccess: true,
    });
  }

  #remember(result) {
    const lastTest = { ok: result.ok, at: this.#deps.now(), kind: result.kind, message: result.message };
    setSetting(SETTINGS_KEY, { ...this.#settings(), lastTest });
    return { ...result, at: lastTest.at };
  }
}

// A mail server's error, in words that say what to do.
export function explain(error, settings = {}) {
  const code = String(error?.code ?? '');
  const response = Number(error?.responseCode) || 0;
  const text = String(error?.response ?? error?.message ?? '');
  const server = `${settings.host ?? 'the server'}:${settings.port ?? ''}`;
  if (code === 'EAUTH' || response === 535 || response === 534 || /auth/i.test(code)) {
    if (settings.provider === 'gmail' || /gmail|google/i.test(text)) {
      return 'Gmail refused the e-mail or password. Use a Google App password (16 letters) - Google account -> Security -> 2-Step Verification on -> App passwords - not your normal Gmail password.';
    }
    if (settings.provider === 'outlook') {
      return 'Microsoft refused the e-mail or password. Use an app password, and check that "Authenticated SMTP" is allowed for this mailbox.';
    }
    return 'The mail server refused the e-mail address or password. Check both (many providers need an app password).';
  }
  if (/self.signed|certificate|CERT_|UNABLE_TO_VERIFY/i.test(`${code} ${text}`)) {
    return `The certificate of ${settings.host ?? 'the mail server'} is not valid, so the connection is not safe. Check the server name.`;
  }
  if (/STARTTLS|TLS|SSL|wrong version number|EPROTO/i.test(`${code} ${text}`)) {
    return `Could not start an encrypted connection with ${server}. Check the port and security (465 = SSL/TLS, 587 = STARTTLS).`;
  }
  if (['ECONNECTION', 'ESOCKET', 'ETIMEDOUT', 'ECONNREFUSED', 'ENOTFOUND', 'EDNS', 'ECONNRESET', 'EHOSTUNREACH'].includes(code) || /timeout|getaddrinfo|ECONNREFUSED|ENOTFOUND/i.test(text)) {
    return `Cannot reach the mail server ${server}. Check the internet connection, the server name and the port.`;
  }
  if (code === 'EENVELOPE' || response === 550 || response === 553 || response === 554) {
    return `The mail server did not accept the message: ${text.slice(0, 200)}`;
  }
  return `E-mail failed: ${text.slice(0, 200) || 'unknown error'}`;
}

export const emailService = new EmailService();
