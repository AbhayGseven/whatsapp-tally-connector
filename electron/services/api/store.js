// WhatsApp API: database access (tables api_keys / api_jobs / api_webhooks /
// api_deliveries, migration 42) and the API settings.
import crypto from 'node:crypto';
import { getDb, getSetting, setSetting } from '../database.js';

const db = () => getDb();
const json = (text, fallback = null) => {
  try {
    return text ? JSON.parse(text) : fallback;
  } catch {
    return fallback;
  }
};

// ---------------------------------------------------------------- settings

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true, // the API server runs while the plan includes the API
  port: 3000,
  allowLan: false, // false: only this PC (and the tunnel) can reach it
  requestsPerMinute: 60, // per API key
  maxQueuedPerNumber: 500, // API messages waiting per WhatsApp number; more -> 429 queue_full
  maxQueuedPerKey: 300, // ... per API key on one number (one app cannot take the whole number)
  maxMediaMb: 16,
  groupsPerHour: 5, // new + joined groups per hour (ban protection)
  keepDays: 7, // jobs and webhook deliveries
  publicMode: 'ngrok', // cloudflare | ngrok | custom | off
  ngrokDomain: '', // a reserved ngrok domain (optional)
  cloudflareHostname: '', // the customer's hostname routed to this API in their Cloudflare tunnel
  managed: false, // true: the connection settings are locked by the provider
  customUrl: '', // the public address of the customer's own tunnel
});
const SETTINGS_KEY = 'api.settings';
export const DEFAULT_ACCOUNT_KEY = 'api.default_account';
export const NGROK_TOKEN_KEY = 'api.ngrok_token'; // encrypted
export const CLOUDFLARE_TOKEN_KEY = 'api.cloudflare_token'; // encrypted, this PC's own tunnel
export const MANAGED_HASH_KEY = 'api.managed_hash'; // the managed settings last applied

export function getSettings() {
  const saved = getSetting(SETTINGS_KEY, null);
  return { ...DEFAULT_SETTINGS, ...(saved && typeof saved === 'object' ? saved : {}) };
}

export function saveSettings(patch) {
  const next = { ...getSettings(), ...patch };
  setSetting(SETTINGS_KEY, next);
  return next;
}

// ---------------------------------------------------------------- API keys

export const hashKey = (key) => crypto.createHash('sha256').update(key, 'utf8').digest('hex');

const mapKey = (r) =>
  r && { id: r.id, label: r.label, prefix: r.prefix, account: r.account, enabled: Boolean(r.enabled), createdAt: r.created_at, lastUsedAt: r.last_used_at };

export function listKeys() {
  return db().prepare('SELECT * FROM api_keys ORDER BY created_at').all().map(mapKey);
}

export function insertKey({ id, label, keyHash, prefix, account, now }) {
  db()
    .prepare('INSERT INTO api_keys (id, label, key_hash, prefix, account, enabled, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)')
    .run(id, label, keyHash, prefix, account ?? null, now);
}

export function keyByHash(keyHash) {
  return mapKey(db().prepare('SELECT * FROM api_keys WHERE key_hash = ?').get(keyHash));
}

export function touchKey(id, now) {
  db().prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(now, id);
}

export function deleteKey(id) {
  return db().prepare('DELETE FROM api_keys WHERE id = ?').run(id).changes > 0;
}

export function countKeys() {
  return db().prepare('SELECT COUNT(*) AS n FROM api_keys').get().n;
}

// ---------------------------------------------------------------- jobs

const mapJob = (r) =>
  r && {
    id: r.id,
    keyId: r.key_id,
    type: r.type,
    accountId: r.account_id,
    from: r.from_number,
    target: r.target,
    payload: json(r.payload, {}),
    status: r.status,
    queueJobId: r.queue_job_id,
    idempotencyKey: r.idempotency_key,
    result: json(r.result),
    errorCode: r.error_code,
    errorMessage: r.error_message,
    waMessageId: r.wa_message_id,
    deliveryStatus: r.delivery_status,
    deliveredAt: r.delivered_at,
    readAt: r.read_at,
    mediaFile: r.media_file,
    createdAt: r.created_at,
    finishedAt: r.finished_at,
  };

export function insertJob(job) {
  db()
    .prepare(
      `INSERT INTO api_jobs (id, key_id, type, account_id, from_number, target, payload, status, idempotency_key, media_file, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
    )
    .run(job.id, job.keyId ?? null, job.type, job.accountId, job.from ?? null, job.target ?? null, JSON.stringify(job.payload ?? {}), job.idempotencyKey ?? null, job.mediaFile ?? null, job.now);
}

export function getJob(id) {
  return mapJob(db().prepare('SELECT * FROM api_jobs WHERE id = ?').get(id));
}

export function setQueueJob(id, queueJobId) {
  db().prepare('UPDATE api_jobs SET queue_job_id = ? WHERE id = ?').run(queueJobId, id);
}

// The first outcome counts. Returns true when this call finished the job.
export function finishJob(id, { status, result = null, errorCode = null, errorMessage = null, waMessageId = null }, now) {
  return (
    db()
      .prepare(
        `UPDATE api_jobs SET status = ?, result = ?, error_code = ?, error_message = ?, wa_message_id = ?, finished_at = ?
         WHERE id = ? AND status = 'queued'`,
      )
      .run(status, result === null ? null : JSON.stringify(result), errorCode, errorMessage, waMessageId, now, id).changes > 0
  );
}

export function clearMediaFile(id) {
  db().prepare('UPDATE api_jobs SET media_file = NULL WHERE id = ?').run(id);
}

export function openJobs() {
  return db().prepare("SELECT * FROM api_jobs WHERE status = 'queued'").all().map(mapJob);
}

export function jobByIdempotency(key, since) {
  return mapJob(db().prepare('SELECT * FROM api_jobs WHERE idempotency_key = ? AND created_at > ? ORDER BY created_at LIMIT 1').get(key, since));
}

export function jobByWaMessage(waMessageId) {
  return waMessageId ? mapJob(db().prepare('SELECT * FROM api_jobs WHERE wa_message_id = ?').get(waMessageId)) : null;
}

const DELIVERY_ORDER = { delivered: 1, read: 2, played: 3 };

// Delivered / read / played: only ever moves forward. Returns true when it changed.
export function setDelivery(id, status, at) {
  const job = getJob(id);
  if (!job || (DELIVERY_ORDER[status] ?? 0) <= (DELIVERY_ORDER[job.deliveryStatus] ?? 0)) return false;
  db()
    .prepare('UPDATE api_jobs SET delivery_status = ?, delivered_at = COALESCE(delivered_at, ?), read_at = CASE WHEN ? IN (\'read\', \'played\') THEN COALESCE(read_at, ?) ELSE read_at END WHERE id = ?')
    .run(status, at, status, at, id);
  return true;
}

export function countJobsSince(since, types) {
  const marks = types.map(() => '?').join(',');
  return db().prepare(`SELECT COUNT(*) AS n FROM api_jobs WHERE created_at >= ? AND type IN (${marks})`).get(since, ...types).n;
}

export function countFailedSince(since) {
  return db().prepare("SELECT COUNT(*) AS n FROM api_jobs WHERE created_at >= ? AND status = 'failed'").get(since).n;
}

export function recentJobs(limit = 25) {
  return db().prepare('SELECT * FROM api_jobs ORDER BY created_at DESC LIMIT ?').all(limit).map(mapJob);
}

export function oldJobsWithMedia(before) {
  return db().prepare('SELECT * FROM api_jobs WHERE created_at < ? AND media_file IS NOT NULL').all(before).map(mapJob);
}

export function pruneJobs(before) {
  db().prepare("DELETE FROM api_jobs WHERE created_at < ? AND status != 'queued'").run(before);
}

// ---------------------------------------------------------------- webhooks

const mapHook = (r) =>
  r && {
    id: r.id,
    url: r.url,
    events: json(r.events, []),
    secret: r.secret,
    enabled: Boolean(r.enabled),
    createdAt: r.created_at,
    lastDeliveryAt: r.last_delivery_at,
    lastStatus: r.last_status,
    failures: r.consecutive_failures,
  };

export function listWebhooks() {
  return db().prepare('SELECT * FROM api_webhooks ORDER BY created_at').all().map(mapHook);
}

export function getWebhook(id) {
  return mapHook(db().prepare('SELECT * FROM api_webhooks WHERE id = ?').get(id));
}

export function insertWebhook({ id, url, events, secret, now }) {
  db()
    .prepare('INSERT INTO api_webhooks (id, url, events, secret, enabled, created_at) VALUES (?, ?, ?, ?, 1, ?)')
    .run(id, url, JSON.stringify(events), secret, now);
}

export function deleteWebhook(id) {
  db().prepare('DELETE FROM api_deliveries WHERE webhook_id = ?').run(id);
  return db().prepare('DELETE FROM api_webhooks WHERE id = ?').run(id).changes > 0;
}

export function updateWebhook(id, { lastDeliveryAt, lastStatus, failures, enabled }) {
  db()
    .prepare('UPDATE api_webhooks SET last_delivery_at = ?, last_status = ?, consecutive_failures = ?, enabled = ? WHERE id = ?')
    .run(lastDeliveryAt, lastStatus, failures, enabled ? 1 : 0, id);
}

export function insertDelivery({ id, webhookId, event, payload, now }) {
  db()
    .prepare("INSERT INTO api_deliveries (id, webhook_id, event, payload, status, next_attempt_at, created_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)")
    .run(id, webhookId, event, payload, now, now);
}

const mapDelivery = (r) =>
  r && { id: r.id, webhookId: r.webhook_id, event: r.event, payload: r.payload, status: r.status, attempts: r.attempts, nextAttemptAt: r.next_attempt_at, responseCode: r.response_code, lastError: r.last_error, createdAt: r.created_at };

export function dueDeliveries(now, limit = 50) {
  return db()
    .prepare("SELECT * FROM api_deliveries WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT ?")
    .all(now, limit)
    .map(mapDelivery);
}

export function getDelivery(id) {
  return mapDelivery(db().prepare('SELECT * FROM api_deliveries WHERE id = ?').get(id));
}

export function updateDelivery(id, { status, attempts, nextAttemptAt, responseCode, lastError, deliveredAt }) {
  db()
    .prepare('UPDATE api_deliveries SET status = ?, attempts = ?, next_attempt_at = ?, response_code = ?, last_error = ?, delivered_at = ? WHERE id = ?')
    .run(status, attempts, nextAttemptAt, responseCode ?? null, lastError ?? null, deliveredAt ?? null, id);
}

export function countPendingDeliveries() {
  return db().prepare("SELECT COUNT(*) AS n FROM api_deliveries WHERE status = 'pending'").get().n;
}

export function pruneDeliveries(before) {
  db().prepare("DELETE FROM api_deliveries WHERE created_at < ? AND status != 'pending'").run(before);
}
