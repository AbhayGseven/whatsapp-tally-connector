// Action queue: database access (tables action_queue / action_queue_log, migration 24).
import { getDb, getSetting, setSetting } from '../database.js';

const db = () => getDb();

// ---------------------------------------------------------------- settings

export const DEFAULT_SETTINGS = Object.freeze({
  whatsappPerMinute: 10, // messages per minute, per WhatsApp number
  tallyPerMinute: 20, // Tally actions per minute (all companies together)
  whatsappEveryMin: 1, // frequency: the WhatsApp batch above is allowed once every N minutes
  tallyEveryMin: 1, // frequency: the Tally batch above is allowed once every N minutes
  maxAttempts: 3, // a job with a real error (e.g. Tally: ledger not found) is tried this often, then Failed
  waitRetryMinutes: 1, // connection problems (WhatsApp offline, Tally closed) are never Failed: tried again every N minutes
  keepDays: 15, // finished jobs (and their logs) are kept this many days
  paused: false, // nothing runs while paused; new jobs still wait in the queue
});
const SETTINGS_KEY = 'queue.settings';

export function getSettings() {
  const saved = getSetting(SETTINGS_KEY, null);
  return { ...DEFAULT_SETTINGS, ...(saved && typeof saved === 'object' ? saved : {}) };
}

export function saveSettings(patch) {
  const next = { ...getSettings(), ...patch };
  setSetting(SETTINGS_KEY, next);
  return next;
}

// ---------------------------------------------------------------- jobs

function mapJob(row) {
  if (!row) return null;
  let payload = null;
  try {
    payload = JSON.parse(row.payload);
  } catch {
    payload = null;
  }
  return {
    id: row.id,
    kind: row.kind,
    lane: row.lane,
    companyId: row.company_id,
    feature: row.feature,
    title: row.title,
    payload,
    dedupeKey: row.dedupe_key,
    status: row.status,
    waitReason: row.wait_reason,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error,
    result: row.result,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  };
}

export function getJob(id) {
  return mapJob(db().prepare('SELECT * FROM action_queue WHERE id = ?').get(id));
}

// The newest job with this key, whatever its status.
export function lastByKey(dedupeKey) {
  if (!dedupeKey) return null;
  return mapJob(db().prepare('SELECT * FROM action_queue WHERE dedupe_key = ? ORDER BY id DESC LIMIT 1').get(dedupeKey));
}

// A job with this key that is still waiting or running (so the same action is never queued twice).
export function activeByKey(dedupeKey) {
  if (!dedupeKey) return null;
  return mapJob(
    db()
      .prepare("SELECT * FROM action_queue WHERE dedupe_key = ? AND status IN ('pending', 'running') ORDER BY id LIMIT 1")
      .get(dedupeKey),
  );
}

export function insertJob({ kind, lane, companyId = null, feature = null, title, payload, dedupeKey = null }, now) {
  const { lastInsertRowid } = db()
    .prepare(
      `INSERT INTO action_queue (kind, lane, company_id, feature, title, payload, dedupe_key, status, next_attempt_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
    )
    .run(kind, lane, companyId, feature, String(title).slice(0, 200), JSON.stringify(payload ?? {}), dedupeKey, now, now);
  return getJob(Number(lastInsertRowid));
}

// A waiting job gets the newest data (e.g. a fresher Tally sync) instead of a second job.
export function replacePayload(id, payload, title, now) {
  db()
    .prepare("UPDATE action_queue SET payload = ?, title = ?, updated_at = ? WHERE id = ? AND status = 'pending'")
    .run(JSON.stringify(payload ?? {}), String(title).slice(0, 200), now, id);
}

// The waiting jobs of a lane that may run now, oldest first.
export function dueJobs(lane, now, limit = 50) {
  return db()
    .prepare("SELECT * FROM action_queue WHERE status = 'pending' AND lane = ? AND next_attempt_at <= ? ORDER BY id LIMIT ?")
    .all(lane, now, limit)
    .map(mapJob);
}

export function updateJob(id, fields, now) {
  const columns = {
    status: 'status',
    waitReason: 'wait_reason',
    attempts: 'attempts',
    nextAttemptAt: 'next_attempt_at',
    lastError: 'last_error',
    result: 'result',
    finishedAt: 'finished_at',
  };
  const sets = [];
  const args = [];
  for (const [key, column] of Object.entries(columns)) {
    if (key in fields) {
      sets.push(`${column} = ?`);
      args.push(fields[key] ?? null);
    }
  }
  sets.push('updated_at = ?');
  args.push(now, id);
  db().prepare(`UPDATE action_queue SET ${sets.join(', ')} WHERE id = ?`).run(...args);
  return getJob(id);
}

// After a crash / restart: jobs that were running start again.
export function resetRunning(now) {
  const rows = db().prepare("SELECT id FROM action_queue WHERE status = 'running'").all();
  db().prepare("UPDATE action_queue SET status = 'pending', next_attempt_at = 0, updated_at = ? WHERE status = 'running'").run(now);
  return rows.map((r) => r.id);
}

function jobFilter({ status, feature, companyId, search } = {}) {
  const where = [];
  const args = [];
  if (status === 'waiting') where.push("status = 'pending' AND wait_reason IS NOT NULL");
  else if (status) {
    where.push('status = ?');
    args.push(status);
  }
  if (feature) {
    where.push('feature = ?');
    args.push(feature);
  }
  if (companyId) {
    where.push('company_id = ?');
    args.push(companyId);
  }
  if (search) {
    where.push("(title LIKE ? ESCAPE '\\' OR last_error LIKE ? ESCAPE '\\')");
    const like = `%${String(search).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    args.push(like, like);
  }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', args };
}

// Newest first. offset/limit for the screen's pages.
export function listJobs({ limit = 300, offset = 0, ...filters } = {}) {
  const { sql, args } = jobFilter(filters);
  const n = Math.min(Math.max(Number(limit) || 300, 1), 1000);
  const skip = Math.max(Number(offset) || 0, 0);
  return db()
    .prepare(`SELECT * FROM action_queue ${sql} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all(...args, n, skip)
    .map(mapJob);
}

export function countJobs(filters = {}) {
  const { sql, args } = jobFilter(filters);
  return db().prepare(`SELECT COUNT(*) AS n FROM action_queue ${sql}`).get(...args).n;
}

export function idsByStatus(status) {
  return db().prepare('SELECT id FROM action_queue WHERE status = ? ORDER BY id').all(status).map((r) => r.id);
}

// Waiting jobs whose next try is later than now (WhatsApp / Tally / retry gap).
export function waitingIds(now) {
  return db().prepare("SELECT id FROM action_queue WHERE status = 'pending' AND next_attempt_at > ? ORDER BY id").all(now).map((r) => r.id);
}

export function counts() {
  const out = { pending: 0, waiting: 0, running: 0, done: 0, failed: 0, cancelled: 0 };
  for (const r of db().prepare('SELECT status, COUNT(*) AS n FROM action_queue GROUP BY status').all()) out[r.status] = r.n;
  out.waiting = db().prepare("SELECT COUNT(*) AS n FROM action_queue WHERE status = 'pending' AND wait_reason IS NOT NULL").get().n;
  return out;
}

// ---------------------------------------------------------------- log

export function addLog(jobId, event, detail = null, at = Date.now()) {
  db()
    .prepare('INSERT INTO action_queue_log (job_id, at, event, detail) VALUES (?, ?, ?, ?)')
    .run(jobId, at, event, detail === null || detail === undefined ? null : String(detail).slice(0, 1000));
}

export function listLog(jobId) {
  return db()
    .prepare('SELECT at, event, detail FROM action_queue_log WHERE job_id = ? ORDER BY id')
    .all(jobId)
    .map((r) => ({ at: r.at, event: r.event, detail: r.detail }));
}

// Finished jobs older than keepDays go (their logs with them).
export function prune(olderThan) {
  return db()
    .prepare("DELETE FROM action_queue WHERE status IN ('done', 'cancelled', 'failed') AND COALESCE(finished_at, updated_at) < ?")
    .run(olderThan).changes;
}
