// Cloud API groups on the PC: create / members / admins / settings against a fake socket.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GroupJobError, GroupRunner, compactGroup, isAdmin, userPart } from '../../electron/services/api/groups.js';

const GID = '120363000000000001@g.us';
const ME = '919800000001';

function fakeSocket({ admin = true, notOnWhatsApp = [], status = {} } = {}) {
  const s = {
    user: { id: `${ME}:12@s.whatsapp.net`, lid: '5555:12@lid' },
    calls: [],
    sent: [],
    members: new Set(),
    async onWhatsApp(...phones) {
      return phones.map((p) => ({ exists: !notOnWhatsApp.includes(p), jid: `${p}@s.whatsapp.net` }));
    },
    async groupCreate(subject, jids) {
      s.calls.push(['create', subject, jids.length]);
      // WhatsApp puts in everyone except privacy-blocked people (status 403 later)
      const inside = jids.filter((j) => status[userPart(j)] !== '403');
      for (const j of inside) s.members.add(userPart(j));
      return {
        id: GID,
        subject,
        participants: [{ id: `${ME}@s.whatsapp.net`, admin: 'superadmin' }, ...inside.map((id) => ({ id }))],
      };
    },
    async groupMetadata(gid) {
      if (gid !== GID) throw new Error('item-not-found');
      return {
        id: GID,
        subject: 'Dealers',
        participants: [{ id: '5555@lid', phoneNumber: `${ME}@s.whatsapp.net`, admin: admin ? 'admin' : null }],
      };
    },
    async groupParticipantsUpdate(gid, jids, action) {
      s.calls.push([action, jids.map(userPart)]);
      return jids.map((jid) => {
        const phone = userPart(jid);
        if (action === 'add' && s.members.has(phone)) return { jid, status: '409' };
        return { jid, status: status[phone] ?? '200' };
      });
    },
    async groupInviteCode() {
      return 'ABCDEF';
    },
    async sendMessage(jid, content) {
      s.sent.push({ jid, content });
      return { key: { id: 'M' } };
    },
    groupUpdateSubject: async (g, v) => s.calls.push(['subject', v]),
    groupUpdateDescription: async (g, v) => s.calls.push(['desc', v]),
    groupSettingUpdate: async (g, v) => s.calls.push(['setting', v]),
    groupMemberAddMode: async (g, v) => s.calls.push(['addMode', v]),
    groupJoinApprovalMode: async (g, v) => s.calls.push(['approval', v]),
    groupToggleEphemeral: async (g, v) => {
      if (v === 999) throw new Error('bad value');
      s.calls.push(['ephemeral', v]);
    },
  };
  return s;
}

const runner = () => new GroupRunner({ sleep: async () => {} });

test('create: added, privacy-blocked people get the invite link, not on WhatsApp reported', async () => {
  const socket = fakeSocket({ notOnWhatsApp: ['919000000000'], status: { '919222222222': '403' } });
  const r = await runner().create(socket, {
    name: 'Dealers',
    members: ['919111111111', '919222222222', '919000000000'],
    description: 'All dealers',
  });
  assert.equal(r.group_id, GID);
  assert.deepEqual(r.added, ['919111111111']);
  assert.deepEqual(r.invited, ['919222222222']);
  assert.deepEqual(r.failed, [{ phone: '919000000000', reason: 'not_on_whatsapp' }]);
  assert.equal(r.invite_link, 'https://chat.whatsapp.com/ABCDEF');
  assert.match(socket.sent[0].content.text, /chat\.whatsapp\.com\/ABCDEF/);
  assert.equal(socket.sent[0].jid, '919222222222@s.whatsapp.net');
  assert.ok(socket.calls.some((c) => c[0] === 'desc'));
});

test('create: invites off -> privacy-blocked people are reported as failed', async () => {
  const socket = fakeSocket({ status: { '919222222222': '403' } });
  const r = await runner().create(socket, { name: 'X', members: ['919222222222', '919111111111'], send_invite_to_failed: false });
  assert.deepEqual(r.failed, [{ phone: '919222222222', reason: 'privacy_blocked' }]);
  assert.equal(socket.sent.length, 0);
});

test('create: nobody on WhatsApp is an error', async () => {
  await assert.rejects(runner().create(fakeSocket({ notOnWhatsApp: ['919111111111'] }), { name: 'X', members: ['919111111111'] }), (e) => e instanceof GroupJobError && e.code === 'no_members');
});

test('members: added in batches of 5, already-in counts as added, removed', async () => {
  const socket = fakeSocket({ status: { '919000000007': '408' } });
  socket.members.add('919000000001');
  const add = Array.from({ length: 7 }, (_, i) => `91900000000${i + 1}`);
  const r = await runner().members(socket, { group_id: GID, add, remove: ['919999999999'] });
  assert.equal(socket.calls.filter((c) => c[0] === 'add').length, 2, '7 people -> 2 requests');
  assert.equal(r.added.length, 6);
  assert.deepEqual(r.failed, [{ phone: '919000000007', reason: 'recently_left' }]);
  assert.deepEqual(r.removed, ['919999999999']);
});

test('members / admins / update need our number to be admin; unknown group', async () => {
  const notAdmin = fakeSocket({ admin: false });
  await assert.rejects(runner().members(notAdmin, { group_id: GID, add: ['919111111111'] }), (e) => e.code === 'not_group_admin');
  await assert.rejects(runner().admins(fakeSocket(), { group_id: '120363999@g.us', promote: ['919111111111'] }), (e) => e.code === 'group_not_found');
});

test('admins: promote and demote', async () => {
  const socket = fakeSocket({ status: { '919333333333': '404' } });
  const r = await runner().admins(socket, { group_id: GID, promote: ['919111111111'], demote: ['919333333333'] });
  assert.deepEqual(r.promoted, ['919111111111']);
  assert.deepEqual(r.failed, [{ phone: '919333333333', reason: 'not_a_member' }]);
});

test('update: each setting maps to the right WhatsApp call; one failure does not stop the rest', async () => {
  const socket = fakeSocket();
  const r = await runner().update(socket, {
    group_id: GID,
    changes: { name: 'Dealers 2027', only_admins_send: true, only_admins_edit: false, only_admins_add: true, join_approval: true, disappearing_seconds: 999 },
  });
  assert.deepEqual(r.updated, ['name', 'only_admins_send', 'only_admins_edit', 'only_admins_add', 'join_approval']);
  assert.equal(r.failed[0].field, 'disappearing_seconds');
  assert.deepEqual(socket.calls.slice(0, 5), [
    ['subject', 'Dealers 2027'],
    ['setting', 'announcement'],
    ['setting', 'unlocked'],
    ['addMode', 'admin_add'],
    ['approval', 'on'],
  ]);
});

test('admin detection works with privacy ids (lid) and compact group list', () => {
  const socket = fakeSocket();
  const meta = {
    id: GID,
    subject: 'Dealers',
    announce: true,
    memberAddMode: false,
    participants: [
      { id: '5555@lid', admin: 'admin' },
      { id: '7777@lid', phoneNumber: '919111111111@s.whatsapp.net' },
      { id: '8888@lid' },
    ],
  };
  assert.equal(isAdmin(meta, socket), true, 'our lid is admin');
  const c = compactGroup(meta, socket);
  assert.equal(c.is_admin, true);
  assert.equal(c.only_admins_add, true);
  assert.deepEqual(c.participants.map((p) => p.phone), [null, '919111111111', null]);
  assert.equal(c.size, 3);
});

// ------------------------------------------------------------------ phase 6

function requestSocket() {
  const socket = fakeSocket();
  socket.requests = [
    { jid: '919111111111@s.whatsapp.net', request_method: 'invite_link', request_time: '1800000000' },
    { jid: '7777@lid', phone_number: '919222222222@s.whatsapp.net', request_method: 'non_admin_add', request_time: '1800000100' },
  ];
  socket.groupRequestParticipantsList = async () => socket.requests.slice();
  socket.groupRequestParticipantsUpdate = async (gid, jids, action) => {
    socket.calls.push([action, jids]);
    socket.requests = socket.requests.filter((r) => !jids.includes(r.jid));
    return jids.map((jid) => ({ jid, status: '200' }));
  };
  socket.groupRevokeInvite = async () => 'NEWCODE123456';
  return socket;
}

test('invite link: get, and reset to a new one', async () => {
  const socket = requestSocket();
  assert.deepEqual(await runner().invite(socket, { group_id: GID }), {
    group_id: GID,
    invite_code: 'ABCDEF',
    invite_link: 'https://chat.whatsapp.com/ABCDEF',
    reset: false,
  });
  const reset = await runner().invite(socket, { group_id: GID, reset: true });
  assert.equal(reset.invite_link, 'https://chat.whatsapp.com/NEWCODE123456');
  await assert.rejects(runner().invite(fakeSocket({ admin: false }), { group_id: GID }), (e) => e.code === 'not_group_admin');
});

test('join requests: listed with phone numbers (also behind a privacy id)', async () => {
  const r = await runner().requests(requestSocket(), { group_id: GID });
  assert.deepEqual(r.pending.map((p) => [p.phone, p.method]), [['919111111111', 'invite_link'], ['919222222222', 'non_admin_add']]);
  assert.equal(r.pending[0].requested_at, new Date(1_800_000_000_000).toISOString());
});

test('join requests: approve / reject by phone; unknown phone reported', async () => {
  const socket = requestSocket();
  const r = await runner().requests(socket, { group_id: GID, approve: ['919222222222', '919333333333'], reject: ['919111111111'] });
  assert.deepEqual(r.approved, ['919222222222']);
  assert.deepEqual(r.rejected, ['919111111111']);
  assert.deepEqual(r.failed, [{ phone: '919333333333', reason: 'no_request' }]);
  assert.deepEqual(socket.calls.find((c) => c[0] === 'approve'), ['approve', ['7777@lid']], 'approved by its request id');
  assert.deepEqual(r.pending, [], 'list read again after the changes');
});

test('join from an invite link; invalid link and already-member are clear errors', async () => {
  const socket = fakeSocket();
  socket.groupAcceptInvite = async (code) => (code === 'GOODCODE1234' ? GID : code === 'APPROVAL1234' ? undefined : Promise.reject(new Error(code === 'MEMBER123456' ? 'conflict' : 'not-authorized')));
  assert.deepEqual(await runner().join(socket, { invite_code: 'GOODCODE1234' }), { group_id: GID, joined: true, requested: false });
  assert.deepEqual(await runner().join(socket, { invite_code: 'APPROVAL1234' }), { group_id: null, joined: false, requested: true });
  await assert.rejects(runner().join(socket, { invite_code: 'BADCODE12345' }), (e) => e.code === 'invite_invalid');
  await assert.rejects(runner().join(socket, { invite_code: 'MEMBER123456' }), (e) => e.code === 'already_member');
});

test('leave: works without admin; unknown group is an error', async () => {
  const socket = fakeSocket({ admin: false });
  let left = null;
  socket.groupLeave = async (gid) => {
    left = gid;
  };
  assert.deepEqual(await runner().leave(socket, { group_id: GID }), { group_id: GID, left: true });
  assert.equal(left, GID);
  await assert.rejects(runner().leave(socket, { group_id: '120363999@g.us' }), (e) => e.code === 'group_not_found');
});
