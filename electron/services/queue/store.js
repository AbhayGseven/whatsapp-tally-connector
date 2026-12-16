// Action queue: database access (tables action_queue / action_queue_log, migrations 24 and 50).
import { getDb, getSetting, setSetting } from '../database.js';

const db = () => getDb();

// ---------------------------------------------------------------- settings

export const DEFAULT_SETTINGS = Object.freeze({
  whatsappPerMinute: 10, // messages per minute, per WhatsApp number
  tallyPerMinute: 20, // Tally actions per minute (all companies together)
  whatsappEveryMin: 1, // frequency: the WhatsApp batch above is allowed once every N minutes
  tallyEveryMin: 1, // frequency: the Tally batch above is allowed once every N minutes
  tallyRequestsPerMinute: 30, // every single request to Tally (Voucher Approval): at most this many ...
  tallyRequestsEveryMin: 1, // ... in any N minutes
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
    priority: row.priority ?? 2,
    fairKey: row.fair_key ?? null,
    fairRank: row.fair_rank ?? 0,
    resource: row.resource ?? null,
    startedAt: row.started_at ?? null,
    aged: row.aged === 1,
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

export function insertJob(
  { kind, lane, companyId = null, feature = null, title, payload, dedupeKey = null, priority = 2, resource = null, fairKey = null, fairRank = 0 },
  now,
) {
  const { lastInsertRowid } = db()
    .prepare(
      `INSERT INTO action_queue (kind, lane, company_id, feature, title, payload, dedupe_key, status, next_attempt_at,
                                 created_at, updated_at, priority, resource, fair_key, fair_rank)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, ?, ?)`,
    )
    .run(kind, lane, companyId, feature, String(title).slice(0, 200), JSON.stringify(payload ?? {}), dedupeKey, now, now,
      priority, resource, fairKey, fairRank);
  return getJob(Number(lastInsertRowid));
}

// ---------------------------------------------------------------- order (migration 50)
//
// A lane's due jobs run in this order: priority (1 instant, 2 normal, 3 bulk), then
// fair_rank (normal jobs take turns between their fair_key - API keys, features), then id.
// Fair turns ("start-time fair queuing"): a new normal job's rank is one more than the
// higher of its own key's last rank and the rank now being served on that WhatsApp
// number, so every key with waiting jobs gets a turn in each round.

const ACTIVE = "status IN ('pending', 'running')";

export function nextFairRank(resource, fairKey) {
  // (uses the partial indexes action_queue_fair / action_queue_served of migration 50)
  const same = (column) => (column === null || column === undefined ? 'IS NULL' : '= ?');
  const args = (...values) => values.filter((v) => v !== null && v !== undefined);
  const own = db()
    .prepare(`SELECT MAX(fair_rank) AS r FROM action_queue WHERE resource ${same(resource)} AND priority = 2 AND fair_key ${same(fairKey)} AND ${ACTIVE}`)
    .get(...args(resource, fairKey)).r;
  const served = db()
    .prepare(`SELECT MIN(fair_rank) AS r FROM action_queue WHERE resource ${same(resource)} AND priority = 2 AND ${ACTIVE}`)
    .get(...args(resource)).r;
  return Math.max(own ?? 0, served === null || served === undefined ? 0 : served - 1) + 1;
}

// Bulk jobs that waited longer than `olderThan` become normal (never instant); each
// WhatsApp number's moved jobs take turns with the API keys as one more key, in order.
export function ageBulk(olderThan, now) {
  const rows = db()
    .prepare(`SELECT id, resource, fair_key FROM action_queue WHERE status = 'pending' AND priority = 3 AND aged = 0 AND created_at < ? ORDER BY id`)
    .all(olderThan);
  const next = new Map();
  for (const row of rows) {
    const key = `${row.resource}\u0000${row.fair_key}`;
    const rank = next.get(key) ?? nextFairRank(row.resource, row.fair_key);
    db()
      .prepare('UPDATE action_queue SET priority = 2, aged = 1, fair_rank = ?, updated_at = ? WHERE id = ?')
      .run(rank, now, row.id);
    next.set(key, rank + 1);
  }
  return rows.map((r) => r.id);
}

// Jobs on this WhatsApp number (resource) still to run; optional feature / fair_key filter.
export function countWaiting(resource, { feature = null, fairKey = null } = {}) {
  let sql = `SELECT COUNT(*) AS n FROM action_queue WHERE resource = ? AND ${ACTIVE}`;
  const args = [resource];
  if (feature) {
    sql += ' AND feature = ?';
    args.push(feature);
  }
  if (fairKey) {
    sql += ' AND fair_key = ?';
    args.push(fairKey);
  }
  return db().prepare(sql).get(...args).n;
}

// Waiting / running jobs of a feature, grouped by WhatsApp number and fair key.
export function waitingGroups(feature) {
  return db()
    .prepare(`SELECT resource, fair_key, COUNT(*) AS n FROM action_queue WHERE feature = ? AND ${ACTIVE} GROUP BY resource, fair_key`)
    .all(feature)
    .map((r) => ({ resource: r.resource, fairKey: r.fair_key, count: r.n }));
}

// How many jobs on the same WhatsApp number run before this one (all priorities).
export function jobsAhead(job) {
  if (!job?.resource) return 0;
  return db()
    .prepare(
      `SELECT COUNT(*) AS n FROM action_queue WHERE resource = ? AND ${ACTIVE} AND id != ?
         AND (status = 'running' OR priority < ? OR (priority = ? AND (fair_rank < ? OR (fair_rank = ? AND id < ?))))`,
    )
    .get(job.resource, job.id, job.priority, job.priority, job.fairRank, job.fairRank, job.id).n;
}

// When each resource's jobs started inside the last `sinceMs` (speed limit after a restart).
export function recentStarts(lane, since) {
  return db()
    .prepare('SELECT resource, started_at FROM action_queue WHERE lane = ? AND started_at >= ? AND resource IS NOT NULL ORDER BY started_at')
    .all(lane, since)
    .map((r) => ({ resource: r.resource, startedAt: r.started_at }));
}

// When a job really runs: its start (speed limit) and the WhatsApp number it used.
export function markStarted(id, { startedAt, resource }) {
  db().prepare('UPDATE action_queue SET started_at = ?, resource = COALESCE(?, resource) WHERE id = ?').run(startedAt, resource, id);
}

// A waiting job gets the newest data (e.g. a fresher Tally sync) instead of a second job.
export function replacePayload(id, payload, title, now) {
  db()
    .prepare("UPDATE action_queue SET payload = ?, title = ?, updated_at = ? WHERE id = ? AND status = 'pending'")
    .run(JSON.stringify(payload ?? {}), String(title).slice(0, 200), now, id);
}

// The waiting jobs of a lane that may run now, in queue order (see "order" above).
export function dueJobs(lane, now, limit = 50) {
  return db()
    .prepare(
      `SELECT * FROM action_queue WHERE status = 'pending' AND lane = ? AND next_attempt_at <= ?
       ORDER BY priority, fair_rank, id LIMIT ?`,
    )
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

function jobFilter({ status, feature, companyId, search, priority } = {}) {
  const where = [];
  const args = [];
  if ([1, 2, 3].includes(Number(priority))) {
    where.push('priority = ?');
    args.push(Number(priority));
  }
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
