// Feature 4 - Master with AI: WhatsApp messages from configured senders become NEW Tally
// masters (party ledger, other ledger, stock item), read by AI. Same structure and
// controls as Voucher with AI, own tables and screen; the other features are not changed.
//
// Settings, per company:
//   company   on/off
//   senders   one row per number or group: on/off, which master types it may create,
//             own prompt (empty = default), chat history, confirm first (reply OK)
// The AI model and API key come from Settings (companySettingsService).
//
// Flow for one chat (every step is an action-queue job, so nothing is lost while the app,
// WhatsApp, Tally or OpenAI is not available). In a group every member has an own draft.
//   mai.incoming  the message is saved (once, by its WhatsApp ID). Text only: a photo
//                 gets the answer "please type the details".
//   mai.process   after a quiet time the new messages + the draft + Tally's groups / units
//                 go to the AI. Its answer is checked against Tally (standard rules):
//                   - the name is NOT in Tally already (name or alias; ledgers also not a
//                     group name, stock items not a stock group name) -> else "already
//                     exists", nothing is created
//                   - the GSTIN is valid (check digit) and not used by another ledger;
//                     the state comes from it
//                   - group / stock group / unit exist in Tally
//                   - a name that looks almost the same -> asked: reply NEW or CANCEL
//                 Missing details -> asked. Complete -> summary + "Reply OK" (or created).
//   mai.recheck   after NEW (a similar name is fine): the checks run again
//   mai.post      checked AGAIN against Tally (fresh lists), then created (ACTION Create);
//                 never twice, also not after a restart. Senders with "May edit" can also
//                 change an existing master (ACTION Alter, only the fields sent, always
//                 after OK). Nothing is ever deleted.
//   mai.reply     every WhatsApp answer
import { getAccount, getCompany, listAccounts, listCompanies } from '../database.js';
import { appState } from '../appState.js';
import { normalizePhone } from '../voucherApproval/rules.js';
import { parseReply } from '../voucherApproval/replyParser.js';
import { approvalForMessage } from '../voucherApproval/store.js';
import { companyNumberId } from '../voucherApproval/companyNumber.js';
import { InlineQueue, PermanentError, WaitError, isConnectionProblem } from '../queue/index.js';
import * as qstore from '../queue/store.js';
import * as vaiStore from '../voucherAi/store.js';
import { isCancel, isConfirm, memberOf } from '../voucherAi/index.js';
import * as store from './store.js';
import {
  DUTY_HEADS,
  GST_RATES,
  MasterExistsError,
  dutyHeadOf,
  sameSpace,
  TYPES,
  TYPE_KEYS,
  createMasterAiSource,
  ALL_LISTS,
  OWN_LIST,
  listsFor,
  findExisting,
  findGstin,
  findOwn,
  findOwnSimilar,
  isPredefined,
  findSimilar,
  gstinPan,
  gstinState,
  isValidGstin,
  isValidPan,
  nameKey,
  stateName,
  tidyName,
} from './tallyMaster.js';
import { DEFAULT_PROMPT, buildMessages, parseAnswers } from './ai.js';
import { maiActivity, maiTallyLog } from './activity.js';

export class MaiError extends Error {}

export const LIMITS = Object.freeze({ historyMin: 0, historyMax: 20, promptMax: 20_000, nameMax: 80, masterNameMax: 100 });
export const DEFAULT_HISTORY = 4;
export const QUIET_MS = 45_000; // the longest wait (kept for a fixed quietMs given to init)
// How long the AI waits after the last message before reading the chat (details often come in
// parts). Decided from the messages themselves - no setting:
//   complete-looking message (name + GSTIN / PIN / mobile / group ...)  5 s
//   the answer to a question we asked                                  10 s
//   short / unclear ("new party", "Ramesh")                             30 s
export const QUIET = Object.freeze({ complete: 5_000, answer: 10_000, short: 30_000 });
const DETAIL_SIGNS = [
  /\b\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]\b/i, // GSTIN
  /\b[1-9]\d{5}\b/, // PIN code
  /(?:\+?91[\s-]?)?\b[6-9]\d{9}\b/, // mobile
  /\b(?:group|under|unit|uom|hsn|sac|gst|rate|address|state|credit|days|pan|godown|category|parent)\b/i,
  /,.*,/, // a list of details
];
export function quietFor(texts, { asked = false } = {}) {
  const text = texts.map((t) => String(t ?? '')).join('\n').trim();
  const signs = DETAIL_SIGNS.filter((re) => re.test(text)).length;
  if (signs >= 2 || (signs >= 1 && text.length >= 30)) return QUIET.complete;
  if (asked) return QUIET.answer;
  return QUIET.short;
}
const MASTERS_TTL_MS = 2 * 60_000;
// "typing…" is sent again this often while the AI works (WhatsApp hides it after a while).
const TYPING_RENEW_MS = 8_000;
const IDLE_CANCEL_MS = 2 * 60 * 60_000;
const IDLE_CHECK_MS = 5 * 60_000;
const FEATURE = 'master-ai';

// The masters' own steps (mai_log) in the activity log: title and result.
const MASTER_STEP = {
  STARTED: { title: 'New master started', status: 'ok' },
  AI: { title: 'AI read the details', status: 'ok' },
  ASKED: { title: 'Asked the sender for details', status: 'wait' },
  'ASKED TO CANCEL': { title: 'Asked: send details or OK to cancel', status: 'wait' },
  'ASKED WHICH': { title: 'Asked which master (several waiting)', status: 'wait' },
  'CONFIRM ASKED': { title: 'Summary sent - waiting for OK', status: 'wait' },
  CONFIRMED: { title: 'Sender said OK', status: 'ok' },
  READY: { title: 'Ready - creating in Tally', status: 'ok' },
  SIMILAR: { title: 'Similar name found in Tally', status: 'wait' },
  NEW: { title: 'Sender said: a different master', status: 'ok' },
  CREATED: { title: 'Created in Tally', status: 'ok' },
  EDITED: { title: 'Changed in Tally', status: 'ok' },
  'ALREADY EXISTS': { title: 'Already exists in Tally', status: 'idle' },
  ERROR: { title: 'Tally error - trying again', status: 'error' },
  FAILED: { title: 'Failed', status: 'error' },
  CANCELLED: { title: 'Cancelled', status: 'idle' },
};
const chatLabel = (msg) => (msg.isGroup ? msg.chatName || msg.chatId : msg.senderNumber ? `+${msg.senderNumber}` : msg.senderName || msg.chatId);
const GROUP_JID = /^[\d-]+@g\.us$/;

const CANCEL_OFFER_END = 'Reply OK to cancel this master, or send the details to create it.';
const cancelOffer = (question) => `The details are still missing:\n${question}\n\n${CANCEL_OFFER_END}`;
const isCancelOffer = (question) => String(question ?? '').endsWith(CANCEL_OFFER_END);
const SIMILAR_END = 'If it is a different one, reply NEW to create it; otherwise reply CANCEL.';
const isSimilarAsk = (question) => String(question ?? '').endsWith(SIMILAR_END);
const PHOTO_ANSWER = 'Photos are not read for masters. Please type the details (name, group, GSTIN / state ...).';

const NEW_WORDS = new Set(['new', 'naya', 'nayi', 'naye', 'alag', 'different']);
export function isNewWord(text) {
  const w = String(text ?? '')
    .toLowerCase()
    .replace(/[*_~.,!?:;'"()]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  const tail = new Set(['hai', 'h', 'he', 'ji', 'one', 'wala', 'vala', 'party', 'ledger', 'item', 'banao', 'create']);
  return NEW_WORDS.has(w[0]) && (w.length === 1 || (w.length === 2 && tail.has(w[1])));
}

function accountOf(sender) {
  const saved = sender?.accountId ? getAccount(sender.accountId) : null;
  if (saved && saved.companyId === sender.companyId) return sender.accountId;
  return companyNumberId(sender?.companyId);
}

function requireCompany(companyId) {
  const company = typeof companyId === 'string' ? getCompany(companyId) : null;
  if (!company) throw new MaiError('Choose a connected company.');
  return company;
}

const accountLabel = (a) => (a?.phoneNumber ? `+${String(a.phoneNumber).replace(/^\+/, '')}` : a?.label || 'WhatsApp number');
const typeList = (types) => types.map((t) => TYPES[t].label).join(', ');
const label = (type) => TYPES[type]?.label ?? 'Master';

// "OK MAI-000003, MAI 4" -> { codes: ['MAI-000003', 'MAI-000004'], rest: 'OK' }
export function codesIn(text) {
  const codes = [];
  const rest = String(text ?? '')
    .replace(/\bMAI[\s-]*0*(\d{1,6})\b/gi, (_, n) => {
      const code = `MAI-${n.padStart(6, '0')}`;
      if (!codes.includes(code)) codes.push(code);
      return ' ';
    })
    .replace(/[,&]|\band\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return { codes, rest };
}

// "ALL", "all ok", "sab bana do", "teeno", "dono ok": every waiting master.
const ALL_WORDS = new Set(['all', 'sab', 'sabhi', 'saare', 'sare', 'sara', 'saara', 'teeno', 'tino', 'teno', 'dono', 'charo', 'sabko']);
const ALL_FILL = new Set(['ok', 'okay', 'yes', 'haan', 'han', 'ha', 'ji', 'bana', 'banao', 'do', 'de', 'kar', 'karo', 'create', 'them', 'of', 'confirm', 'hai', 'h']);
export function isAllWord(text) {
  const w = String(text ?? '')
    .toLowerCase()
    .replace(/[*_~.,!?:;'"()]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  return w.length >= 1 && w.length <= 5 && w.some((x) => ALL_WORDS.has(x)) && w.every((x) => ALL_WORDS.has(x) || ALL_FILL.has(x));
}

// The masters a message is about: codes in its text, else in the message it replies to
// (WhatsApp reply / quote). rest = the text without the codes.
function targetCodes({ text, quotedText }) {
  const own = codesIn(text);
  if (own.codes.length) return own;
  return { codes: codesIn(quotedText).codes, rest: own.rest };
}
const quotePrefix = (fields) => {
  if (codesIn(fields.text).codes.length) return '';
  const quoted = codesIn(fields.quotedText).codes;
  return quoted.length ? `[reply to ${quoted.join(', ')}] ` : '';
};

// 10-digit Indian mobile from "+91 98765 43210", "098765 43210" ... or null.
function mobileOf(text) {
  let d = String(text ?? '').replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) ? d : null;
}

export class MasterAiService {
  #tally = null; // { client, getConfig, source }
  #whatsapp = null;
  #ai = null;
  #queue = null;
  #now = () => Date.now();
  #quietMs = null; // null: decided per chat (quietFor); a number: always that long
  #masters = new Map(); // companyId -> { at, data }
  #version = 0;
  #idleCancelMs = IDLE_CANCEL_MS;
  #idleTimer = null;

  // router: the shared messageRouter. Register AFTER Voucher with AI and BEFORE Voucher
  // Approval: messages of Voucher with AI senders stay there; approval replies are passed on.
  init({ tallyClient, getTallyConfig, whatsapp, router, ai, queue, now, quietMs, idleCancelMs, start = true }) {
    this.#tally = { client: tallyClient, getConfig: getTallyConfig, source: createMasterAiSource(tallyClient) };
    this.#whatsapp = whatsapp;
    this.#ai = ai;
    this.#queue = queue ?? new InlineQueue();
    if (now) this.#now = now;
    if (idleCancelMs) this.#idleCancelMs = idleCancelMs;
    this.#quietMs = quietMs ?? (this.#queue.inline ? 0 : null);
    this.#registerJobs(this.#queue);
    router?.register(FEATURE, (msg) => this.#accept(msg));
    if (start) {
      for (const c of store.chatsWithNewMessages()) this.#queueProcess(c.sender_id, c.chat_id, c.member).catch(() => {});
      clearInterval(this.#idleTimer);
      this.#idleTimer = setInterval(() => this.cancelIdle().catch(() => {}), IDLE_CHECK_MS);
      this.#idleTimer.unref?.();
    }
    this.#publish();
  }

  stop() {
    clearInterval(this.#idleTimer);
    this.#idleTimer = null;
  }

  // Masters still waiting for details with no reply for 2 hours: cancelled, the sender is told.
  async cancelIdle() {
    const hours = Math.round((this.#idleCancelMs / 3_600_000) * 10) / 10;
    let count = 0;
    for (const entry of store.idleEntries(this.#now() - this.#idleCancelMs)) {
      const sender = store.getSender(entry.senderId);
      this.#cancel(entry, sender, `Cancelled by AI: no reply for ${hours} hours and the master details were not complete.${entry.question ? ` Asked: ${entry.question.split('\n')[0]}` : ''}`, {
        text: `❌ ${entry.code} cancelled by AI: no reply for ${hours} hours and the master details were not complete. Nothing was created in Tally.\nSend the full details again to make a new master.`,
      });
      count += 1;
    }
    return count;
  }

  #publish() {
    this.#version += 1;
    try {
      appState.update('masterAi', { version: this.#version });
    } catch {
      // before start-up / in tests
    }
  }

  // ---------------------------------------------------------------- incoming

  async #match(msg) {
    if (!msg.companyId || !msg.accountId) return null;
    if (!store.getSettings(msg.companyId).enabled) return null;
    let sender = msg.isGroup
      ? store.findSender(msg.companyId, 'group', msg.chatId)
      : msg.senderNumber
        ? store.findSender(msg.companyId, 'number', normalizePhone(msg.senderNumber))
        : await this.#senderByLid(msg);
    if (sender && sender.enabled && accountOf(sender) !== msg.accountId) sender = null;
    if (!sender || !sender.enabled) return null;
    return sender;
  }

  // A private chat that shows only WhatsApp's privacy ID (…@lid): compare with the session.
  async #senderByLid(msg) {
    if (msg.isGroup || !String(msg.chatId ?? '').endsWith('@lid')) return null;
    const lidUser = (jid) => (typeof jid === 'string' ? jid.split('@')[0].split(':')[0] : null);
    const want = lidUser(msg.chatId);
    let socket = null;
    try {
      socket = this.#whatsapp?.getSocket?.(msg.accountId) ?? null;
    } catch {
      socket = null;
    }
    const mapping = socket?.signalRepository?.lidMapping;
    if (!mapping?.getLIDForPN) return null;
    for (const s of store.listSenders(msg.companyId)) {
      if (s.kind !== 'number' || !s.enabled || accountOf(s) !== msg.accountId) continue;
      try {
        if (lidUser(await mapping.getLIDForPN(`${s.target}@s.whatsapp.net`)) === want) {
          msg.senderNumber = s.target;
          return s;
        }
      } catch {
        // not known to this session
      }
    }
    return null;
  }

  async #accept(msg) {
    const text = String(msg.text ?? '').trim();
    const photo = Boolean(msg.image);
    if (!text && !photo) return false;
    const sender = await this.#match(msg);
    if (!sender) {
      this.#noteIgnored(msg);
      return false;
    }
    // Voucher Approval replies stay with Voucher Approval.
    if (msg.quotedId && approvalForMessage(msg.quotedId)) return false;
    if (/\bAPR[\s-]?\d/i.test(text)) return false;
    const member = memberOf(msg);
    if (text && parseReply(text)?.decision && !store.openEntry(sender.id, msg.chatId, member)) return false;
    const { reply, quoted, image, downloadImage, ...fields } = msg;
    this.#queue
      .submit({
        kind: 'mai.incoming',
        companyId: msg.companyId,
        feature: FEATURE,
        title: `Master with AI: message from ${sender.name || (msg.senderNumber ? `+${msg.senderNumber}` : msg.chatId)}${msg.offline ? ' (received while offline)' : ''}: ${photo && !text ? '(photo)' : text.slice(0, 60)}`,
        payload: { ...fields, text, member, senderId: sender.id, ...(photo && !text ? { photoOnly: true } : {}) },
        dedupeKey: msg.messageId ? `mai.in:${msg.accountId}:${msg.messageId}` : null,
      })
      .catch((error) => console.error('[master-ai] could not queue a message:', error?.message ?? error));
    maiActivity.add({
      companyId: msg.companyId,
      source: 'whatsapp',
      title: 'Message received',
      detail: `From ${sender.name || chatLabel(msg)}${msg.senderName && sender.kind === 'group' ? ` (${msg.senderName})` : ''}: ${photo && !text ? '(photo)' : text.slice(0, 160)}`,
      status: 'ok',
    });
    return true;
  }

  // A message that was not taken: logged when it looks like it was meant for Master with AI
  // (from a sender of this company that is off / set to another number, or a private chat
  // whose number WhatsApp hides). Ordinary chats are not logged.
  #noteIgnored(msg) {
    try {
      if (!msg.companyId || !msg.accountId) return;
      const on = store.getSettings(msg.companyId).enabled;
      const found = msg.isGroup
        ? store.findSender(msg.companyId, 'group', msg.chatId)
        : msg.senderNumber
          ? store.findSender(msg.companyId, 'number', normalizePhone(msg.senderNumber))
          : null;
      let reason = null;
      if (found) {
        if (!on) reason = 'Master with AI is OFF for this company.';
        else if (!found.enabled) reason = `The sender "${found.name || found.target}" is OFF.`;
        else if (accountOf(found) !== msg.accountId) {
          const phone = getAccount(accountOf(found))?.phoneNumber;
          reason = `It came to another WhatsApp number of the company; this sender is set to "Received on" ${phone ? `+${phone}` : 'another number'}.`;
        }
      } else if (on && !msg.isGroup && !msg.senderNumber) {
        const numberSenders = store.listSenders(msg.companyId).some((s) => s.kind === 'number' && s.enabled && accountOf(s) === msg.accountId);
        if (numberSenders) reason = `WhatsApp shows only a privacy ID (${msg.chatId}) for this chat, not the phone number, so it could not be matched to a sender.`;
      }
      if (!reason) return;
      maiActivity.add(
        { companyId: msg.companyId, source: 'whatsapp', title: 'Message not read', detail: `From ${found?.name || chatLabel(msg)}: ${reason}`, status: 'idle' },
        { dedupeKey: `ignored:${msg.companyId}:${msg.chatId}:${reason}`, dedupeMs: 5 * 60_000 },
      );
    } catch {
      // the log never stops a message
    }
  }

  #queueProcess(senderId, chatId, member = '', { runBy = null } = {}) {
    const sender = store.getSender(senderId);
    const who = member ? ` (${store.memberName(senderId, chatId, member) || member})` : '';
    return this.#queue.submit({
      kind: 'mai.process',
      companyId: sender?.companyId ?? null,
      feature: FEATURE,
      title: `Master with AI: read the chat of ${sender?.name || chatId}${who}`,
      payload: { senderId, chatId, ...(member ? { member } : {}) },
      dedupeKey: `mai.process:${senderId}:${chatId}${member ? `:${member}` : ''}`,
      ...(runBy !== null ? { runBy } : {}),
    });
  }

  #queuePost(entry) {
    return this.#queue.submit({
      kind: 'mai.post',
      companyId: entry.companyId,
      feature: FEATURE,
      title: `Master with AI: create ${entry.code} (${label(entry.masterType)} ${entry.name ?? ''}) in Tally`,
      payload: { entryId: entry.id },
      dedupeKey: `mai.post:${entry.id}`,
    });
  }

  #reply(sender, chatId, text, entryId = null, member = null) {
    const who = member ?? (entryId ? store.getEntry(entryId)?.member : '') ?? '';
    store.addMessage({ companyId: sender.companyId, senderId: sender.id, accountId: accountOf(sender), chatId, member: who, direction: 'out', text, entryId, createdAt: this.#now() });
    if (who && sender.kind === 'group') {
      const name = store.memberName(sender.id, chatId, who) || (/^\d+$/.test(who) ? `+${who}` : 'Member');
      text = `👤 ${name}\n${text}`;
    }
    return this.#queue.submit({
      kind: 'mai.reply',
      companyId: sender.companyId,
      feature: FEATURE,
      title: `Master with AI: answer ${sender.name || chatId}: ${text.split('\n')[0].slice(0, 60)}`,
      payload: { accountId: accountOf(sender), chatId, text, companyId: sender.companyId },
    });
  }

  #cancel(entry, sender, why, { notify = true, text = null } = {}) {
    store.updateEntry(entry.id, { status: 'cancelled', error: null, question: null }, this.#now());
    store.addLog(entry.id, 'CANCELLED', why, this.#now());
    if (notify && sender) this.#reply(sender, entry.chatId, text ?? `❌ ${entry.code} cancelled. Nothing was created in Tally.`, entry.id);
    this.#publish();
  }

  // ---------------------------------------------------------------- queue jobs

  #registerJobs(queue) {
    queue.register('mai.incoming', { lane: 'incoming', run: (fields) => this.#incoming(fields) });
    queue.register('mai.process', {
      lane: 'incoming',
      timeoutMs: 5 * 60_000,
      resources: ({ senderId }) => ({ tally: store.getSender(senderId)?.companyId ?? null }),
      run: (payload) => this.#process(payload),
    });
    queue.register('mai.recheck', {
      lane: 'incoming',
      timeoutMs: 3 * 60_000,
      resources: ({ entryId }) => ({ tally: store.getEntry(entryId)?.companyId ?? true }),
      run: (payload) => this.#recheck(payload),
    });
    queue.register('mai.post', {
      lane: 'tally',
      timeoutMs: 3 * 60_000,
      resources: ({ entryId }) => ({ tally: store.getEntry(entryId)?.companyId ?? true }),
      run: (payload, job) => this.#post(payload, job),
    });
    queue.register('mai.reply', {
      priority: 1, // instant: the sender waits for the answer
      lane: 'whatsapp',
      resources: ({ accountId }) => ({ whatsapp: accountId }),
      run: async ({ accountId, chatId, text, companyId = null }) => {
        const first = String(text ?? '').split('\n').find((l) => l.trim() && !l.startsWith('👤')) ?? '';
        const note = (status, title, why = '') =>
          maiActivity.add(
            { companyId, source: 'whatsapp', title, detail: `To ${chatId}: ${first.slice(0, 140)}${why ? ` - ${why}` : ''}`, status, response: text },
            status === 'wait' ? { dedupeKey: `reply-wait:${accountId}:${chatId}`, dedupeMs: 5 * 60_000 } : {},
          );
        try {
          if (!accountId) throw new PermanentError('No WhatsApp number to send from.');
          if (!getAccount(accountId)) throw new PermanentError('The WhatsApp number no longer exists in the app.');
          let socket = null;
          try {
            socket = this.#whatsapp.getSocket(accountId);
          } catch {
            socket = null;
          }
          if (!socket) throw new WaitError('Waiting for WhatsApp: the number is not connected.');
          await socket.sendMessage(chatId, { text });
        } catch (error) {
          const waiting = error instanceof WaitError || isConnectionProblem(error);
          note(waiting ? 'wait' : 'error', waiting ? 'Answer waiting for WhatsApp' : 'Answer not sent', error?.message ?? String(error));
          throw error;
        }
        note('ok', 'Answer sent');
        return 'Sent.';
      },
    });
  }

  async #incoming(fields) {
    const sender = store.getSender(fields.senderId);
    if (!sender) return 'Skipped: the sender was removed from Master with AI.';
    const member = fields.member ?? '';
    const saved = store.addMessage({
      companyId: sender.companyId,
      senderId: sender.id,
      accountId: fields.accountId,
      chatId: fields.chatId,
      member,
      waMessageId: fields.messageId ?? null,
      direction: 'in',
      senderNumber: fields.senderNumber ?? null,
      senderName: fields.senderName ?? null,
      // A reply to our message about a master: the AI is told which one.
      text: fields.photoOnly ? '[photo]' : `${quotePrefix(fields)}${fields.text}`,
      ...(fields.photoOnly ? { status: 'skipped' } : {}),
      createdAt: fields.sentAt ?? this.#now(),
    });
    if (!saved) return 'Already received.';
    this.#publish();
    if (fields.photoOnly) {
      await this.#reply(sender, fields.chatId, PHOTO_ANSWER, null, member);
      return 'Photo: the sender was asked to type the details.';
    }
    // Several masters may be open in one chat (member): "OK" / "NEW" / "CANCEL" alone is for
    // all of them in that state; with codes ("OK MAI-000003") only for those.
    // A reply (swipe -> reply) to one of our messages is about the master(s) named in it.
    const open = store.openEntries(sender.id, fields.chatId, member);
    const { codes, rest } = targetCodes(fields);
    const pick = (list) => (codes.length ? list.filter((e) => codes.includes(e.code)) : list);
    const by = fields.senderName || fields.senderNumber || 'the sender';
    const all = isAllWord(rest);
    if (open.length && (isConfirm(rest) || all)) {
      const confirming = pick(open.filter((e) => e.status === 'confirming'));
      const offers = confirming.length ? [] : pick(open.filter((e) => e.status === 'collecting' && isCancelOffer(e.question)));
      // Plain OK while several are waiting: asked which (ALL, or one by its code / a reply).
      const several = confirming.length > 1 ? confirming : offers.length > 1 ? offers : null;
      if (several && !codes.length && !all) {
        const what = confirming.length > 1 ? 'waiting for OK' : 'waiting for details (OK = cancel)';
        const lines = several.map((e) => `• ${e.code} – ${label(e.masterType)} ${e.name ?? ''}`.trim());
        const verb = confirming.length > 1 ? 'create' : 'cancel';
        const ask = `${several.length} masters are ${what}:\n${lines.join('\n')}\n\nReply ALL to ${verb} all of them, or OK ${several[0].code} (or reply to its message with OK) for only one.`;
        store.markMessages([saved.id], 'used', several[0].id);
        for (const entry of several) store.addLog(entry.id, 'ASKED WHICH', `OK without a code: ${fields.text}`, this.#now());
        await this.#reply(sender, fields.chatId, ask, null, member);
        this.#publish();
        return `OK for ${several.length} masters: asked which.`;
      }
      if (confirming.length || offers.length) {
        store.markMessages([saved.id], 'used', (confirming[0] ?? offers[0]).id);
        for (const entry of confirming) {
          const queued = store.updateEntry(entry.id, { status: 'queued', question: null }, this.#now());
          store.addLog(entry.id, 'CONFIRMED', `By ${by}: ${fields.text}`, this.#now());
          await this.#queuePost(queued);
        }
        for (const entry of offers) this.#cancel(entry, sender, `The sender agreed to cancel (details were not sent): ${fields.text}`);
        this.#publish();
        return confirming.length
          ? `${confirming.map((e) => e.code).join(', ')} confirmed: creating in Tally.`
          : `${offers.map((e) => e.code).join(', ')} cancelled by the sender.`;
      }
    }
    // "A similar name exists - reply NEW": a different master, create it.
    const similarAsked = pick(open.filter((e) => e.status === 'collecting' && isSimilarAsk(e.question)));
    if (similarAsked.length && isNewWord(rest)) {
      store.markMessages([saved.id], 'used', similarAsked[0].id);
      for (const entry of similarAsked) {
        store.updateEntry(entry.id, { data: { ...entry.data, similarOk: true }, question: null }, this.#now());
        store.addLog(entry.id, 'NEW', `The sender says it is a different master: ${fields.text}`, this.#now());
        await this.#queue.submit({
          kind: 'mai.recheck',
          companyId: entry.companyId,
          feature: FEATURE,
          title: `Master with AI: check ${entry.code} again`,
          payload: { entryId: entry.id },
          dedupeKey: `mai.recheck:${entry.id}`,
        });
      }
      return `${similarAsked.map((e) => e.code).join(', ')}: a different master - checked again.`;
    }
    // CANCEL: with codes, or when only one master is open (else the AI reads which one).
    const toCancel = codes.length ? pick(open) : open.length === 1 ? open : [];
    if (toCancel.length && isCancel(rest)) {
      store.markMessages([saved.id], 'used', toCancel[0].id);
      for (const entry of toCancel) this.#cancel(entry, sender, `By the sender: ${fields.text}`);
      return `${toCancel.map((e) => e.code).join(', ')} cancelled by the sender.`;
    }
    let runBy = null;
    if (this.#quietMs === null) {
      const fresh = store.newMessages(sender.id, fields.chatId, member);
      if (fresh.length) runBy = Math.max(...fresh.map((m) => m.createdAt)) + this.#quietOf(fresh, open);
    }
    await this.#queueProcess(sender.id, fields.chatId, member, { runBy });
    return 'Saved. The chat is read by the AI shortly.';
  }

  // The wait after the chat's last new message (see quietFor).
  #quietOf(fresh, open) {
    if (this.#quietMs !== null) return this.#quietMs;
    return quietFor(fresh.map((m) => m.text), { asked: open.some((e) => e.status === 'collecting' && e.question) });
  }

  // Tally's lists for this work, from memory where possible:
  //   - only the lists these master types need are read (a ledger: ledgers + groups);
  //   - every call reads the company once (features + ALTMSTID). ALTMSTID unchanged = nothing
  //     was created / altered / deleted in Tally, so the remembered lists are used as they are;
  //     changed = they are read again (only the needed ones);
  //   - ours: { type, altMstId } after this app created / edited ONE master of that type: when
  //     ALTMSTID moved by exactly one (only our change), only that type's own list is read again;
  //   - a Tally that does not report ALTMSTID: lists are kept MASTERS_TTL_MS, fresh = read again.
  // -> { at, altMstId, data: { ledgers, groups, ... (not needed: []), booksFrom, company, gstFormat } }
  async #mastersOf(company, { types = null, fresh = false, ours = null } = {}) {
    const config = this.#tally.getConfig();
    if (!config) throw new WaitError('Waiting for Tally: Tally is not configured.');
    const source = this.#tally.source;
    const state = await source.companyState(config, company.name);
    const now = this.#now();
    let memory = this.#masters.get(company.id);
    if (!memory) {
      memory = { lists: {}, at: {}, altMstId: null, gstFormat: 'dated' };
      this.#masters.set(company.id, memory);
    }
    const id = state.altMstId;
    if (id !== null && memory.altMstId !== id) {
      const onlyOurs = ours && OWN_LIST[ours.type] && ours.altMstId !== null && ours.altMstId === memory.altMstId && id === memory.altMstId + 1;
      if (onlyOurs) delete memory.lists[OWN_LIST[ours.type]];
      else memory.lists = {};
    }
    if (id === null && memory.altMstId !== null) memory.lists = {}; // Tally stopped reporting it
    memory.altMstId = id;
    for (const name of types ? listsFor(types) : ALL_LISTS) {
      const known = Object.hasOwn(memory.lists, name);
      const stale = id === null && (fresh || ours || now - (memory.at[name] ?? 0) >= MASTERS_TTL_MS);
      if (known && !stale) continue;
      const got = await source.list(config, company.name, name);
      memory.lists[name] = got.rows;
      memory.at[name] = now;
      if (got.gstFormat) memory.gstFormat = got.gstFormat;
    }
    const data = { booksFrom: state.booksFrom, company: state.company, gstFormat: memory.gstFormat };
    for (const name of ALL_LISTS) data[name] = memory.lists[name] ?? [];
    return { at: now, altMstId: id, data };
  }

  async #process({ senderId, chatId, member = '' }) {
    const sender = store.getSender(senderId);
    if (!sender) return 'Skipped: the sender was removed from Master with AI.';
    const company = getCompany(sender.companyId);
    const fresh = store.newMessages(sender.id, chatId, member);
    if (!fresh.length) return 'Nothing new to read.';
    const who = sender.name || chatId;
    if (!company || !store.getSettings(sender.companyId).enabled || !sender.enabled) {
      store.markMessages(fresh.map((m) => m.id), 'skipped');
      maiActivity.add({ companyId: sender.companyId, source: 'master', title: 'Not read', detail: `${fresh.length} message(s) from ${who}: Master with AI or this sender is OFF.`, status: 'idle' });
      return 'Skipped: Master with AI is off for this company or sender.';
    }
    const last = Math.max(...fresh.map((m) => m.createdAt));
    const quiet = this.#quietOf(fresh, store.openEntries(sender.id, chatId, member));
    if (this.#now() - last < quiet) {
      maiActivity.add(
        { companyId: sender.companyId, source: 'master', title: 'Waiting for more messages', detail: `${who}: the AI reads the chat ${Math.round(quiet / 1000)} s after the last message (details often come in parts).`, status: 'wait' },
        { dedupeKey: `quiet:${sender.id}:${chatId}:${member}:${last}` },
      );
      throw new WaitError('Waiting for more messages from this chat (details often come in parts).', { retryAt: last + quiet });
    }
    const keyInfo = await this.#ai.get(sender.companyId);
    if (!keyInfo?.apiKey?.saved) {
      maiActivity.add(
        { companyId: sender.companyId, source: 'ai', title: 'No OpenAI API key', detail: `Add the API key for ${company.name} in Settings. The messages wait until then.`, status: 'error' },
        { dedupeKey: `nokey:${sender.companyId}` },
      );
      throw new WaitError(`Waiting for an OpenAI API key: add it for ${company.name} in Settings.`);
    }

    // "typing…" in the sender's WhatsApp while the AI reads and the master is checked, so the
    // sender sees that the message is being worked on. Stopped when this step ends.
    const stopTyping = this.#typing(accountOf(sender), chatId);
    try {
      return await this.#read({ sender, company, chatId, member, fresh, who, keyInfo });
    } finally {
      stopTyping();
    }
  }

  // "typing…" in a WhatsApp chat -> a function that stops it. Never fails the master: no
  // WhatsApp, or a socket without presence updates, simply shows nothing.
  #typing(accountId, chatId) {
    let socket = null;
    try {
      socket = accountId ? this.#whatsapp?.getSocket?.(accountId) : null;
    } catch {
      socket = null;
    }
    if (!socket?.sendPresenceUpdate || !chatId) return () => {};
    const show = (state) => Promise.resolve().then(() => socket.sendPresenceUpdate(state, chatId)).catch(() => {});
    show('composing');
    // WhatsApp hides "typing…" after a few seconds: renewed while the AI is still working.
    const timer = setInterval(() => show('composing'), TYPING_RENEW_MS);
    timer.unref?.();
    return () => {
      clearInterval(timer);
      show('paused');
    };
  }

  // The chat's new messages read by the AI -> master drafts, questions or summaries.
  async #read({ sender, company, chatId, member, fresh, who, keyInfo }) {
    // Only the lists of the master types this sender may make / edit.
    const masters = await this.#mastersOf(company, { types: sender.types });
    const open = store.openEntries(sender.id, chatId, member);
    const history = store.historyBefore(sender.id, chatId, fresh[0].id, sender.history, member);
    const d = new Date(this.#now());
    const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const messages = buildMessages({
      types: sender.types,
      prompt: sender.prompt || DEFAULT_PROMPT,
      canEdit: sender.canEdit,
      masters: masters.data,
      open: open.map((e) => ({ code: e.code, status: e.status, question: e.question, draft: this.#draftForAi(e.data) })),
      history,
      newMessages: fresh,
      today,
    });
    let answers;
    const aiEvent = maiActivity.add({
      companyId: sender.companyId,
      source: 'ai',
      title: 'AI request',
      detail: `${fresh.length} new message(s) from ${who}${keyInfo?.model?.name ? ` · model ${keyInfo.model.name}` : ''}`,
      status: 'running',
      request: JSON.stringify(messages, null, 2),
    });
    const aiStarted = Date.now();
    let aiText = '';
    try {
      aiText = (await this.#ai.chatJson(sender.companyId, messages)).text;
      answers = parseAnswers(aiText);
      const said = answers.map((a) => [a.action, a.type ? label(a.type) : '', a.name || a.target || ''].filter(Boolean).join(' ')).join('; ');
      maiActivity.finish(aiEvent, {
        status: 'ok',
        ms: Date.now() - aiStarted,
        title: 'AI answer',
        detail: `${fresh.length} message(s) from ${who} → ${said || 'nothing to do'}`,
        response: aiText,
      });
    } catch (error) {
      const offline = /cannot reach openai/i.test(error?.message ?? '');
      maiActivity.finish(aiEvent, {
        status: offline ? 'wait' : 'error',
        ms: Date.now() - aiStarted,
        title: offline ? 'AI not reachable' : 'AI request failed',
        detail: `${who}: ${error?.message ?? error}`,
        response: aiText,
      });
      if (offline) throw new WaitError(`Waiting for OpenAI: ${error.message}`);
      throw error;
    }
    const ids = fresh.map((m) => m.id);
    // An edit is done only for a sender with "May edit"; for the others it is ignored.
    const isEditOf = (a, e) => a.action === 'alter' || e?.data?.op === 'alter' || (a.action === 'ask' && Boolean(a.target) && !e);
    const work = answers.filter((a) => a.action !== 'ignore' && (sender.canEdit || !(a.action === 'alter' || (a.action === 'ask' && a.target))));
    if (!work.length) {
      if (open.length) store.markMessages(ids, 'used', open.at(-1).id);
      else store.markMessages(ids, 'skipped');
      this.#publish();
      return open.length ? 'Nothing new for the open masters.' : `Not about a master: ${answers[0]?.summary || 'nothing to do'}.`;
    }

    // Which master each answer is about: its code; else an open master with the same name;
    // else the only open master while it has no name yet (or it is the only answer and the
    // name did not change); else a new master.
    const used = new Set();
    const free = (e) => e && !used.has(e.id);
    const results = [];
    let firstId = null;
    for (const answer of work) {
      let entry = open.find((e) => e.code === answer.ref && free(e)) ?? null;
      const editing = isEditOf(answer, entry);
      const sameOp = (e) => (e.data?.op === 'alter') === editing;
      if (entry && !sameOp(entry)) entry = null; // an edit never turns a new master into an edit (or back)
      if (editing) entry ??= answer.target ? open.find((e) => free(e) && sameOp(e) && nameKey(e.data?.target) === nameKey(answer.target)) ?? null : null;
      else entry ??= answer.name ? open.find((e) => free(e) && sameOp(e) && e.name && nameKey(e.name) === nameKey(answer.name)) ?? null : null;
      if (!entry && !answer.ref && open.length === 1 && free(open[0]) && sameOp(open[0]) && (!open[0].name || (work.length === 1 && !answer.name && !answer.target))) entry = open[0];
      if (answer.action === 'cancel') {
        if (!entry) continue;
        used.add(entry.id);
        firstId ??= entry.id;
        this.#cancel(entry, sender, `The AI read a cancel: ${answer.summary || '-'}`);
        results.push(`${entry.code} cancelled`);
        continue;
      }
      if (!entry) {
        entry = store.addEntry({ companyId: sender.companyId, senderId: sender.id, accountId: accountOf(sender), chatId, member }, this.#now());
        const by = member ? ` - ${store.memberName(sender.id, chatId, member) || member}` : '';
        store.addLog(entry.id, 'STARTED', `From ${sender.name || chatId}${by}`, this.#now());
      }
      used.add(entry.id);
      firstId ??= entry.id;
      store.addLog(entry.id, 'AI', `${answer.action}: ${answer.summary || '-'}`, this.#now());
      if (editing) {
        await this.#advanceEdit(entry, sender, answer, masters.data, answer.action === 'ask' ? answer.question : null);
      } else {
        // A new name / type is a new master: "similar name is fine" no longer counts.
        const before = entry.data ?? {};
        const similarOk = before.similarOk && nameKey(before.name) === nameKey(answer.name) && before.type === answer.type;
        await this.#advance(entry, sender, { ...answer, similarOk: Boolean(similarOk) }, masters.data, answer.action === 'ask' ? answer.question : null);
      }
      const now = store.getEntry(entry.id);
      results.push(`${entry.code}: ${now.status}${now.question ? ` - asked: ${now.question.split('\n')[0]}` : ''}`);
    }
    if (firstId) store.markMessages(ids, 'used', firstId);
    else store.markMessages(ids, 'skipped');
    this.#publish();
    // Messages that arrived while the AI was reading: read again (with the new drafts).
    if (store.newMessages(sender.id, chatId, member).length) throw new WaitError('More messages arrived while reading: reading the chat again.');
    return `${results.join('; ') || 'Nothing to do'}.`;
  }

  // After NEW: the checks again on the saved draft.
  async #recheck({ entryId }) {
    const entry = store.getEntry(entryId);
    if (!entry || entry.status !== 'collecting') return `Skipped: ${entry?.code ?? 'the entry'} is ${entry?.status ?? 'gone'}.`;
    const sender = store.getSender(entry.senderId);
    if (!sender) return 'Skipped: the sender was removed.';
    const company = getCompany(entry.companyId);
    if (!company) throw new PermanentError('The company was removed from the app.');
    const masters = await this.#mastersOf(company, { types: [...sender.types, entry.data?.type].filter(Boolean), fresh: true });
    await this.#advance(entry, sender, entry.data ?? {}, masters.data, null);
    const now = store.getEntry(entry.id);
    return `${entry.code}: ${now.status}.`;
  }

  // ---------------------------------------------------------------- edit (alter)

  // An edit of an existing master: checked against Tally -> ask, or the change + "Reply OK"
  // (always asked, also for senders that create directly).
  async #advanceEdit(entry, sender, input, masters, aiQuestion) {
    const company = getCompany(entry.companyId);
    const { draft, problems } = await this.#checkEdit(entry, sender, input, masters, company);
    store.updateEntry(entry.id, { masterType: draft.type || null, name: draft.target || input.target || null }, this.#now());
    const question = problems.length ? problems.join('\n') : null;
    if (question || (aiQuestion && !Object.keys(draft.changes).length)) {
      const q = question ?? aiQuestion;
      const current = store.getEntry(entry.id);
      const repeated = current.status === 'collecting' && current.question && (current.question === q || current.question === cancelOffer(q));
      const ask = repeated ? cancelOffer(q) : q;
      store.updateEntry(entry.id, { status: 'collecting', data: draft, question: ask, error: null }, this.#now());
      store.addLog(entry.id, repeated ? 'ASKED TO CANCEL' : 'ASKED', ask, this.#now());
      await this.#reply(sender, entry.chatId, `${ask}\n\n(${entry.code})`, entry.id);
    } else {
      store.updateEntry(entry.id, { status: 'confirming', data: draft, question: null, error: null }, this.#now());
      store.addLog(entry.id, 'CONFIRM ASKED', `Edit ${label(draft.type)} ${draft.target}: ${Object.keys(draft.changes).join(', ')}`, this.#now());
      const others = store.openEntries(sender.id, entry.chatId, entry.member ?? '').filter((e) => e.id !== entry.id && e.status === 'confirming').length;
      await this.#reply(sender, entry.chatId, this.#editSummary(entry, draft, others), entry.id);
    }
    this.#publish();
  }

  #findIn(list, text) {
    const find = (k) => (k ? (list ?? []).find((g) => nameKey(g.name) === k || (g.aliases ?? []).some((x) => nameKey(x) === k)) ?? null : null);
    return find(nameKey(text)) ?? find(nameKey(String(text ?? '').replace(/\s*[[(][^\])]*[\])]\s*$/, '')));
  }

  // Tally's rules for an edit. -> { draft: { op, type, target, aliases, changes, before }, problems[] }
  // Only the fields the sender gave change; the master keeps everything else.
  async #checkEdit(entry, sender, a, masters, company) {
    const prev = entry.data?.op === 'alter' ? entry.data : {};
    const problems = [];
    const given = new Set((a.given ?? []).filter((k) => !['ref', 'action', 'type', 'target', 'question', 'summary', 'given'].includes(k)));
    // Earlier changes of this edit stay; new ones are added.
    const changes = { ...(prev.changes ?? {}) };
    let type = a.type || prev.type || '';
    const targetText = a.target || prev.target || '';
    const draft = { op: 'alter', type, target: targetText, aliases: prev.aliases ?? [], changes, before: prev.before ?? {} };
    if (!targetText) {
      problems.push('Which master should be changed? Please send its name.');
      return { draft, problems };
    }
    if (!type) {
      problems.push(`What is "${targetText}": ${typeList(sender.types)}?`);
      return { draft, problems };
    }
    // Ledgers: party or other by the group it is in.
    const found = findOwn(masters, type, targetText);
    if (found && (type === 'party' || type === 'ledger')) type = this.#findIn(masters.groups, found.group)?.party ? 'party' : 'ledger';
    draft.type = type;
    if (!sender.types.includes(type)) {
      problems.push(`This chat can edit only: ${typeList(sender.types)}.`);
      return { draft, problems };
    }
    if (!found) {
      const like = findOwnSimilar(masters, type, targetText);
      problems.push(`${TYPES[type].word} "${targetText}" was not found in Tally.${like.length ? ` Did you mean: ${like.join(', ')}?` : ''}`);
      return { draft, problems };
    }
    if (isPredefined(found.name)) {
      problems.push(`"${found.name}" is a predefined Tally master: it is not changed from WhatsApp.`);
      return { draft, problems };
    }
    draft.target = found.name;
    draft.aliases = found.aliases ?? [];
    draft.before = { ...draft.before, group: found.group ?? found.parent ?? '', unit: found.unit ?? '' };

    // Name (Tally: unique among the masters that share names).
    if (given.has('name') && a.name) {
      const name = tidyName(a.name);
      // The same name written in another way (case, "M/s", spaces) is not a rename.
      if (nameKey(name) !== nameKey(found.name) && nameKey(name) !== nameKey(targetText)) {
        const clash = findExisting(masters, type, name);
        if (/"/.test(name)) problems.push('The name cannot contain double quotes (").');
        else if (name.length > LIMITS.masterNameMax) problems.push(`The name is too long (at most ${LIMITS.masterNameMax} characters).`);
        else if (clash && nameKey(clash.name) !== nameKey(found.name)) problems.push(`${clash.kind} "${clash.name}" already exists in Tally: choose another name.`);
        else changes.name = name;
      }
    }
    // Group / parent.
    if (given.has('group') && a.group) this.#editParent(type, a.group, found, masters, changes, problems);

    if (type === 'party' && [...given].some((k) => ['gstin', 'registrationType', 'state', 'address', 'pincode', 'mobile', 'email', 'pan', 'creditDays'].includes(k))) {
      const detail = (await this.#ledgerDetail(company, found.name)) ?? {};
      draft.before = { ...draft.before, ...detail };
      this.#editParty(a, given, detail, masters, found, changes, problems);
    }
    if (type === 'item') this.#editItem(a, given, masters, changes, problems);

    // Another change of this master waiting / running: one at a time.
    const other = store.pendingEntries(entry.companyId, entry.id).find((e) => e.data?.op === 'alter' && nameKey(e.data?.target) === nameKey(found.name));
    if (other) problems.push(`${other.code} is already changing "${found.name}". Wait for it.`);
    if (!Object.keys(changes).length && !problems.length) problems.push(`What should be changed in ${found.name}?`);
    return { draft, problems };
  }

  async #ledgerDetail(company, name) {
    const config = this.#tally.getConfig();
    if (!config || !company) throw new WaitError('Waiting for Tally: Tally is not configured.');
    return this.#tally.source.ledgerDetail(config, company.name, name);
  }

  #editParent(type, text, found, masters, changes, problems) {
    const current = found.group ?? found.parent ?? '';
    if (type === 'unit' || type === 'costCategory') return;
    if (/^primary$/i.test(text) && !['party', 'ledger', 'group'].includes(type)) {
      if (current) changes.group = '';
      return;
    }
    const lists = { party: masters.groups, ledger: masters.groups, group: masters.groups, item: masters.stockGroups, stockGroup: masters.stockGroups, stockCategory: masters.stockCategories, godown: masters.godowns, costCentre: masters.costCentres };
    const g = this.#findIn(lists[type], text);
    if (!g) {
      problems.push(`Group "${text}" was not found in Tally.`);
      return;
    }
    if (nameKey(g.name) === nameKey(current)) return;
    if (type === 'party' && !g.party) return problems.push(`"${g.name}" is not a customer / supplier group. Use Sundry Debtors or Sundry Creditors (or their sub-groups).`);
    if (type === 'ledger' && g.party) return problems.push(`"${g.name}" is a customer / supplier group: an other ledger is not moved there from WhatsApp.`);
    // Tally: a master cannot be under itself or under one of its own sub-masters.
    let p = g;
    for (let i = 0; p && i < 30; i += 1) {
      if (nameKey(p.name) === nameKey(found.name)) return problems.push(`"${found.name}" cannot be under "${g.name}" (it is the same or its own sub-group).`);
      const parent = p.parent;
      p = parent ? (lists[type] ?? []).find((x) => nameKey(x.name) === nameKey(parent)) : null;
    }
    changes.group = g.name;
  }

  #editParty(a, given, detail, masters, found, changes, problems) {
    const company = masters.company ?? {};
    if (given.has('gstin') && a.gstin && company.gst !== false) {
      const gstin = a.gstin.toUpperCase();
      if (!isValidGstin(gstin)) problems.push(`GSTIN "${a.gstin}" is not valid. Please check it.`);
      else {
        const owner = findGstin(masters, gstin);
        if (owner && nameKey(owner.name) !== nameKey(found.name)) problems.push(`GSTIN ${gstin} is already in ledger "${owner.name}".`);
        else {
          changes.gstin = gstin;
          changes.state = gstinState(gstin);
          changes.pan = gstinPan(gstin);
          changes.registrationType = /composition/i.test(a.registrationType) ? 'Composition' : 'Regular';
        }
      }
    } else if (given.has('registrationType') && /unregistered|consumer/i.test(a.registrationType) && company.gst !== false) {
      changes.registrationType = 'Unregistered/Consumer';
      changes.gstin = '';
    } else if (given.has('registrationType') && /composition/i.test(a.registrationType) && (detail.gstin || changes.gstin)) {
      changes.registrationType = 'Composition';
    }
    if (given.has('state') && a.state) {
      const state = stateName(a.state);
      const gstin = changes.gstin ?? detail.gstin;
      if (!state) problems.push(`State "${a.state}" was not recognised. Please send the full state name.`);
      else if (gstin && gstinState(gstin) !== state) problems.push(`The GSTIN ${gstin} is from ${gstinState(gstin)}: the state cannot be ${state}.`);
      else if (!changes.state) changes.state = state;
    }
    if (given.has('address') && a.address?.length) changes.address = a.address.slice(0, 4);
    if (given.has('pincode') && a.pincode) {
      if (/^[1-9]\d{5}$/.test(a.pincode)) changes.pincode = a.pincode;
      else problems.push(`PIN code "${a.pincode}" is not valid (6 digits).`);
    }
    if (given.has('mobile') && a.mobile) {
      const mobile = mobileOf(a.mobile);
      if (mobile) changes.mobile = mobile;
      else problems.push(`Mobile "${a.mobile}" is not a valid 10-digit number.`);
    }
    if (given.has('email') && a.email) {
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a.email)) changes.email = a.email;
      else problems.push(`Email "${a.email}" is not valid.`);
    }
    if (given.has('pan') && a.pan && !changes.pan) {
      const gstin = changes.gstin ?? detail.gstin;
      if (!isValidPan(a.pan)) problems.push(`PAN "${a.pan}" is not valid.`);
      else if (gstin && gstinPan(gstin) !== a.pan) problems.push(`The PAN ${a.pan} does not match the GSTIN (PAN ${gstinPan(gstin)}).`);
      else changes.pan = a.pan;
    }
    if (given.has('creditDays') && a.creditDays !== null && a.creditDays !== undefined) {
      if (company.billWise === false) problems.push('Bill-wise is off in this company: no credit period.');
      else if (Number.isInteger(a.creditDays) && a.creditDays >= 0 && a.creditDays <= 365) changes.creditDays = a.creditDays;
      else problems.push('Credit period must be whole days (0 to 365).');
    }
  }

  #editItem(a, given, masters, changes, problems) {
    if (given.has('rate') && a.rate !== null) {
      if (a.rate > 0) changes.rate = a.rate;
      else problems.push('The selling rate must be more than 0.');
    }
    if (masters.company?.gst === false) {
      if (given.has('hsn') || given.has('gstRate')) problems.push('GST is off in this company: no HSN / GST rate.');
      return;
    }
    if (given.has('hsn') && a.hsn) {
      if (/^\d{4,8}$/.test(a.hsn)) changes.hsn = a.hsn;
      else problems.push(`HSN code "${a.hsn}" is not valid (4 to 8 digits).`);
    }
    if (given.has('gstRate') && a.gstRate !== null) {
      if (GST_RATES.includes(a.gstRate)) changes.gstRate = a.gstRate;
      else problems.push(`GST rate ${a.gstRate}% is not a GST rate (${GST_RATES.join(', ')}).`);
    }
  }

  #editSummary(entry, d, others = 0) {
    const b = d.before ?? {};
    const c = d.changes;
    const was = (v) => (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length) ? '' : ` (now: ${Array.isArray(v) ? v.join(', ') : v})`);
    const rows = [
      ['name', 'Name', d.target],
      ['group', d.type === 'item' ? 'Stock group' : ['party', 'ledger', 'group'].includes(d.type) ? 'Group' : 'Under', b.group],
      ['gstin', 'GSTIN', b.gstin],
      ['registrationType', 'GST registration', b.registrationType],
      ['state', 'State', b.state],
      ['address', 'Address', b.address],
      ['pincode', 'PIN code', b.pincode],
      ['mobile', 'Mobile', b.mobile],
      ['email', 'Email', b.email],
      ['pan', 'PAN', b.pan],
      ['creditDays', 'Credit period (days)', b.creditDays],
      ['rate', 'Selling rate', null],
      ['hsn', 'HSN', null],
      ['gstRate', 'GST %', null],
    ];
    const lines = [`Please check ${entry.code}:`, `EDIT ${label(d.type)} – ${d.target}`];
    for (const [key, title, before] of rows) {
      if (!(key in c)) continue;
      const value = Array.isArray(c[key]) ? c[key].join(', ') : c[key] === '' ? (key === 'group' ? 'Primary' : '(none)') : c[key];
      lines.push(`${title}: ${key === 'rate' ? `₹${value}` : value}${was(before)}`);
    }
    lines.push(
      '',
      others
        ? `${others + 1} masters are waiting. To save this change: reply to this message with OK (or send OK ${entry.code}); ALL saves all of them. Send other changes, or CANCEL ${entry.code}.`
        : 'Reply OK to save this change in Tally, send other changes, or CANCEL.',
    );
    return lines.join('\n');
  }

  // The draft checked against Tally -> already exists / ask / summary (OK) / create.
  async #advance(entry, sender, input, masters, aiQuestion) {
    const { draft, problems, exists, similar } = this.#check(entry, sender, input, masters);
    store.updateEntry(entry.id, { masterType: draft.type || null, name: draft.name || null }, this.#now());
    if (exists) {
      const text = `⚠️ ${entry.code}: ${exists.text} Nothing was created.`;
      store.updateEntry(entry.id, { status: 'exists', data: draft, question: null, error: exists.text }, this.#now());
      store.addLog(entry.id, 'ALREADY EXISTS', exists.text, this.#now());
      await this.#reply(sender, entry.chatId, text, entry.id);
      this.#publish();
      return;
    }
    // Type not known yet: the AI's own question is better than the general one.
    const question = !draft.type && aiQuestion ? aiQuestion : problems.length ? problems.join('\n') : aiQuestion || null;
    if (question) {
      const current = store.getEntry(entry.id);
      const repeated = current.status === 'collecting' && current.question && (current.question === question || current.question === cancelOffer(question));
      const ask = repeated ? cancelOffer(question) : question;
      store.updateEntry(entry.id, { status: 'collecting', data: draft, question: ask, error: null }, this.#now());
      store.addLog(entry.id, repeated ? 'ASKED TO CANCEL' : 'ASKED', ask, this.#now());
      await this.#reply(sender, entry.chatId, `${ask}\n\n(${entry.code})`, entry.id);
    } else if (similar.length) {
      const ask = `A similar ${TYPES[draft.type].word.toLowerCase()} is already in Tally: ${similar.join(', ')}.\n${SIMILAR_END}`;
      store.updateEntry(entry.id, { status: 'collecting', data: draft, question: ask, error: null }, this.#now());
      store.addLog(entry.id, 'SIMILAR', similar.join(', '), this.#now());
      await this.#reply(sender, entry.chatId, `${ask}\n\n(${entry.code})`, entry.id);
    } else if (sender.confirm) {
      store.updateEntry(entry.id, { status: 'confirming', data: draft, question: null, error: null }, this.#now());
      store.addLog(entry.id, 'CONFIRM ASKED', `${label(draft.type)}: ${draft.name}`, this.#now());
      const others = store.openEntries(sender.id, entry.chatId, entry.member ?? '').filter((e) => e.id !== entry.id && e.status === 'confirming').length;
      await this.#reply(sender, entry.chatId, this.#summary(entry, draft, others), entry.id);
    } else {
      const queued = store.updateEntry(entry.id, { status: 'queued', data: draft, question: null, error: null }, this.#now());
      store.addLog(entry.id, 'READY', `${label(draft.type)}: ${draft.name} - creating in Tally.`, this.#now());
      await this.#queuePost(queued);
    }
    this.#publish();
  }

  #draftForAi(d) {
    const out = {};
    for (const [k, v] of Object.entries(d ?? {})) {
      if (k === 'similarOk' || v === null || v === '' || (Array.isArray(v) && !v.length)) continue;
      out[k] = v;
    }
    return out;
  }

  // Standard Tally rules for the master. -> { draft, problems[], exists: { text } | null, similar[] }
  #check(entry, sender, a, masters) {
    const problems = [];
    let type = a.type || '';
    const name = tidyName(a.name);
    const company = masters.company ?? {};
    const find = (list, k) => (k ? (list ?? []).find((g) => nameKey(g.name) === k || (g.aliases ?? []).some((x) => nameKey(x) === k)) ?? null : null);
    // "Sundry Debtors [customers]" / "Sundry Debtors (customer)": a note after the name is ignored.
    const findIn = (list, text) => find(list, nameKey(text)) ?? find(list, nameKey(String(text ?? '').replace(/\s*[[(][^\])]*[\])]\s*$/, '')));
    // A ledger under a customer / supplier group is a party ledger.
    let group = null;
    if (type === 'ledger' && a.group) {
      group = findIn(masters.groups, a.group);
      if (group?.party && sender.types.includes('party')) type = 'party';
    }
    const draft = { type, name, similarOk: Boolean(a.similarOk) };
    if (!type) {
      problems.push(sender.types.length === 1 ? `Please send the details of the ${label(sender.types[0]).toLowerCase()}.` : `What should be created: ${typeList(sender.types)}?`);
      return { draft: { ...a, ...draft }, problems, exists: null, similar: [] };
    }
    if (!sender.types.includes(type)) {
      problems.push(`This chat can create only: ${typeList(sender.types)}.`);
      return { draft: { ...a, ...draft }, problems, exists: null, similar: [] };
    }
    // Tally's own switches (F11): no stock masters without inventory, no cost centres without them.
    if (['item', 'stockGroup', 'stockCategory', 'unit', 'godown'].includes(type) && company.inventory === false) {
      problems.push(`Inventory is off in this company (F11: Company Features), so a ${label(type).toLowerCase()} cannot be created.`);
      return { draft: { ...a, ...draft }, problems, exists: null, similar: [] };
    }
    if (['costCategory', 'costCentre'].includes(type) && company.costCentres === false) {
      problems.push('Cost centres are off in this company (F11: Company Features).');
      return { draft: { ...a, ...draft }, problems, exists: null, similar: [] };
    }
    if (!name) problems.push(`Please send the name of the ${label(type).toLowerCase()}.`);
    else if (/"/.test(name)) problems.push('The name cannot contain double quotes (").');
    else if (name.length > LIMITS.masterNameMax) problems.push(`The name is too long (at most ${LIMITS.masterNameMax} characters).`);

    // 1. Already in Tally (name or alias, in the masters that share names): never twice.
    const existing = name ? findExisting(masters, type, name) : null;
    if (existing) {
      const where = existing.group ? ` (${existing.group})` : '';
      const how = existing.by === 'alias' ? ` as an alias of "${existing.name}"` : existing.name !== name ? ` as "${existing.name}"` : '';
      return {
        draft: { ...a, ...draft },
        problems: [],
        exists: { text: `${existing.kind} "${name}" already exists in Tally${how}${where}.` },
        similar: [],
      };
    }

    if (type === 'party') this.#checkParty(a, draft, masters, problems, group ?? (a.group ? findIn(masters.groups, a.group) : null));
    else if (type === 'ledger') this.#checkLedger(a, draft, masters, problems, group ?? (a.group ? findIn(masters.groups, a.group) : null));
    else if (type === 'item') this.#checkItem(a, draft, masters, problems, findIn);
    else this.#checkOther(type, a, draft, masters, problems, findIn);

    // 2. The same GSTIN in another ledger: the same firm.
    if (type === 'party' && draft.gstin) {
      const owner = findGstin(masters, draft.gstin);
      if (owner) return { draft, problems: [], exists: { text: `GSTIN ${draft.gstin} is already in ledger "${owner.name}"${owner.group ? ` (${owner.group})` : ''}.` }, similar: [] };
    }
    // 3. Another master with this name about to be created (waiting for OK / being created).
    if (name) {
      const other = store.pendingEntries(entry.companyId, entry.id).find((e) => e.name && sameSpace(e.masterType, type) && nameKey(e.name) === nameKey(name));
      if (other) problems.push(`${other.code} is already creating "${other.name}". Wait for it, or send another name.`);
    }
    // 4. Almost the same name: asked (NEW = a different one). Not for short unit symbols.
    const similar = name && !problems.length && !draft.similarOk && type !== 'unit' ? findSimilar(masters, type, name) : [];
    return { draft, problems, exists: null, similar };
  }

  #checkParty(a, draft, masters, problems, group) {
    const company = masters.company ?? {};
    const partyGroups = (masters.groups ?? []).filter((g) => g.party);
    if (!a.group) problems.push(`Is ${draft.name || 'it'} a customer (Sundry Debtors) or a supplier (Sundry Creditors)?`);
    else if (!group) problems.push(`Group "${a.group}" was not found in Tally. Use: ${partyGroups.slice(0, 6).map((g) => g.name).join(', ') || 'Sundry Debtors, Sundry Creditors'}.`);
    else if (!group.party) problems.push(`"${group.name}" is not a customer / supplier group. Use Sundry Debtors or Sundry Creditors.`);
    draft.group = group?.name ?? a.group;

    let state = null;
    if (company.gst === false) {
      // GST is off in this company: no GST details; the state only for the address.
      draft.gstin = '';
      draft.registrationType = '';
      if (a.pan) {
        if (isValidPan(a.pan)) draft.pan = a.pan;
        else problems.push(`PAN "${a.pan}" is not valid.`);
      }
    } else if (a.gstin) {
      const gstin = a.gstin.toUpperCase();
      if (!isValidGstin(gstin)) problems.push(`GSTIN "${a.gstin}" is not valid. Please check it.`);
      else {
        draft.gstin = gstin;
        state = gstinState(gstin);
        const said = a.state ? stateName(a.state) : null;
        if (said && said !== state) problems.push(`The GSTIN is from ${state}, but the state sent is ${said}. Which is right?`);
        if (a.pan && a.pan !== gstinPan(gstin)) problems.push(`The PAN ${a.pan} does not match the GSTIN (PAN ${gstinPan(gstin)}).`);
        draft.pan = gstinPan(gstin);
        draft.registrationType = /composition/i.test(a.registrationType) ? 'Composition' : 'Regular';
      }
    } else {
      if (/regular|composition/i.test(a.registrationType)) problems.push(`Please send the GSTIN of ${draft.name || 'the party'} (or say it is unregistered).`);
      draft.gstin = '';
      draft.registrationType = 'Unregistered/Consumer';
      if (a.pan) {
        if (isValidPan(a.pan)) draft.pan = a.pan;
        else problems.push(`PAN "${a.pan}" is not valid.`);
      }
    }
    if (!state) {
      if (a.state) {
        state = stateName(a.state);
        if (!state) problems.push(`State "${a.state}" was not recognised. Please send the full state name.`);
      } else if (!a.gstin && company.gst !== false) problems.push(`Please send the state of ${draft.name || 'the party'} (or its GSTIN).`);
    }
    draft.state = state ?? '';
    draft.address = (a.address ?? []).slice(0, 4);
    if (a.pincode) {
      if (/^[1-9]\d{5}$/.test(a.pincode)) draft.pincode = a.pincode;
      else problems.push(`PIN code "${a.pincode}" is not valid (6 digits).`);
    }
    if (a.mobile) {
      const mobile = mobileOf(a.mobile);
      if (mobile) draft.mobile = mobile;
      else problems.push(`Mobile "${a.mobile}" is not a valid 10-digit number.`);
    }
    if (a.email) {
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a.email)) draft.email = a.email;
      else problems.push(`Email "${a.email}" is not valid.`);
    }
    draft.billWise = company.billWise !== false;
    if (a.creditDays !== null && a.creditDays !== undefined && draft.billWise) {
      if (Number.isInteger(a.creditDays) && a.creditDays >= 0 && a.creditDays <= 365) draft.creditDays = a.creditDays;
      else problems.push('Credit period must be whole days (0 to 365).');
    }
  }

  #checkLedger(a, draft, masters, problems, group) {
    if (!a.group) problems.push(`Under which group should "${draft.name || 'the ledger'}" be created (for example Indirect Expenses, Bank Accounts)?`);
    else if (!group) {
      const like = (masters.groups ?? []).filter((g) => nameKey(g.name).includes(nameKey(a.group).split(' ')[0] ?? '')).slice(0, 5);
      problems.push(`Group "${a.group}" was not found in Tally.${like.length ? ` Did you mean: ${like.map((g) => g.name).join(', ')}?` : ''}`);
    } else if (group.party) problems.push(`"${group.name}" is a customer / supplier group: this chat cannot create party ledgers.`);
    draft.group = group?.name ?? a.group;
    if (!group || masters.company?.gst === false) return;
    // GST tax ledger under Duties & Taxes: Type of duty GST + its duty head (Tally's rule).
    if (this.#under(masters.groups, group, 'Duties & Taxes')) {
      const head = DUTY_HEADS.find((h) => nameKey(h) === nameKey(a.dutyHead)) ?? dutyHeadOf(a.dutyHead) ?? dutyHeadOf(draft.name);
      if (head) {
        draft.dutyHead = head;
        if (a.gstRate !== null && a.gstRate !== undefined) {
          if (a.gstRate > 0 && a.gstRate <= 40) draft.taxRate = a.gstRate;
          else problems.push(`Tax rate ${a.gstRate}% is not valid.`);
        }
      }
    }
    if (a.supplyType && (this.#under(masters.groups, group, 'Sales Accounts') || this.#under(masters.groups, group, 'Purchase Accounts'))) draft.supplyType = a.supplyType;
  }

  // Is group (or one of its parents) the group named `top`?
  #under(groups, group, top) {
    let g = group;
    for (let i = 0; g && i < 20; i += 1) {
      if (nameKey(g.name) === nameKey(top)) return true;
      const parent = g.parent;
      g = parent ? (groups ?? []).find((x) => nameKey(x.name) === nameKey(parent)) : null;
    }
    return false;
  }

  #checkItem(a, draft, masters, problems, findIn) {
    const units = masters.units ?? [];
    // "1 unit" / "default unit": a quantity, not a unit name - the only unit in Tally, else asked.
    if (/^(units?|default|qty|quantity|\d+)$/i.test(String(a.unit ?? '').trim())) a = { ...a, unit: units.length === 1 ? units[0] : '' };
    if (!a.unit) problems.push(`Please send the unit of ${draft.name || 'the item'} (${units.slice(0, 8).join(', ') || 'e.g. Nos, Pcs, kg'}).`);
    else {
      const unit = units.find((u) => nameKey(u) === nameKey(a.unit));
      if (!unit) problems.push(`Unit "${a.unit}" is not in Tally. Units: ${units.slice(0, 10).join(', ') || '(none - create the unit first)'}.`);
      draft.unit = unit ?? a.unit;
    }
    draft.group = '';
    if (a.group && !/^primary$/i.test(a.group)) {
      const g = findIn(masters.stockGroups, a.group);
      if (!g) problems.push(`Stock group "${a.group}" was not found in Tally.`);
      draft.group = g?.name ?? a.group;
    }
    if (a.category && !/^primary$/i.test(a.category)) {
      const c = findIn(masters.stockCategories, a.category);
      if (!c) problems.push(`Stock category "${a.category}" was not found in Tally.`);
      draft.category = c?.name ?? a.category;
    }
    if (masters.company?.gst !== false) {
      if (a.hsn) {
        if (/^\d{4,8}$/.test(a.hsn)) draft.hsn = a.hsn;
        else problems.push(`HSN code "${a.hsn}" is not valid (4 to 8 digits).`);
      }
      if (a.gstRate !== null && a.gstRate !== undefined) {
        if (GST_RATES.includes(a.gstRate)) draft.gstRate = a.gstRate;
        else problems.push(`GST rate ${a.gstRate}% is not a GST rate (${GST_RATES.join(', ')}).`);
      }
    }
    if (a.rate > 0) draft.rate = a.rate;
  }

  // Group, stock group, stock category, unit, godown, cost category, cost centre.
  #checkOther(type, a, draft, masters, problems, findIn) {
    const parentIn = (list, what, { required = false } = {}) => {
      draft.group = '';
      if (!a.group || /^primary$/i.test(a.group)) {
        if (required) problems.push(`Under which ${what} should "${draft.name || 'it'}" be created?`);
        return;
      }
      const p = findIn(list, a.group);
      if (!p) problems.push(`${what[0].toUpperCase()}${what.slice(1)} "${a.group}" was not found in Tally.`);
      draft.group = p?.name ?? a.group;
    };
    if (type === 'group') parentIn(masters.groups, 'group', { required: true });
    else if (type === 'stockGroup') parentIn(masters.stockGroups, 'stock group');
    else if (type === 'stockCategory') parentIn(masters.stockCategories, 'stock category');
    else if (type === 'godown') parentIn(masters.godowns, 'godown');
    else if (type === 'costCentre') {
      parentIn(masters.costCentres, 'cost centre');
      const cats = masters.costCategories ?? [];
      if (a.category) {
        const c = findIn(cats, a.category);
        if (!c) problems.push(`Cost category "${a.category}" was not found in Tally.`);
        draft.category = c?.name ?? a.category;
      } else if (cats.length > 1) problems.push(`Which cost category should "${draft.name || 'it'}" be in (${cats.slice(0, 6).map((c) => c.name).join(', ')})?`);
      else draft.category = cats[0]?.name ?? '';
    } else if (type === 'unit') {
      if (draft.name && /\s/.test(draft.name)) problems.push(`A unit symbol has no spaces ("${draft.name}"). Send a short symbol like kg, Nos, Box.`);
      draft.formalName = a.formalName || '';
      const dec = a.decimals ?? 0;
      if (Number.isInteger(dec) && dec >= 0 && dec <= 4) draft.decimals = dec;
      else problems.push('Decimal places of a unit must be 0 to 4.');
    }
  }

  #summary(entry, d, others = 0) {
    const lines = [`Please check ${entry.code}:`, `${label(d.type)} – ${d.name}`];
    if (d.type === 'item') {
      lines.push(`Unit: ${d.unit}`, `Stock group: ${d.group || 'Primary'}`);
      if (d.category) lines.push(`Stock category: ${d.category}`);
      if (d.hsn) lines.push(`HSN: ${d.hsn}`);
      if (d.gstRate !== null && d.gstRate !== undefined) lines.push(`GST: ${d.gstRate}%`);
      if (d.rate) lines.push(`Selling rate: ₹${d.rate}`);
    } else if (d.type === 'party' || d.type === 'ledger') {
      lines.push(`Group: ${d.group}`);
      if (d.dutyHead) lines.push(`Type of duty: GST · ${d.dutyHead}${d.taxRate ? ` · ${d.taxRate}%` : ''}`);
      if (d.supplyType) lines.push(`Type of supply: ${d.supplyType}`);
      if (d.type === 'party') {
        if (d.registrationType) lines.push(d.gstin ? `GSTIN: ${d.gstin} (${d.registrationType})` : `GST: ${d.registrationType}`);
        if (d.state || d.pincode) lines.push(`State: ${d.state || '-'}${d.pincode ? ` · PIN ${d.pincode}` : ''}`);
        if (d.address?.length) lines.push(`Address: ${d.address.join(', ')}`);
        if (d.mobile) lines.push(`Mobile: ${d.mobile}`);
        if (d.email) lines.push(`Email: ${d.email}`);
        if (d.pan) lines.push(`PAN: ${d.pan}`);
        lines.push(`Bill-wise: ${d.billWise === false ? 'No' : 'Yes'}${d.creditDays ? ` · Credit period: ${d.creditDays} days` : ''}`);
      }
    } else if (d.type === 'unit') {
      lines.push(`Formal name: ${d.formalName || '-'} · Decimal places: ${d.decimals ?? 0}`);
    } else {
      if (d.type === 'costCentre') lines.push(`Category: ${d.category || 'Primary Cost Category'}`);
      if (d.type !== 'costCategory') lines.push(`Under: ${d.group || 'Primary'}`);
    }
    lines.push(
      '',
      others
        ? `${others + 1} masters are waiting. To create this one: reply to this message with OK (or send OK ${entry.code}); ALL creates all of them. Send the changes, or CANCEL ${entry.code}.`
        : 'Reply OK to create it, send the changes, or CANCEL.',
    );
    return lines.join('\n');
  }

  async #post({ entryId }, job) {
    const entry = store.getEntry(entryId);
    if (!entry) return 'Skipped: the entry no longer exists.';
    if (entry.status !== 'queued' && !(entry.status === 'failed' && (entry.data?.name || entry.data?.target))) return `Skipped: ${entry.code} is ${entry.status}.`;
    const company = getCompany(entry.companyId);
    if (!company) throw new PermanentError('The company was removed from the app.');
    const config = this.#tally.getConfig();
    if (!config) throw new WaitError('Waiting for Tally: Tally is not configured.');
    const sender = store.getSender(entry.senderId);
    const d = entry.data;
    if (d?.op === 'alter') return this.#postEdit(entry, sender, company, config, job);
    try {
      // Fresh lists from Tally: someone may have made it meanwhile (or an earlier try did).
      // Checked against Tally's lists as they are NOW (memory only when Tally has not changed).
      const read = await this.#mastersOf(company, { types: [d.type], fresh: true });
      const masters = read.data;
      const existing = findExisting(masters, d.type, d.name);
      if (existing && entry.postStartedAt && existing.by === 'name') {
        return this.#created(entry, sender, existing.name, 'Found in Tally (created by the earlier try).');
      }
      const owner = d.type === 'party' && d.gstin ? findGstin(masters, d.gstin) : null;
      if (existing || owner) {
        const text = existing
          ? `${existing.kind} "${d.name}" already exists in Tally${existing.by === 'alias' ? ` as an alias of "${existing.name}"` : ''}${existing.group ? ` (${existing.group})` : ''}.`
          : `GSTIN ${d.gstin} is already in ledger "${owner.name}".`;
        return this.#exists(entry, sender, text);
      }
      store.updateEntry(entry.id, { postStartedAt: this.#now() }, this.#now());
      // In the way this Tally keeps masters (its features and GST format).
      await this.#tally.source.create(config, company.name, d, {
        booksFrom: masters.booksFrom,
        gst: masters.company?.gst !== false,
        billWise: masters.company?.billWise !== false,
        format: masters.gstFormat ?? 'dated',
      });
      // Only this type's own list is read again (the rest stays in memory).
      const after = (await this.#mastersOf(company, { types: [d.type], ours: { type: d.type, altMstId: read.altMstId } })).data;
      const made = findExisting(after, d.type, d.name);
      return this.#created(entry, sender, made?.name ?? d.name, made ? null : 'Tally answered "created" (not seen in the list yet).');
    } catch (error) {
      if (error instanceof MasterExistsError) return this.#exists(entry, sender, `${TYPES[d.type].word} "${d.name}" already exists in Tally (${error.message}).`);
      if (isConnectionProblem(error)) throw error;
      const attempt = (job?.attempts ?? 0) + 1;
      const last = error instanceof PermanentError || job?.inline || attempt >= qstore.getSettings().maxAttempts;
      store.updateEntry(entry.id, { error: error.message, ...(last ? { status: 'failed' } : {}) }, this.#now());
      store.addLog(entry.id, last ? 'FAILED' : 'ERROR', error.message, this.#now());
      if (last && sender) await this.#reply(sender, entry.chatId, `Sorry, ${entry.code} could not be created in Tally. The office will check it.`, entry.id);
      this.#publish();
      throw error;
    }
  }

  // The edit: checked AGAIN on fresh lists from Tally, then ONE "Alter" of that master.
  async #postEdit(entry, sender, company, config, job) {
    const d = entry.data;
    const c = d.changes ?? {};
    try {
      const read = await this.#mastersOf(company, { types: [d.type], fresh: true });
      const masters = read.data;
      let found = findOwn(masters, d.type, d.target);
      // An earlier try already renamed it.
      if (!found && c.name && entry.postStartedAt && findOwn(masters, d.type, c.name)) return this.#edited(entry, sender, c.name, 'Found renamed in Tally (by the earlier try).');
      if (!found) throw new PermanentError(`${TYPES[d.type].word} "${d.target}" is no longer in Tally.`);
      if (c.name) {
        const clash = findExisting(masters, d.type, c.name);
        if (clash && nameKey(clash.name) !== nameKey(found.name)) return this.#exists(entry, sender, `${clash.kind} "${clash.name}" already exists in Tally: "${found.name}" was not renamed.`, 'Nothing was changed.');
      }
      if (c.gstin) {
        const owner = findGstin(masters, c.gstin);
        if (owner && nameKey(owner.name) !== nameKey(found.name)) return this.#exists(entry, sender, `GSTIN ${c.gstin} is already in ledger "${owner.name}".`, 'Nothing was changed.');
      }
      // A party's GST / address lists are sent whole: today's values + the change.
      const partyFields = ['gstin', 'registrationType', 'state', 'address', 'pincode', 'name'];
      const full = d.type === 'party' && partyFields.some((k) => k in c) ? { ...((await this.#ledgerDetail(company, found.name)) ?? {}), ...c } : null;
      store.updateEntry(entry.id, { postStartedAt: this.#now() }, this.#now());
      const day = new Date(this.#now());
      const today = `${day.getFullYear()}${String(day.getMonth() + 1).padStart(2, '0')}${String(day.getDate()).padStart(2, '0')}`;
      await this.#tally.source.alter(
        config,
        company.name,
        { type: d.type, target: found.name, aliases: found.aliases ?? [], changes: c, full, unit: found.unit ?? '' },
        { booksFrom: masters.booksFrom, gst: masters.company?.gst !== false, billWise: masters.company?.billWise !== false, format: masters.gstFormat ?? 'dated', today },
      );
      const after = (await this.#mastersOf(company, { types: [d.type], ours: { type: d.type, altMstId: read.altMstId } })).data;
      const now = findOwn(after, d.type, c.name ?? found.name);
      return this.#edited(entry, sender, now?.name ?? c.name ?? found.name, now ? null : 'Tally answered "altered" (not seen in the list yet).');
    } catch (error) {
      if (error instanceof MasterExistsError) return this.#exists(entry, sender, `${TYPES[d.type].word} "${c.name}" already exists in Tally (${error.message}).`, 'Nothing was changed.');
      if (isConnectionProblem(error)) throw error;
      const attempt = (job?.attempts ?? 0) + 1;
      const last = error instanceof PermanentError || job?.inline || attempt >= qstore.getSettings().maxAttempts;
      store.updateEntry(entry.id, { error: error.message, ...(last ? { status: 'failed' } : {}) }, this.#now());
      store.addLog(entry.id, last ? 'FAILED' : 'ERROR', error.message, this.#now());
      if (last && sender) await this.#reply(sender, entry.chatId, `Sorry, ${entry.code}: the change could not be saved in Tally (${error.message.replace(/^Tally did not change the master:?\s*/i, '') || 'error'}). Nothing was changed.`, entry.id);
      this.#publish();
      throw error;
    }
  }

  async #edited(entry, sender, name, note = null) {
    const d = entry.data;
    const what = Object.keys(d.changes ?? {}).join(', ');
    store.updateEntry(entry.id, { status: 'created', error: null, name }, this.#now());
    store.addLog(entry.id, 'EDITED', note ?? `${label(d.type)} "${name}" changed in Tally: ${what}.`, this.#now());
    if (sender) await this.#reply(sender, entry.chatId, `✏️ ${entry.code}: ${TYPES[d.type].word} "${name}" updated in Tally (${what}).`, entry.id);
    this.#publish();
    return `${entry.code} updated in Tally.`;
  }

  async #exists(entry, sender, text, tail = 'Nothing was created.') {
    store.updateEntry(entry.id, { status: 'exists', error: text }, this.#now());
    store.addLog(entry.id, 'ALREADY EXISTS', text, this.#now());
    if (sender) await this.#reply(sender, entry.chatId, `⚠️ ${entry.code}: ${text} ${tail}`, entry.id);
    this.#publish();
    return `${entry.code}: already exists - not created.`;
  }

  async #created(entry, sender, name, note = null) {
    const d = entry.data;
    store.updateEntry(entry.id, { status: 'created', error: null, name }, this.#now());
    store.addLog(entry.id, 'CREATED', note ?? `${label(d.type)} "${name}" created in Tally.`, this.#now());
    if (sender) {
      const where = d.group ? ` (${d.group})` : '';
      await this.#reply(sender, entry.chatId, `✅ ${entry.code}: ${TYPES[d.type].word} "${name}" created in Tally${where}.`, entry.id);
    }
    this.#publish();
    return `${entry.code} created in Tally.`;
  }

  // ---------------------------------------------------------------- screens

  async getConfig(companyId) {
    const company = requireCompany(companyId);
    let ai = { model: null, keySaved: false };
    try {
      const info = await this.#ai.get(companyId);
      ai = { model: info.model?.name ?? null, keySaved: Boolean(info.apiKey?.saved) };
    } catch {
      // shown as "no key"
    }
    return {
      companyId,
      companyName: company.name,
      settings: { enabled: store.getSettings(companyId).enabled },
      defaultPrompt: DEFAULT_PROMPT,
      defaultHistory: DEFAULT_HISTORY,
      types: TYPE_KEYS.map((t) => ({ key: t, label: TYPES[t].label })),
      senders: store.listSenders(companyId).map((s) => ({ ...s, accountId: accountOf(s) })),
      companyAccountId: companyNumberId(companyId),
      accounts: listAccounts()
        .filter((a) => a.companyId === companyId)
        .map((a) => ({ id: a.id, label: accountLabel(a), phoneNumber: a.phoneNumber ?? null })),
      ai,
    };
  }

  async saveSettings(companyId, input = {}) {
    requireCompany(companyId);
    if ('enabled' in input) store.saveSettings(companyId, { enabled: input.enabled === true }, this.#now());
    this.#publish();
    return this.getConfig(companyId);
  }

  async saveSender(companyId, input = {}) {
    requireCompany(companyId);
    const id = input.id ? Number(input.id) : null;
    if (id && store.getSender(id)?.companyId !== companyId) throw new MaiError('Sender not found.');
    const kind = input.kind === 'group' ? 'group' : input.kind === 'number' ? 'number' : null;
    if (!kind) throw new MaiError('Who will send: choose Number or Group.');
    let target;
    if (kind === 'number') {
      target = normalizePhone(input.target);
      if (!target) throw new MaiError('Enter a valid mobile number, e.g. +91 98765 43210.');
    } else {
      target = String(input.target ?? '').trim();
      if (!GROUP_JID.test(target)) throw new MaiError('Choose a WhatsApp group.');
    }
    const name = String(input.name ?? '').trim().slice(0, LIMITS.nameMax);
    const accountId = companyNumberId(companyId);
    const account = accountId ? getAccount(accountId) : null;
    if (!account) throw new MaiError('No WhatsApp number is linked to this company: connect one first (3. Connect WhatsApp).');
    if (kind === 'number' && normalizePhone(account.phoneNumber) === target) throw new MaiError('The sender cannot be the receiving WhatsApp number itself.');
    const types = [...new Set(Array.isArray(input.types) ? input.types : [])].filter((t) => TYPE_KEYS.includes(t));
    if (!types.length) throw new MaiError('Choose what this sender may create (for example party ledger, other ledger, stock item).');
    let prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    if (prompt === DEFAULT_PROMPT.trim()) prompt = '';
    if (prompt.length > LIMITS.promptMax) throw new MaiError(`Custom prompt: at most ${LIMITS.promptMax} characters.`);
    const history = input.history === undefined || input.history === null || input.history === '' ? DEFAULT_HISTORY : Number(input.history);
    if (!Number.isInteger(history) || history < LIMITS.historyMin || history > LIMITS.historyMax) {
      throw new MaiError(`Chat history must be a whole number from ${LIMITS.historyMin} to ${LIMITS.historyMax}.`);
    }
    const existing = store.findSender(companyId, kind, target);
    if (existing && existing.id !== id) throw new MaiError(`This ${kind === 'group' ? 'group' : 'number'} is already in the list${existing.name ? ` (${existing.name})` : ''}.`);
    // One chat belongs to one feature: Voucher with AI reads its senders' messages first.
    const inVai = vaiStore.findSender(companyId, kind, target);
    if (inVai) {
      throw new MaiError(
        `This ${kind === 'group' ? 'group' : 'number'} is a sender in Voucher with AI${inVai.name ? ` (${inVai.name})` : ''}. One chat can be in only one of them: use another number or group for masters.`,
      );
    }
    store.saveSender(
      companyId,
      id,
      { kind, target, name, accountId: account.id, enabled: input.enabled !== false, types, canEdit: input.canEdit === true, prompt: prompt || null, history, confirm: input.confirm !== false },
      this.#now(),
    );
    this.#publish();
    return this.getConfig(companyId);
  }

  async deleteSender(companyId, senderId) {
    requireCompany(companyId);
    if (store.getSender(Number(senderId))?.companyId !== companyId) throw new MaiError('Sender not found.');
    store.deleteSender(Number(senderId));
    this.#publish();
    return this.getConfig(companyId);
  }

  async listGroups(companyId, accountId) {
    requireCompany(companyId);
    const account = getAccount(accountId ?? '');
    if (account?.companyId !== companyId) throw new MaiError('Choose a WhatsApp number of this company first.');
    let socket = null;
    try {
      socket = this.#whatsapp.getSocket(account.id);
    } catch {
      socket = null;
    }
    if (!socket) throw new MaiError(`${accountLabel(account)} is not connected, so its WhatsApp groups cannot be read.`);
    const groups = await socket.groupFetchAllParticipating();
    return Object.values(groups ?? {})
      .map((g) => ({ id: g.id, name: g.subject || g.id }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  listEntries(companyId, { page = 1, pageSize = 10, status = '' } = {}) {
    requireCompany(companyId);
    const size = Math.min(Math.max(Number(pageSize) || 10, 1), 100);
    const p = Math.max(Number(page) || 1, 1);
    const { total, rows } = store.listEntries(companyId, { limit: size, offset: (p - 1) * size, status: typeof status === 'string' ? status : '' });
    const names = new Map(store.listSenders(companyId).map((s) => [s.id, s.name || s.target]));
    const nameOf = (e) => {
      const base = names.get(e.senderId) ?? 'Removed sender';
      return e.member ? `${base} · ${store.memberName(e.senderId, e.chatId, e.member) || e.member}` : base;
    };
    return { total, page: p, pageSize: size, rows: rows.map((e) => ({ ...e, senderName: nameOf(e), typeLabel: e.masterType ? `${e.data?.op === 'alter' ? 'Edit · ' : ''}${label(e.masterType)}` : '' })) };
  }

  getEntry(companyId, entryId) {
    requireCompany(companyId);
    const entry = store.getEntry(Number(entryId));
    if (!entry || entry.companyId !== companyId) throw new MaiError('Entry not found.');
    const sender = store.getSender(entry.senderId);
    const by = entry.member ? ` · ${store.memberName(entry.senderId, entry.chatId, entry.member) || entry.member}` : '';
    return {
      ...entry,
      typeLabel: entry.masterType ? `${entry.data?.op === 'alter' ? 'Edit · ' : ''}${label(entry.masterType)}` : '',
      senderName: `${sender ? sender.name || sender.target : 'Removed sender'}${by}`,
      messages: store.entryMessages(entry.id),
      log: store.listLog(entry.id),
    };
  }

  cancelEntry(companyId, entryId) {
    requireCompany(companyId);
    const entry = store.getEntry(Number(entryId));
    if (!entry || entry.companyId !== companyId) throw new MaiError('Entry not found.');
    if (!['collecting', 'confirming', 'queued'].includes(entry.status)) throw new MaiError(`${entry.code} is ${entry.status} and cannot be cancelled.`);
    if (entry.status === 'queued' && entry.postStartedAt) throw new MaiError(`${entry.code} is being created in Tally right now.`);
    this.#cancel(entry, store.getSender(entry.senderId), 'Cancelled from the app.');
    return this.getEntry(companyId, entry.id);
  }

  // ---------------------------------------------------------------- activity log

  // One list, newest first: WhatsApp messages (received / not read / answers), AI requests,
  // Tally requests and the masters' steps (created, failed, cancelled ...).
  activityLog(companyId) {
    const company = getCompany(companyId);
    const rows = [
      ...maiActivity.list(companyId).map((e) => ({ key: `e${e.id}`, ref: { kind: 'event', id: e.id }, at: e.at, source: e.source, title: e.title, detail: e.detail, status: e.status, master: null, ms: e.ms, hasBody: e.hasBody })),
      ...maiTallyLog.list({ company: company?.name ?? null }).map((e) => ({
        key: `t${e.id}`,
        ref: { kind: 'tally', id: e.id },
        at: e.at,
        source: 'tally',
        title: e.name,
        detail: [e.kind, e.requestId].filter(Boolean).join(' · '),
        master: null,
        result: e.error || e.summary,
        status: e.status,
        ms: e.ms,
        bytes: e.bytes,
        hasBody: true,
      })),
      ...store.listCompanyLog(companyId, { limit: 300 }).map((l) => ({
        key: `m${l.id}`,
        ref: null,
        at: l.at,
        source: 'master',
        title: MASTER_STEP[l.action]?.title ?? l.action,
        detail: [l.code, l.masterType ? label(l.masterType) : '', l.name].filter(Boolean).join(' ') + (l.detail ? ` - ${l.detail}` : ''),
        status: MASTER_STEP[l.action]?.status ?? 'idle',
        master: { code: l.code, type: l.masterType ? label(l.masterType) : '', name: l.name || '' },
        note: l.detail || '',
        ms: null,
        hasBody: false,
      })),
    ];
    return rows.sort((a, b) => b.at - a.at).slice(0, 600);
  }

  // A row's full texts: the AI request / answer, or the Tally request / answer XML.
  activityEntry(ref) {
    if (ref?.kind === 'tally') {
      const e = maiTallyLog.get(ref.id);
      return e ? { request: e.request, response: e.response, url: e.url, company: e.company, filter: e.filter, error: e.error } : null;
    }
    const e = maiActivity.get(ref?.id);
    return e ? { request: e.request, response: e.response } : null;
  }

  // Clears the kept requests and messages; the masters' own steps are only hidden on the screen.
  clearActivity(companyId) {
    maiActivity.clear(companyId);
    maiTallyLog.clear();
  }

  pruneCompanies() {
    const ids = new Set(listCompanies().map((c) => c.id));
    for (const companyId of store.enabledCompanyIds()) {
      if (!ids.has(companyId)) store.saveSettings(companyId, { enabled: false }, this.#now());
    }
  }
}

export const masterAiService = new MasterAiService();
