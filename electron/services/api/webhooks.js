// Webhooks: events pushed from this PC to the customer's own URL.
//
// Body:    {"id": "evt_…", "event": "message.received", "created_at": "…", "data": {…}}
// Headers: X-GWT-Event, X-GWT-Delivery (same id on every retry), X-GWT-Timestamp,
//          X-GWT-Signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<raw body>" with the secret>
//
// Any 2xx answer = delivered. Otherwise retried after 1, 2, 4 … 60 minutes for 24 hours,
// then failed. A webhook that fails 200 times in a row is turned off. The URL is the
// customer's own system, so addresses on their network (e.g. an ERP on the LAN) are fine.
import crypto from 'node:crypto';
import * as store from './store.js';

export const EVENTS = Object.freeze([
  'message.received', // a message to a linked number
  'message.status', // delivered / read / played of a message sent through the API
  'job.completed', // any API job finished: sent or failed (result included)
  'account.status', // a linked number connected / disconnected / logged out / removed
  'group.members', // people joined / left / promoted / demoted
  'group.updated', // group name, description or settings changed
  'group.join_request', // someone asked to join a group
  'license.expiring', // the subscription ends in a few days
]);
export const MAX_WEBHOOKS = 5;
const TIMEOUT_MS = 10_000;
const GIVE_UP_MS = 24 * 3_600_000;
const DISABLE_AFTER_FAILURES = 200;
const TICK_MS = 5_000;

export class WebhookError extends Error {
  name = 'WebhookError';
}

export function sign(secret, timestamp, body) {
  return `sha256=${crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex')}`;
}

export function checkUrl(url) {
  let u;
  try {
    u = new URL(String(url ?? '').trim());
  } catch {
    throw new WebhookError('The webhook URL is not valid.');
  }
  if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password) {
    throw new WebhookError('The webhook URL must start with https:// (or http://) and have no user name or password.');
  }
  return u.href;
}

export class Webhooks {
  #deps = null;
  #timer = null;
  #running = null; // the delivery round in progress
  #secrets = new Map(); // webhook id -> decrypted secret

  // deps: { encrypt, decrypt, fetch?, now? }
  init(deps) {
    // a missing option keeps the default (an explicit undefined must not erase it)
    this.#deps = { ...deps, fetch: deps.fetch ?? globalThis.fetch, now: deps.now ?? (() => Date.now()) };
  }

  start() {
    clearInterval(this.#timer);
    this.#timer = setInterval(() => this.deliverDue().catch(() => {}), TICK_MS);
    this.#timer.unref?.();
  }

  stop() {
    clearInterval(this.#timer);
    this.#timer = null;
  }

  list() {
    return store.listWebhooks().map(({ secret, ...h }) => ({ ...h, events: h.events.length ? h.events : [...EVENTS] }));
  }

  async add({ url, events = [] }) {
    const clean = checkUrl(url);
    const list = Array.isArray(events) ? [...new Set(events)] : [];
    const unknown = list.filter((e) => !EVENTS.includes(e));
    if (unknown.length) throw new WebhookError(`Unknown events: ${unknown.join(', ')}.`);
    if (store.listWebhooks().length >= MAX_WEBHOOKS) throw new WebhookError(`At most ${MAX_WEBHOOKS} webhooks.`);
    const id = `wh_${crypto.randomBytes(8).toString('hex')}`;
    const secret = `whsec_${crypto.randomBytes(24).toString('base64url')}`;
    store.insertWebhook({
      id,
      url: clean,
      events: list.length === EVENTS.length ? [] : list,
      secret: await this.#deps.encrypt(secret),
      now: this.#deps.now(),
    });
    this.#secrets.set(id, secret);
    return { ...this.list().find((h) => h.id === id), secret };
  }

  remove(id) {
    this.#secrets.delete(id);
    if (!store.deleteWebhook(id)) throw new WebhookError('Webhook not found.');
    return { id, removed: true };
  }

  // Records the event for every enabled webhook that wants it.
  emit(event, data) {
    const now = this.#deps.now();
    let count = 0;
    for (const hook of store.listWebhooks()) {
      if (!hook.enabled || (hook.events.length && !hook.events.includes(event))) continue;
      const id = `evt_${crypto.randomBytes(10).toString('hex')}`;
      const body = JSON.stringify({ id, event, created_at: new Date(now).toISOString(), data });
      store.insertDelivery({ id, webhookId: hook.id, event, payload: body, now });
      count += 1;
    }
    if (count) setImmediate(() => this.deliverDue().catch(() => {}));
    return count;
  }

  // Sends a "ping" now and reports how it went (not retried).
  async test(id) {
    const hook = store.getWebhook(id);
    if (!hook) throw new WebhookError('Webhook not found.');
    const now = this.#deps.now();
    const deliveryId = `evt_${crypto.randomBytes(10).toString('hex')}`;
    const body = JSON.stringify({ id: deliveryId, event: 'ping', created_at: new Date(now).toISOString(), data: { message: 'Test from WhatsApp Tally Connector' } });
    store.insertDelivery({ id: deliveryId, webhookId: id, event: 'ping', payload: body, now });
    const result = await this.#attempt(store.getDelivery(deliveryId), { retry: false });
    return { id, ...result };
  }

  // One round at a time; a call during a round waits for it and then runs another, so
  // events recorded meanwhile are not left for the next tick.
  async deliverDue() {
    while (this.#running) await this.#running;
    this.#running = (async () => {
      for (const delivery of store.dueDeliveries(this.#deps.now())) await this.#attempt(delivery, { retry: true });
    })();
    try {
      await this.#running;
    } finally {
      this.#running = null;
    }
  }

  async #secret(hook) {
    if (!this.#secrets.has(hook.id)) this.#secrets.set(hook.id, await this.#deps.decrypt(hook.secret));
    return this.#secrets.get(hook.id);
  }

  async #attempt(delivery, { retry }) {
    const hook = store.getWebhook(delivery.webhookId);
    const now = this.#deps.now();
    if (!hook) {
      store.updateDelivery(delivery.id, { status: 'failed', attempts: delivery.attempts, nextAttemptAt: now, lastError: 'Webhook removed.' });
      return { delivered: false, statusCode: null, error: 'Webhook removed.' };
    }
    const timestamp = String(Math.floor(now / 1000));
    let statusCode = null;
    let error = null;
    try {
      if (!hook.enabled) throw new WebhookError('The webhook is turned off.');
      const response = await this.#deps.fetch(hook.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'WhatsApp-Tally-Connector-Webhook/1',
          'X-GWT-Event': delivery.event,
          'X-GWT-Delivery': delivery.id,
          'X-GWT-Timestamp': timestamp,
          'X-GWT-Signature': sign(await this.#secret(hook), timestamp, delivery.payload),
        },
        body: delivery.payload,
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      statusCode = response.status;
      if (statusCode < 200 || statusCode >= 300) error = `HTTP ${statusCode}`;
    } catch (e) {
      error = e instanceof WebhookError ? e.message : `${e?.name ?? 'Error'}: ${e?.message ?? e}`.slice(0, 300);
    }

    const attempts = delivery.attempts + 1;
    if (!error) {
      store.updateDelivery(delivery.id, { status: 'delivered', attempts, nextAttemptAt: now, responseCode: statusCode, deliveredAt: now });
      store.updateWebhook(hook.id, { lastDeliveryAt: now, lastStatus: `HTTP ${statusCode}`, failures: 0, enabled: hook.enabled });
    } else {
      const giveUp = !retry || now - delivery.createdAt >= GIVE_UP_MS;
      store.updateDelivery(delivery.id, {
        status: giveUp ? 'failed' : 'pending',
        attempts,
        nextAttemptAt: now + Math.min(60, 2 ** (attempts - 1)) * 60_000,
        responseCode: statusCode,
        lastError: error,
      });
      const failures = hook.failures + 1;
      store.updateWebhook(hook.id, { lastDeliveryAt: now, lastStatus: error.slice(0, 140), failures, enabled: hook.enabled && failures < DISABLE_AFTER_FAILURES });
    }
    return { delivered: !error, statusCode, error };
  }
}
