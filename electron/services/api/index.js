// WhatsApp API served by this app. The license (Tally serial in Firestore)
// only says whether the plan includes it; everything else is here:
//   server.js    HTTP API (keys, subscription check, speed limits)
//   requests.js  what each endpoint does
//   jobs.js      messages / files / group actions through the action queue
//   webhooks.js  events pushed to the customer's URL
//   tunnel.js    public access (ngrok built in, or the customer's own tunnel)
// The WhatsApp API page (src/pages/CloudApi.vue) manages it.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as store from './store.js';
import { getSetting, setSetting, deleteSetting } from '../database.js';
import { ApiJobs, MESSAGE_TYPES } from './jobs.js';
import { EVENTS, Webhooks } from './webhooks.js';
import { ApiServer, LICENSE_FRESH_MS, subscriptionProblem } from './server.js';
import { GroupCache, accountView, jobView, webhookView } from './requests.js';
import { Tunnel } from './tunnel.js';
import { CloudflareTunnel, isTunnelToken, normalizeHostname } from './cloudflare.js';

export class ApiPageError extends Error {}

export const MAX_KEYS = 10;
const HOUSEKEEPING_MS = 10_000;
const PRUNE_EVERY_MS = 6 * 3_600_000;
const WAIT_STEP_MS = 250;

export class ApiService {
  #deps = null;
  jobs = new ApiJobs();
  webhooks = new Webhooks();
  tunnel = null;
  #server = null;
  #groupCache = null;
  #serverStatus = { state: 'off', host: null, port: null, error: null };
  #timer = null;
  #accountStatus = null;
  #lastPrune = 0;
  #applying = Promise.resolve();
  #running = false;

  // deps: { license: {isUsable, apiEnabled, lastCheckAt, dailyMessageLimit, view, on}, queue,
  //         whatsapp: {getSocket, on}, router: {tap}, getAccount(id), getAccounts(),
  //         encrypt, decrypt, dataDir, now?, fetch?, download?, sleep?, loadNgrok? }
  init(deps) {
    this.#deps = { ...deps, now: deps.now ?? (() => Date.now()) };
    const now = this.#deps.now;
    this.#groupCache = new GroupCache(now);
    const cloudflare = new CloudflareTunnel({
      binary: deps.cloudflaredBinary ?? (() => null),
      ...(deps.spawn ? { spawn: deps.spawn } : {}),
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    });
    this.tunnel = new Tunnel({ ...(deps.loadNgrok ? { load: deps.loadNgrok } : {}), cloudflare });
    this.jobs.init({
      queue: deps.queue,
      whatsapp: deps.whatsapp,
      getAccount: deps.getAccount,
      settings: () => store.getSettings(),
      now,
      download: deps.download,
      sleep: deps.sleep,
    });
    this.webhooks.init({ encrypt: deps.encrypt, decrypt: deps.decrypt, fetch: deps.fetch, now });

    this.#server = new ApiServer({
      license: deps.license,
      store,
      jobs: this.jobs,
      webhooks: { events: EVENTS, list: () => this.webhooks.list(), add: (o) => this.webhooks.add(o), remove: (id) => this.webhooks.remove(id), test: (id) => this.webhooks.test(id) },
      settings: () => store.getSettings(),
      now,
      mediaDir: path.join(deps.dataDir, 'api-media'),
      accounts: () => this.#accountList(),
      groupList: (account) => this.#groupCache.list(account, this.#socket(account.id)),
      waitFor: (jobId, seconds) => this.#waitFor(jobId, seconds),
    });

    // ---- webhook events
    this.jobs.on('job-finished', (job) => {
      this.#groupCache.invalidate(job.accountId);
      const { ok, ...data } = jobView(job);
      this.#emit('job.completed', job.accountId, data);
    });
    this.jobs.on('delivery', ({ job, status }) =>
      this.#emit('message.status', job.accountId, { job_id: job.id, wa_message_id: job.waMessageId, to: job.target, status, at: new Date(now()).toISOString() }),
    );
    deps.router?.tap((msg) => this.#onMessage(msg));
    deps.whatsapp.on?.('groups-changed', (event = {}) => {
      this.#groupCache.invalidate(event.accountId);
      this.#onGroupEvent(event);
    });
    deps.license.on?.('change', () => this.apply());
    // Connection settings are no longer managed from ERPNext (licensing is in Firestore):
    // a PC still locked by them gets its page back.
    if (store.getSettings().managed) this.applyManaged(null).catch((e) => console.error('[api] unlocking settings failed:', e?.message ?? e));
  }

  // Starts / stops the server and the tunnel to match the settings and the subscription.
  apply() {
    this.#applying = this.#applying.then(() => this.#apply()).catch((error) => console.error('[api] apply failed:', error?.message ?? error));
    return this.#applying;
  }

  async #apply() {
    const settings = store.getSettings();
    const wanted = this.#running && settings.enabled && this.#deps.license.isUsable() && this.#deps.license.apiEnabled();
    const host = settings.allowLan ? '0.0.0.0' : '127.0.0.1';
    const same = this.#server.listening && this.#serverStatus.host === host && this.#serverStatus.port === settings.port;
    if (!wanted || !same) {
      await this.tunnel.stop();
      await this.#server.close();
      this.#serverStatus = { state: 'off', host: null, port: null, error: null };
    }
    if (!wanted) return;
    if (!this.#server.listening) {
      try {
        await this.#server.listen({ host, port: settings.port });
        this.#serverStatus = { state: 'listening', host, port: settings.port, error: null };
      } catch (error) {
        this.#serverStatus = {
          state: 'error',
          host,
          port: settings.port,
          error: error?.code === 'EADDRINUSE' ? `Port ${settings.port} is used by another program. Choose another port.` : String(error?.message ?? error),
        };
        return;
      }
    }
    await this.tunnel.start({
      mode: settings.publicMode,
      port: settings.port,
      token: settings.publicMode === 'ngrok' ? await this.#secret(store.NGROK_TOKEN_KEY) : null,
      domain: settings.ngrokDomain.trim(),
      customUrl: settings.customUrl.trim(),
      cloudflareToken: settings.publicMode === 'cloudflare' ? await this.#secret(store.CLOUDFLARE_TOKEN_KEY) : null,
      cloudflareHostname: settings.cloudflareHostname,
    });
  }

  async start() {
    this.#running = true;
    this.webhooks.start();
    clearInterval(this.#timer);
    this.#timer = setInterval(() => this.#housekeeping(), HOUSEKEEPING_MS);
    this.#timer.unref?.();
    await this.apply();
  }

  async stop() {
    this.#running = false;
    clearInterval(this.#timer);
    this.webhooks.stop();
    await this.apply();
  }

  // ---------------------------------------------------------------- page actions

  // API messages waiting per WhatsApp number, and per key on it (WhatsApp API page).
  #waitingView() {
    const groups = this.#deps.queue?.waitingGroups?.('whatsapp_api') ?? [];
    const keys = new Map(store.listKeys().map((k) => [`key:${k.id}`, k]));
    const accounts = new Map(this.#accountList().map((a) => [a.id, a]));
    const byNumber = new Map();
    for (const g of groups) {
      if (!g.accountId) continue;
      const account = accounts.get(g.accountId);
      const row = byNumber.get(g.accountId) ?? {
        accountId: g.accountId,
        number: account?.phoneNumber ? `+${account.phoneNumber}` : account?.label ?? g.accountId,
        total: 0,
        keys: [],
      };
      row.total += g.count;
      const key = keys.get(g.fairKey);
      row.keys.push({ label: key?.label ?? 'Deleted key', prefix: key?.prefix ?? null, count: g.count });
      byNumber.set(g.accountId, row);
    }
    return [...byNumber.values()].sort((a, b) => b.total - a.total);
  }

  async overview() {
    const settings = store.getSettings();
    const license = this.#deps.license;
    const now = this.#deps.now();
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);
    const port = settings.port;
    const local = this.#serverStatus.state === 'listening' ? `http://127.0.0.1:${port}/v1` : null;
    const lan = this.#serverStatus.state === 'listening' && settings.allowLan
      ? Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => `http://${i.address}:${port}/v1`)
      : [];
    const tunnel = this.tunnel.status();
    const problem = subscriptionProblem(license, now);
    return {
      settings,
      ngrokTokenSet: Boolean(getSetting(store.NGROK_TOKEN_KEY)),
      cloudflareTokenSet: Boolean(getSetting(store.CLOUDFLARE_TOKEN_KEY)),
      server: { ...this.#serverStatus, localUrl: local, lanUrls: lan },
      tunnel: { ...tunnel, apiUrl: tunnel.url ? `${tunnel.url.replace(/\/+$/, '')}/v1` : null },
      subscription: {
        apiInPlan: license.apiEnabled(),
        ready: !problem,
        problem: problem?.message ?? null,
        verifiedAt: license.lastCheckAt() ?? null,
        freshForMinutes: LICENSE_FRESH_MS / 60_000,
        dailyMessageLimit: license.dailyMessageLimit(),
      },
      defaultAccount: getSetting(store.DEFAULT_ACCOUNT_KEY) ?? null,
      accounts: this.#accountList().map(accountView),
      keys: store.listKeys(),
      maxKeys: MAX_KEYS,
      webhooks: this.webhooks.list().map(webhookView),
      events: EVENTS,
      today: {
        messages: store.countJobsSince(midnight.getTime(), MESSAGE_TYPES),
        jobs: store.countJobsSince(midnight.getTime(), [...MESSAGE_TYPES, 'check_number', 'group_create', 'group_update', 'group_members', 'group_admins', 'group_invite', 'group_requests', 'group_join', 'group_leave']),
        failed: store.countFailedSince(midnight.getTime()),
      },
      pendingDeliveries: store.countPendingDeliveries(),
      recentJobs: store.recentJobs(25).map(jobView),
      waiting: this.#waitingView(),
    };
  }

  // Connection settings managed by the provider (formerly sent by ERPNext). Applied only
  // when they change; tokens stored encrypted. null: not managed - the customer's page
  // controls them again.
  async applyManaged(config) {
    const hash = config ? crypto.createHash('sha256').update(JSON.stringify(config)).digest('hex') : null;
    if (hash === (getSetting(store.MANAGED_HASH_KEY) ?? null)) return;
    const current = store.getSettings();
    if (!config) {
      store.saveSettings({ ...current, managed: false });
    } else {
      const port = Number(config.port);
      const mode = ['cloudflare', 'ngrok', 'custom', 'off'].includes(config.publicMode) ? config.publicMode : 'off';
      store.saveSettings({
        ...current,
        managed: true,
        port: Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 3000,
        allowLan: config.allowLan === true,
        requestsPerMinute: Math.min(6000, Math.max(1, Number(config.requestsPerMinute) || 60)),
        publicMode: mode,
        cloudflareHostname: normalizeHostname(config.cloudflareHostname) || '',
        customUrl: String(config.customUrl ?? '').trim().replace(/\/+$/, ''),
        ngrokDomain: String(config.ngrokDomain ?? '').trim(),
      });
      for (const [key, value] of [[store.CLOUDFLARE_TOKEN_KEY, config.cloudflareToken], [store.NGROK_TOKEN_KEY, config.ngrokToken]]) {
        if (value) setSetting(key, await this.#deps.encrypt(String(value)));
        else deleteSetting(key);
      }
    }
    setSetting(store.MANAGED_HASH_KEY, hash);
    await this.apply();
  }

  #refuseIfManaged() {
    if (store.getSettings().managed) {
      throw new ApiPageError('These connection settings are managed by your provider. Please contact them to change them.');
    }
  }

  async saveSettings(patch) {
    const current = store.getSettings();
    if (Object.keys(patch).some((k) => k !== 'enabled')) this.#refuseIfManaged();
    const next = {};
    if (patch.enabled !== undefined) next.enabled = patch.enabled === true;
    if (patch.allowLan !== undefined) next.allowLan = patch.allowLan === true;
    if (patch.port !== undefined) {
      const port = Number(patch.port);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new ApiPageError('The port must be a number between 1024 and 65535.');
      next.port = port;
    }
    for (const [field, min, label] of [
      ['maxQueuedPerNumber', 10, 'Waiting messages per WhatsApp number'],
      ['maxQueuedPerKey', 1, 'Waiting messages per API key'],
    ]) {
      if (patch[field] === undefined) continue;
      const n = Number(patch[field]);
      if (!Number.isInteger(n) || n < min || n > 10_000) throw new ApiPageError(`${label} must be between ${min} and 10000.`);
      next[field] = n;
    }
    if (patch.requestsPerMinute !== undefined) {
      const n = Number(patch.requestsPerMinute);
      if (!Number.isInteger(n) || n < 1 || n > 6000) throw new ApiPageError('Requests per minute must be between 1 and 6000.');
      next.requestsPerMinute = n;
    }
    if (patch.publicMode !== undefined) {
      if (!['cloudflare', 'ngrok', 'custom', 'off'].includes(patch.publicMode)) throw new ApiPageError('Choose how the API is reached from the internet.');
      next.publicMode = patch.publicMode;
    }
    if (patch.ngrokDomain !== undefined) {
      const d = String(patch.ngrokDomain ?? '').trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
      if (d && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(d)) throw new ApiPageError('The ngrok domain looks wrong, e.g. my-shop.ngrok-free.app.');
      next.ngrokDomain = d;
    }
    if (patch.cloudflareHostname !== undefined) {
      const h = normalizeHostname(patch.cloudflareHostname);
      if (h === null) throw new ApiPageError('The Cloudflare hostname must be like https://whatsapp.your-company.com');
      next.cloudflareHostname = h;
    }
    if (patch.customUrl !== undefined) {
      const u = String(patch.customUrl ?? '').trim().replace(/\/+$/, '');
      if (u && !/^https?:\/\/[^\s/]+/.test(u)) throw new ApiPageError('The public address must start with https://');
      next.customUrl = u;
    }
    store.saveSettings({ ...current, ...next });
    await this.apply();
    return this.overview();
  }

  async setNgrokToken(token) {
    this.#refuseIfManaged();
    const value = String(token ?? '').trim();
    if (!value) deleteSetting(store.NGROK_TOKEN_KEY);
    else {
      if (!/^[A-Za-z0-9_-]{20,200}$/.test(value)) throw new ApiPageError('That does not look like an ngrok authtoken.');
      setSetting(store.NGROK_TOKEN_KEY, await this.#deps.encrypt(value));
    }
    await this.apply();
    return this.overview();
  }

  // This PC's own Cloudflare tunnel token (from the customer's Cloudflare dashboard).
  async setCloudflareToken(token) {
    this.#refuseIfManaged();
    const value = String(token ?? '').trim();
    if (!value) deleteSetting(store.CLOUDFLARE_TOKEN_KEY);
    else {
      if (!isTunnelToken(value)) throw new ApiPageError('That is not a Cloudflare tunnel token. In the Cloudflare dashboard open the tunnel and copy the token from its install command.');
      setSetting(store.CLOUDFLARE_TOKEN_KEY, await this.#deps.encrypt(value));
    }
    await this.apply();
    return this.overview();
  }

  createKey({ label, account }) {
    const name = String(label ?? '').trim().slice(0, 140);
    if (!name) throw new ApiPageError('Give the key a name, e.g. Website.');
    if (store.countKeys() >= MAX_KEYS) throw new ApiPageError(`At most ${MAX_KEYS} API keys. Delete an old one first.`);
    const key = `gwt_${crypto.randomBytes(30).toString('base64url')}`;
    const id = `key_${crypto.randomBytes(8).toString('hex')}`;
    store.insertKey({ id, label: name, keyHash: store.hashKey(key), prefix: key.slice(0, 12), account: String(account ?? '').trim().slice(0, 140) || null, now: this.#deps.now() });
    return { id, key };
  }

  deleteKey(id) {
    if (!store.deleteKey(String(id ?? ''))) throw new ApiPageError('API key not found.');
    return { id, deleted: true };
  }

  setDefaultAccount(accountId) {
    if (!accountId) deleteSetting(store.DEFAULT_ACCOUNT_KEY);
    else {
      if (!this.#deps.getAccount(accountId)) throw new ApiPageError('That WhatsApp number is not linked here.');
      setSetting(store.DEFAULT_ACCOUNT_KEY, accountId);
    }
    return { defaultAccount: accountId || null };
  }

  // ---------------------------------------------------------------- helpers

  async #secret(key) {
    const saved = getSetting(key);
    if (!saved) return null;
    try {
      return await this.#deps.decrypt(saved);
    } catch {
      return null;
    }
  }

  #socket(accountId) {
    try {
      return this.#deps.whatsapp.getSocket(accountId);
    } catch {
      return null;
    }
  }

  #accountList() {
    const defaultId = getSetting(store.DEFAULT_ACCOUNT_KEY);
    // WhatsApp gives the number as "+919651292995"; the API works with digits only.
    return (this.#deps.getAccounts() ?? []).map((a) => ({
      ...a,
      phoneNumber: a.phoneNumber ? String(a.phoneNumber).replace(/\D/g, '') || null : a.phoneNumber,
      isDefault: a.id === defaultId,
    }));
  }

  #account(accountId) {
    const a = this.#accountList().find((x) => x.id === accountId);
    return { id: accountId ?? null, label: a?.label ?? null, phone: a?.phoneNumber ?? null };
  }

  async #waitFor(jobId, seconds) {
    const until = Date.now() + seconds * 1000;
    let job = store.getJob(jobId);
    while (job?.status === 'queued' && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, WAIT_STEP_MS));
      job = store.getJob(jobId);
    }
    return job;
  }

  #emit(event, accountId, data) {
    try {
      this.webhooks.emit(event, { account: this.#account(accountId), ...data });
    } catch (error) {
      console.error('[api] webhook event failed:', error?.message ?? error);
    }
  }

  #onMessage(msg) {
    if (!this.#running) return;
    this.#emit('message.received', msg.accountId, {
      message_id: msg.messageId,
      chat: { id: msg.chatId, type: msg.isGroup ? 'group' : 'private' },
      from: msg.senderNumber ?? null,
      from_name: msg.senderName ?? null,
      text: msg.text ?? '',
      quoted_id: msg.quotedId ?? null,
      media: msg.media ?? null,
      sent_at: msg.sentAt ? new Date(msg.sentAt).toISOString() : null,
      offline: Boolean(msg.offline),
    });
  }

  #onGroupEvent({ accountId, kind, update, updates, request } = {}) {
    if (!this.#running) return;
    if (kind === 'participants' && update?.id) {
      this.#emit('group.members', accountId, {
        group_id: update.id,
        action: update.action ?? null,
        by: userPhone(update.authorPn ?? update.author),
        members: (update.participants ?? []).map((p) => userPhone(typeof p === 'string' ? p : p?.phoneNumber ?? p?.id)),
      });
    } else if (kind === 'updated') {
      for (const u of Array.isArray(updates) ? updates : []) {
        if (!u?.id) continue;
        const changes = {};
        if (u.subject !== undefined) changes.name = u.subject;
        if (u.desc !== undefined) changes.description = u.desc;
        if (u.announce !== undefined) changes.only_admins_send = Boolean(u.announce);
        if (u.restrict !== undefined) changes.only_admins_edit = Boolean(u.restrict);
        if (u.memberAddMode !== undefined) changes.only_admins_add = u.memberAddMode === false;
        if (u.joinApprovalMode !== undefined) changes.join_approval = Boolean(u.joinApprovalMode);
        if (u.ephemeralDuration !== undefined) changes.disappearing_seconds = u.ephemeralDuration ?? 0;
        if (Object.keys(changes).length) this.#emit('group.updated', accountId, { group_id: u.id, by: userPhone(u.authorPn ?? u.author), changes });
      }
    } else if (kind === 'join_request' && request?.id) {
      this.#emit('group.join_request', accountId, {
        group_id: request.id,
        action: request.action ?? null,
        method: request.method ?? null,
        phone: userPhone(request.participantPn ?? request.participant),
      });
    }
  }

  // Every 10 s: number status changes, license.expiring, queue reconcile, pruning.
  #housekeeping() {
    try {
      this.jobs.reconcile();
      const now = new Map(this.#accountList().map((a) => [a.id, a.status]));
      if (this.#accountStatus) {
        for (const [id, status] of now) {
          if (this.#accountStatus.get(id) !== status) this.#emit('account.status', id, { status, previous: this.#accountStatus.get(id) ?? null });
        }
        for (const [id, status] of this.#accountStatus) {
          if (!now.has(id)) this.#emit('account.status', id, { status: 'removed', previous: status });
        }
      }
      this.#accountStatus = now;

      const view = this.#deps.license.view?.();
      if (view?.warning && [7, 1].includes(view.daysLeft)) {
        const mark = `${view.expiryDate}:${view.daysLeft}`;
        if (getSetting('api.expiring_sent') !== mark) {
          setSetting('api.expiring_sent', mark);
          this.webhooks.emit('license.expiring', { expiry_date: view.expiryDate, days_left: view.daysLeft, plan: view.plan });
        }
      }

      const t = this.#deps.now();
      if (t - this.#lastPrune > PRUNE_EVERY_MS) {
        this.#lastPrune = t;
        const before = t - store.getSettings().keepDays * 86_400_000;
        for (const job of store.oldJobsWithMedia(before)) fs.rm(job.mediaFile, { force: true }, () => {});
        store.pruneJobs(before);
        store.pruneDeliveries(before);
      }
    } catch (error) {
      console.error('[api] housekeeping failed:', error?.message ?? error);
    }
  }
}

function userPhone(jid) {
  if (typeof jid !== 'string' || !jid.endsWith('@s.whatsapp.net')) return null;
  return jid.split('@')[0].split(':')[0];
}

export const apiService = new ApiService();
