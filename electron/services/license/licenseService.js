// Subscription licensing against Firestore (Firebase project in config.js). No server
// of our own: the app reads the records itself, and the project's Firestore rules
// (firebase/firestore.rules) decide what may be read or created.
//
//   serials/<serial>          saved by Gseven. Required: status, plan_start_date,
//                             plan_end_date, daily_message_limit. Optional: customer_name,
//                             plan, max_pcs (1), max_whatsapp_accounts (1), api_enabled (true)
//   serials/<serial>/pcs/<n>  a PC's place, n = 1..max_pcs; created once by the PC
//                             ({machine: hash of this PC's id}); only Gseven can delete it
//   trials/<serial>           a free trial of a serial that is NOT in serials/: created once
//                             by the first PC (start = Google's time), that PC only,
//                             public/settings.trial_days long (default 7), or its own
//                             trial_days when Gseven set one (extended); notes optional
//   public/settings           sales contact, trial settings (trials_enabled, trial_days,
//                             trial_daily_message_limit, trial_max_whatsapp_accounts,
//                             trial_api_enabled)
//
//   activateFromTally  reads the serial from Tally (never typed); a registered, Active
//                  serial with a current plan and a free PC place activates this PC. A
//                  serial that is not registered gets the free trial (once, one PC).
//   check          every hour: the serial and this PC's place are read again, so
//                  renewals, blocking, expiry and "PC reset" reach the PC.
//
// The last confirmed record is kept encrypted by the OS (safeStorage) and judged by
// evaluate.js, so the PC keeps working offline for 3 days and locks exactly at the
// end date. Times come from Google's replies, so a PC clock set back is noticed.
// Emits 'change' with view().
import { EventEmitter } from 'node:events';
import { addDays, asDate, dateIn } from './dates.js';
import { evaluateLicense } from './evaluate.js';
import { hashMachineId, normalizeTallySerial } from './crypto.js';
import { createFirestore } from './firestore.js';
import { PUBLISHER } from '../publisher.js';

export class LicenseError extends Error {}

const KEYS = {
  record: 'license.record', // encrypted JSON: the last confirmed license record
  lastSeen: 'license.last_seen', // newest time (s) this PC has seen: clock rollback check
  lastCheck: 'license.last_check', // last successful check (ms)
  salesContact: 'license.sales_contact',
  accountsOverLimit: 'license.accounts_over_limit',
  tallySerial: 'license.tally_serial_seen', // the serial of the Tally this PC reached last
};
// Keys of the former ERPNext licensing, removed on start.
const OLD_KEYS = ['license.device_key', 'license.device_id', 'license.token'];

const TICK_MS = 60_000;
const CHECK_S = 60 * 60;
const LOCKED_CHECK_S = 10 * 60; // expired / suspended: look for a renewal more often
const MIN_RETRY_S = 60;
const MAX_RETRY_S = 30 * 60;
const MAX_PLACES = 50;
const TRIAL_DAYS = 7;
const TRIAL_MAX_DAYS = 90;

export class LicenseService extends EventEmitter {
  #deps = null;
  #firestore = null;
  #machineId = null;
  #machineError = null;
  #record = null;
  #recordBroken = false;
  #eval = { state: 'checking', usable: false, license: null };
  #checking = false;
  #lastError = null;
  #tickTimer = null;
  #checkTimer = null;
  #failures = 0;
  #stopped = false;

  // deps: { config, store: {get, set, delete}, encrypt, decrypt, readMachineId,
  //         readTallySerial?, fetch?, now?, appInfo: {version, pcName, os}, getAccounts? }
  init(deps) {
    this.#deps = { fetch: globalThis.fetch, now: () => Date.now(), getAccounts: () => [], ...deps };
    const { config } = this.#deps;
    if (config.configured) {
      this.#firestore = createFirestore({ projectId: config.projectId, apiKey: config.apiKey, fetch: (...a) => this.#deps.fetch(...a) });
    }
  }

  async start() {
    const { config } = this.#deps;
    for (const key of OLD_KEYS) this.#store().delete(key);
    if (!config.devBypass && config.configured) {
      try {
        this.#machineId = hashMachineId(await this.#deps.readMachineId());
      } catch (error) {
        this.#machineError = error?.message ?? String(error);
      }
      await this.#loadRecord();
    }
    this.#evaluate();
    // The Tally serial (binding check) is read in the background: Tally may be slow or closed.
    this.#refreshTallySerial().then(() => this.#evaluate()).catch(() => {});
    if (this.#canCheck()) this.#scheduleCheck(0);
    this.#tickTimer = setInterval(() => this.#evaluate(), TICK_MS);
    this.#tickTimer.unref?.();
  }

  stop() {
    this.#stopped = true;
    clearInterval(this.#tickTimer);
    clearTimeout(this.#checkTimer);
  }

  isUsable() {
    return this.#eval.usable === true;
  }

  // When the license was last confirmed (ms), or null.
  lastCheckAt() {
    const at = this.#store().get(KEYS.lastCheck);
    return Number.isFinite(at) ? at : null;
  }

  // The plan's daily WhatsApp API message limit (0 = none).
  dailyMessageLimit() {
    return this.#eval.license?.dailyMessageLimit ?? 0;
  }

  // Where the licenses are kept.
  serverUrl() {
    return this.#deps?.config?.projectId ? `firestore:${this.#deps.config.projectId}` : null;
  }

  // The WhatsApp API is part of the plan (and the license is usable).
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
      licenseKey: l?.licenseKey ?? null,
      expiryDate: l?.expiryDate ?? null,
      daysLeft: this.#eval.daysLeft ?? null,
      warning: this.#eval.warning === true,
      offlineUntil: l?.validUntil ? l.validUntil * 1000 : null,
      maxWhatsappAccounts: l?.maxWhatsappAccounts ?? null,
      apiEnabled: l?.apiEnabled === true,
      tallySerial: l?.tallySerial ?? null, // the serial this license belongs to
      tallySerialSeen: this.#store().get(KEYS.tallySerial)?.serial ?? null,
      accountsOverLimit: this.#store().get(KEYS.accountsOverLimit) === true,
      machineId: this.#machineId ? this.#machineId.slice(0, 12).toUpperCase() : null,
      salesContact: this.#store().get(KEYS.salesContact) ?? null,
    };
  }

  // ------------------------------------------------------------------ actions

  // Activation: the serial is read from the Tally at `address` ({ host, port }; null = the
  // saved / default one) right now - never typed.
  async activateFromTally(address = null) {
    this.#requireConfigured();
    if (this.#checking) throw new LicenseError('Please wait, the license is being checked.');
    const serial = await this.detectTallySerial(address);
    return this.activateSerial(serial);
  }

  // A registered, Active serial with a current plan activates this PC when one of its
  // PC places is free (or already this PC's). The app calls it only with a serial read
  // from Tally.
  async activateSerial(rawSerial) {
    this.#requireConfigured();
    const serial = normalizeTallySerial(rawSerial);
    if (!serial) throw new LicenseError('Enter the Tally serial number (digits only, as shown in TallyPrime).');
    if (this.#checking) throw new LicenseError('Please wait, the license is being checked.');
    this.#setChecking(true);
    try {
      const { doc, contact, serverTime, settings } = await this.#readSerial(serial);
      if (!doc.exists) {
        // Not registered: the free trial (started now, or this PC's running one).
        const trial = await this.#trialRecord(serial, settings, serverTime, contact, { start: true });
        const refusal = trialRefusal(trial, serverTime, contact);
        if (refusal) throw new LicenseError(refusal);
        await this.#accept(trial, serverTime);
        this.#evaluate(true);
        this.#scheduleCheck();
        return this.view();
      }
      const record = this.#recordFrom(serial, doc.data, serverTime);
      const refusal = refusalOf(record, serverTime, contact);
      if (refusal) throw new LicenseError(refusal);
      const slot = await this.#takePlace(serial, record.maxPcs);
      if (!slot) {
        throw new LicenseError(`This Tally serial is already used on ${record.maxPcs} PC(s). Ask sales to reset it for this PC.`);
      }
      await this.#accept({ ...record, slot }, serverTime);
    } catch (error) {
      throw error instanceof LicenseError ? error : new LicenseError(error?.message ?? 'This PC could not be activated.');
    } finally {
      this.#setChecking(false);
    }
    this.#evaluate(true);
    this.#scheduleCheck();
    return this.view();
  }

  // The serial of the Tally at `address` ({ host, port }; null = the saved / default one),
  // read now. Says why when it cannot (Tally closed, wrong address, no serial).
  async detectTallySerial(address = null) {
    if (!this.#deps.readTallySerial) throw new LicenseError('Reading the serial from Tally is not available.');
    let serial;
    try {
      serial = await this.#deps.readTallySerial(address);
    } catch (error) {
      throw new LicenseError(error?.message ?? 'Could not reach Tally.');
    }
    if (!serial) throw new LicenseError('Tally answered but shows no serial number (educational mode?).');
    this.#store().set(KEYS.tallySerial, { serial, at: this.#deps.now() });
    this.#evaluate(true);
    return serial;
  }

  async checkNow() {
    this.#requireConfigured();
    if (!this.#record) throw new LicenseError('This PC is not activated yet.');
    await this.#check();
    return this.view();
  }

  // -------------------------------------------------------------------- check

  #canCheck() {
    const { config } = this.#deps;
    return !this.#stopped && config.configured && !config.devBypass && Boolean(this.#record);
  }

  #scheduleCheck(seconds) {
    clearTimeout(this.#checkTimer);
    if (!this.#canCheck()) return;
    const delay = seconds ?? (this.#eval.usable ? CHECK_S : LOCKED_CHECK_S);
    this.#checkTimer = setTimeout(() => this.#check().catch(() => {}), delay * 1000);
    this.#checkTimer.unref?.();
  }

  async #check() {
    if (this.#checking || !this.#canCheck()) return;
    this.#setChecking(true);
    try {
      await this.#refreshTallySerial();
      const current = this.#record;
      if (current.trial) {
        await this.#checkTrial(current); // the free trial (or the plan bought meanwhile)
      } else {
        const [{ doc, contact, serverTime }, place] = await Promise.all([
          this.#readSerial(current.serial),
          this.#firestore.get(`serials/${current.serial}/pcs/${current.slot}`),
        ]);
        if (!doc.exists || !place.exists || place.data?.machine !== this.#machineId) {
          await this.#forget();
          this.#lastError = 'This PC was removed from the license. Please activate again or contact sales.';
        } else {
          await this.#accept({ ...this.#recordFrom(current.serial, doc.data, serverTime), slot: current.slot }, serverTime);
          this.#lastError = refusalOf(this.#record, serverTime, contact);
        }
      }
      this.#failures = 0;
    } catch (error) {
      this.#failures += 1;
      this.#lastError = error?.message || 'Cannot reach the license server. Check the internet connection.';
    } finally {
      this.#setChecking(false);
    }
    this.#evaluate(true);
    this.#scheduleCheck(this.#failures > 0 ? Math.min(MAX_RETRY_S, MIN_RETRY_S * 2 ** (this.#failures - 1)) : undefined);
  }

  // ------------------------------------------------------------------ records

  async #readSerial(serial) {
    const [doc, settings] = await Promise.all([this.#firestore.get(`serials/${serial}`), this.#firestore.get('public/settings')]);
    const contact = pickContact(settings.data ?? {});
    this.#store().set(KEYS.salesContact, contact);
    return { doc, contact, settings: settings.data ?? {}, serverTime: doc.serverTime ?? settings.serverTime ?? this.#deps.now() };
  }

  // ------------------------------------------------------------------ trial

  // The free trial of a serial that is not registered: this PC's trial record. start: create
  // the trial when there is none yet (the rules allow it once, for an unregistered serial).
  async #trialRecord(serial, settings, serverTime, contact, { start = false } = {}) {
    const notRegistered = () => new LicenseError(contactSales('This Tally serial number is not registered with us.', contact));
    const path = `trials/${serial}`;
    let trial = await this.#firestore.get(path);
    if (!trial.exists) {
      if (!start || settings.trials_enabled === false) throw notRegistered();
      const info = this.#deps.appInfo ?? {};
      await this.#firestore.createOnce(
        path,
        { machine: this.#machineId, pc_name: String(info.pcName ?? '').slice(0, 100), app_version: String(info.version ?? '').slice(0, 40) },
        'started_at',
      );
      trial = await this.#firestore.get(path); // made now - or by another PC a moment earlier
      if (!trial.exists) throw notRegistered(); // refused (e.g. trials turned off)
    }
    if (trial.data?.machine !== this.#machineId) {
      throw new LicenseError(contactSales('The free trial of this Tally serial is already used on another PC.', contact));
    }
    const started = trial.data.started_at instanceof Date ? trial.data.started_at.getTime() : NaN;
    if (!Number.isFinite(started)) throw notRegistered();
    const int = (v, fallback) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.trunc(Number(v)) : fallback);
    // this trial's own length (set by Gseven when extending it), else the general one
    const days = Math.min(TRIAL_MAX_DAYS, Math.max(1, int(trial.data.trial_days, int(settings.trial_days, TRIAL_DAYS))));
    const startDate = dateIn(started);
    return {
      v: 1,
      serial,
      machine: this.#machineId,
      trial: true,
      trialDays: days,
      status: trial.data.status === 'Blocked' ? 'Blocked' : 'Active',
      customerName: null,
      plan: `${days}-day free trial`,
      startDate,
      endDate: addDays(startDate, days - 1), // valid through its last day
      maxPcs: 1,
      maxWhatsappAccounts: Math.max(1, int(settings.trial_max_whatsapp_accounts, 1)),
      apiEnabled: settings.trial_api_enabled !== false,
      dailyMessageLimit: Math.max(0, int(settings.trial_daily_message_limit, 0)),
      checkedAt: Math.floor(serverTime / 1000),
      slot: null,
    };
  }

  // Hourly check of a trial PC: bought meanwhile (the serial is now in serials/) -> the paid
  // plan takes over; else the trial is read again (ended / blocked / removed).
  async #checkTrial(current) {
    this.#lastError = null;
    const { doc, contact, settings, serverTime } = await this.#readSerial(current.serial);
    if (doc.exists) {
      const record = this.#recordFrom(current.serial, doc.data, serverTime);
      const slot = await this.#takePlace(current.serial, record.maxPcs);
      if (slot) {
        await this.#accept({ ...record, slot }, serverTime);
        this.#lastError = refusalOf(this.#record, serverTime, contact);
        return;
      }
      this.#lastError = `This Tally serial is already used on ${record.maxPcs} PC(s). Ask sales to reset it for this PC.`;
    }
    let trial;
    try {
      trial = await this.#trialRecord(current.serial, settings, serverTime, contact);
    } catch (error) {
      if (!(error instanceof LicenseError)) throw error;
      await this.#forget();
      this.#lastError = 'This PC was removed from the license. Please activate again or contact sales.';
      return;
    }
    await this.#accept(trial, serverTime);
    this.#lastError ??= trialRefusal(trial, serverTime, contact);
  }

  #recordFrom(serial, data, serverTime) {
    const int = (v, fallback) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.trunc(Number(v)) : fallback);
    return {
      v: 1,
      serial,
      machine: this.#machineId,
      trial: false,
      status: typeof data.status === 'string' ? data.status.trim() : '', // required
      customerName: typeof data.customer_name === 'string' ? data.customer_name.slice(0, 140) : null,
      plan: typeof data.plan === 'string' ? data.plan.slice(0, 140) : null,
      startDate: asDate(data.plan_start_date),
      endDate: asDate(data.plan_end_date),
      maxPcs: Math.min(MAX_PLACES, Math.max(1, int(data.max_pcs, 1))),
      maxWhatsappAccounts: Math.max(1, int(data.max_whatsapp_accounts, 1)),
      apiEnabled: data.api_enabled !== false, // optional: allowed unless set to false
      dailyMessageLimit: Math.max(0, int(data.daily_message_limit, 0)),
      checkedAt: Math.floor(serverTime / 1000),
    };
  }

  // This PC's place among the serial's PC places: the one it holds already, else the
  // first free one (created once; the rules refuse places above max_pcs). null: all taken.
  async #takePlace(serial, maxPcs) {
    for (let slot = 1; slot <= maxPcs; slot += 1) {
      const path = `serials/${serial}/pcs/${slot}`;
      let place = await this.#firestore.get(path);
      if (!place.exists) {
        const info = this.#deps.appInfo ?? {};
        const made = await this.#firestore.createOnce(
          path,
          { machine: this.#machineId, pc_name: String(info.pcName ?? '').slice(0, 100), app_version: String(info.version ?? '').slice(0, 40) },
          'activated_at',
        );
        if (made.created) return slot;
        place = await this.#firestore.get(path); // another PC was quicker
      }
      if (place.exists && place.data?.machine === this.#machineId) return slot;
    }
    return null;
  }

  async #accept(record, serverTime) {
    const store = this.#store();
    store.set(KEYS.record, await this.#deps.encrypt(JSON.stringify(record)));
    this.#record = record;
    this.#recordBroken = false;
    // Google's time is right: a clock that was wrong earlier must not keep the app locked.
    store.set(KEYS.lastSeen, Math.floor(serverTime / 1000));
    store.set(KEYS.lastCheck, this.#deps.now());
    store.set(KEYS.accountsOverLimit, this.#connectedAccounts() > record.maxWhatsappAccounts);
  }

  async #loadRecord() {
    const encrypted = this.#store().get(KEYS.record);
    if (!encrypted) return;
    try {
      this.#record = JSON.parse(await this.#deps.decrypt(encrypted));
    } catch {
      this.#record = null;
      this.#recordBroken = true; // copied from another PC or damaged
    }
  }

  async #forget() {
    for (const key of [KEYS.record, KEYS.accountsOverLimit]) this.#store().delete(key);
    this.#record = null;
    this.#recordBroken = false;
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

  // ----------------------------------------------------------------- helpers

  #evaluate(force = false) {
    const nowS = Math.floor(this.#deps.now() / 1000);
    const store = this.#store();
    const { config } = this.#deps;
    let next;
    if (config.devBypass) {
      next = { state: 'dev', usable: true, license: null };
    } else if (!config.configured) {
      next = { state: 'not_configured', usable: false, license: null };
    } else if (config.untrustedCertificates) {
      next = { state: 'invalid', usable: false, license: null };
      this.#lastError = 'This computer is set to trust extra certificates (NODE_EXTRA_CA_CERTS). Remove that setting.';
    } else if (!this.#machineId) {
      next = { state: 'machine_error', usable: false, license: null };
      this.#lastError = this.#machineError;
    } else if (this.#recordBroken) {
      next = { state: 'invalid', usable: false, license: null };
    } else {
      next = evaluateLicense({
        record: this.#record,
        machineId: this.#machineId,
        now: nowS,
        lastSeen: Number(store.get(KEYS.lastSeen)) || 0,
        tallySerial: store.get(KEYS.tallySerial)?.serial ?? null,
      });
      // Remember the newest time seen, unless the clock is already suspect.
      if (next.state !== 'clock_error' && nowS > (Number(store.get(KEYS.lastSeen)) || 0)) store.set(KEYS.lastSeen, nowS);
    }
    const changed = force || next.state !== this.#eval.state || next.usable !== this.#eval.usable || next.daysLeft !== this.#eval.daysLeft;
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
    if (!config.configured) throw new LicenseError('This build has no license settings. Please contact support.');
    if (config.untrustedCertificates) throw new LicenseError('This computer is set to trust extra certificates (NODE_EXTRA_CA_CERTS). Remove that setting.');
    if (!this.#machineId) throw new LicenseError(this.#machineError || 'Could not identify this computer.');
  }

  #connectedAccounts() {
    try {
      return (this.#deps.getAccounts() ?? []).filter((a) => String(a.status ?? '').toLowerCase() === 'connected').length;
    } catch {
      return 0;
    }
  }

  #store() {
    return this.#deps.store;
  }
}

// Why a serial's record cannot be used now (message for the customer), or null.
function refusalOf(record, serverTime, contact) {
  const today = dateIn(serverTime);
  if (record.status === 'Blocked') return contactSales('This Tally serial number is blocked.', contact);
  if (record.status !== 'Active') return contactSales('This Tally serial number is not active.', contact);
  if (!record.endDate || (record.startDate && record.startDate > today)) {
    return contactSales('There is no active subscription for this Tally serial number.', contact);
  }
  if (record.endDate < today) return `This subscription has expired. ${contact.message || 'Please contact our sales team to renew.'}`;
  return null;
}

// Why a trial cannot be used now, or null.
function trialRefusal(trial, serverTime, contact) {
  if (trial.status === 'Blocked') return contactSales('This free trial is blocked.', contact);
  if (trial.endDate < dateIn(serverTime)) {
    return contactSales(`Your ${trial.trialDays}-day free trial ended on ${trial.endDate}. To keep using the connector, buy a subscription.`, contact);
  }
  return null;
}

function contactSales(prefix, contact) {
  return `${prefix} ${contact?.phone ? `Please contact our sales team (${contact.phone}).` : 'Please contact our sales team.'}`;
}

// The sales contact from Firebase (public/settings); this app's own (publisher.js) when none.
function pickContact(c) {
  const str = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 300) : null);
  return {
    phone: str(c.sales_phone) ?? PUBLISHER.salesPhone ?? null,
    whatsapp: str(c.sales_whatsapp),
    email: str(c.sales_email) ?? PUBLISHER.salesEmail ?? null,
    message: str(c.sales_message),
  };
}

export const licenseService = new LicenseService();
