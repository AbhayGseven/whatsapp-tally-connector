// Master with AI - activity log (shown on its screen): every WhatsApp message it received or
// ignored (and why), every request to the AI (what was sent, what came back, how long it
// took), every request to Tally, and every answer sent on WhatsApp. Kept in memory only
// (the newest MAX_EVENTS); nothing is written to disk and nothing is sent anywhere. The
// masters' own steps (created, failed, cancelled ...) are in the database (mai_log).
import { TallyLog } from '../voucherApproval/tallyLog.js';

export const MAX_EVENTS = 400;
const BODY_KEEP = 20_000; // characters of an AI request / answer kept per event

// Plain words for the requests Master with AI sends to Tally (by the ID in the header).
const TALLY_NAMES = {
  WATCMaiLedgers: 'Read ledgers',
  WATCMaiGroups: 'Read groups',
  WATCMaiItems: 'Read stock items',
  WATCMaiStockGroups: 'Read stock groups',
  WATCMaiStockCategories: 'Read stock categories',
  WATCMaiUnits: 'Read units',
  WATCMaiGodowns: 'Read godowns',
  WATCMaiCostCentres: 'Read cost centres',
  WATCMaiCostCategories: 'Read cost categories',
  WATCMaiCompany: 'Read company features (GST, bill-wise ...)',
  WATCMaiLedgerDetail: 'Read one ledger in full',
  WATCOpenCompanies: 'Open companies in Tally',
};
const importName = (xml) => (/ACTION="Alter"/i.test(xml) ? 'Change master in Tally' : 'Create master in Tally');

export const maiTallyLog = new TallyLog({ names: TALLY_NAMES, importName });

const cut = (text) => {
  const s = String(text ?? '');
  return s.length > BODY_KEEP ? `${s.slice(0, BODY_KEEP)}\n… (${s.length} characters in all)` : s;
};

export class MaiActivity {
  #events = [];
  #nextId = 1;
  #recent = new Map(); // dedupe key -> time (the same notice is not repeated for a while)

  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
  }

  // { companyId, source: 'whatsapp' | 'ai' | 'master', title, detail, status, ms, request, response }
  // status: ok | error | wait | idle | running. Returns the event (to finish it later).
  add(event, { dedupeKey = null, dedupeMs = 10 * 60_000 } = {}) {
    const at = this.now();
    if (dedupeKey) {
      const last = this.#recent.get(dedupeKey);
      if (last && at - last < dedupeMs) return null;
      this.#recent.set(dedupeKey, at);
      if (this.#recent.size > 500) this.#recent.delete(this.#recent.keys().next().value);
    }
    const entry = {
      id: this.#nextId++,
      at,
      companyId: event.companyId ?? null,
      source: event.source ?? 'master',
      title: event.title ?? '',
      detail: event.detail ?? '',
      status: event.status ?? 'ok',
      ms: event.ms ?? null,
      request: cut(event.request ?? ''),
      response: cut(event.response ?? ''),
    };
    this.#events.push(entry);
    if (this.#events.length > MAX_EVENTS) this.#events.splice(0, this.#events.length - MAX_EVENTS);
    return entry;
  }

  // Finishes a running event (e.g. an AI request when its answer came).
  finish(entry, patch) {
    if (!entry) return;
    Object.assign(entry, patch, {
      ...(patch.request !== undefined ? { request: cut(patch.request) } : {}),
      ...(patch.response !== undefined ? { response: cut(patch.response) } : {}),
    });
  }

  // Newest first, without the long texts (those come per event).
  list(companyId) {
    return this.#events
      .filter((e) => !companyId || e.companyId === companyId)
      .map(({ request, response, ...rest }) => ({ ...rest, hasBody: Boolean(request || response) }))
      .reverse();
  }

  get(id) {
    return this.#events.find((e) => e.id === Number(id)) ?? null;
  }

  clear(companyId = null) {
    this.#events = companyId ? this.#events.filter((e) => e.companyId !== companyId) : [];
    this.#recent.clear();
  }
}

export const maiActivity = new MaiActivity();
