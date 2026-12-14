// Subscription licensing against the ERPNext license server (app gwt_connector).
//
//   activateSerial  the customer enters the Tally serial; a registered serial with an
//                   active subscription activates this PC at once.
//   activate(key)  links this PC to a license key (not offered in the app any more;
//                  activation is by Tally serial only). The PC gets its own Ed25519
//                  key pair; the private key is encrypted by Windows (safeStorage)
//                  and stays on this PC.
//   sync           every few minutes: reports the PC's WhatsApp numbers and gets a
//                  freshly signed license. Renewals, expiry and suspension reach the
//                  PC this way.
//
// The decision itself (evaluate.js) uses only the signed license, so the PC keeps
// working offline until the license's offline grace ends, and locks exactly at the
// expiry time even without a connection. Emits 'change' with view().
//
// Every request and reply is encrypted (envelope.js): only this PC and the license
// server can read them, and a reply that was changed or faked is refused.
import { EventEmitter } from 'node:events';
import { evaluateLicense } from './evaluate.js';
import {
  generateDeviceKey,
  hashMachineId,
  newNonce,
  normalizeLicenseKey,
  normalizeTallySerial,
  publicKeyOf,
  signRequest,
  verifyToken,
} from './crypto.js';
import { isEnvelope, openReply, sealRequest, verifyServerKey } from './envelope.js';

export class LicenseError extends Error {}

const KEYS = {
  deviceKey: 'license.device_key', // encrypted PKCS#8 PEM
  deviceId: 'license.device_id',
  token: 'license.token',
  lastSeen: 'license.last_seen', // newest time (s) this PC has seen: clock rollback check
  lastCheck: 'license.last_check', // last successful server check (ms)
  salesContact: 'license.sales_contact',
  accountsOverLimit: 'license.accounts_over_limit',
  tallySerial: 'license.tally_serial_seen', // the serial of the Tally this PC reached last
};

const TICK_MS = 60_000;
const REQUEST_TIMEOUT_MS = 20_000;
const MIN_SYNC_S = 60;
const LOCKED_SYNC_S = 5 * 60; // expired / suspended: look for a renewal more often
const MAX_RETRY_S = 15 * 60;

const ENDPOINT = '/api/method/gwt_connector.api.device.';

const SERVER_ERRORS = {
  rate_limited: 'Too many attempts. Please wait a while and try again.',
};

export class LicenseService extends EventEmitter {
  #deps = null;
  #machineId = null;
  #machineError = null;
  #eval = { state: 'checking', usable: false, license: null };
  #checking = false;
  #lastError = null;
  #tickTimer = null;
  #syncTimer = null;
  #failures = 0;
  #stopped = false;
  #serverKey = null; // the license server's encryption key (verified), fetched once
  #pending = null; // activation code requested: { serial, requestId, privatePem, sentTo, expiresAt, resendAt }

  // deps: { config, store: {get, set, delete}, encrypt, decrypt, readMachineId,
  //         fetch?, now?, appInfo: {version, pcName, os}, getAccounts? }
  init(deps) {
    this.#deps = {
      fetch: globalThis.fetch,
      now: () => Date.now(),
      getAccounts: () => [],
      ...deps,
    };
  }

  async start() {
    const { config } = this.#deps;
    if (!config.devBypass && config.configured) {
      try {
        this.#machineId = hashMachineId(await this.#deps.readMachineId());
      } catch (error) {
        this.#machineError = error?.message ?? String(error);
      }
    }
    this.#evaluate();
    // The Tally serial (binding check) is read in the background: Tally may be slow or closed.
    this.#refreshTallySerial().then(() => this.#evaluate()).catch(() => {});
    if (this.#canSync()) this.#scheduleSync(0);
    this.#tickTimer = setInterval(() => this.#evaluate(), TICK_MS);
    this.#tickTimer.unref?.();
  }

  stop() {
    this.#stopped = true;
    clearInterval(this.#tickTimer);
    clearTimeout(this.#syncTimer);
  }

  isUsable() {
    return this.#eval.usable === true;
  }

  // When the license server last confirmed the license (ms), or null.
  lastCheckAt() {
    const at = this.#store().get(KEYS.lastCheck);
    return Number.isFinite(at) ? at : null;
  }

  // The plan's daily WhatsApp API message limit (0 = none).
  dailyMessageLimit() {
    return this.#eval.license?.dailyMessageLimit ?? 0;
  }

  // The license server's address.
  serverUrl() {
    return this.#deps?.config?.serverUrl ?? null;
  }

  // Cloud API is part of the plan (and the license is usable).
  apiEnabled() {
    return this.#eval.usable === true && this.#eval.license?.apiEnabled === true;
  }

  // 0 = no limit known (development).
  maxWhatsappAccounts() {
    return this.#eval.license?.maxWhatsappAccounts ?? 0;
  }

  view() {
    const { config } = this.#deps;
    const l = this.#eval.license;
    const lastCheck = this.#store().get(KEYS.lastCheck);
    return {
      state: this.#eval.state,
      usable: this.#eval.usable,
      devMode: config.devBypass === true,
      checking: this.#checking,
      lastError: this.#lastError,
      lastCheckAt: Number.isFinite(lastCheck) ? lastCheck : null,
      customerName: l?.customerName ?? null,
      plan: l?.plan ?? null,
      licenseKey: maskKey(l?.licenseKey),
      expiryDate: l?.expiryDate ?? null,
      daysLeft: this.#eval.daysLeft ?? null,
      warning: this.#eval.warning === true,
      offlineUntil: l?.validUntil ? l.validUntil * 1000 : null,
      maxWhatsappAccounts: l?.maxWhatsappAccounts ?? null,
      apiEnabled: l?.apiEnabled === true,
      tallySerial: l?.tallySerial ?? null, // the serial this license belongs to
      tallySerialSeen: this.#store().get(KEYS.tallySerial)?.serial ?? null,
      pendingCode: this.#pending
        ? { serial: this.#pending.serial, sentTo: this.#pending.sentTo, expiresAt: this.#pending.expiresAt, resendAt: this.#pending.resendAt }
        : null,
      accountsOverLimit: this.#store().get(KEYS.accountsOverLimit) === true,
      machineId: this.#machineId ? this.#machineId.slice(0, 12).toUpperCase() : null,
      salesContact: this.#store().get(KEYS.salesContact) ?? null,
    };
  }

  // ------------------------------------------------------------------ actions

  // A license key (kept for the server's older endpoint; the app activates by serial only).
  async activate(rawKey) {
    this.#requireConfigured();
    const key = normalizeLicenseKey(rawKey);
    if (!key) throw new LicenseError('Enter the license key exactly as sales sent it (GSV-XXXX-XXXX-XXXX-XXXX).');
    if (this.#checking) throw new LicenseError('Please wait, the license is being checked.');

    const device = generateDeviceKey();
    this.#setChecking(true);
    try {
      const reply = await this.#post('activate', device.privatePem, null, {
        license_key: key,
        machine_id: this.#machineId,
        public_key: device.publicKey,
        ...this.#pcInfo(),
        accounts: this.#accounts(),
      });
      if (!reply.ok) throw new LicenseError(reply.message || 'The license could not be activated.');
      await this.#acceptActivation(reply, device.privatePem);
    } finally {
      this.#setChecking(false);
    }
    this.#evaluate(true);
    this.#scheduleSync();
    return this.view();
  }

  // Activation by Tally serial: a registered serial with an active subscription
  // activates this PC at once (the plan's number of PCs still applies).
  async activateSerial(rawSerial) {
    this.#requireConfigured();
    const serial = normalizeTallySerial(rawSerial);
    if (!serial) throw new LicenseError('Enter the Tally serial number (digits only, as shown in TallyPrime).');
    if (this.#checking) throw new LicenseError('Please wait, the license is being checked.');
    const device = generateDeviceKey();
    this.#setChecking(true);
    try {
      const reply = await this.#post('activate_serial', device.privatePem, null, {
        tally_serial: serial,
        machine_id: this.#machineId,
        public_key: device.publicKey,
        ...this.#pcInfo(),
        accounts: this.#accounts(),
      });
      if (!reply.ok) throw new LicenseError(reply.message || 'This PC could not be activated.');
      await this.#acceptActivation(reply, device.privatePem);
      this.#pending = null;
    } finally {
      this.#setChecking(false);
    }
    this.#evaluate(true);
    this.#scheduleSync();
    return this.view();
  }

  // Step 1 of activation by Tally serial: the license server sends a code to the
  // serial's registered owner (WhatsApp / e-mail). The PC's key is made now, so only
  // this PC can use the code.
  async requestCode(rawSerial) {
    this.#requireConfigured();
    const serial = normalizeTallySerial(rawSerial);
    if (!serial) throw new LicenseError('Enter the Tally serial number (digits only, as shown in TallyPrime).');
    if (this.#checking) throw new LicenseError('Please wait, the license is being checked.');
    const device = generateDeviceKey();
    this.#setChecking(true);
    try {
      const reply = await this.#post('request_code', device.privatePem, null, {
        tally_serial: serial,
        machine_id: this.#machineId,
        public_key: device.publicKey,
        ...this.#pcInfo(),
      });
      if (!reply.ok) throw new LicenseError(reply.message || 'The activation code could not be sent.');
      const now = this.#deps.now();
      this.#pending = {
        serial,
        requestId: reply.request_id,
        privatePem: device.privatePem,
        sentTo: Array.isArray(reply.sent_to) ? reply.sent_to.map(String) : [],
        expiresAt: now + (Number(reply.expires_in) || 600) * 1000,
        resendAt: now + (Number(reply.resend_after) || 60) * 1000,
      };
      this.#lastError = null;
    } finally {
      this.#setChecking(false);
    }
    return this.view();
  }

  // Step 2: the code from WhatsApp / e-mail activates this PC.
  async verifyCode(rawCode) {
    this.#requireConfigured();
    const pending = this.#pending;
    if (!pending) throw new LicenseError('Request an activation code first.');
    const code = String(rawCode ?? '').replace(/\s/g, '');
    if (!/^\d{6}$/.test(code)) throw new LicenseError('Enter the 6-digit code.');
    if (this.#checking) throw new LicenseError('Please wait, the license is being checked.');
    this.#setChecking(true);
    try {
      const reply = await this.#post('verify_code', pending.privatePem, null, {
        request_id: pending.requestId,
        code,
        machine_id: this.#machineId,
        ...this.#pcInfo(),
        accounts: this.#accounts(),
      });
      if (!reply.ok) {
        if (['code_blocked', 'code_expired', 'code_used', 'request_not_found'].includes(reply.error)) this.#pending = null;
        throw new LicenseError(reply.message || 'The code is not right.');
      }
      await this.#acceptActivation(reply, pending.privatePem);
      this.#pending = null;
    } finally {
      this.#setChecking(false);
    }
    this.#evaluate(true);
    this.#scheduleSync();
    return this.view();
  }

  cancelCode() {
    this.#pending = null;
    this.emit('change', this.view());
    return this.view();
  }

  // The serial of the Tally this PC can reach now (null when Tally is not reachable).
  // Reads the serial now from the Tally at `address` ({ host, port }; null = the saved /
  // default one). Says why when it cannot (Tally closed, wrong address, no serial).
  async detectTallySerial(address = null) {
    if (!this.#deps.readTallySerial) throw new LicenseError('Reading the serial from Tally is not available.');
    let serial;
    try {
      serial = await this.#deps.readTallySerial(address);
    } catch (error) {
      throw new LicenseError(error?.message ?? 'Could not reach Tally.');
    }
    if (!serial) {
      throw new LicenseError('Tally answered but shows no serial number (educational mode?). Type the serial number instead.');
    }
    this.#store().set(KEYS.tallySerial, { serial, at: this.#deps.now() });
    this.#evaluate(true);
    return serial;
  }

  async #acceptActivation(reply, privatePem) {
    const payload = verifyToken(reply.license, this.#deps.config.publicKey);
    if (!payload || payload.machine_id !== this.#machineId) {
      throw new LicenseError('The license server reply could not be verified. Please contact support.');
    }
    const store = this.#store();
    store.set(KEYS.deviceKey, await this.#deps.encrypt(privatePem));
    store.set(KEYS.deviceId, reply.device_id);
    this.#acceptReply(reply);
    this.#lastError = null;
    this.#failures = 0;
  }

  // Asks Tally for its serial (never throws). Only a serial actually read is kept, so a
  // closed Tally never locks the connector - only a different Tally does.
  async #refreshTallySerial() {
    if (!this.#deps.readTallySerial) return;
    try {
      const serial = await this.#deps.readTallySerial();
      if (serial) this.#store().set(KEYS.tallySerial, { serial, at: this.#deps.now() });
    } catch {
      // Tally closed / not reachable: keep what was seen last
    }
  }

  async checkNow() {
    this.#requireConfigured();
    if (!this.#store().get(KEYS.deviceId)) throw new LicenseError('This PC is not activated yet.');
    await this.#sync();
    return this.view();
  }

  // -------------------------------------------------------------------- sync

  #canSync() {
    return !this.#stopped && this.#deps.config.configured && !this.#deps.config.devBypass && Boolean(this.#store().get(KEYS.deviceId));
  }

  #scheduleSync(seconds) {
    clearTimeout(this.#syncTimer);
    if (!this.#canSync()) return;
    const delay = seconds ?? this.#nextSyncSeconds;
    this.#syncTimer = setTimeout(() => this.#sync().catch(() => {}), delay * 1000);
    this.#syncTimer.unref?.();
  }

  #nextSyncSeconds = 15 * 60;

  async #sync() {
    if (this.#checking || !this.#canSync()) return;
    this.#setChecking(true);
    try {
      const pem = await this.#deviceKey();
      await this.#refreshTallySerial();
      const reply = await this.#post('sync', pem, this.#store().get(KEYS.deviceId), {
        app_version: this.#deps.appInfo?.version ?? null,
        accounts: this.#accounts(),
        tally_serial: this.#store().get(KEYS.tallySerial)?.serial ?? null,
      });
      if (reply.ok) {
        const payload = verifyToken(reply.license, this.#deps.config.publicKey);
        if (!payload || payload.machine_id !== this.#machineId) {
          throw new LicenseError('The license server reply could not be verified.');
        }
        this.#acceptReply(reply);
        this.#lastError = null;
        this.#failures = 0;
      } else if (reply.error === 'device_revoked' || reply.error === 'unknown_device') {
        this.#forgetDevice();
        this.#lastError = reply.message || 'This PC was removed from the license.';
      } else {
        this.#lastError = reply.message || 'The license check failed.';
        this.#failures += 1;
      }
    } catch (error) {
      this.#failures += 1;
      this.#lastError =
        error instanceof LicenseError ? error.message : 'Cannot reach the license server. Check the internet connection.';
    } finally {
      this.#setChecking(false);
    }
    this.#evaluate(true);
    if (this.#failures > 0) {
      this.#scheduleSync(Math.min(MAX_RETRY_S, MIN_SYNC_S * 2 ** (this.#failures - 1)));
    } else {
      this.#scheduleSync(this.#eval.usable ? this.#nextSyncSeconds : LOCKED_SYNC_S);
    }
  }

  #acceptReply(reply) {
    const store = this.#store();
    store.set(KEYS.token, reply.license);
    // The server accepted this request's timestamp, so the PC clock is right now:
    // a clock that was wrong earlier must not keep the app locked.
    store.set(KEYS.lastSeen, Math.floor(this.#deps.now() / 1000));
    store.set(KEYS.lastCheck, this.#deps.now());
    store.set(KEYS.accountsOverLimit, reply.accounts_over_limit === true);
    if (reply.sales_contact && typeof reply.sales_contact === 'object') {
      store.set(KEYS.salesContact, pickContact(reply.sales_contact));
    }
    // The WhatsApp API settings ERPNext manages for this Tally serial (null: not managed).
    if ('api_config' in reply) this.emit('api-config', reply.api_config ?? null);
    const next = Number(reply.next_sync_seconds);
    this.#nextSyncSeconds = Number.isFinite(next) ? Math.max(MIN_SYNC_S, next) : 15 * 60;
  }

  #forgetDevice() {
    const store = this.#store();
    for (const key of [KEYS.deviceKey, KEYS.deviceId, KEYS.token, KEYS.accountsOverLimit]) store.delete(key);
  }

  // The license server's encryption key, checked against the signing key built into
  // this app (so nobody else can pretend to be the server).
  async #encryptionKey(timeoutMs) {
    if (this.#serverKey) return this.#serverKey;
    const response = await this.#deps.fetch(`${this.#deps.config.serverUrl}${ENDPOINT}encryption_key`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    let json = null;
    try {
      json = await response.json();
    } catch {
      json = null;
    }
    const key = verifyServerKey(json?.message, this.#deps.config.publicKey);
    if (!key) {
      if (response.status === 429) throw new LicenseError(SERVER_ERRORS.rate_limited);
      throw new LicenseError(
        response.status === 200 ? 'The license server could not be verified. Please contact support.' : `License server replied HTTP ${response.status}`,
      );
    }
    this.#serverKey = key;
    return key;
  }

  // Signs the request with the device key, encrypts it, sends it and decrypts the reply.
  async #post(path, privatePem, deviceId, bodyObject, timeoutMs = REQUEST_TIMEOUT_MS) {
    const serverKey = await this.#encryptionKey(timeoutMs);
    const plain = Buffer.from(JSON.stringify(bodyObject), 'utf8');
    const timestamp = String(Math.floor(this.#deps.now() / 1000));
    const nonce = newNonce();
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-GWT-Timestamp': timestamp,
      'X-GWT-Nonce': nonce,
      'X-GWT-Signature': signRequest(privatePem, path, timestamp, nonce, plain),
    };
    if (deviceId) headers['X-GWT-Device'] = deviceId;
    const sealed = sealRequest(serverKey, path, plain);

    const response = await this.#deps.fetch(`${this.#deps.config.serverUrl}${ENDPOINT}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(sealed.body),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    let json = null;
    try {
      json = await response.json();
    } catch {
      json = null;
    }
    const message = json?.message;
    if (isEnvelope(message)) {
      try {
        const reply = openReply(sealed.replyKey, path, message);
        if (reply && typeof reply === 'object' && typeof reply.ok === 'boolean') return reply;
      } catch {
        // falls through: a reply that does not decrypt is not trusted
      }
      throw new LicenseError('The license server reply could not be verified. Please contact support.');
    }
    if (response.status === 429) return { ok: false, error: 'rate_limited', message: SERVER_ERRORS.rate_limited };
    if (message && typeof message === 'object' && message.ok === false && message.error === 'not_encrypted') {
      this.#serverKey = null; // the server key may have changed: fetch it again next time
      return { ok: false, error: message.error, message: 'The license server could not read the request. Please try again.' };
    }
    throw new Error(`License server replied HTTP ${response.status}`);
  }

  // ----------------------------------------------------------------- helpers

  #evaluate(force = false) {
    const nowS = Math.floor(this.#deps.now() / 1000);
    const store = this.#store();
    let next;
    if (this.#deps.config.devBypass) {
      next = { state: 'dev', usable: true, license: null };
    } else if (!this.#deps.config.configured) {
      next = { state: 'not_configured', usable: false, license: null };
    } else if (!this.#machineId) {
      next = { state: 'machine_error', usable: false, license: null };
      this.#lastError = this.#machineError;
    } else {
      next = evaluateLicense({
        token: store.get(KEYS.token),
        publicKey: this.#deps.config.publicKey,
        machineId: this.#machineId,
        now: nowS,
        lastSeen: Number(store.get(KEYS.lastSeen)) || 0,
        tallySerial: store.get(KEYS.tallySerial)?.serial ?? null,
      });
      // Remember the newest time seen, unless the clock is already suspect.
      if (next.state !== 'clock_error' && nowS > (Number(store.get(KEYS.lastSeen)) || 0)) {
        store.set(KEYS.lastSeen, nowS);
      }
    }
    const changed =
      force ||
      next.state !== this.#eval.state ||
      next.usable !== this.#eval.usable ||
      next.daysLeft !== this.#eval.daysLeft;
    this.#eval = next;
    if (changed) this.emit('change', this.view());
  }

  #setChecking(value) {
    this.#checking = value;
    this.emit('change', this.view());
  }

  #requireConfigured() {
    const { config } = this.#deps;
    if (config.devBypass) throw new LicenseError('Licensing is off in this development build.');
    if (!config.configured) throw new LicenseError('This build has no license server configured. Please contact support.');
    if (!this.#machineId) throw new LicenseError(this.#machineError || 'Could not identify this computer.');
  }

  async #deviceKey() {
    const encrypted = this.#store().get(KEYS.deviceKey);
    if (!encrypted) throw new LicenseError('This PC is not activated yet.');
    const pem = await this.#deps.decrypt(encrypted);
    publicKeyOf(pem); // throws if the stored key is damaged
    return pem;
  }

  #pcInfo() {
    const info = this.#deps.appInfo ?? {};
    return { pc_name: info.pcName ?? null, app_version: info.version ?? null, os: info.os ?? null };
  }

  #accounts() {
    try {
      return (this.#deps.getAccounts() ?? []).slice(0, 50).map((a) => ({
        id: a.id,
        label: a.label ?? null,
        phone: a.phoneNumber ?? null,
        status: a.status ?? null,
        is_default: a.isDefault === true,
      }));
    } catch {
      return [];
    }
  }

  #store() {
    return this.#deps.store;
  }
}

function maskKey(key) {
  if (typeof key !== 'string') return null;
  const parts = key.split('-');
  return parts.length === 5 ? `${parts[0]}-${parts[1]}-••••-••••-${parts[4]}` : key;
}

function pickContact(c) {
  const str = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 300) : null);
  return { phone: str(c.phone), whatsapp: str(c.whatsapp), email: str(c.email), message: str(c.message) };
}

export const licenseService = new LicenseService();
