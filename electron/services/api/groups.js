// Cloud API group jobs on this PC (create, update, members, admins) and the compact
// group list the PC syncs to the license server (GWT Group cache).
//
// WhatsApp answers per person with a status code; they become plain reasons:
//   200 added | 403 privacy setting blocks adding -> sent the invite link instead
//   409 already in the group (counts as added) | 408 left recently | 404/400 not on
//   WhatsApp | 401 blocked us | 500 group full
//
// Also: the invite link (get / reset), join requests (list / approve / reject), joining
// from an invite link and leaving a group.
import { PermanentError } from '../queue/index.js';

export const ADD_BATCH = 5; // people added per request
export const ADD_PAUSE_MS = 2_000; // between batches: adding many at once looks like spam

const REASONS = {
  403: 'privacy_blocked',
  408: 'recently_left',
  404: 'not_on_whatsapp',
  400: 'not_on_whatsapp',
  401: 'blocked',
  500: 'group_full',
};

export class GroupJobError extends PermanentError {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// "919876543210:12@s.whatsapp.net" -> "919876543210"
export function userPart(jid) {
  return typeof jid === 'string' && jid ? jid.split('@')[0].split(':')[0] : null;
}

const pnJid = (phone) => `${phone}@s.whatsapp.net`;

export function participantPhone(p) {
  if (p?.phoneNumber) return userPart(p.phoneNumber);
  if (typeof p?.id === 'string' && p.id.endsWith('@s.whatsapp.net')) return userPart(p.id);
  return null;
}

function ownIds(socket) {
  return new Set([userPart(socket.user?.id), userPart(socket.user?.lid), userPart(socket.user?.phoneNumber)].filter(Boolean));
}

export function isAdmin(meta, socket) {
  const own = ownIds(socket);
  return (meta?.participants ?? []).some(
    (p) => (p.admin === 'admin' || p.admin === 'superadmin' || p.isAdmin || p.isSuperAdmin) &&
      [userPart(p.id), userPart(p.lid), userPart(p.phoneNumber)].some((id) => id && own.has(id)),
  );
}

// What the server keeps per group (GWT Group).
export function compactGroup(meta, socket) {
  return {
    id: meta.id,
    subject: meta.subject ?? '',
    desc: meta.desc ?? '',
    size: meta.size ?? meta.participants?.length ?? 0,
    is_admin: isAdmin(meta, socket),
    announce: Boolean(meta.announce),
    restrict: Boolean(meta.restrict),
    only_admins_add: meta.memberAddMode === false,
    join_approval: Boolean(meta.joinApprovalMode),
    ephemeral: meta.ephemeralDuration ?? 0,
    participants: (meta.participants ?? []).map((p) => ({
      phone: participantPhone(p),
      id: p.id,
      admin: p.admin ?? (p.isSuperAdmin ? 'superadmin' : p.isAdmin ? 'admin' : null),
    })),
  };
}

const sleepFor = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class GroupRunner {
  #sleep;

  constructor({ sleep = sleepFor } = {}) {
    this.#sleep = sleep;
  }

  async #metadata(socket, groupId, { needAdmin }) {
    let meta;
    try {
      meta = await socket.groupMetadata(groupId);
    } catch {
      throw new GroupJobError('group_not_found', 'The group was not found (or this number is not in it any more).');
    }
    if (needAdmin && !isAdmin(meta, socket)) {
      throw new GroupJobError('not_group_admin', 'This WhatsApp number is not an admin of the group.');
    }
    return meta;
  }

  async #inviteLink(socket, groupId) {
    try {
      const code = await socket.groupInviteCode(groupId);
      return code ? `https://chat.whatsapp.com/${code}` : null;
    } catch {
      return null; // only admins can read it
    }
  }

  // Adds people in small batches. Returns { added, blocked (privacy: invite them), failed }.
  async #add(socket, groupId, phones) {
    const out = { added: [], blocked: [], failed: [] };
    for (let i = 0; i < phones.length; i += ADD_BATCH) {
      if (i > 0) await this.#sleep(ADD_PAUSE_MS);
      const batch = phones.slice(i, i + ADD_BATCH);
      let answers = [];
      try {
        answers = (await socket.groupParticipantsUpdate(groupId, batch.map(pnJid), 'add')) ?? [];
      } catch (error) {
        for (const phone of batch) out.failed.push({ phone, reason: 'error', message: error?.message ?? String(error) });
        continue;
      }
      const byPhone = new Map(answers.map((a) => [userPart(a.jid), String(a.status)]));
      for (const phone of batch) {
        const status = byPhone.get(phone) ?? (answers.length === batch.length ? String(answers[batch.indexOf(phone)]?.status) : null);
        if (status === '200' || status === '409') out.added.push(phone);
        else if (status === '403') out.blocked.push(phone);
        else out.failed.push({ phone, reason: REASONS[status] ?? `error_${status ?? 'unknown'}` });
      }
    }
    return out;
  }

  // Privacy-blocked people get the group's invite link as a message.
  async #invite(socket, groupId, name, phones, enabled) {
    const result = { invited: [], failed: [] };
    if (!phones.length) return result;
    const link = enabled ? await this.#inviteLink(socket, groupId) : null;
    for (const phone of phones) {
      if (!link) {
        result.failed.push({ phone, reason: 'privacy_blocked' });
        continue;
      }
      try {
        await socket.sendMessage(pnJid(phone), { text: `You are invited to join the WhatsApp group "${name}":\n${link}` });
        result.invited.push(phone);
      } catch {
        result.failed.push({ phone, reason: 'privacy_blocked' });
      }
    }
    return result;
  }

  async #onWhatsApp(socket, phones) {
    const found = new Set();
    for (let i = 0; i < phones.length; i += 20) {
      for (const r of (await socket.onWhatsApp(...phones.slice(i, i + 20))) ?? []) {
        if (r?.exists) found.add(userPart(r.jid));
      }
    }
    return { on: phones.filter((p) => found.has(p)), off: phones.filter((p) => !found.has(p)) };
  }

  async create(socket, { name, members, description, send_invite_to_failed: invite = true }) {
    const { on, off } = await this.#onWhatsApp(socket, members);
    if (!on.length) throw new GroupJobError('no_members', 'None of the members is on WhatsApp.');
    let meta;
    try {
      meta = await socket.groupCreate(name, on.map(pnJid));
    } catch (error) {
      throw new GroupJobError('group_create_failed', `WhatsApp did not create the group: ${error?.message ?? error}`);
    }
    const groupId = meta.id;
    if (description) await socket.groupUpdateDescription(groupId, description).catch(() => {});

    // People WhatsApp did not put in (privacy setting, or shown by privacy id only): add
    // them once more; "already in the group" counts as added.
    const inGroup = new Set((meta.participants ?? []).map(participantPhone).filter(Boolean));
    const missing = on.filter((p) => !inGroup.has(p));
    const added = on.filter((p) => inGroup.has(p));
    const retry = missing.length ? await this.#add(socket, groupId, missing) : { added: [], blocked: [], failed: [] };
    const invites = await this.#invite(socket, groupId, name, retry.blocked, invite);
    return {
      group_id: groupId,
      name: meta.subject ?? name,
      invite_link: await this.#inviteLink(socket, groupId),
      added: [...added, ...retry.added],
      invited: invites.invited,
      failed: [...off.map((phone) => ({ phone, reason: 'not_on_whatsapp' })), ...retry.failed, ...invites.failed],
    };
  }

  async members(socket, { group_id: groupId, add = [], remove = [], send_invite_to_failed: invite = true }) {
    const meta = await this.#metadata(socket, groupId, { needAdmin: true });
    const result = { group_id: groupId, added: [], invited: [], removed: [], failed: [] };
    if (add.length) {
      const done = await this.#add(socket, groupId, add);
      const invites = await this.#invite(socket, groupId, meta.subject ?? '', done.blocked, invite);
      result.added = done.added;
      result.invited = invites.invited;
      result.failed.push(...done.failed, ...invites.failed);
    }
    if (remove.length) {
      try {
        const answers = (await socket.groupParticipantsUpdate(groupId, remove.map(pnJid), 'remove')) ?? [];
        const byPhone = new Map(answers.map((a) => [userPart(a.jid), String(a.status)]));
        for (const phone of remove) {
          const status = byPhone.get(phone) ?? '200';
          if (status === '200') result.removed.push(phone);
          else result.failed.push({ phone, reason: status === '404' ? 'not_a_member' : `error_${status}` });
        }
      } catch (error) {
        for (const phone of remove) result.failed.push({ phone, reason: 'error', message: error?.message ?? String(error) });
      }
    }
    return result;
  }

  async admins(socket, { group_id: groupId, promote = [], demote = [] }) {
    await this.#metadata(socket, groupId, { needAdmin: true });
    const result = { group_id: groupId, promoted: [], demoted: [], failed: [] };
    for (const [action, phones, list] of [['promote', promote, result.promoted], ['demote', demote, result.demoted]]) {
      if (!phones.length) continue;
      try {
        const answers = (await socket.groupParticipantsUpdate(groupId, phones.map(pnJid), action)) ?? [];
        const byPhone = new Map(answers.map((a) => [userPart(a.jid), String(a.status)]));
        for (const phone of phones) {
          const status = byPhone.get(phone) ?? '200';
          if (status === '200') list.push(phone);
          else result.failed.push({ phone, reason: status === '404' ? 'not_a_member' : `error_${status}` });
        }
      } catch (error) {
        for (const phone of phones) result.failed.push({ phone, reason: 'error', message: error?.message ?? String(error) });
      }
    }
    return result;
  }

  async invite(socket, { group_id: groupId, reset = false }) {
    await this.#metadata(socket, groupId, { needAdmin: true });
    let code;
    try {
      code = reset ? await socket.groupRevokeInvite(groupId) : await socket.groupInviteCode(groupId);
    } catch (error) {
      throw new GroupJobError('invite_failed', `WhatsApp did not give the invite link: ${error?.message ?? error}`);
    }
    if (!code) throw new GroupJobError('invite_failed', 'WhatsApp did not give the invite link.');
    return { group_id: groupId, invite_code: code, invite_link: `https://chat.whatsapp.com/${code}`, reset: Boolean(reset) };
  }

  // Without approve / reject: just the pending requests.
  async requests(socket, { group_id: groupId, approve = [], reject = [] }) {
    await this.#metadata(socket, groupId, { needAdmin: true });
    const list = async () => {
      try {
        return (await socket.groupRequestParticipantsList(groupId)) ?? [];
      } catch (error) {
        throw new GroupJobError('requests_failed', `WhatsApp did not give the join requests: ${error?.message ?? error}`);
      }
    };
    const phoneOf = (r) => userPart(r.phone_number) ?? (String(r.jid ?? '').endsWith('@s.whatsapp.net') ? userPart(r.jid) : null);
    const result = { group_id: groupId, approved: [], rejected: [], failed: [], pending: [] };
    let pending = await list();

    for (const [action, phones, done] of [['approve', approve, result.approved], ['reject', reject, result.rejected]]) {
      if (!phones.length) continue;
      const jids = [];
      for (const phone of phones) {
        const request = pending.find((r) => phoneOf(r) === phone);
        if (request?.jid) jids.push([phone, request.jid]);
        else result.failed.push({ phone, reason: 'no_request' });
      }
      if (!jids.length) continue;
      try {
        const answers = (await socket.groupRequestParticipantsUpdate(groupId, jids.map(([, jid]) => jid), action)) ?? [];
        const byJid = new Map(answers.map((a) => [a.jid, String(a.status)]));
        for (const [phone, jid] of jids) {
          const status = byJid.get(jid) ?? '200';
          if (status === '200') done.push(phone);
          else result.failed.push({ phone, reason: `error_${status}` });
        }
      } catch (error) {
        for (const [phone] of jids) result.failed.push({ phone, reason: 'error', message: error?.message ?? String(error) });
      }
    }
    if (approve.length || reject.length) pending = await list();
    result.pending = pending.map((r) => ({
      phone: phoneOf(r),
      id: r.jid ?? null,
      method: r.request_method ?? null,
      requested_at: Number(r.request_time) ? new Date(Number(r.request_time) * 1000).toISOString() : null,
    }));
    return result;
  }

  async join(socket, { invite_code: code }) {
    let groupId;
    try {
      groupId = await socket.groupAcceptInvite(code);
    } catch (error) {
      const text = String(error?.message ?? error);
      if (/not-authorized|gone|not.?found|406|410|404/i.test(text)) {
        throw new GroupJobError('invite_invalid', 'The invite link is not valid any more (reset or expired).');
      }
      if (/conflict|409/i.test(text)) throw new GroupJobError('already_member', 'This number is already in the group.');
      throw new GroupJobError('join_failed', `WhatsApp did not join the group: ${text}`);
    }
    // A group that needs admin approval: the join is a request until an admin approves.
    return { group_id: groupId ?? null, joined: Boolean(groupId), requested: !groupId };
  }

  async leave(socket, { group_id: groupId }) {
    await this.#metadata(socket, groupId, { needAdmin: false });
    try {
      await socket.groupLeave(groupId);
    } catch (error) {
      throw new GroupJobError('leave_failed', `WhatsApp did not leave the group: ${error?.message ?? error}`);
    }
    return { group_id: groupId, left: true };
  }

  async update(socket, { group_id: groupId, changes = {} }) {
    await this.#metadata(socket, groupId, { needAdmin: true });
    const steps = {
      name: (v) => socket.groupUpdateSubject(groupId, v),
      description: (v) => socket.groupUpdateDescription(groupId, v || undefined),
      only_admins_send: (v) => socket.groupSettingUpdate(groupId, v ? 'announcement' : 'not_announcement'),
      only_admins_edit: (v) => socket.groupSettingUpdate(groupId, v ? 'locked' : 'unlocked'),
      only_admins_add: (v) => socket.groupMemberAddMode(groupId, v ? 'admin_add' : 'all_member_add'),
      join_approval: (v) => socket.groupJoinApprovalMode(groupId, v ? 'on' : 'off'),
      disappearing_seconds: (v) => socket.groupToggleEphemeral(groupId, v),
    };
    const result = { group_id: groupId, updated: [], failed: [] };
    for (const [field, value] of Object.entries(changes)) {
      if (!steps[field]) continue;
      try {
        await steps[field](value);
        result.updated.push(field);
      } catch (error) {
        result.failed.push({ field, reason: error?.message ?? String(error) });
      }
    }
    if (!result.updated.length && result.failed.length) {
      throw new GroupJobError('group_update_failed', result.failed.map((f) => `${f.field}: ${f.reason}`).join('; '));
    }
    return result;
  }
}
