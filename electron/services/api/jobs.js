// WhatsApp API jobs: every request that changes something (a message, a file, a
// group action, a number check) becomes a job in api_jobs and runs through the action
// queue, so it gets the speed limit per WhatsApp number, waits while a number is
// disconnected, is retried, and shows on the Action Queue screen like every feature.
//
// Order: normal priority in the action queue; API keys take turns with each other and
// with the app's other normal sends, and instant replies (AI Assistant, approvals) go
// first. Caps: at most `maxQueuedPerNumber` API jobs wait per WhatsApp number and
// `maxQueuedPerKey` per API key on it; beyond that a QueueFullError (-> HTTP 429).
//
// Emits 'job-finished' (job) and 'delivery' ({ job, status }) for webhooks.
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { PermanentError } from '../queue/index.js';
import * as store from './store.js';
import { MAX_MEDIA_BYTES, MediaError, downloadMedia, mediaMessage } from './media.js';
import { GroupJobError, GroupRunner } from './groups.js';

export const GROUP_JID = /^\d{5,30}(-\d{1,20})?@g\.us$/;
const FEATURE = 'whatsapp_api';

// Too many API jobs waiting: the server answers 429 with Retry-After.
export class QueueFullError extends Error {
  constructor(message, { scope, waiting, limit, retryAfterSeconds }) {
    super(message);
    this.name = 'QueueFullError';
    Object.assign(this, { scope, waiting, limit, retryAfterSeconds });
  }
}
const KINDS = {
  send_text: 'api.send_text',
  send_media: 'api.send_media',
  check_number: 'api.check_number',
  group_create: 'api.group_create',
  group_update: 'api.group_update',
  group_members: 'api.group_members',
  group_admins: 'api.group_admins',
  group_invite: 'api.group_invite',
  group_requests: 'api.group_requests',
  group_join: 'api.group_join',
  group_leave: 'api.group_leave',
};
export const JOB_TYPES = Object.keys(KINDS);
export const MESSAGE_TYPES = ['send_text', 'send_media'];
const GROUP_RUN = {
  group_create: 'create',
  group_update: 'update',
  group_members: 'members',
  group_admins: 'admins',
  group_invite: 'invite',
  group_requests: 'requests',
  group_join: 'join',
  group_leave: 'leave',
};
// Baileys / WhatsApp message status: 3 DELIVERY_ACK, 4 READ, 5 PLAYED.
const RECEIPTS = { 3: 'delivered', 4: 'read', 5: 'played', DELIVERY_ACK: 'delivered', READ: 'read', PLAYED: 'played' };

export class ApiJobs extends EventEmitter {
  #deps = null;
  #groups = null;

  // deps: { queue, whatsapp: {getSocket, on}, getAccount(id), settings()?, now?, download?, sleep?, mediaDir }
  init(deps) {
    // a missing option keeps the default (an explicit undefined must not erase it)
    this.#deps = { ...deps, now: deps.now ?? (() => Date.now()), download: deps.download ?? downloadMedia };
    this.#groups = new GroupRunner({ sleep: deps.sleep });
    const lane = { lane: 'whatsapp', priority: 2, resources: ({ accountId }) => ({ whatsapp: accountId }) };
    for (const [type, kind] of Object.entries(KINDS)) {
      const timeoutMs = type === 'send_text' ? 2 * 60_000 : type === 'check_number' ? 60_000 : 5 * 60_000;
      this.#deps.queue.register(kind, { ...lane, timeoutMs, run: (payload) => this.#run(type, payload) });
    }
    this.#deps.whatsapp.on?.('updates', (event) => this.#onUpdates(event));
  }

  // Throws QueueFullError when this WhatsApp number (or this key on it) has too many
  // API jobs waiting.
  #checkRoom(account, keyId) {
    const settings = this.#deps.settings?.() ?? {};
    const { queue } = this.#deps;
    if (typeof queue.countWaiting !== 'function') return; // a queue without counts (tests)
    const number = account.phoneNumber ? `+${account.phoneNumber}` : account.label ?? 'this number';
    const checks = [
      { scope: 'number', limit: settings.maxQueuedPerNumber, fairKey: null, text: `for WhatsApp ${number}` },
      { scope: 'key', limit: settings.maxQueuedPerKey, fairKey: `key:${keyId ?? '-'}`, text: `from this API key on ${number}` },
    ];
    for (const c of checks) {
      if (!Number.isInteger(c.limit) || c.limit < 1) continue;
      const waiting = queue.countWaiting({ accountId: account.id, feature: FEATURE, fairKey: c.fairKey });
      if (waiting >= c.limit) {
        const retryAfterSeconds = Math.max(5, Math.ceil(queue.drainMs(waiting - c.limit + 1) / 1000));
        throw new QueueFullError(
          `The queue is full: ${waiting} messages are already waiting ${c.text} (limit ${c.limit}). Try again later.`,
          { scope: c.scope, waiting, limit: c.limit, retryAfterSeconds },
        );
      }
    }
  }

  // Where a queued API job stands: { ahead, estimatedAt | null, waitingReason } or null.
  position(job) {
    if (!job?.queueJobId || job.status !== 'queued' || typeof this.#deps.queue.position !== 'function') return null;
    try {
      return this.#deps.queue.position(job.queueJobId);
    } catch {
      return null;
    }
  }

  // A new job: recorded, then handed to the action queue. Returns the job.
  create({ type, account, payload, keyId = null, idempotencyKey = null, target = null, mediaFile = null }) {
    try {
      this.#checkRoom(account, keyId);
    } catch (error) {
      if (mediaFile) fs.rmSync(mediaFile, { force: true }); // the upload is not kept
      throw error;
    }
    const id = `job_${crypto.randomBytes(10).toString('hex')}`;
    const now = this.#deps.now();
    store.insertJob({
      id,
      keyId,
      type,
      accountId: account.id,
      from: account.phoneNumber ?? account.label ?? null,
      target,
      payload: type === 'send_media' ? { ...payload, data: undefined } : payload,
      idempotencyKey,
      mediaFile,
      now,
    });
    try {
      const queued = this.#deps.queue.enqueue({
        kind: KINDS[type],
        feature: FEATURE,
        title: title(type, target, payload),
        payload: { jobId: id, accountId: account.id },
        dedupeKey: `api:${id}`,
        fairKey: `key:${keyId ?? '-'}`, // API keys take turns
      });
      store.setQueueJob(id, queued.id);
    } catch (error) {
      this.#finish(id, { status: 'failed', errorCode: 'queue_error', errorMessage: error?.message ?? String(error) });
    }
    return store.getJob(id);
  }

  // Jobs whose queue job ended without the handler recording it (failed after the last
  // retry, cancelled on the Action Queue screen, removed). Called now and then.
  reconcile() {
    for (const job of store.openJobs()) {
      if (!job.queueJobId) continue;
      let queued = null;
      try {
        queued = this.#deps.queue.get(job.queueJobId);
      } catch {
        queued = null;
      }
      if (!queued) this.#finish(job.id, { status: 'failed', errorCode: 'lost', errorMessage: 'The job was removed on this PC.' });
      else if (queued.status === 'failed') this.#finish(job.id, { status: 'failed', errorCode: 'send_failed', errorMessage: queued.lastError || 'Sending failed.' });
      else if (queued.status === 'cancelled') this.#finish(job.id, { status: 'failed', errorCode: 'cancelled', errorMessage: 'Cancelled on the Action Queue screen.' });
      else if (queued.status === 'done') this.#finish(job.id, { status: 'sent' });
    }
  }

  // ------------------------------------------------------------------ running

  #finish(jobId, outcome) {
    if (!store.finishJob(jobId, outcome, this.#deps.now())) return;
    const job = store.getJob(jobId);
    if (job?.mediaFile) {
      try {
        fs.rmSync(job.mediaFile, { force: true }); // the upload is not kept
      } catch {
        // pruned later
      }
      store.clearMediaFile(jobId);
    }
    this.emit('job-finished', store.getJob(jobId));
  }

  #fail(jobId, code, message) {
    this.#finish(jobId, { status: 'failed', errorCode: code, errorMessage: message });
    return new PermanentError(message);
  }

  #socket(jobId, accountId) {
    if (!this.#deps.getAccount(accountId)) throw this.#fail(jobId, 'account_not_found', 'This WhatsApp number was removed from the connector.');
    let socket = null;
    try {
      socket = this.#deps.whatsapp.getSocket(accountId);
    } catch {
      throw this.#fail(jobId, 'account_not_found', 'This WhatsApp number was removed from the connector.');
    }
    // Not connected: the queue waits and tries again (no attempt counted).
    if (!socket) throw new Error('Waiting for WhatsApp: the number is not connected.');
    return socket;
  }

  async #jid(jobId, socket, to) {
    if (GROUP_JID.test(to)) return to;
    const [found] = (await socket.onWhatsApp(to)) ?? [];
    if (!found?.exists) throw this.#fail(jobId, 'not_on_whatsapp', `+${to} is not on WhatsApp.`);
    return found.jid;
  }

  async #run(type, { jobId, accountId }) {
    const job = store.getJob(jobId);
    if (!job) throw new PermanentError('The API job is not known any more.');
    if (job.status !== 'queued') return `Already ${job.status}.`;
    const socket = this.#socket(jobId, accountId);
    const p = job.payload ?? {};

    if (type === 'send_text') {
      const sent = await socket.sendMessage(await this.#jid(jobId, socket, p.to), { text: p.text });
      this.#finish(jobId, { status: 'sent', waMessageId: sent?.key?.id ?? null });
      return `Sent to ${target(p.to)}.`;
    }
    if (type === 'send_media') return this.#sendMedia(job, socket);
    if (type === 'check_number') {
      const [found] = (await socket.onWhatsApp(p.phone)) ?? [];
      const result = { exists: Boolean(found?.exists), jid: found?.exists ? found.jid : null };
      this.#finish(jobId, { status: 'sent', result });
      return result.exists ? `+${p.phone} is on WhatsApp.` : `+${p.phone} is not on WhatsApp.`;
    }
    let result;
    try {
      result = await this.#groups[GROUP_RUN[type]](socket, p);
    } catch (error) {
      if (error instanceof GroupJobError) throw this.#fail(jobId, error.code, error.message);
      throw error; // connection trouble: the queue tries again
    }
    this.#finish(jobId, { status: 'sent', result });
    const failed = result.failed?.length ?? 0;
    return failed ? `Done, ${failed} could not be handled.` : 'Done.';
  }

  async #sendMedia(job, socket) {
    const p = job.payload;
    const jid = await this.#jid(job.id, socket, p.to);
    let buffer;
    let type = p.mimetype;
    if (job.mediaFile) {
      try {
        buffer = fs.readFileSync(job.mediaFile);
      } catch {
        throw this.#fail(job.id, 'media_not_found', 'The uploaded file is not available any more.');
      }
    } else {
      try {
        const file = await this.#deps.download(p.url, { maxBytes: MAX_MEDIA_BYTES });
        buffer = file.buffer;
        type = type && type !== 'application/octet-stream' ? type : file.contentType || type;
      } catch (error) {
        // A wrong / private / too big URL never works: fail at once. Network trouble: retried.
        if (error instanceof MediaError) throw this.#fail(job.id, 'media_download_failed', error.message);
        throw error;
      }
    }
    if (!buffer?.length) throw this.#fail(job.id, 'media_not_found', 'The file is empty.');
    const message = mediaMessage(buffer, { mimetype: type, filename: p.filename, caption: p.caption });
    const sent = await socket.sendMessage(jid, message);
    // Audio carries no caption: the text follows as its own message.
    if (message.audio && p.caption) await socket.sendMessage(jid, { text: p.caption });
    this.#finish(job.id, { status: 'sent', waMessageId: sent?.key?.id ?? null });
    return `Sent ${p.filename || 'the file'} to ${target(p.to)}.`;
  }

  // messages.update from WhatsApp: delivery / read receipts of messages sent by the API.
  #onUpdates({ updates } = {}) {
    for (const u of Array.isArray(updates) ? updates : []) {
      const status = RECEIPTS[u?.update?.status];
      if (!status || !u?.key?.id || u.key.fromMe === false) continue;
      try {
        const job = store.jobByWaMessage(u.key.id);
        if (job && store.setDelivery(job.id, status, this.#deps.now())) {
          this.emit('delivery', { job: store.getJob(job.id), status });
        }
      } catch {
        // a receipt is never worth breaking WhatsApp event handling for
      }
    }
  }
}

const target = (to) => (GROUP_JID.test(to ?? '') ? 'the group' : `+${to}`);

function title(type, to, p) {
  switch (type) {
    case 'send_text':
      return `API: message to ${target(to)}`;
    case 'send_media':
      return `API: ${p.filename || 'file'} to ${target(to)}`;
    case 'check_number':
      return `API: is +${p.phone} on WhatsApp?`;
    case 'group_create':
      return `API: create group "${p.name}"`;
    default:
      return `API: ${type.replace('group_', 'group ')}`;
  }
}
