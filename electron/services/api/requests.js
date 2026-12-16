// WhatsApp API: what each endpoint does (server.js does HTTP, auth and the
// subscription check). A handler gets (ctx, { key, body, query, params }) and returns
// a JSON object; `_status` sets the HTTP status (default 200). Throw ApiError to refuse.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GROUP_JID, MESSAGE_TYPES } from './jobs.js';
import { compactGroup } from './groups.js';

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const MAX_TEXT = 4096;
const MAX_CAPTION = 1024;
const MAX_NAME = 100;
const MAX_DESCRIPTION = 2048;
const MAX_PEOPLE = 50;
const MAX_WAIT_S = 10;
const IDEMPOTENCY_MS = 24 * 3_600_000;
const GROUP_CACHE_MS = 60_000;
const DISAPPEARING = [0, 86_400, 604_800, 7_776_000];
const SETTINGS = ['only_admins_send', 'only_admins_edit', 'only_admins_add', 'join_approval'];
const INVITE = /^(?:https?:\/\/chat\.whatsapp\.com\/(?:invite\/)?)?([A-Za-z0-9]{10,40})\/?$/;
const MIME = /^[A-Za-z0-9][\w.+-]*\/[\w.+-]+$/;
const EXT = { 'application/pdf': '.pdf', 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'video/mp4': '.mp4', 'audio/ogg': '.ogg', 'audio/mpeg': '.mp3', 'text/plain': '.txt', 'text/csv': '.csv', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx', 'application/vnd.ms-excel': '.xls', 'application/msword': '.doc', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx', 'application/zip': '.zip' };
const MIME_OF = Object.fromEntries(Object.entries(EXT).map(([m, e]) => [e, m]));

const bad = (message) => new ApiError(422, 'validation_error', message);
const digits = (v) => String(v ?? '').replace(/[\s()+.-]/g, '');

// ------------------------------------------------------------------ inputs

export function normalizeRecipient(value, { groups = true } = {}) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const v = String(value).trim();
  if (groups && GROUP_JID.test(v)) return v;
  if (groups && /^\d{5,30}(-\d{1,20})?$/.test(v) && v.length > 15) return `${v}@g.us`;
  const d = digits(v);
  return /^\d{8,15}$/.test(d) ? d : null;
}

function recipient(value) {
  const to = normalizeRecipient(value);
  if (!to) throw bad('"to" must be a phone number with country code (e.g. 919876543210) or a group id.');
  return to;
}

function groupId(value) {
  const v = decodeURIComponent(String(value ?? '')).trim();
  const id = GROUP_JID.test(v) ? v : /^\d{5,30}(-\d{1,20})?$/.test(v) ? `${v}@g.us` : null;
  if (!id) throw bad('The group id must look like 120363000000000000@g.us.');
  return id;
}

function people(value, field) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw bad(`"${field}" must be a list of phone numbers.`);
  const out = [];
  for (const item of value) {
    const phone = normalizeRecipient(item, { groups: false });
    if (!phone) throw bad(`"${field}": ${item} is not a phone number with country code.`);
    if (!out.includes(phone)) out.push(phone);
  }
  return out;
}

function limitPeople(...lists) {
  if (lists.reduce((n, l) => n + l.length, 0) > MAX_PEOPLE) throw bad(`At most ${MAX_PEOPLE} people per request.`);
}

function text(value, field, max, { required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw bad(`"${field}" is required.`);
    return '';
  }
  if (typeof value !== 'string') throw bad(`"${field}" must be text.`);
  if (required && !value.trim()) throw bad(`"${field}" is required.`);
  if (value.length > max) throw bad(`"${field}" can be at most ${max} characters.`);
  return value;
}

// ------------------------------------------------------------------ accounts

const matches = (a, value) => {
  const v = String(value ?? '').trim();
  if (!v) return false;
  if (v === a.id) return true;
  const d = digits(v);
  if (/^\d{8,}$/.test(d) && d === a.phoneNumber) return true;
  return Boolean(a.label) && v.toLowerCase() === a.label.toLowerCase();
};

export const accountView = (a) => ({ id: a.id, label: a.label ?? null, phone: a.phoneNumber ?? null, status: a.status ?? 'unknown', default: Boolean(a.isDefault) });

// The number to send from: "from", else the key's own number, else the default / only one.
export function resolveAccount(ctx, key, from) {
  const accounts = ctx.accounts();
  if (!accounts.length) throw new ApiError(404, 'account_not_found', 'No WhatsApp number is linked in the connector.');
  if (from !== undefined && from !== null && typeof from !== 'string' && typeof from !== 'number') {
    throw bad('"from" must be a phone number, label or account id.');
  }
  const wanted = from === undefined || from === null ? '' : String(from).trim();
  let found;
  if (key?.account) {
    const allowed = accounts.filter((a) => matches(a, key.account));
    if (!allowed.length) throw new ApiError(404, 'account_not_found', 'The WhatsApp number of this API key is not linked any more.');
    if (wanted && !allowed.some((a) => matches(a, wanted))) throw new ApiError(403, 'forbidden_account', `This API key may only send from ${key.account}.`);
    found = allowed[0];
  } else if (wanted) {
    const list = accounts.filter((a) => matches(a, wanted));
    if (!list.length) throw new ApiError(404, 'account_not_found', `No WhatsApp number "${wanted}" is linked.`);
    if (list.length > 1) throw new ApiError(409, 'ambiguous_account', `"${wanted}" matches several numbers; use the phone number.`);
    found = list[0];
  } else {
    found = accounts.find((a) => a.isDefault) ?? (accounts.length === 1 ? accounts[0] : null);
    if (!found) throw bad('Several WhatsApp numbers are linked: say which one in "from" (or choose a default on the WhatsApp API page).');
  }
  if (found.status === 'logged_out') {
    throw new ApiError(409, 'account_not_connected', `WhatsApp ${found.phoneNumber ? `+${found.phoneNumber}` : found.label} is logged out. Scan the QR code again.`);
  }
  return found;
}

// ------------------------------------------------------------------ jobs

export function jobView(job) {
  if (!job) return null;
  const isMessage = MESSAGE_TYPES.includes(job.type);
  return {
    ok: true,
    job_id: job.id,
    type: job.type,
    status: job.status,
    from: job.from,
    to: job.target,
    created_at: new Date(job.createdAt).toISOString(),
    finished_at: job.finishedAt ? new Date(job.finishedAt).toISOString() : null,
    wa_message_id: job.waMessageId,
    delivery: isMessage
      ? {
          status: job.deliveryStatus ?? null,
          delivered_at: job.deliveredAt ? new Date(job.deliveredAt).toISOString() : null,
          read_at: job.readAt ? new Date(job.readAt).toISOString() : null,
        }
      : null,
    result: job.result,
    error: job.errorCode ? { code: job.errorCode, message: job.errorMessage } : null,
  };
}

function idempotency(ctx, headerValue) {
  const key = typeof headerValue === 'string' ? headerValue.trim().slice(0, 140) : '';
  if (!key) return { key: null, earlier: null };
  const earlier = ctx.store.jobByIdempotency(key, ctx.now() - IDEMPOTENCY_MS);
  return { key, earlier: earlier ? { ...jobView(earlier), duplicate: true, _status: 200 } : null };
}

function checkDailyLimit(ctx) {
  const limit = ctx.license.dailyMessageLimit();
  if (!limit) return;
  const midnight = new Date(ctx.now());
  midnight.setHours(0, 0, 0, 0);
  if (ctx.store.countJobsSince(midnight.getTime(), MESSAGE_TYPES) >= limit) {
    throw new ApiError(429, 'daily_limit_reached', `Your plan's daily limit of ${limit} messages is reached.`);
  }
}

function checkGroupRate(ctx) {
  const limit = ctx.settings().groupsPerHour;
  if (ctx.store.countJobsSince(ctx.now() - 3_600_000, ['group_create', 'group_join']) >= limit) {
    throw new ApiError(429, 'group_limit_reached', `At most ${limit} new or joined groups per hour, to keep the number safe from bans.`);
  }
}

// A waiting job's place in the queue: jobs ahead on its WhatsApp number (all priorities)
// and an ESTIMATED send time - null while the number cannot send (with the reason).
function withQueue(ctx, view, job) {
  if (job?.status !== 'queued') return view;
  const p = ctx.jobs.position?.(job);
  if (!p) return view;
  return {
    ...view,
    queue: {
      ahead: p.ahead,
      estimated_send_at: p.estimatedAt ? new Date(p.estimatedAt).toISOString() : null,
      estimate: true,
      waiting_reason: p.waitingReason ?? null,
    },
  };
}

async function queued(ctx, job, wait) {
  const seconds = Math.min(MAX_WAIT_S, Math.max(0, Number(wait) || 0));
  const final = seconds ? await ctx.waitFor(job.id, seconds) : job;
  const view = withQueue(ctx, jobView(final), final);
  return { ...view, _status: final.status === 'queued' ? 202 : 200 };
}

// ------------------------------------------------------------------ handlers

export const handlers = {
  accounts(ctx) {
    return { ok: true, accounts: ctx.accounts().map(accountView) };
  },

  async sendText(ctx, { key, body, headers }) {
    const to = recipient(body.to);
    const message = text(body.text, 'text', MAX_TEXT, { required: true });
    const { key: idem, earlier } = idempotency(ctx, headers['idempotency-key']);
    if (earlier) return earlier;
    checkDailyLimit(ctx);
    const account = resolveAccount(ctx, key, body.from);
    const job = ctx.jobs.create({ type: 'send_text', account, payload: { to, text: message }, keyId: key.id, idempotencyKey: idem, target: to });
    return queued(ctx, job, body.wait);
  },

  async sendMedia(ctx, { key, body, headers }) {
    const to = recipient(body.to);
    const caption = text(body.caption, 'caption', MAX_CAPTION);
    let filename = cleanFilename(body.filename);
    let mimetype = body.mimetype ?? null;
    if (mimetype !== null && (typeof mimetype !== 'string' || !MIME.test(mimetype) || mimetype.length > 100)) {
      throw bad('"mimetype" is not valid, e.g. application/pdf.');
    }
    const { url, base64 } = body;
    if (Boolean(url) === Boolean(base64)) throw bad('Give either "url" or "base64".');
    let content = null;
    if (url) {
      let u;
      try {
        u = new URL(String(url));
      } catch {
        throw bad('"url" is not valid.');
      }
      if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) throw bad('"url" must be a public http(s) address.');
      filename ||= cleanFilename(decodeURIComponent(u.pathname.split('/').pop() || ''));
    } else {
      ({ content, mimetype } = decodeBase64(base64, mimetype));
      const max = ctx.settings().maxMediaMb;
      if (content.length > max * 1024 * 1024) throw new ApiError(413, 'validation_error', `Files can be at most ${max} MB.`);
    }
    filename ||= 'file';
    const ext = path.extname(filename).toLowerCase();
    mimetype = (mimetype || MIME_OF[ext] || 'application/octet-stream').toLowerCase();
    if (!ext && EXT[mimetype]) filename += EXT[mimetype];

    const { key: idem, earlier } = idempotency(ctx, headers['idempotency-key']);
    if (earlier) return earlier;
    checkDailyLimit(ctx);
    const account = resolveAccount(ctx, key, body.from);
    let mediaFile = null;
    if (content) {
      fs.mkdirSync(ctx.mediaDir, { recursive: true, mode: 0o700 });
      mediaFile = path.join(ctx.mediaDir, `${crypto.randomBytes(12).toString('hex')}.bin`);
      fs.writeFileSync(mediaFile, content, { mode: 0o600 });
    }
    const payload = { to, caption, filename, mimetype, url: url ? String(url) : null };
    const job = ctx.jobs.create({ type: 'send_media', account, payload, keyId: key.id, idempotencyKey: idem, target: to, mediaFile });
    return queued(ctx, job, body.wait);
  },

  async checkNumber(ctx, { key, body }) {
    const phone = normalizeRecipient(body.phone, { groups: false });
    if (!phone) throw bad('"phone" must be a phone number with country code.');
    const account = resolveAccount(ctx, key, body.from);
    const job = ctx.jobs.create({ type: 'check_number', account, payload: { phone }, keyId: key.id, target: phone });
    return queued(ctx, job, body.wait);
  },

  async job(ctx, { params, query }) {
    let job = ctx.store.getJob(String(params.id ?? ''));
    if (!job) throw new ApiError(404, 'job_not_found', 'Job not found.');
    const seconds = Math.min(MAX_WAIT_S, Math.max(0, Number(query.get('wait')) || 0));
    if (seconds && job.status === 'queued') job = await ctx.waitFor(job.id, seconds);
    return withQueue(ctx, jobView(job), job);
  },

  // ---- groups: read live from WhatsApp (cached for a minute)

  async groups(ctx, { key, query }) {
    const accounts = query.get('from') || key.account ? [resolveAccount(ctx, key, query.get('from'))] : ctx.accounts().filter((a) => a.status === 'connected');
    const out = [];
    for (const account of accounts) {
      for (const g of await ctx.groupList(account)) {
        out.push({ group_id: g.id, name: g.subject, size: g.size, i_am_admin: g.is_admin, from: account.phoneNumber ?? account.label });
      }
    }
    out.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    return { ok: true, groups: out };
  },

  async group(ctx, { key, params, query }) {
    const id = groupId(params.id);
    const { account, group } = await findGroup(ctx, key, id, query.get('from'), { needAdmin: false });
    return {
      ok: true,
      group_id: group.id,
      name: group.subject,
      description: group.desc,
      size: group.size,
      from: account.phoneNumber ?? account.label,
      i_am_admin: group.is_admin,
      settings: {
        only_admins_send: group.announce,
        only_admins_edit: group.restrict,
        only_admins_add: group.only_admins_add,
        join_approval: group.join_approval,
        disappearing_seconds: group.ephemeral,
      },
      members: group.participants.map((p) => ({ phone: p.phone, admin: p.admin })),
    };
  },

  async groupCreate(ctx, { key, body }) {
    const name = text(body.name, 'name', MAX_NAME, { required: true }).trim();
    const members = people(body.members, 'members');
    if (!members.length) throw bad('"members" needs at least one phone number.');
    limitPeople(members);
    const description = text(body.description, 'description', MAX_DESCRIPTION);
    checkGroupRate(ctx);
    const account = resolveAccount(ctx, key, body.from);
    const payload = { name, members, description, send_invite_to_failed: body.send_invite_to_failed !== false };
    return queued(ctx, ctx.jobs.create({ type: 'group_create', account, payload, keyId: key.id, target: name }), body.wait);
  },

  async groupUpdate(ctx, { key, params, body }) {
    const id = groupId(params.id);
    const changes = {};
    if (body.name !== undefined) changes.name = text(body.name, 'name', MAX_NAME, { required: true }).trim();
    if (body.description !== undefined) changes.description = text(body.description, 'description', MAX_DESCRIPTION);
    for (const field of SETTINGS) {
      if (body[field] === undefined) continue;
      if (typeof body[field] !== 'boolean') throw bad(`"${field}" must be true or false.`);
      changes[field] = body[field];
    }
    if (body.disappearing_seconds !== undefined) {
      if (!DISAPPEARING.includes(body.disappearing_seconds)) throw bad('"disappearing_seconds" must be 0, 86400, 604800 or 7776000.');
      changes.disappearing_seconds = body.disappearing_seconds;
    }
    if (!Object.keys(changes).length) throw bad('Nothing to change.');
    return groupJob(ctx, key, id, body, 'group_update', { group_id: id, changes });
  },

  async groupMembers(ctx, { key, params, body }) {
    const id = groupId(params.id);
    const add = people(body.add, 'add');
    const remove = people(body.remove, 'remove');
    if (!add.length && !remove.length) throw bad('Give "add" and/or "remove".');
    limitPeople(add, remove);
    return groupJob(ctx, key, id, body, 'group_members', { group_id: id, add, remove, send_invite_to_failed: body.send_invite_to_failed !== false });
  },

  async groupAdmins(ctx, { key, params, body }) {
    const id = groupId(params.id);
    const promote = people(body.promote, 'promote');
    const demote = people(body.demote, 'demote');
    if (!promote.length && !demote.length) throw bad('Give "promote" and/or "demote".');
    limitPeople(promote, demote);
    return groupJob(ctx, key, id, body, 'group_admins', { group_id: id, promote, demote });
  },

  async groupInvite(ctx, { key, params, body }) {
    const id = groupId(params.id);
    if (body.reset !== undefined && typeof body.reset !== 'boolean') throw bad('"reset" must be true or false.');
    return groupJob(ctx, key, id, body, 'group_invite', { group_id: id, reset: body.reset === true });
  },

  async groupRequests(ctx, { key, params, body }) {
    const id = groupId(params.id);
    const approve = people(body.approve, 'approve');
    const reject = people(body.reject, 'reject');
    limitPeople(approve, reject);
    if (approve.some((p) => reject.includes(p))) throw bad('A number cannot be approved and rejected at once.');
    return groupJob(ctx, key, id, body, 'group_requests', { group_id: id, approve, reject });
  },

  async groupJoin(ctx, { key, body }) {
    const match = typeof body.invite === 'string' ? INVITE.exec(body.invite.trim()) : null;
    if (!match) throw bad('"invite" must be a link like https://chat.whatsapp.com/AbC123... or its code.');
    checkGroupRate(ctx);
    const account = resolveAccount(ctx, key, body.from);
    const job = ctx.jobs.create({ type: 'group_join', account, payload: { invite_code: match[1] }, keyId: key.id, target: match[1] });
    return queued(ctx, job, body.wait);
  },

  async groupLeave(ctx, { key, params, body }) {
    const id = groupId(params.id);
    const { account } = await findGroup(ctx, key, id, body.from, { needAdmin: false });
    const job = ctx.jobs.create({ type: 'group_leave', account, payload: { group_id: id }, keyId: key.id, target: id });
    return queued(ctx, job, body.wait);
  },

  // ---- webhooks

  webhooks(ctx) {
    return { ok: true, events: ctx.webhooks.events, webhooks: ctx.webhooks.list().map(webhookView) };
  },

  async webhookAdd(ctx, { body }) {
    const hook = await ctx.webhooks.add({ url: body.url, events: body.events });
    return { ...webhookView(hook), ok: true, secret: hook.secret, _status: 201 };
  },

  webhookRemove(ctx, { params }) {
    return { ok: true, ...ctx.webhooks.remove(String(params.id ?? '')) };
  },

  async webhookTest(ctx, { params }) {
    const r = await ctx.webhooks.test(String(params.id ?? ''));
    return { ok: true, webhook_id: r.id, delivered: r.delivered, status_code: r.statusCode, error: r.error };
  },
};

export const webhookView = (h) => ({
  webhook_id: h.id,
  url: h.url,
  events: h.events,
  enabled: h.enabled,
  last_delivery_at: h.lastDeliveryAt ? new Date(h.lastDeliveryAt).toISOString() : null,
  last_status: h.lastStatus ?? null,
  failures_in_a_row: h.failures ?? 0,
});

// The group and the number to act with: "from" (or the key's number) if given, else a
// connected number that is admin there, else any connected number in the group.
async function findGroup(ctx, key, id, from, { needAdmin }) {
  const candidates = from || key.account ? [resolveAccount(ctx, key, from)] : ctx.accounts().filter((a) => a.status === 'connected');
  let fallback = null;
  for (const account of candidates) {
    const group = (await ctx.groupList(account)).find((g) => g.id === id);
    if (!group) continue;
    if (group.is_admin) return { account, group };
    fallback ??= { account, group };
  }
  if (!fallback) throw new ApiError(404, 'group_not_found', 'Group not found for the linked number(s).');
  if (needAdmin) {
    const who = fallback.account.phoneNumber ? `+${fallback.account.phoneNumber}` : fallback.account.label;
    throw new ApiError(403, 'not_group_admin', `${who} is not an admin of this group.`);
  }
  return fallback;
}

async function groupJob(ctx, key, id, body, type, payload) {
  const { account } = await findGroup(ctx, key, id, body.from, { needAdmin: true });
  return queued(ctx, ctx.jobs.create({ type, account, payload, keyId: key.id, target: id }), body.wait);
}

function cleanFilename(value) {
  if (typeof value !== 'string') return null;
  const name = value.replace(/[\\/:*?"<>|\x00-\x1f]/g, '-').trim().replace(/^\.+|\.+$/g, '').slice(0, 200);
  return name || null;
}

function decodeBase64(value, mimetype) {
  if (typeof value !== 'string') throw bad('"base64" must be text.');
  let data = value;
  const uri = /^data:([\w.+-]+\/[\w.+-]+)?(;[^,]*)?;base64,/.exec(data);
  if (uri) {
    mimetype ||= uri[1] ?? null;
    data = data.slice(uri[0].length);
  }
  data = data.replace(/\s/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data) || data.length % 4 === 1) throw bad('"base64" is not valid base64.');
  const content = Buffer.from(data, 'base64');
  if (!content.length) throw bad('"base64" is empty.');
  return { content, mimetype };
}

// Group lists per number, cached for a minute (invalidated on group events / jobs).
export class GroupCache {
  #cache = new Map(); // accountId -> { at, groups }
  #now;

  constructor(now = () => Date.now()) {
    this.#now = now;
  }

  invalidate(accountId) {
    if (accountId) this.#cache.delete(accountId);
    else this.#cache.clear();
  }

  async list(account, socket) {
    const hit = this.#cache.get(account.id);
    if (hit && this.#now() - hit.at < GROUP_CACHE_MS) return hit.groups;
    if (!socket) throw new ApiError(409, 'account_not_connected', `WhatsApp ${account.phoneNumber ? `+${account.phoneNumber}` : account.label} is not connected right now.`);
    let all;
    try {
      all = Object.values((await socket.groupFetchAllParticipating()) ?? {});
    } catch (error) {
      throw new ApiError(502, 'whatsapp_error', `WhatsApp did not list the groups: ${error?.message ?? error}`);
    }
    const groups = all.map((meta) => compactGroup(meta, socket));
    this.#cache.set(account.id, { at: this.#now(), groups });
    return groups;
  }
}
