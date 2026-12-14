// WhatsApp connectivity through Baileys. One AccountConnection per linked
// WhatsApp number; all numbers are independent sessions. Each number belongs
// to one connected Tally company, and a company can have several numbers
// (e.g. 2 companies with 2 and 3 numbers = 5 sessions).
//
// Scope: QR authentication, persistent sessions, restore on start, automatic
// reconnection with exponential backoff, link / log out. Messaging features
// are built on top of the `socket` exposed here.
//
// Privacy: QR payloads are converted to an image for the UI only and are
// never logged. Baileys' own logging is silenced except for error summaries.
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import QRCode from 'qrcode';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  jidDecode,
  makeCacheableSignalKeyStore,
  proto,
} from 'baileys';
import { appState } from './appState.js';
import { deleteAccount, getAccount, getCompany, insertAccount, listAccounts, updateAccount } from './database.js';
import { isValidAccountId } from './sessionManager.js';

const MAX_BACKOFF_MS = 60_000;
// A linked number that keeps failing to reconnect: after this many tries in a row, try
// only every LONG_BACKOFF_MS (WhatsApp blocks a computer that connects too often). Wake-up
// from sleep / network back still reconnect at once (retryNow).
const LONG_BACKOFF_AFTER = 10;
const LONG_BACKOFF_MS = 5 * 60_000;
// How long a QR code keeps renewing by itself while a phone is being linked. Every
// renewal is a new connection to WhatsApp, so it is kept short (like WhatsApp Web).
const QR_REFRESH_MS = 4 * 60_000;
// WhatsApp refused a new link before any QR code (428 / 405 ...): it is blocking this
// computer for a while. "Link again" is not tried before this wait is over - 2, 5, 10,
// then 15 minutes after each refusal in a row (shared by all numbers: it is the computer).
const REFUSED_WAITS_MS = [2 * 60_000, 5 * 60_000, 10 * 60_000, 15 * 60_000];
const refused = { count: 0, until: 0 };
const clockText = (ms) => new Date(ms).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
// Never start a new QR series sooner than this after the previous one began.
const QR_RENEW_GAP_MS = 5_000;
const MAX_LABEL_LENGTH = 50;

// A linked number is never logged out by the app on its own. Only two things
// end a session: "Log out" in the app, or the phone removing this computer
// from Linked devices (WhatsApp then answers loggedOut / 401). Every other
// disconnect - network, server errors, "session corrupt", "opened somewhere
// else", "forbidden" - keeps the saved session and keeps reconnecting.
const PHONE_LOGGED_OUT_MESSAGE = 'This device was logged out from the phone. Scan a new QR code to link again.';
// Disconnects that keep reconnecting, but with a clear reason on screen.
const RETRY_REASONS = new Map([
  [DisconnectReason.badSession, 'WhatsApp reported a session error. Reconnecting with the saved session…'],
  [DisconnectReason.multideviceMismatch, 'WhatsApp reported a multi-device mismatch. Reconnecting with the saved session…'],
  [DisconnectReason.forbidden, 'WhatsApp refused the connection for now. Reconnecting…'],
  [DisconnectReason.connectionReplaced, 'This WhatsApp session was opened somewhere else (another copy of the app?). Reconnecting…'],
]);
// Slower retries for these, so two copies of the app never fight over a session.
const SLOW_RETRY_MS = 60_000;
const SLOW_RETRY = new Set([DisconnectReason.connectionReplaced, DisconnectReason.forbidden]);

export class UserError extends Error {}

// Chat-history sync window. Only WhatsApp's small initial sync is requested
// (needed for privacy-ID mappings); the full archive is never downloaded.
let getSyncConfig = () => ({ days: 0, includeMedia: false });
const FULL_HISTORY_AFTER_DAYS = 90;

// Minimal Baileys-compatible logger: silent except one-line error summaries,
// so nothing sensitive (keys, payloads) ever reaches the log.
function makeLogger(tag) {
  const noop = () => {};
  const summarize = (obj, msg) =>
    console.error(`[whatsapp:${tag}]`, typeof obj === 'string' ? obj : msg || obj?.err?.message || 'error');
  const logger = { level: 'error', trace: noop, debug: noop, info: noop, warn: noop, error: summarize, fatal: summarize };
  logger.child = () => logger;
  return logger;
}

let versionPromise = null;
function getWaVersion() {
  // The version web.whatsapp.com itself serves; else Baileys' published list
  // (can lag behind); else Baileys' built-in default.
  versionPromise ??= fetchLatestWaWebVersion()
    .then((r) => r.version)
    .catch(() => fetchLatestBaileysVersion().then((r) => r.version))
    .catch(() => undefined);
  // A failed lookup is retried on the next connection instead of being cached.
  versionPromise.then((v) => {
    if (!v) versionPromise = null;
  });
  return versionPromise;
}

function phoneFromJid(jid) {
  const user = jid ? jidDecode(jid)?.user : null;
  return user ? `+${user}` : null;
}

// Removes this computer from the phone's "Linked devices".
// Baileys' own logout() sends the request and closes the connection at once,
// without waiting: for a device that has only just linked, WhatsApp often has
// not processed it yet, and the phone keeps showing the device as active.
// Here the request waits for WhatsApp's answer, then the socket is closed.
const UNLINK_TIMEOUT_MS = 10_000;
async function unlinkDevice(socket) {
  if (!socket) return false;
  const jid = socket.authState?.creds?.me?.id ?? socket.user?.id ?? null;
  let confirmed = false;
  if (jid && typeof socket.query === 'function') {
    try {
      await socket.query(
        {
          tag: 'iq',
          attrs: { to: '@s.whatsapp.net', type: 'set', xmlns: 'md' },
          content: [{ tag: 'remove-companion-device', attrs: { jid, reason: 'user_initiated' } }],
        },
        UNLINK_TIMEOUT_MS,
      );
      confirmed = true;
    } catch {
      // No answer in time: fall back to Baileys' logout below.
    }
  }
  try {
    await socket.logout(); // sends the request once more and closes the connection
  } catch {
    // already closed
  }
  return confirmed;
}

function disconnectCode(error) {
  return error?.output?.statusCode ?? error?.statusCode ?? null;
}

class AccountConnection extends EventEmitter {
  socket = null;
  #sessions;
  #generation = 0;
  #attempt = 0;
  #reconnectTimer = null;
  #qrUntil = 0; // while linking: keep fetching fresh QR codes until this time
  #qrSeen = false; // this connection attempt showed at least one QR code
  #lastQrSeriesAt = 0; // when the current connection attempt started
  #state;

  constructor(account, sessions) {
    super();
    this.id = account.id;
    this.#sessions = sessions;
    this.#state = {
      status: 'disconnected',
      qrDataUrl: null,
      lastError: null,
      nextRetryAt: null,
      qrRefreshUntil: null, // QR codes keep renewing until this time (ms), then stop
      history: null, // { imported, progress, done } while/after importing chat history
    };
  }

  view() {
    const account = getAccount(this.id);
    return {
      id: this.id,
      label: account?.label ?? '',
      companyId: account?.companyId ?? null,
      phoneNumber: account?.phoneNumber ?? null,
      hasSession: this.#sessions.hasSession(this.id),
      ...this.#state,
    };
  }

  #set(patch) {
    this.#state = { ...this.#state, ...patch };
    this.emit('change');
  }

  get status() {
    return this.#state.status;
  }

  setHistoryProgress({ imported = 0, progress = null, isLatest = false }) {
    const previous = this.#state.history ?? { imported: 0 };
    this.#set({ history: { imported: previous.imported + imported, progress, done: isLatest } });
  }

  async connect({ manual = false } = {}) {
    // WhatsApp is blocking new links from this computer for a while: do not ask again
    // before the wait is over (every attempt would make the block longer).
    if (manual && !this.#sessions.hasSession(this.id) && Date.now() < refused.until) {
      this.#set({
        status: 'error',
        qrDataUrl: null,
        qrRefreshUntil: null,
        lastError: `WhatsApp refused new links from this computer a moment ago. Please wait until ${clockText(refused.until)}, then click "Link again". Trying earlier makes WhatsApp block longer.`,
      });
      return;
    }
    if (manual) {
      this.#attempt = 0;
      updateAccount(this.id, { autoConnect: true });
      // Linking a new phone: the QR code renews by itself for QR_REFRESH_MS.
      this.#qrUntil = this.#sessions.hasSession(this.id) ? 0 : Date.now() + QR_REFRESH_MS;
      this.#set({ qrRefreshUntil: this.#qrUntil || null });
    }
    this.#clearReconnect();
    this.#closeSocket();
    const generation = ++this.#generation;
    this.#qrSeen = false;
    this.#lastQrSeriesAt = Date.now();

    this.#set({
      status: this.#attempt > 0 ? 'reconnecting' : 'connecting',
      qrDataUrl: null,
      lastError: manual ? null : this.#state.lastError,
      nextRetryAt: null,
    });

    let auth;
    let version;
    try {
      [auth, version] = await Promise.all([this.#sessions.loadAuthState(this.id), getWaVersion()]);
    } catch (error) {
      if (generation === this.#generation) this.#fail(`Could not load session: ${error.message}`);
      return;
    }
    if (generation !== this.#generation) return; // superseded while loading

    const logger = makeLogger(this.id.slice(0, 8));
    const socket = makeWASocket({
      version,
      logger,
      auth: { creds: auth.state.creds, keys: makeCacheableSignalKeyStore(auth.state.keys, logger) },
      browser: Browsers.windows('Desktop'),
      markOnlineOnConnect: false,
      // WhatsApp sends recent chats, contacts, names and privacy-ID mappings right
      // after a QR link. Baileys needs at least the non-FULL parts to work reliably
      // (LID mappings); the full archive is only requested for long history windows.
      syncFullHistory: getSyncConfig().days > FULL_HISTORY_AFTER_DAYS,
      shouldSyncHistoryMessage: ({ syncType }) =>
        syncType !== proto.HistorySync.HistorySyncType.FULL || getSyncConfig().days > FULL_HISTORY_AFTER_DAYS,
      generateHighQualityLinkPreview: false,
      connectTimeoutMs: 30_000,
      keepAliveIntervalMs: 25_000,
      qrTimeout: 60_000,
      getMessage: async () => undefined,
    });
    this.socket = socket;

    socket.ev.on('creds.update', () => {
      auth.saveCreds().catch((error) => appState.reportError('whatsapp', `Could not save session: ${error.message}`));
    });

    // Message traffic is re-emitted by the WhatsAppService for messaging features.
    socket.ev.on('messages.upsert', (upsert) => {
      if (generation === this.#generation) this.emit('upsert', { accountId: this.id, socket, upsert });
    });
    socket.ev.on('messages.update', (updates) => {
      if (generation === this.#generation) this.emit('updates', { accountId: this.id, updates });
    });

    // Chat history, contacts, group names and privacy-ID <-> phone mappings.
    const current = () => generation === this.#generation;
    socket.ev.on('messaging-history.set', (data) => {
      if (current()) this.emit('history', { accountId: this.id, socket, ...data });
    });
    for (const event of ['contacts.upsert', 'contacts.update', 'groups.upsert', 'groups.update']) {
      socket.ev.on(event, (contacts) => {
        if (current()) this.emit('contacts', { accountId: this.id, contacts });
      });
    }
    // Group changes, for the Cloud API (group list sync and webhooks).
    socket.ev.on('group-participants.update', (update) => {
      if (current()) this.emit('groups-changed', { accountId: this.id, kind: 'participants', update });
    });
    socket.ev.on('groups.update', (updates) => {
      if (current()) this.emit('groups-changed', { accountId: this.id, kind: 'updated', updates });
    });
    socket.ev.on('group.join-request', (request) => {
      if (current()) this.emit('groups-changed', { accountId: this.id, kind: 'join_request', request });
    });
    socket.ev.on('lid-mapping.update', (mapping) => {
      if (current()) this.emit('contacts', { accountId: this.id, mappings: [mapping] });
    });

    socket.ev.on('connection.update', (update) => {
      if (generation !== this.#generation) return; // events from a socket we already replaced
      this.#onConnectionUpdate(update, auth).catch((error) => this.#fail(error.message));
    });
  }

  async #onConnectionUpdate({ connection, lastDisconnect, qr }, auth) {
    if (qr) {
      this.#qrSeen = true;
      refused.count = 0; // WhatsApp accepts links again
      refused.until = 0;
      const qrDataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 280, errorCorrectionLevel: 'M' });
      this.#set({ status: 'qr', qrDataUrl, lastError: null });
    }

    if (connection === 'open') {
      this.#attempt = 0;
      const jid = this.socket?.user?.id ?? auth.state.creds.me?.id ?? null;
      const phoneNumber = phoneFromJid(jid);
      const duplicate = phoneNumber && listAccounts().find((a) => a.id !== this.id && a.phoneNumber === phoneNumber);
      if (duplicate) {
        await this.#rejectDuplicate(phoneNumber, duplicate);
        return;
      }
      updateAccount(this.id, { jid, phoneNumber, autoConnect: true });
      this.#qrUntil = 0;
      this.#set({ status: 'connected', qrDataUrl: null, lastError: null, nextRetryAt: null, qrRefreshUntil: null });
      this.emit('connected');
      return;
    }

    if (connection !== 'close') return;

    const code = disconnectCode(lastDisconnect?.error);
    this.socket = null;

    // Normal step right after a QR scan: WhatsApp asks the client to reconnect.
    if (code === DisconnectReason.restartRequired) {
      await this.connect();
      return;
    }

    // Logged out from the phone (Linked devices -> Log out): the only disconnect
    // that ends a linked session by itself. The number stays listed under its
    // company as "Logged out" until it is linked again or removed.
    if (code === DisconnectReason.loggedOut && this.#sessions.hasSession(this.id)) {
      await this.#sessions.deleteSession(this.id);
      updateAccount(this.id, { autoConnect: false, jid: null, phoneNumber: null });
      this.emit('logged-out');
      this.#set({ status: 'logged_out', qrDataUrl: null, lastError: PHONE_LOGGED_OUT_MESSAGE, nextRetryAt: null });
      appState.reportError('whatsapp', `${getAccount(this.id)?.label ?? this.id}: ${PHONE_LOGGED_OUT_MESSAGE}`);
      return;
    }

    // Linked session: whatever else happened, keep the session and reconnect.
    if (this.#sessions.hasSession(this.id)) {
      const reason = RETRY_REASONS.get(code) ?? lastDisconnect?.error?.message ?? 'Connection lost';
      this.#scheduleReconnect(reason, SLOW_RETRY.has(code) ? SLOW_RETRY_MS : 0);
      return;
    }

    // Never linked.
    {
      const hadQr = this.#qrSeen;
      this.#qrSeen = false;
      // WhatsApp's series of QR codes ran out while the user is still linking:
      // fetch a fresh series (at most once every QR_RENEW_GAP_MS) so the code
      // on screen keeps changing. Only when this series really showed QR codes -
      // a connection refused before any QR must never be retried in a loop.
      if (hadQr && Date.now() < this.#qrUntil) {
        const wait = Math.max(0, this.#lastQrSeriesAt + QR_RENEW_GAP_MS - Date.now());
        this.#set({ status: 'connecting', qrDataUrl: null });
        this.#reconnectTimer = setTimeout(() => {
          this.#reconnectTimer = null;
          this.connect().catch((error) => this.#fail(error.message));
        }, wait);
        return;
      }
      this.#qrUntil = 0;
      updateAccount(this.id, { autoConnect: false });
      const reason = lastDisconnect?.error?.message ?? 'connection closed';
      if (!hadQr) {
        refused.until = Date.now() + REFUSED_WAITS_MS[Math.min(refused.count, REFUSED_WAITS_MS.length - 1)];
        refused.count += 1;
      }
      this.#set({
        status: hadQr ? 'disconnected' : 'error',
        qrDataUrl: null,
        qrRefreshUntil: null,
        lastError: hadQr
          ? 'QR code not scanned in time. Click "Link again" for a new QR code.'
          : `WhatsApp refused the connection before showing a QR code (${code ?? '?'} ${reason}). ` +
            `Check the internet connection, firewall or antivirus, then click "Link again" after ${clockText(refused.until)}. ` +
            'Trying earlier makes WhatsApp block this computer longer.',
      });
      if (!hadQr) appState.reportError('whatsapp', `${getAccount(this.id)?.label ?? this.id}: WhatsApp refused the connection (${code ?? '?'} ${reason}).`);
    }
  }

  #scheduleReconnect(reason, minDelayMs = 0) {
    this.#clearReconnect();
    this.#attempt += 1;
    const backoff = this.#attempt > LONG_BACKOFF_AFTER ? LONG_BACKOFF_MS : Math.min(MAX_BACKOFF_MS, 1000 * 2 ** (this.#attempt - 1));
    const delay = Math.max(minDelayMs, backoff) + Math.floor(Math.random() * 1000);
    this.#set({
      status: 'reconnecting',
      qrDataUrl: null,
      lastError: reason,
      nextRetryAt: Date.now() + delay,
    });
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      this.connect().catch((error) => this.#fail(error.message));
    }, delay);
  }

  // Called after the computer wakes up or the network returns.
  retryNow() {
    if (this.#state.status === 'reconnecting') {
      this.connect().catch((error) => this.#fail(error.message));
    }
  }

  // The scanned phone is already linked here (to this or another company). Two
  // sessions of one number would compete, so the new link is undone at once.
  async #rejectDuplicate(phoneNumber, existing) {
    this.#generation += 1; // ignore the close event caused by the logout below
    this.#clearReconnect();
    const socket = this.socket;
    // Undo the new link on the phone too, waiting for WhatsApp to confirm.
    await unlinkDevice(socket);
    this.#closeSocket();
    updateAccount(this.id, { autoConnect: false, jid: null, phoneNumber: null });
    const company = existing.companyId ? getCompany(existing.companyId)?.name : null;
    const message = `This WhatsApp number (${phoneNumber}) is already connected${company ? ` to ${company}` : ' to another company'}. ` +
      'One number can be used in only one company. Scan with a different phone, or remove this entry.';
    this.#set({ status: 'error', qrDataUrl: null, lastError: message, nextRetryAt: null, qrRefreshUntil: null });
    appState.reportError('whatsapp', message);
    // Remove the just-created session files. A file still being written can
    // block this for a moment: try again later, never show the raw error.
    await this.#deleteSessionQuietly();
  }

  async #deleteSessionQuietly(attempt = 1) {
    try {
      await this.#sessions.deleteSession(this.id);
      this.emit('change'); // the row now offers "Link again" / "Remove"
    } catch (error) {
      if (attempt >= 5) {
        console.warn('[whatsapp] could not delete session folder:', error.message);
        return;
      }
      setTimeout(() => this.#deleteSessionQuietly(attempt + 1), 3_000 * attempt).unref?.();
    }
  }

  #fail(message) {
    // A linked number never gives up: an unexpected error (e.g. the session
    // files could not be read for a moment) just means another try later.
    if (this.#sessions.hasSession(this.id)) {
      this.#scheduleReconnect(message);
      return;
    }
    this.#set({ status: 'error', qrDataUrl: null, lastError: message });
    appState.reportError('whatsapp', message);
  }

  #clearReconnect() {
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = null;
  }

  #closeSocket() {
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    try {
      socket.ev.removeAllListeners();
    } catch {
      // older event emitter without removeAllListeners; generation check still ignores late events
    }
    try {
      socket.end(undefined);
    } catch {
      // already closed
    }
  }

  // User-initiated: close the connection but keep the session for later.
  disconnect() {
    this.#qrUntil = 0;
    this.#generation += 1;
    this.#clearReconnect();
    this.#closeSocket();
    this.#attempt = 0;
    updateAccount(this.id, { autoConnect: false });
    this.#set({ status: 'disconnected', qrDataUrl: null, lastError: null, nextRetryAt: null, qrRefreshUntil: null });
  }

  // Log out of WhatsApp: WhatsApp removes this computer from the phone's
  // "Linked devices" (if not connected, the saved session is used to reconnect
  // briefly first), then the local session is deleted.
  async logout() {
    if (this.#state.status !== 'connected' && this.#sessions.hasSession(this.id)) {
      await this.#reconnectForLogout(LOGOUT_RECONNECT_MS);
    }
    this.#qrUntil = 0;
    this.#generation += 1;
    this.#clearReconnect();
    const socket = this.socket;
    if (socket && this.#state.status === 'connected') {
      await unlinkDevice(socket);
    }
    this.#closeSocket();
    await this.#sessions.deleteSession(this.id);
  }

  #reconnectForLogout(timeoutMs) {
    return new Promise((resolve) => {
      let timer = null;
      const done = () => {
        clearTimeout(timer);
        this.off('change', check);
        resolve();
      };
      // 'qr' / 'logged_out': the phone no longer knows this session - nothing to unlink.
      const check = () => ['connected', 'qr', 'logged_out'].includes(this.#state.status) && done();
      this.on('change', check);
      timer = setTimeout(done, timeoutMs);
      this.connect().catch(done);
    });
  }

  // App shutdown: close quietly, keep autoConnect so the session restores next start.
  shutdown() {
    this.#qrUntil = 0;
    this.#generation += 1;
    this.#clearReconnect();
    this.#closeSocket();
  }
}

const LOGOUT_RECONNECT_MS = 20_000;

const STATUS_PRIORITY = ['connected', 'qr', 'connecting', 'reconnecting', 'error', 'logged_out', 'disconnected'];

export class WhatsAppService extends EventEmitter {
  #sessions = null;
  #connections = new Map();

  init(sessions, { syncConfig } = {}) {
    this.#sessions = sessions;
    if (syncConfig) getSyncConfig = syncConfig;
    for (const account of listAccounts()) {
      this.#attach(account);
    }
    this.#publish();
    // A logged-in WhatsApp (saved session) always reconnects: there is no manual
    // "disconnect" - only Log out, which deletes the session.
    for (const account of listAccounts()) {
      if (sessions.hasSession(account.id)) {
        this.#connections.get(account.id).connect().catch(() => {});
      }
    }
  }

  #attach(account) {
    const connection = new AccountConnection(account, this.#sessions);
    connection.on('change', () => this.#publish());
    connection.on('upsert', (event) => this.emit('upsert', event));
    connection.on('updates', (event) => this.emit('updates', event));
    connection.on('connected', () => this.emit('account-connected', account.id));
    connection.on('history', (event) => this.emit('history', event));
    connection.on('logged-out', () => this.emit('account-logged-out', account.id));
    connection.on('contacts', (event) => this.emit('contacts', event));
    connection.on('groups-changed', (event) => this.emit('groups-changed', event));
    this.#connections.set(account.id, connection);
    return connection;
  }

  #get(id) {
    const connection = isValidAccountId(id) ? this.#connections.get(id) : null;
    if (!connection) throw new UserError('WhatsApp account not found.');
    return connection;
  }

  #publish() {
    const accounts = [...this.#connections.values()].map((c) => c.view());
    const status =
      STATUS_PRIORITY.find((s) => accounts.some((a) => a.status === s)) ?? 'disconnected';
    appState.update('whatsapp', { status, accounts });
  }

  // Returns the connected Baileys socket for a number (for messaging features).
  getSocket(id) {
    const connection = this.#get(id);
    return connection.status === 'connected' ? connection.socket : null;
  }

  // Only one QR code at a time, so it is clear which company a scan belongs to.
  #requireNoOpenQr(exceptId = null) {
    const pending = [...this.#connections.values()].find(
      (c) => c.id !== exceptId && (c.status === 'qr' || (c.status === 'connecting' && !this.#sessions.hasSession(c.id))),
    );
    if (pending) {
      const other = getCompany(getAccount(pending.id)?.companyId)?.name;
      throw new UserError(`Finish or cancel the QR code that is open${other ? ` for ${other}` : ''} first.`);
    }
  }

  // Links a new WhatsApp number to a connected Tally company: shows a QR code.
  addAccount({ companyId, label } = {}) {
    const company = typeof companyId === 'string' ? getCompany(companyId) : null;
    if (!company) throw new UserError('Choose a connected company first.');
    // One WhatsApp number per company (Voucher Approval, Outstanding and Voucher with AI
    // all send from it). To use another number, log out the current one first.
    const current = listAccounts().find((a) => a.companyId === company.id);
    if (current) {
      throw new UserError(
        `${company.name} already has a WhatsApp number (${current.phoneNumber || current.label}). Only one number per company: log it out first to link another.`,
      );
    }
    // Only one QR code at a time, so it is clear which company a scan belongs to.
    this.#requireNoOpenQr();
    const clean = typeof label === 'string' ? label.trim() : '';
    if (clean.length > MAX_LABEL_LENGTH) throw new UserError(`Name must be at most ${MAX_LABEL_LENGTH} characters.`);
    const name = clean || `WhatsApp ${listAccounts().filter((a) => a.companyId === company.id).length + 1}`;
    const account = insertAccount({ id: randomUUID(), label: name, companyId: company.id });
    const connection = this.#attach(account);
    this.#publish();
    connection.connect({ manual: true }).catch(() => {});
    return connection.view();
  }

  connect(id) {
    const connection = this.#get(id);
    if (['connected', 'connecting', 'qr'].includes(connection.status)) return connection.view();
    if (!this.#sessions.hasSession(id)) this.#requireNoOpenQr(id);
    connection.connect({ manual: true }).catch(() => {});
    return connection.view();
  }

  disconnect(id) {
    const connection = this.#get(id);
    connection.disconnect();
    return connection.view();
  }

  async removeAccount(id) {
    const connection = this.#get(id);
    await connection.logout();
    connection.removeAllListeners();
    this.#connections.delete(id);
    deleteAccount(id);
    this.#publish();
    this.emit('account-removed', id);
    return true;
  }

  async removeCompanyAccounts(companyId) {
    for (const account of listAccounts()) {
      if (account.companyId === companyId && this.#connections.has(account.id)) await this.removeAccount(account.id);
    }
  }

  setHistoryProgress(accountId, progress) {
    this.#connections.get(accountId)?.setHistoryProgress(progress);
  }

  retryAll() {
    for (const connection of this.#connections.values()) connection.retryNow();
  }

  shutdown() {
    for (const connection of this.#connections.values()) connection.shutdown();
  }
}

export const whatsappService = new WhatsAppService();
