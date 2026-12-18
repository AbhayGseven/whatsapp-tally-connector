// Tally setup: the Tally address (2.1), and the companies connected to this app
// (2.2). Tally runs on this computer (or the local network); there is no server.
//
// State published to the UI (appState.tally):
//   status     not_configured | connecting | connected | error
//   companies  connected companies, each with `open` = currently open in Tally
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { appState } from './appState.js';
import {
  deleteCompany,
  deleteCompanySetup,
  rememberRemovedCompany,
  takeRemovedCompanyId,
  findCompany,
  getCompany,
  getSetting,
  insertCompany,
  listCompanies,
  setSetting,
  updateCompanyName,
} from './database.js';
import { TallyError, createTallyClient, normalizeTallyConfig, tallyBaseUrl } from './tallyApi.js';

const CONFIG_KEY = 'tally.config';
const CHECK_INTERVAL_MS = 60_000;
// Every sync with Tally saves the "Open in Tally" list here (in userData), so the
// last synced list can be shown even while Tally is closed.
const OPEN_COMPANIES_FILE = 'tally-open-companies.json';

export class TallyService extends EventEmitter {
  #client;
  #timer = null;
  #checking = null;
  #openKeys = null; // Set of GUIDs / lower-case names open in Tally at the last check
  #removeCompanyAccounts = async () => {};
  #snapshotFile = null; // <userData>/tally-open-companies.json

  constructor({ client = createTallyClient() } = {}) {
    super();
    this.#client = client;
  }

  // removeCompanyAccounts(companyId): logs out the company's WhatsApp numbers.
  // dataDir: folder for tally-open-companies.json (Electron's userData).
  init({ removeCompanyAccounts, dataDir } = {}) {
    if (removeCompanyAccounts) this.#removeCompanyAccounts = removeCompanyAccounts;
    if (dataDir) this.#snapshotFile = path.join(dataDir, OPEN_COMPANIES_FILE);
    const config = this.getConfig();
    this.#publish(config ? { status: 'connecting' } : { status: 'not_configured' });
    this.#timer = setInterval(() => this.check().catch(() => {}), CHECK_INTERVAL_MS);
    this.check().catch(() => {});
  }

  stop() {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  // License page (activation): a Tally address that just answered with its serial becomes
  // the saved one, also replacing an older one (e.g. an ngrok address that changed).
  // Works before init (nothing else runs then).
  adoptConfig(config) {
    const saved = this.getConfig();
    if (saved && saved.host === config.host && Number(saved.port) === Number(config.port) && Boolean(saved.secure) === Boolean(config.secure)) return;
    setSetting(CONFIG_KEY, config);
  }

  getConfig() {
    const saved = getSetting(CONFIG_KEY);
    if (!saved?.host) return null;
    return saved.secure ? { host: saved.host, port: saved.port, secure: true } : { host: saved.host, port: saved.port };
  }

  #requireConfig() {
    const config = this.getConfig();
    if (!config) throw new TallyError('Connect to Tally first (License page: Tally URL).');
    return config;
  }

  #publish(patch = {}) {
    const config = this.getConfig();
    const companies = listCompanies().map((company) => ({
      ...company,
      open: this.#openKeys ? this.#isOpen(company) : null,
    }));
    appState.update('tally', {
      host: config?.host ?? null,
      port: config?.port ?? null,
      url: config ? tallyBaseUrl(config) : null,
      companies,
      ...patch,
    });
  }

  #isOpen(company) {
    return (
      (company.guid && this.#openKeys.has(company.guid)) || this.#openKeys.has(`name:${company.name.toLowerCase()}`)
    );
  }

  #rememberOpen(openCompanies) {
    this.#openKeys = new Set(openCompanies.flatMap((c) => [c.guid, `name:${c.name.toLowerCase()}`].filter(Boolean)));
    // A company renamed in Tally keeps its GUID: follow the new name.
    for (const open of openCompanies) {
      const stored = open.guid ? findCompany({ guid: open.guid, name: open.name }) : null;
      if (stored && stored.name !== open.name) updateCompanyName(stored.id, open.name);
    }
  }

  // ---- 2.1 Configure Tally ------------------------------------------------

  // Tests the given address without saving it.
  async testConnection(input) {
    const config = normalizeTallyConfig(input);
    const result = await this.#client.testConnection(config);
    return { ...result, url: tallyBaseUrl(config) };
  }

  // Saves the address after a successful test, so a typo is never stored.
  async saveConfig(input) {
    const config = normalizeTallyConfig(input);
    const result = await this.#client.testConnection(config);
    setSetting(CONFIG_KEY, config);
    this.#openKeys = null;
    this.#publish({ status: 'connected', product: result.product, lastCheck: Date.now(), message: null });
    this.check().catch(() => {});
    return { ...result, url: tallyBaseUrl(config) };
  }

  // Background check: is Tally reachable, and which connected companies are open?
  check() {
    this.#checking ??= this.#check().finally(() => {
      this.#checking = null;
    });
    return this.#checking;
  }

  async #check() {
    const config = this.getConfig();
    if (!config) return;
    try {
      const { product } = await this.#client.testConnection(config);
      const open = await this.#client.listOpenCompanies(config);
      this.#rememberOpen(open);
      this.#saveOpenSnapshot(config, open);
      this.#publish({ status: 'connected', product, lastCheck: Date.now(), message: null });
    } catch (error) {
      const previous = appState.snapshot().tally?.status;
      this.#openKeys = null;
      this.#publish({ status: 'error', lastCheck: Date.now(), message: error.message });
      if (previous !== 'error') appState.reportError('tally', error.message);
    }
  }

  // ---- 2.2 Connect Company ------------------------------------------------

  // Companies open in Tally right now, each marked if already connected.
  async listOpenCompanies() {
    const config = this.#requireConfig();
    let open;
    try {
      open = await this.#client.listOpenCompanies(config);
    } catch (error) {
      this.#openKeys = null;
      this.#publish({ status: 'error', lastCheck: Date.now(), message: error.message });
      throw error;
    }
    this.#rememberOpen(open);
    this.#saveOpenSnapshot(config, open);
    this.#publish({ status: 'connected', lastCheck: Date.now(), message: null });
    return open.map((company) => ({ ...company, connectedId: findCompany(company)?.id ?? null }));
  }

  // The list saved at the last successful sync, each company marked if connected.
  // { syncedAt, tallyUrl, file, companies } - companies is [] before the first sync.
  getSavedOpenCompanies() {
    const empty = { syncedAt: null, tallyUrl: null, file: this.#snapshotFile, companies: [] };
    if (!this.#snapshotFile) return empty;
    let saved;
    try {
      saved = JSON.parse(fs.readFileSync(this.#snapshotFile, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('[tally] could not read', this.#snapshotFile, error.message);
      return empty;
    }
    const companies = Array.isArray(saved?.companies) ? saved.companies.filter((c) => c && typeof c.name === 'string') : [];
    return {
      syncedAt: saved.syncedAt ?? null,
      tallyUrl: saved.tallyUrl ?? null,
      file: this.#snapshotFile,
      companies: companies.map((company) => ({ ...company, connectedId: findCompany(company)?.id ?? null })),
    };
  }

  // Written to a temporary file first, then renamed, so a crash never leaves half a file.
  #saveOpenSnapshot(config, open) {
    if (!this.#snapshotFile) return;
    const data = {
      syncedAt: new Date().toISOString(),
      tallyUrl: tallyBaseUrl(config),
      companies: open.map(({ name, guid, companyNumber, startingFrom, booksFrom, endingAt }) => ({
        name,
        guid,
        companyNumber,
        startingFrom,
        booksFrom,
        endingAt,
      })),
    };
    const temp = `${this.#snapshotFile}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', 'utf8');
      fs.renameSync(temp, this.#snapshotFile);
    } catch (error) {
      console.warn('[tally] could not save', this.#snapshotFile, error.message);
    }
  }

  // The company must be open in Tally now: the renderer only names it.
  async addCompany({ guid, name }) {
    const open = await this.listOpenCompanies();
    const company = open.find((c) => (guid ? c.guid === guid : !c.guid && c.name === name));
    if (!company) throw new TallyError('That company is no longer open in Tally. Click Refresh and try again.');
    if (company.connectedId) return getCompany(company.connectedId);
    // The same company removed earlier gets its old ID back, with all its setup.
    const added = insertCompany({ id: takeRemovedCompanyId(company) ?? randomUUID(), ...company });
    this.#publish();
    this.emit('companies-changed');
    return added;
  }

  // The Remove button only: logs out the company's WhatsApp numbers and deletes its setup in
  // every feature (rules, settings, senders, AI key ...). History stays, under the same ID: the
  // ID is remembered, so if the same company is added again its old approvals are still known
  // (no second WhatsApp for vouchers already done) - but it starts with an empty setup.
  // Tally or WhatsApp disconnecting never comes here, so they never delete anything.
  async removeCompany(id) {
    const company = getCompany(id);
    if (!company) throw new TallyError('Company not found.');
    await this.#removeCompanyAccounts(id);
    rememberRemovedCompany(company);
    deleteCompany(id);
    this.#publish();
    this.emit('companies-changed'); // the features stop their timers for it first
    deleteCompanySetup(id);
    return true;
  }

  publish() {
    this.#publish();
  }

  // For the action queue: null when Tally (and the company, if given) can be used now,
  // else the reason. Uses the last background check; asks Tally again when that is old.
  companyReady(companyId = null) {
    if (!this.getConfig()) return 'Tally is not set up.';
    const tally = appState.snapshot().tally ?? {};
    if (tally.status !== 'connected' || !this.#openKeys) {
      if (!tally.lastCheck || Date.now() - tally.lastCheck > 20_000) this.check().catch(() => {});
      return 'Waiting for Tally: it is not connected.';
    }
    if (!companyId) return null;
    const company = getCompany(companyId);
    if (!company) return null; // removed: the job itself says so
    if (this.#isOpen(company)) return null;
    if (Date.now() - (tally.lastCheck ?? 0) > 20_000) this.check().catch(() => {}); // opened since?
    return `Waiting for Tally: ${company.name} is not open in Tally.`;
  }
}

export const tallyService = new TallyService();
export { TallyError };
