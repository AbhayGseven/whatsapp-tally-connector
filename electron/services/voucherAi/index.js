// Feature 3 - Voucher with AI: WhatsApp messages from configured senders become Tally
// vouchers (Sales / Purchase / Sales Order / Purchase Order), read by AI.
//
// Settings, per company:
//   company   on/off, default prompt, create as Optional / Regular, sales / purchase ledger
//   senders   one row per number or group: received on which connected number, on/off,
//             voucher type, own prompt (empty = company default), chat history (default 4),
//             confirm first (the sender replies OK before the voucher is created)
// The AI model and API key come from Settings (companySettingsService).
//
// Flow for one chat (every step is an action-queue job, so nothing is lost while the
// app, WhatsApp, Tally or OpenAI is not available):
//   vai.incoming  the message is saved (once, by its WhatsApp ID)
//   vai.process   after a quiet time (details often come in parts) the new messages,
//                 the last N earlier ones, the current draft and Tally's party / item
//                 names go to the AI. Its answer is checked against Tally: unknown party /
//                 item, missing quantity or rate -> the sender is asked (the draft is
//                 kept, the next reply continues it). Complete -> summary + "Reply OK"
//                 (confirm on) or straight to Tally.
//   vai.post      the voucher is created in Tally (never twice, also not after a restart)
//   vai.pdf       Tally's own print of the created voucher (PDF) goes back to the sender
//                 with the "created" text (text only if Tally cannot print it)
//   vai.reply     every WhatsApp answer to the sender
//
// Nothing here changes the other features: Voucher Approval replies (quoting an approval
// message, with an APR code, or a bare YES / NO when no AI voucher is waiting) are left to
// Voucher Approval. An Optional voucher is picked up by Voucher Approval like any other.
import fs from 'node:fs';
import path from 'node:path';
import { getAccount, getCompany, listAccounts, listCompanies } from '../database.js';
import { createTallyPdf } from '../voucherApproval/tallyPdf.js';
import { appState } from '../appState.js';
import { normalizePhone } from '../voucherApproval/rules.js';
import { parseReply } from '../voucherApproval/replyParser.js';
import { approvalForMessage } from '../voucherApproval/store.js';
import { InlineQueue, PermanentError, WaitError, isConnectionProblem } from '../queue/index.js';
import * as qstore from '../queue/store.js';
import * as store from './store.js';
import { companyNumberId } from '../voucherApproval/companyNumber.js';
import { BASES, KINDS, baseOf, canBeOptional, createVoucherAiSource, entriesTotal, familyOf, isSalesSide, lineAmount, rateOn, showDate, voucherTotal } from './tallyVoucher.js';
import { vaiActivity, vaiTallyLog } from './activity.js';
import { ALL_TYPES, PHOTO_TEXT, buildMessages, defaultPromptFor, findName, parseAnswer, parseRejectionAnswer, parseTypeAnswer, rejectionMessages, similarNames, typeMessages } from './ai.js';

// Photos (order list / bill) sent by a sender are read by the AI too. Bigger ones are not
// downloaded; at most this many photos go to the AI in one reading.
const PHOTO_MAX_BYTES = 16 * 1024 * 1024;
const PHOTOS_PER_READ = 4;
const PHOTO_NOT_READ = 'Sorry, this photo could not be read. Please send it again, or type the details.';

export class VaiError extends Error {}

// A sender with "All voucher types": each voucher gets its own type (asked when not clear).
const isAll = (sender) => sender?.voucherBase === ALL_TYPES;
const TYPES_TTL_MS = 10 * 60_000;

export const LIMITS = Object.freeze({
  historyMin: 0,
  historyMax: 20,
  promptMax: 20_000,
  nameMax: 80,
});
export const DEFAULT_HISTORY = 4;
export const QUIET_MS = 45_000; // the longest wait (kept for a fixed quietMs given to init)
// How long the AI waits after the last message before reading the chat (details often come in
// parts). Kept short (0.5 s) so the voucher is made quickly; details sent later are still
// read into the same open voucher (the draft is kept):
//   complete-looking voucher (party / item with a quantity, rate or amount ...)   0.5 s
//   the answer to a question we asked, or a photo                               0.5 s
//   short / unclear ("Sharma Traders", "new order")                             0.5 s
export const QUIET = Object.freeze({ complete: 500, answer: 500, short: 500 });
const VOUCHER_SIGNS = [
  /\b\d+(?:\.\d+)?\s*(?:pcs|pc|nos|no|bags?|kgs?|kg|box(?:es)?|ltrs?|litres?|mtrs?|meters?|units?|qty|dozen|set|sets|ton|tons|gm|grams?)\b/i, // quantity
  /(?:@|₹|\brs\.?\s*\d|\brate\b|\bprice\b|\bper\b)/i, // rate
  /\b(?:sales?|purchase|order|invoice|bill|so|po|party|customer|supplier|ledger|item|qty|quantity|amount|total|gst|discount)\b/i, // voucher words
  /\b\d{2,}\b/, // a number (amount, quantity ...)
  /,.*,|\n.*\n/, // a list of details
];
export function voucherQuietFor(texts, { asked = false, photo = false } = {}) {
  const text = texts.map((t) => String(t ?? '')).join('\n').trim();
  const signs = VOUCHER_SIGNS.filter((re) => re.test(text)).length;
  if (signs >= 3 || (signs >= 2 && text.length >= 30)) return QUIET.complete;
  if (asked || photo) return QUIET.answer;
  return QUIET.short;
}
const MASTERS_TTL_MS = 2 * 60_000;
// "typing…" is sent again this often while the AI works (WhatsApp hides it after a while).
const TYPING_RENEW_MS = 8_000;
// A voucher still waiting for details is cancelled when the sender has not replied for
// this long (checked every 5 minutes). Vouchers waiting for OK are not touched.
const IDLE_CANCEL_MS = 2 * 60 * 60_000;
const IDLE_CHECK_MS = 5 * 60_000;
// Asked when the same details would be asked again: OK now cancels the voucher.
const CANCEL_OFFER_END = 'Reply OK to cancel this voucher, or send the details to create it.';
const cancelOffer = (question, example = '') => `The details are still missing:\n${question}\n\n${example ? `${example}\n\n` : ''}${CANCEL_OFFER_END}`;
// The same question asked again (with or without the cancel offer around it).
const sameQuestion = (asked, question) =>
  asked === question || (isCancelOffer(asked) && String(asked).startsWith(`The details are still missing:\n${question}\n\n`));
function isCancelOffer(question) {
  return String(question ?? '').endsWith(CANCEL_OFFER_END);
}
// The WhatsApp number a sender's messages arrive on and replies go from. One WhatsApp
// number per company: when the number saved for the sender was logged out (or belongs to
// another company), the company's current number is used.
function accountOf(sender) {
  const saved = sender?.accountId ? getAccount(sender.accountId) : null;
  if (saved && saved.companyId === sender.companyId) return sender.accountId;
  return companyNumberId(sender?.companyId);
}

const FEATURE = 'voucher-ai';

// The vouchers' own steps (vai_log) in plain words for the activity log.
const VOUCHER_STEP = {
  STARTED: { title: 'New voucher started', status: 'ok' },
  AI: { title: 'AI read the details', status: 'ok' },
  'TYPE CHOSEN': { title: 'Voucher type chosen', status: 'ok' },
  'TYPE CHANGED': { title: 'Voucher type changed', status: 'ok' },
  'ASKED TYPE': { title: 'Asked which voucher type', status: 'wait' },
  ASKED: { title: 'Asked the sender for details', status: 'wait' },
  'ASKED TO CANCEL': { title: 'Asked: send details or OK to cancel', status: 'wait' },
  'CONFIRM ASKED': { title: 'Summary sent - waiting for OK', status: 'wait' },
  CONFIRMED: { title: 'Sender said OK', status: 'ok' },
  READY: { title: 'Ready - creating in Tally', status: 'ok' },
  CREATED: { title: 'Created in Tally', status: 'ok' },
  PDF: { title: 'Voucher print (PDF)', status: 'ok' },
  WARNING: { title: 'Warning', status: 'wait' },
  ERROR: { title: 'Tally error - trying again', status: 'error' },
  FAILED: { title: 'Failed', status: 'error' },
  CANCELLED: { title: 'Cancelled', status: 'idle' },
};
const chatLabel = (msg) => (msg.isGroup ? msg.chatName || msg.chatId : msg.senderNumber ? `+${msg.senderNumber}` : msg.senderName || msg.chatId);
// An AI request for the log: photos (base64) are shown as "[photo]".
const aiRequestText = (messages) =>
  JSON.stringify(messages, (k, v) => (typeof v === 'string' && v.startsWith('data:image') ? '[photo]' : v), 2);
const secondsText = (ms) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`);
const GROUP_JID = /^[\d-]+@g\.us$/;

const YES = new Set(['ok', 'okay', 'k', 'yes', 'y', 'haan', 'han', 'ha', 'haa', 'ji', 'confirm', 'confirmed', 'done', 'theek', 'thik', 'sahi', 'banao', 'create']);
const CANCEL = new Set(['cancel', 'cancelled', 'no', 'nahi', 'nahin', 'nhi', 'mat', 'rehne', 'rehnedo', 'stop', 'band']);
const words = (text) =>
  String(text ?? '')
    .toLowerCase()
    .replace(/[*_~.,!?:;'"()]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
// "OK", "ok ji", "👍" -> true. "ok but 5 bags" -> false (a change: goes to the AI).
export function isConfirm(text) {
  const raw = String(text ?? '').trim();
  if (/^(👍|✅|✔️|✔)+$/u.test(raw.replace(/[\u{1F3FB}-\u{1F3FF}️]/gu, ''))) return true;
  const w = words(raw);
  return w.length >= 1 && w.length <= 2 && YES.has(w[0]) && (w.length === 1 || YES.has(w[1]) || w[1] === 'hai');
}
export function isCancel(text) {
  const raw = String(text ?? '').trim();
  if (/^(❌|👎|✖️|✖)+$/u.test(raw.replace(/[\u{1F3FB}-\u{1F3FF}️]/gu, ''))) return true;
  const w = words(raw);
  return w.length >= 1 && w.length <= 3 && CANCEL.has(w[0]);
}

const money = (v) => `₹${Number(v || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const ymd = (d) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
const isoDay = (d) => `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;

function requireCompany(companyId) {
  const company = typeof companyId === 'string' ? getCompany(companyId) : null;
  if (!company) throw new VaiError('Choose a connected company.');
  return company;
}

// In a group every member has an own voucher: the member's number, else the WhatsApp
// privacy ID of the member. '' in a private chat (one person).
export function memberOf(msg) {
  if (!msg?.isGroup) return '';
  if (msg.senderNumber) return normalizePhone(msg.senderNumber);
  const jid = typeof msg.senderJid === 'string' ? msg.senderJid : '';
  return jid ? jid.split('@')[0].split(':')[0] : '';
}

const accountLabel = (a) => (a?.phoneNumber ? `+${String(a.phoneNumber).replace(/^\+/, '')}` : a?.label || 'WhatsApp number');

// Tally refused a voucher: asked this often at most, then Failed (as before).
const MAX_TALLY_ASKS = 2;

export class VoucherAiService {
  #tally = null; // { client, getConfig, source }
  #whatsapp = null;
  #ai = null; // companySettingsService: get(companyId), chatJson(companyId, messages)
  #queue = null;
  #now = () => Date.now();
  #quietMs = null; // null: decided per chat (voucherQuietFor); a number: always that long
  #masters = new Map(); // companyId -> { at, data }
  #types = new Map(); // companyId -> { at, list } ("All voucher types")
  #tallyPdf = null; // createTallyPdf (Tally's own print -> PDF), null = text only
  #pdfDir = null;
  #photoDir = null;
  // processImage(buffer) -> smaller JPEG Buffer, or null when it is not a picture.
  // The app passes Electron's image tool (longest side 1600 px); tests keep it as it is.
  #processImage = (buffer) => buffer;
  #version = 0;
  #idleCancelMs = IDLE_CANCEL_MS;
  #idleTimer = null;

  // router: the shared messageRouter (register this BEFORE Voucher Approval: messages that
  // are not for this feature are passed on). queue: the shared ActionQueue.
  // renderPdf(html, file, opts) + dataDir: the created voucher's Tally print is sent as PDF.
  init({ tallyClient, getTallyConfig, whatsapp, router, ai, queue, renderPdf, dataDir, now, quietMs, processImage, idleCancelMs, start = true }) {
    this.#tally = { client: tallyClient, getConfig: getTallyConfig, source: createVoucherAiSource(tallyClient) };
    this.#tallyPdf = renderPdf ? createTallyPdf(tallyClient, renderPdf) : null;
    this.#pdfDir = dataDir ? path.join(dataDir, 'voucher-ai') : null;
    this.#photoDir = dataDir ? path.join(dataDir, 'voucher-ai', 'images') : null;
    if (processImage) this.#processImage = processImage;
    if (idleCancelMs) this.#idleCancelMs = idleCancelMs;
    this.#whatsapp = whatsapp;
    this.#ai = ai;
    this.#queue = queue ?? new InlineQueue();
    if (now) this.#now = now;
    this.#quietMs = quietMs ?? (this.#queue.inline ? 0 : null);
    this.#registerJobs(this.#queue);
    router?.register(FEATURE, (msg) => this.#accept(msg));
    // Messages saved before a restart and not read yet.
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

  // Vouchers still waiting for details with no reply from the sender for 2 hours: cancelled,
  // and the sender is told why. Returns the number cancelled.
  async cancelIdle() {
    const hours = Math.round((this.#idleCancelMs / 3_600_000) * 10) / 10;
    let count = 0;
    for (const entry of store.idleEntries(this.#now() - this.#idleCancelMs)) {
      const sender = store.getSender(entry.senderId);
      this.#cancel(entry, sender, `Cancelled by AI: no reply for ${hours} hours and the voucher details were not complete.${entry.question ? ` Asked: ${entry.question.split('\n')[0]}` : ''}`, {
        text: `❌ ${entry.code} cancelled by AI: no reply for ${hours} hours and the voucher details were not complete. Nothing was created in Tally.\nSend the full details again to make a new voucher.`,
      });
      count += 1;
    }
    return count;
  }

  #publish() {
    this.#version += 1;
    try {
      appState.update('voucherAi', { version: this.#version });
    } catch {
      // before start-up / in tests
    }
  }

  // ---------------------------------------------------------------- incoming

  // The sender row for this message, or null (not for this feature).
  async #match(msg) {
    if (!msg.companyId || !msg.accountId) return null;
    if (!store.getSettings(msg.companyId).enabled) return null;
    let sender = msg.isGroup
      ? store.findSender(msg.companyId, 'group', msg.chatId)
      : msg.senderNumber
        ? store.findSender(msg.companyId, 'number', normalizePhone(msg.senderNumber))
        : await this.#senderByLid(msg);
    if (sender && sender.enabled && accountOf(sender) !== msg.accountId) {
      // Easy to miss on the screen: the sender writes to another connected number.
      console.warn(`[voucher-ai] message from ${sender.name || sender.target} arrived on another WhatsApp account than "Received on"; ignored.`);
      sender = null;
    }
    if (!sender || !sender.enabled) return null;
    return sender;
  }

  // A private chat that shows only WhatsApp's privacy ID (…@lid) and whose number the
  // router could not resolve (common right after linking a WhatsApp account): ask this
  // account's session for the privacy ID of each number sender and compare.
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

  // Router handler: true when the message is taken by this feature.
  async #accept(msg) {
    const text = String(msg.text ?? '').trim();
    const photo = Boolean(msg.image && msg.downloadImage);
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
    // A photo is downloaded now (WhatsApp's link to it expires), made smaller and saved.
    let imageFile = null;
    let photoFailed = false;
    if (photo) {
      try {
        imageFile = await this.#savePhoto(msg);
      } catch (error) {
        photoFailed = true;
        console.warn('[voucher-ai] photo not saved:', error?.message ?? error);
      }
    }
    const { reply, quoted, image, downloadImage, ...fields } = msg;
    this.#queue
      .submit({
        kind: 'vai.incoming',
        companyId: msg.companyId,
        feature: FEATURE,
        title: `Voucher with AI: message from ${sender.name || (msg.senderNumber ? `+${msg.senderNumber}` : msg.chatId)}${msg.offline ? ' (received while offline)' : ''}: ${photo ? `(photo) ` : ''}${text.slice(0, 60)}`,
        payload: { ...fields, text, member, senderId: sender.id, ...(imageFile ? { imageFile } : {}), ...(photoFailed ? { photoFailed: true } : {}) },
        dedupeKey: msg.messageId ? `vai.in:${msg.accountId}:${msg.messageId}` : null,
      })
      .catch((error) => console.error('[voucher-ai] could not queue a message:', error?.message ?? error));
    vaiActivity.add({
      companyId: msg.companyId,
      source: 'whatsapp',
      title: 'Message received',
      detail: `From ${sender.name || chatLabel(msg)}${msg.senderName && sender.kind === 'group' ? ` (${msg.senderName})` : ''}: ${photo ? '(photo) ' : ''}${text.slice(0, 160)}${photoFailed ? ' - the photo could not be saved' : ''}`,
      status: photoFailed ? 'wait' : 'ok',
    });
    return true;
  }

  // A message that was not taken: logged only when it looks meant for Voucher with AI (from
  // a sender of this company that is off / set to another number). Other chats are not logged.
  #noteIgnored(msg) {
    try {
      if (!msg.companyId || !msg.accountId) return;
      const on = store.getSettings(msg.companyId).enabled;
      const found = msg.isGroup
        ? store.findSender(msg.companyId, 'group', msg.chatId)
        : msg.senderNumber
          ? store.findSender(msg.companyId, 'number', normalizePhone(msg.senderNumber))
          : null;
      if (!found) return;
      let reason = null;
      if (!on) reason = 'Voucher with AI is OFF for this company.';
      else if (!found.enabled) reason = `The sender "${found.name || found.target}" is OFF.`;
      else if (accountOf(found) !== msg.accountId) {
        const phone = getAccount(accountOf(found))?.phoneNumber;
        reason = `It came to another WhatsApp number of the company; this sender is set to "Received on" ${phone ? `+${phone}` : 'another number'}.`;
      }
      if (!reason) return;
      vaiActivity.add(
        { companyId: msg.companyId, source: 'whatsapp', title: 'Message not read', detail: `From ${found.name || chatLabel(msg)}: ${reason}`, status: 'idle' },
        { dedupeKey: `ignored:${msg.companyId}:${msg.chatId}:${reason}`, dedupeMs: 5 * 60_000 },
      );
    } catch {
      // the log never stops a message
    }
  }

  // The photo of a message -> file path of the smaller JPEG saved for it.
  async #savePhoto(msg) {
    if (!this.#photoDir) throw new Error('no folder for photos');
    if (msg.image.size && msg.image.size > PHOTO_MAX_BYTES) throw new Error(`photo too big (${msg.image.size} bytes)`);
    const buffer = await msg.downloadImage();
    if (!buffer?.length || buffer.length > PHOTO_MAX_BYTES) throw new Error('photo empty or too big');
    const jpeg = await this.#processImage(buffer);
    if (!jpeg?.length) throw new Error('not a picture');
    fs.mkdirSync(this.#photoDir, { recursive: true });
    const name = String(msg.messageId || `${this.#now()}`).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80) || `${this.#now()}`;
    const file = path.join(this.#photoDir, `${name}.jpg`);
    fs.writeFileSync(file, jpeg);
    return file;
  }

  #queueProcess(senderId, chatId, member = '', { runBy = null } = {}) {
    const sender = store.getSender(senderId);
    const who = member ? ` (${store.memberName(senderId, chatId, member) || member})` : '';
    return this.#queue.submit({
      kind: 'vai.process',
      companyId: sender?.companyId ?? null,
      feature: FEATURE,
      title: `Voucher with AI: read the chat of ${sender?.name || chatId}${who}`,
      payload: { senderId, chatId, ...(member ? { member } : {}) },
      dedupeKey: `vai.process:${senderId}:${chatId}${member ? `:${member}` : ''}`,
      ...(runBy !== null ? { runBy } : {}),
    });
  }

  #queueRefused(entry) {
    return this.#queue.submit({
      kind: 'vai.refused',
      companyId: entry.companyId,
      feature: FEATURE,
      title: `Voucher with AI: Tally refused ${entry.code} - ask the sender`,
      payload: { entryId: entry.id },
      dedupeKey: `vai.refused:${entry.id}`,
    });
  }

  #queuePost(entry) {
    return this.#queue.submit({
      kind: 'vai.post',
      companyId: entry.companyId,
      feature: FEATURE,
      title: `Voucher with AI: create ${entry.code} (${entry.voucherType}) in Tally`,
      payload: { entryId: entry.id },
      dedupeKey: `vai.post:${entry.id}`,
    });
  }

  // A WhatsApp answer to the sender's chat (saved in the chat history too).
  // pdf: { file, fileName } -> sent as a document with the text as its caption.
  // member: the group member it is for (default: the voucher's member); in a group the
  // answer starts with the member's name, so everyone sees whose voucher it is.
  #reply(sender, chatId, text, entryId = null, pdf = null, member = null) {
    const who = member ?? (entryId ? store.getEntry(entryId)?.member : '') ?? '';
    store.addMessage({
      companyId: sender.companyId,
      senderId: sender.id,
      accountId: accountOf(sender),
      chatId,
      direction: 'out',
      text,
      entryId,
      member: who,
      createdAt: this.#now(),
    });
    if (who && sender.kind === 'group') {
      const name = store.memberName(sender.id, chatId, who) || (/^\d+$/.test(who) ? `+${who}` : 'Member');
      text = `👤 ${name}\n${text}`;
    }
    return this.#queue.submit({
      kind: 'vai.reply',
      companyId: sender.companyId,
      feature: FEATURE,
      title: `Voucher with AI: ${pdf ? 'send PDF to' : 'answer'} ${sender.name || chatId}: ${text.split('\n')[0].slice(0, 60)}`,
      payload: { accountId: accountOf(sender), chatId, text, companyId: sender.companyId, ...(pdf ? { pdfFile: pdf.file, fileName: pdf.fileName } : {}) },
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
    queue.register('vai.incoming', {
      lane: 'incoming',
      run: (fields) => this.#incoming(fields),
    });
    queue.register('vai.process', {
      lane: 'incoming',
      timeoutMs: 5 * 60_000,
      resources: ({ senderId }) => ({ tally: store.getSender(senderId)?.companyId ?? null }),
      run: (payload) => this.#process(payload),
    });
    queue.register('vai.refused', {
      lane: 'incoming',
      timeoutMs: 5 * 60_000,
      resources: ({ entryId }) => ({ tally: store.getEntry(entryId)?.companyId ?? true }),
      run: (payload) => this.#refused(payload),
    });
    queue.register('vai.post', {
      lane: 'tally',
      timeoutMs: 3 * 60_000,
      resources: ({ entryId }) => ({ tally: store.getEntry(entryId)?.companyId ?? true }),
      run: (payload, job) => this.#post(payload, job),
    });
    queue.register('vai.reply', {
      priority: 1, // instant: the sender waits for the answer
      lane: 'whatsapp',
      resources: ({ accountId }) => ({ whatsapp: accountId }),
      run: async ({ accountId, chatId, text, pdfFile, fileName, companyId = null }) => {
        const first = String(text ?? '').split('\n').find((l) => l.trim() && !l.startsWith('👤')) ?? '';
        const withPdf = Boolean(pdfFile && fs.existsSync(pdfFile));
        const note = (status, title, why = '') =>
          vaiActivity.add(
            { companyId, source: 'whatsapp', title, detail: `To ${chatId}: ${withPdf ? '(PDF) ' : ''}${first.slice(0, 140)}${why ? ` - ${why}` : ''}`, status, response: text },
            status === 'wait' ? { dedupeKey: `reply-wait:${accountId}:${chatId}`, dedupeMs: 5 * 60_000 } : {},
          );
        const started = Date.now();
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
          if (withPdf) {
            await socket.sendMessage(chatId, { document: fs.readFileSync(pdfFile), mimetype: 'application/pdf', fileName: fileName || 'voucher.pdf', caption: text });
          } else {
            await socket.sendMessage(chatId, { text });
          }
        } catch (error) {
          const waiting = error instanceof WaitError || isConnectionProblem(error);
          note(waiting ? 'wait' : 'error', waiting ? 'Answer waiting for WhatsApp' : 'Answer not sent', error?.message ?? String(error));
          throw error;
        }
        const ev = note('ok', withPdf ? 'Answer + PDF sent' : 'Answer sent');
        if (ev) ev.ms = Date.now() - started;
        return withPdf ? 'PDF sent.' : 'Sent.';
      },
    });
    // The created voucher's Tally print back to the sender.
    queue.register('vai.pdf', {
      lane: 'tally',
      timeoutMs: 3 * 60_000,
      resources: ({ entryId }) => ({ tally: store.getEntry(entryId)?.companyId ?? true }),
      run: (payload) => this.#sendPdf(payload),
    });
  }

  // Tally's own print as PDF (like Voucher Approval). Tally not available -> waits. Tally
  // cannot print this voucher -> the text is sent without the PDF (never lost).
  async #sendPdf({ entryId, text }) {
    const entry = store.getEntry(entryId);
    if (!entry) return 'Skipped: the entry no longer exists.';
    const sender = store.getSender(entry.senderId);
    if (!sender) return 'Skipped: the sender was removed.';
    const company = getCompany(entry.companyId);
    const config = this.#tally.getConfig();
    if (!config) throw new WaitError('Waiting for Tally: Tally is not configured.');
    const safe = `${entry.code} ${entry.voucherType}${entry.voucherNumber ? ` ${entry.voucherNumber}` : ''}`.replace(/[\\/:*?"<>|]/g, '-');
    const file = path.join(this.#pdfDir, `${entry.code}.pdf`);
    try {
      fs.mkdirSync(this.#pdfDir, { recursive: true });
      await this.#tallyPdf.export(config, company?.name ?? '', { masterId: entry.tallyMasterId }, file);
    } catch (error) {
      if (isConnectionProblem(error)) throw error;
      store.addLog(entry.id, 'PDF', `Tally could not print it (${error.message}); the text was sent without the PDF.`, this.#now());
      await this.#reply(sender, entry.chatId, text, entry.id);
      return `No PDF (${error.message}): text sent.`;
    }
    store.addLog(entry.id, 'PDF', 'Tally print sent to the sender.', this.#now());
    await this.#reply(sender, entry.chatId, text, entry.id, { file, fileName: `${safe}.pdf` });
    this.#publish();
    return 'PDF made and queued to the sender.';
  }

  async #incoming(fields) {
    const sender = store.getSender(fields.senderId);
    if (!sender) return 'Skipped: the sender was removed from Voucher with AI.';
    const photo = fields.imageFile && fs.existsSync(fields.imageFile) ? fields.imageFile : null;
    const saved = store.addMessage({
      companyId: sender.companyId,
      senderId: sender.id,
      accountId: fields.accountId,
      chatId: fields.chatId,
      waMessageId: fields.messageId ?? null,
      direction: 'in',
      senderNumber: fields.senderNumber ?? null,
      senderName: fields.senderName ?? null,
      text: fields.text || PHOTO_TEXT,
      mediaPath: photo,
      member: fields.member ?? '',
      // A photo that could not be saved, without any text: nothing to read.
      ...(!fields.text && !photo ? { status: 'skipped' } : {}),
      createdAt: fields.sentAt ?? this.#now(),
    });
    if (!saved) return 'Already received.';
    this.#publish();
    if ((fields.photoFailed || fields.imageFile) && !photo) {
      await this.#reply(sender, fields.chatId, PHOTO_NOT_READ, null, null, fields.member ?? '');
      if (!fields.text) return 'Photo could not be read: the sender was asked to send it again or type it.';
    }
    const entry = store.openEntry(sender.id, fields.chatId, fields.member ?? '');
    // An OK for a summary of an older voucher type (the type was changed on the screen
    // since): not created; the AI reads it again with the current type and asks again.
    // ("All voucher types": each voucher has its own type, nothing to compare.)
    const typeChanged = !isAll(sender) && entry && (entry.voucherType !== sender.voucherType || entry.voucherBase !== sender.voucherBase);
    if (entry?.status === 'confirming' && isConfirm(fields.text) && !typeChanged) {
      store.markMessages([saved.id], 'used', entry.id);
      const queued = store.updateEntry(entry.id, { status: 'queued', question: null }, this.#now());
      store.addLog(entry.id, 'CONFIRMED', `By ${fields.senderName || fields.senderNumber || 'the sender'}: ${fields.text}`, this.#now());
      await this.#queuePost(queued);
      this.#publish();
      return `${entry.code} confirmed: creating it in Tally.`;
    }
    // "Details still missing - reply OK to cancel": OK cancels; details go to the AI.
    if (entry?.status === 'collecting' && isCancelOffer(entry.question) && isConfirm(fields.text)) {
      store.markMessages([saved.id], 'used', entry.id);
      this.#cancel(entry, sender, `The sender agreed to cancel (details were not sent): ${fields.text}`);
      return `${entry.code} cancelled by the sender.`;
    }
    if (entry && isCancel(fields.text)) {
      store.markMessages([saved.id], 'used', entry.id);
      this.#cancel(entry, sender, `By the sender: ${fields.text}`);
      return `${entry.code} cancelled by the sender.`;
    }
    // Read as soon as this chat's wait is over (an earlier, longer wait is moved up).
    let runBy = null;
    if (this.#quietMs === null) {
      const fresh = store.newMessages(sender.id, fields.chatId, fields.member ?? '');
      if (fresh.length) runBy = Math.max(...fresh.map((m) => m.createdAt)) + this.#quietOf(fresh, entry);
    }
    await this.#queueProcess(sender.id, fields.chatId, fields.member ?? '', { runBy });
    return 'Saved. The chat is read by the AI shortly.';
  }

  // The wait after the chat's last new message (see voucherQuietFor).
  #quietOf(fresh, entry) {
    if (this.#quietMs !== null) return this.#quietMs;
    return voucherQuietFor(
      fresh.map((m) => m.text),
      { asked: Boolean(entry?.question), photo: fresh.some((m) => m.mediaPath) },
    );
  }

  async #mastersOf(company, { fresh = false } = {}) {
    const cached = this.#masters.get(company.id);
    if (!fresh && cached && this.#now() - cached.at < MASTERS_TTL_MS) return cached;
    const config = this.#tally.getConfig();
    if (!config) throw new WaitError('Waiting for Tally: Tally is not configured.');
    const data = await this.#tally.source.masters(config, company.name);
    data.godown = await this.#tally.source.mainGodown(config, company.name);
    const entry = { at: this.#now(), data };
    this.#masters.set(company.id, entry);
    return entry;
  }

  async #process({ senderId, chatId, member = '' }) {
    const sender = store.getSender(senderId);
    if (!sender) return 'Skipped: the sender was removed from Voucher with AI.';
    const company = getCompany(sender.companyId);
    const fresh = store.newMessages(sender.id, chatId, member);
    if (!fresh.length) return 'Nothing new to read.';
    const who = sender.name || chatId;
    if (!company || !store.getSettings(sender.companyId).enabled || !sender.enabled) {
      store.markMessages(fresh.map((m) => m.id), 'skipped');
      vaiActivity.add({ companyId: sender.companyId, source: 'voucher', title: 'Not read', detail: `${fresh.length} message(s) from ${who}: Voucher with AI or this sender is OFF.`, status: 'idle' });
      return 'Skipped: Voucher with AI is off for this company or sender.';
    }
    // Details often come in parts: wait until the sender has stopped typing for a while.
    const last = Math.max(...fresh.map((m) => m.createdAt));
    const quiet = this.#quietOf(fresh, store.openEntry(sender.id, chatId, member));
    if (this.#now() - last < quiet) {
      vaiActivity.add(
        { companyId: sender.companyId, source: 'voucher', title: 'Waiting for more messages', detail: `${who}: the AI reads the chat ${quiet / 1000} s after the last message (details often come in parts).`, status: 'wait' },
        { dedupeKey: `quiet:${sender.id}:${chatId}:${member}:${last}` },
      );
      throw new WaitError('Waiting for more messages from this chat (details often come in parts).', { retryAt: last + quiet });
    }
    const keyInfo = await this.#ai.get(sender.companyId);
    if (!keyInfo?.apiKey?.saved) {
      vaiActivity.add(
        { companyId: sender.companyId, source: 'ai', title: 'No OpenAI API key', detail: `Add the API key for ${company.name} in Settings. The messages wait until then.`, status: 'error' },
        { dedupeKey: `nokey:${sender.companyId}` },
      );
      throw new WaitError(`Waiting for an OpenAI API key: add it for ${company.name} in Settings.`);
    }

    // "typing…" in the sender's WhatsApp while the AI reads and the voucher is checked, so the
    // sender sees that the message is being worked on. Stopped when this step ends.
    const stopTyping = this.#typing(accountOf(sender), chatId);
    try {
      return await this.#read({ sender, company, chatId, member, fresh, who, keyInfo });
    } finally {
      stopTyping();
    }
  }

  // "typing…" in a WhatsApp chat -> a function that stops it. Never fails the voucher: no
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

  // The chat's new messages read by the AI -> the voucher draft, a question or the summary.
  async #read({ sender, company, chatId, member, fresh, who, keyInfo }) {
    let masters = await this.#mastersOf(company);
    const settings = store.getSettings(sender.companyId);
    let entry = store.openEntry(sender.id, chatId, member);
    // Always the sender's CURRENT rule: if the voucher type was changed on the screen while
    // this voucher was still open, it continues as the new type (draft kept when the kind of
    // voucher - items / ledger lines - is the same, else started again).
    if (entry && !isAll(sender) && (entry.voucherType !== sender.voucherType || entry.voucherBase !== sender.voucherBase)) {
      const sameKind = familyOf(entry.voucherBase) === familyOf(sender.voucherBase);
      store.addLog(entry.id, 'TYPE CHANGED', `${entry.voucherType} -> ${sender.voucherType} (sender setting changed)`, this.#now());
      entry = store.updateEntry(
        entry.id,
        { voucherType: sender.voucherType, voucherBase: sender.voucherBase, status: 'collecting', ...(sameKind ? {} : { data: null, total: null }) },
        this.#now(),
      );
    }
    // "All voucher types": first which voucher (from the message, else the sender is asked);
    // then everything below works exactly as for a sender with that one type.
    if (isAll(sender) && (!entry || entry.voucherBase === ALL_TYPES)) {
      const chosen = await this.#chooseType(sender, company, chatId, member, entry, fresh);
      if (chosen.done) {
        this.#publish();
        return chosen.message;
      }
      entry = chosen.entry;
    }
    const voucherType = entry?.voucherType ?? sender.voucherType;
    const voucherBase = entry?.voucherBase ?? sender.voucherBase;
    // An "All" sender's own prompt is about choosing the type; the voucher itself uses that type's default prompt.
    const prompt = isAll(sender) ? defaultPromptFor(voucherBase) : sender.prompt || defaultPromptFor(voucherBase);
    const history = store.historyBefore(sender.id, chatId, fresh[0].id, sender.history, member);
    const today = ymd(new Date(this.#now()));
    // Photos of the NEW messages only (old ones were read already: what they said is in the draft).
    const photoMsgs = fresh.filter((m) => m.mediaPath).slice(-PHOTOS_PER_READ);
    const images = [];
    for (const m of photoMsgs) {
      try {
        images.push(`data:image/jpeg;base64,${fs.readFileSync(m.mediaPath).toString('base64')}`);
      } catch {
        // file gone: the text of the message is still read
      }
    }
    const messages = buildMessages({
      voucherType,
      base: voucherBase,
      prompt,
      masters: masters.data,
      draft: entry?.data ? this.#draftForAi(entry.data) : null,
      history,
      newMessages: fresh,
      today: isoDay(today),
      images,
      // Tally refused the last try: the AI sees why.
      tallyError: entry?.data?.tallyError ?? '',
    });
    let answer;
    try {
      answer = parseAnswer(await this.#askAi(sender, messages, { who, fresh, model: keyInfo?.model?.name, photos: images.length }));
    } catch (error) {
      if (/cannot reach openai/i.test(error?.message ?? '')) throw new WaitError(`Waiting for OpenAI: ${error.message}`);
      // The AI model chosen in Settings cannot read photos (or refused this one): the sender
      // is asked to type it; the text messages are read again without the photos.
      if (images.length && /image|vision|multimodal|content type/i.test(error?.message ?? '')) {
        const photoIds = photoMsgs.map((m) => m.id);
        store.markMessages(photoIds, 'skipped');
        await this.#reply(sender, chatId, PHOTO_NOT_READ, entry?.id ?? null, null, member);
        if (fresh.length > photoIds.length) {
          throw new WaitError('The photo could not be read: reading the text messages again.', { retryAt: this.#now() + QUIET.answer });
        }
        return `Photo not read by the AI (${error.message}): the sender was asked to type it.`;
      }
      throw error;
    }
    const ids = fresh.map((m) => m.id);

    if (answer.action === 'ignore' && !entry) {
      store.markMessages(ids, 'skipped');
      return `Not about a voucher: ${answer.summary || 'nothing to do'}.`;
    }
    if (answer.action === 'cancel') {
      if (!entry) {
        store.markMessages(ids, 'skipped');
        return 'Nothing to cancel.';
      }
      store.markMessages(ids, 'used', entry.id);
      this.#cancel(entry, sender, `The AI read a cancel: ${answer.summary}`);
      return `${entry.code} cancelled.`;
    }
    if (!entry) {
      entry = store.addEntry(
        { companyId: sender.companyId, senderId: sender.id, accountId: accountOf(sender), chatId, member, voucherType, voucherBase },
        this.#now(),
      );
      const by = member ? ` - ${store.memberName(sender.id, chatId, member) || member}` : '';
      store.addLog(entry.id, 'STARTED', `From ${sender.name || chatId}${by}`, this.#now());
    }
    store.markMessages(ids, 'used', entry.id);
    store.addLog(entry.id, 'AI', `${answer.action}: ${answer.summary || '-'}`, this.#now());
    if (answer.action === 'ignore') {
      // e.g. "thanks" while a voucher is open: nothing changes.
      this.#publish();
      return `${entry.code}: nothing new in these messages.`;
    }

    let checked = this.#check(entry, answer, masters.data, settings, today);
    // A name that is not in Tally may have been created just now: read the lists again once.
    if (checked.unknownName && this.#now() - masters.at > 20_000) {
      masters = await this.#mastersOf(company, { fresh: true });
      checked = this.#check(entry, answer, masters.data, settings, today);
    }
    const { draft, problems } = checked;
    if (entry.data?.tallyError) Object.assign(draft, { tallyError: entry.data.tallyError, rejections: entry.data.rejections ?? 0 });
    // Orders / notes cannot be Optional in Tally: always Regular.
    draft.createAs = canBeOptional(entry.voucherBase) ? sender.createAs : 'regular';
    const question = problems.length ? problems.join('\n') : answer.action === 'ask' && answer.question ? answer.question : null;

    if (question) {
      // The same details asked again: the sender is asked whether to cancel instead.
      const repeated = entry.status === 'collecting' && entry.question && sameQuestion(entry.question, question);
      // Asked again: with an example of a complete message, made from this voucher / Tally's names.
      const ask = repeated ? cancelOffer(question, this.#example(entry, draft, masters.data)) : question;
      store.updateEntry(entry.id, { status: 'collecting', data: draft, question: ask, error: null, total: null }, this.#now());
      store.addLog(entry.id, repeated ? 'ASKED TO CANCEL' : 'ASKED', ask, this.#now());
      await this.#reply(sender, chatId, `${ask}\n\n(${entry.code})`, entry.id);
    } else if (checked.setupError) {
      store.updateEntry(entry.id, { status: 'failed', data: draft, error: checked.setupError, question: null }, this.#now());
      store.addLog(entry.id, 'FAILED', checked.setupError, this.#now());
      await this.#reply(sender, chatId, `Sorry, ${entry.code} could not be created right now. The office has been told.`, entry.id);
    } else {
      const total = this.#total(entry, draft);
      if (sender.confirm) {
        store.updateEntry(entry.id, { status: 'confirming', data: draft, question: null, error: null, total }, this.#now());
        store.addLog(entry.id, 'CONFIRM ASKED', `Total ${money(total)}`, this.#now());
        await this.#reply(sender, chatId, this.#summary(entry, draft, total), entry.id);
      } else {
        const queued = store.updateEntry(entry.id, { status: 'queued', data: draft, question: null, error: null, total }, this.#now());
        store.addLog(entry.id, 'READY', `Total ${money(total)} - creating in Tally.`, this.#now());
        await this.#queuePost(queued);
      }
    }
    this.#publish();
    // Messages that arrived while the AI was reading: read again (with the new draft).
    // (Read again after the short wait, not the queue's 1-minute wait.)
    if (store.newMessages(sender.id, chatId, member).length) {
      throw new WaitError('More messages arrived while reading: reading the chat again.', { retryAt: this.#now() + QUIET.answer });
    }
    const now = store.getEntry(entry.id);
    return `${entry.code}: ${now.status}${now.question ? ` - asked: ${now.question.split('\n')[0]}` : ''}.`;
  }

  // The company's voucher types Voucher with AI can create: [{ name, base }] in the order of
  // BASES (Sales first), read from Tally once every 10 minutes.
  async #typesOf(company) {
    const cached = this.#types.get(company.id);
    if (cached && this.#now() - cached.at < TYPES_TTL_MS) return cached.list;
    const config = this.#tally.getConfig();
    if (!config) throw new WaitError('Waiting for Tally: Tally is not configured.');
    const all = await this.#tally.source.voucherTypes(config, company.name);
    const list = all
      .map((t) => ({ name: t.name, base: baseOf(all, t.name) }))
      .filter((t) => t.base)
      .sort((a, b) => BASES.indexOf(a.base) - BASES.indexOf(b.base) || (a.name === a.base ? -1 : b.name === b.base ? 1 : a.name.localeCompare(b.name)));
    this.#types.set(company.id, { at: this.#now(), list });
    return list;
  }

  // "All voucher types": which voucher this chat wants. A reply to our question ("1", "sales")
  // is read directly; otherwise the AI reads the chat. Known -> { entry } with that type (the
  // voucher is then read as usual); not known -> the sender is asked, { done, message }.
  // One request to the AI, logged: what was sent, what came back, how long the AI took and
  // how long after the chat's last message it was read. Errors are passed on unchanged.
  async #askAi(sender, messages, { who, fresh = [], model = null, photos = 0, purpose = 'voucher' }) {
    const last = fresh.length ? Math.max(...fresh.map((m) => m.createdAt)) : null;
    const readAfter = last !== null ? Math.max(0, this.#now() - last) : null;
    const what = purpose === 'type' ? 'which voucher type' : 'voucher details';
    const ev = vaiActivity.add({
      companyId: sender.companyId,
      source: 'ai',
      title: purpose === 'type' ? 'AI request: which voucher type' : 'AI request',
      detail: [`${fresh.length} new message(s) from ${who}`, photos ? `${photos} photo(s)` : '', model ? `model ${model}` : '', readAfter !== null ? `read ${secondsText(readAfter)} after the last message` : '']
        .filter(Boolean)
        .join(' · '),
      status: 'running',
      request: aiRequestText(messages),
    });
    const started = Date.now();
    let text = '';
    try {
      text = (await this.#ai.chatJson(sender.companyId, messages)).text;
    } catch (error) {
      const offline = /cannot reach openai/i.test(error?.message ?? '');
      vaiActivity.finish(ev, {
        status: offline ? 'wait' : 'error',
        ms: Date.now() - started,
        title: offline ? 'AI not reachable' : 'AI request failed',
        detail: `${who} (${what}): ${error?.message ?? error}`,
      });
      throw error;
    }
    let said = '';
    try {
      const parsed = JSON.parse(String(text).replace(/^```(?:json)?\s*|\s*```$/g, ''));
      said = [parsed.action, parsed.voucherType || parsed.type, parsed.summary].filter(Boolean).join(' · ');
    } catch {
      said = '';
    }
    vaiActivity.finish(ev, {
      status: 'ok',
      ms: Date.now() - started,
      title: purpose === 'type' ? 'AI answer: which voucher type' : 'AI answer',
      detail: `${fresh.length} message(s) from ${who}${readAfter !== null ? ` · read ${secondsText(readAfter)} after the last message` : ''}${said ? ` → ${said.slice(0, 160)}` : ''}`,
      response: text,
    });
    return text;
  }

  async #chooseType(sender, company, chatId, member, entry, fresh) {
    const types = await this.#typesOf(company);
    const ids = fresh.map((m) => m.id);
    if (!types.length) {
      store.markMessages(ids, 'skipped');
      return { done: true, message: 'No voucher type in Tally that Voucher with AI can create.' };
    }
    const names = types.map((t) => t.name);
    let chosen = null;
    let how = 'from the message';
    if (entry?.question) {
      const text = fresh.map((m) => m.text).join(' ').trim();
      const number = text.match(/^\s*(\d{1,2})\s*\.?\s*$/);
      chosen = number ? names[Number(number[1]) - 1] ?? null : findName(names, text);
      if (chosen) how = 'the sender chose it';
    }
    if (!chosen) {
      const history = store.historyBefore(sender.id, chatId, fresh[0].id, sender.history, member);
      let answer;
      try {
        const messages = typeMessages({ types, prompt: sender.prompt, history, newMessages: fresh, today: isoDay(ymd(new Date(this.#now()))) });
        answer = parseTypeAnswer(await this.#askAi(sender, messages, { who: sender.name || chatId, fresh, purpose: 'type' }));
      } catch (error) {
        if (/cannot reach openai/i.test(error?.message ?? '')) throw new WaitError(`Waiting for OpenAI: ${error.message}`);
        throw error;
      }
      if (answer.action === 'cancel' || answer.action === 'ignore') {
        if (!entry) {
          store.markMessages(ids, 'skipped');
          return { done: true, message: answer.action === 'cancel' ? 'Nothing to cancel.' : `Not about a voucher: ${answer.summary || 'nothing to do'}.` };
        }
        store.markMessages(ids, 'used', entry.id);
        if (answer.action === 'cancel') {
          this.#cancel(entry, sender, `The AI read a cancel: ${answer.summary}`);
          return { done: true, message: `${entry.code} cancelled.` };
        }
        return { done: true, message: `${entry.code}: nothing new in these messages.` };
      }
      if (answer.action === 'type') chosen = findName(names, answer.voucherType);
      if (!chosen) {
        // Not clear: ask, with the numbered list of the types.
        if (!entry) {
          entry = store.addEntry(
            { companyId: sender.companyId, senderId: sender.id, accountId: accountOf(sender), chatId, member, voucherType: ALL_TYPES, voucherBase: ALL_TYPES },
            this.#now(),
          );
          const by = member ? ` - ${store.memberName(sender.id, chatId, member) || member}` : '';
          store.addLog(entry.id, 'STARTED', `From ${sender.name || chatId}${by}`, this.#now());
        }
        store.markMessages(ids, 'used', entry.id);
        store.addLog(entry.id, 'AI', `which voucher type: ${answer.summary || '-'}`, this.#now());
        const question = `${answer.question || 'Which voucher should be made?'}\n${names.map((n, i) => `${i + 1}. ${n}`).join('\n')}\nReply with the number or the name.`;
        store.updateEntry(entry.id, { status: 'collecting', question, error: null }, this.#now());
        store.addLog(entry.id, 'ASKED TYPE', question, this.#now());
        await this.#reply(sender, chatId, `${question}\n\n(${entry.code})`, entry.id);
        return { done: true, message: `${entry.code}: asked which voucher type.` };
      }
    }
    const base = types.find((t) => t.name === chosen).base;
    if (!entry) {
      entry = store.addEntry(
        { companyId: sender.companyId, senderId: sender.id, accountId: accountOf(sender), chatId, member, voucherType: chosen, voucherBase: base },
        this.#now(),
      );
      const by = member ? ` - ${store.memberName(sender.id, chatId, member) || member}` : '';
      store.addLog(entry.id, 'STARTED', `From ${sender.name || chatId}${by}`, this.#now());
    } else {
      entry = store.updateEntry(entry.id, { voucherType: chosen, voucherBase: base, question: null }, this.#now());
    }
    store.addLog(entry.id, 'TYPE CHOSEN', `${chosen} (${how})`, this.#now());
    return { entry };
  }

  // "Send it like this: ..." - one complete message for this voucher type, with real names.
  #example(entry, draft, masters) {
    if (familyOf(entry.voucherBase) === 'accounts') {
      const party = draft.party || masters.parties?.[0]?.name || 'ABC Traders';
      return `Send it like this: ${party} 5000 by Cash`;
    }
    const party = (draft.partyKnown && draft.party) || masters.parties?.[0]?.name || 'ABC Traders';
    const known = (draft.items ?? []).find((i) => i.known);
    const item = known ?? masters.items?.[0] ?? { name: 'Item', unit: '' };
    const qty = known?.qty > 0 ? known.qty : 4;
    const rate = known?.rate > 0 ? known.rate : 100;
    return `Send it like this: ${party}, ${item.name} ${qty}${item.unit ? ` ${item.unit}` : ' qty'}, rate ${rate}`;
  }

  // The rate of the item in the last created voucher of the same side (sales / purchase):
  // the same party first, else any party. null when it was never used.
  #lastRate(entry, itemName, party) {
    const sales = isSalesSide(entry.voucherBase);
    const key = String(itemName).toLowerCase();
    let any = null;
    for (const e of store.createdEntries(entry.companyId)) {
      if (e.id === entry.id || familyOf(e.voucherBase) === 'accounts' || isSalesSide(e.voucherBase) !== sales) continue;
      const line = (e.data?.items ?? []).find((i) => String(i.name).toLowerCase() === key && i.rate > 0);
      if (!line) continue;
      if (party && e.data?.party === party) return line.rate;
      any ??= line.rate;
    }
    return any;
  }

  #total(entry, draft) {
    return familyOf(entry.voucherBase) === 'accounts' ? entriesTotal(draft.entries ?? []) : voucherTotal(draft.items ?? []);
  }

  // What the AI sees as the current draft (names and numbers only).
  #draftForAi(data) {
    const date = data.date ? isoDay(data.date) : '';
    if (data.entries) return { date, entries: data.entries.map((e) => ({ ledger: e.ledger, type: e.type, amount: e.amount })), narration: data.narration ?? '' };
    return {
      party: data.party ?? '',
      ledger: data.ledger ?? '',
      date,
      items: (data.items ?? []).map((i) => ({ name: i.name, qty: i.qty, rate: i.rateFrom === 'message' ? i.rate : null })),
      narration: data.narration ?? '',
    };
  }

  // The AI's answer checked against Tally again -> { draft, problems[], unknownName, setupError }.
  #check(entry, answer, masters, settings, today) {
    return familyOf(entry.voucherBase) === 'accounts'
      ? this.#checkAccounts(answer, masters, today)
      : this.#checkItems(entry, answer, masters, settings, today);
  }

  #checkAccounts(answer, masters, today) {
    const problems = [];
    let unknownName = false;
    const names = (masters.ledgers ?? []).map((l) => l.name);
    const date = answer.date ? answer.date.replace(/-/g, '') : today;
    const entries = [];
    for (const e of answer.entries) {
      const name = findName(names, e.ledger);
      if (!name) {
        unknownName = true;
        const like = similarNames(names, e.ledger);
        problems.push(`Ledger "${e.ledger}" was not found in Tally.${like.length ? ` Did you mean: ${like.join(', ')}?` : ''} Please send the exact name.`);
      }
      if (!(e.amount > 0)) problems.push(`Please send the amount for ${name ?? e.ledger}.`);
      if (!e.type) problems.push(`Is ${name ?? e.ledger} debit or credit?`);
      entries.push({ ledger: name ?? e.ledger, known: Boolean(name), type: e.type, amount: e.amount });
    }
    if (entries.length < 2 && !problems.length) problems.push('Please send both sides of the entry (for example the party and Cash / which Bank).');
    if (!problems.length && entriesTotal(entries, 'Dr') !== entriesTotal(entries, 'Cr')) {
      problems.push(`Debit total ${money(entriesTotal(entries, 'Dr'))} and credit total ${money(entriesTotal(entries, 'Cr'))} do not match. Please send the correct amounts.`);
    }
    const partyNames = new Set(masters.parties.map((p) => p.name));
    const party = entries.find((e) => partyNames.has(e.ledger))?.ledger ?? entries[0]?.ledger ?? '';
    return { draft: { party, date, entries, narration: answer.narration, summary: answer.summary }, problems, unknownName, setupError: null };
  }

  #checkItems(entry, answer, masters, settings, today) {
    const sales = isSalesSide(entry.voucherBase);
    const problems = [];
    let unknownName = false;
    const partyNames = masters.parties.map((p) => p.name);
    const itemNames = masters.items.map((i) => i.name);
    const partyWord = sales ? 'customer' : 'supplier';

    let party = null;
    if (!answer.party) problems.push(`Please send the ${partyWord} (party) name.`);
    else {
      party = findName(partyNames, answer.party);
      if (!party) {
        unknownName = true;
        const like = similarNames(partyNames, answer.party);
        problems.push(`Party "${answer.party}" was not found in Tally.${like.length ? ` Did you mean: ${like.join(', ')}?` : ''} Please send the exact name.`);
      }
    }

    const date = answer.date ? answer.date.replace(/-/g, '') : today;
    const items = [];
    if (!answer.items.length) problems.push('Please send the items with quantity.');
    for (const i of answer.items) {
      const name = findName(itemNames, i.name);
      if (!name) {
        unknownName = true;
        const like = similarNames(itemNames, i.name);
        problems.push(`Item "${i.name}" was not found in Tally.${like.length ? ` Did you mean: ${like.join(', ')}?` : ''}`);
        items.push({ name: i.name, known: false, qty: i.qty, rate: i.rate, unit: '', rateFrom: i.rate ? 'message' : null });
        continue;
      }
      const item = masters.items.find((x) => x.name === name);
      let rate = i.rate != null && i.rate > 0 ? i.rate : null;
      let rateFrom = rate ? 'message' : null;
      if (rate == null) {
        rate = rateOn(sales ? item.prices : item.costs, date);
        if (rate != null) rateFrom = 'tally';
      }
      // Not in Tally either: the rate of the last voucher with this item (no need to ask again;
      // the sender sees it in the summary and can send another rate).
      if (rate == null) {
        rate = this.#lastRate(entry, name, party);
        if (rate != null) rateFrom = 'last';
      }
      if (!(i.qty > 0)) problems.push(`Please send the quantity of ${name}.`);
      if (rate == null) problems.push(`Please send the rate of ${name}.`);
      items.push({ name, known: true, qty: i.qty, rate, unit: item.unit, rateFrom });
    }

    // Sales / purchase ledger: the AI chooses from Tally's list (checked here); only one -> that one.
    const what = sales ? 'sales' : 'purchase';
    const ledgers = sales ? masters.salesLedgers : masters.purchaseLedgers;
    const chosen = sales ? settings.salesLedger : settings.purchaseLedger;
    let ledger = chosen || findName(ledgers, answer.ledger) || (ledgers.length === 1 ? ledgers[0] : null);
    let setupError = null;
    if (!ledgers.length && !chosen) setupError = `Tally has no ${sales ? 'Sales' : 'Purchase'} Accounts ledger. Create one in Tally.`;
    else if (!ledger) {
      problems.push(`Which ${what} ledger should be used: ${ledgers.slice(0, 8).join(', ')}${ledgers.length > 8 ? ' ...' : ''}?`);
      ledger = null;
    }
    return {
      draft: { party: party ?? answer.party, partyKnown: Boolean(party), date, items, narration: answer.narration, ledger, summary: answer.summary },
      problems,
      unknownName,
      setupError,
    };
  }

  #summary(entry, draft, total) {
    if (draft.entries) {
      return [
        `Please check ${entry.code}:`,
        `${entry.voucherType}`,
        `Date: ${showDate(draft.date)}`,
        ...draft.entries.map((e) => `${e.type} ${e.ledger}: ${money(e.amount)}`),
        `Total: ${money(total)}`,
        '',
        'Reply OK to create it, send the changes, or CANCEL.',
      ].join('\n');
    }
    const lines = draft.items.map((l, n) => `${n + 1}. ${l.name} ${l.qty}${l.unit ? ` ${l.unit}` : ''} × ${money(l.rate)} = ${money(lineAmount(l))}${l.rateFrom === 'last' ? ' (last rate)' : ''}`);
    const lastRate = draft.items.some((l) => l.rateFrom === 'last');
    return [
      `Please check ${entry.code}:`,
      `${entry.voucherType} – ${draft.party}`,
      `Date: ${showDate(draft.date)}`,
      ...lines,
      `Total: ${money(total)}`,
      '',
      `Reply OK to create it, send the changes${lastRate ? ' (for example another rate)' : ''}, or CANCEL.`,
    ].join('\n');
  }

  async #post({ entryId }, job) {
    const entry = store.getEntry(entryId);
    if (!entry) return 'Skipped: the entry no longer exists.';
    const postable = (d) => Boolean(d && (d.entries?.length >= 2 || (d.items?.length && d.ledger)));
    if (entry.status !== 'queued' && !(entry.status === 'failed' && postable(entry.data))) {
      return `Skipped: ${entry.code} is ${entry.status}.`;
    }
    const company = getCompany(entry.companyId);
    if (!company) throw new PermanentError('The company was removed from the app.');
    const config = this.#tally.getConfig();
    if (!config) throw new WaitError('Waiting for Tally: Tally is not configured.');
    const sender = store.getSender(entry.senderId);
    const settings = store.getSettings(entry.companyId);
    const d = entry.data;
    const items = familyOf(entry.voucherBase) !== 'accounts';
    const ledger = items ? (isSalesSide(entry.voucherBase) ? settings.salesLedger : settings.purchaseLedger) || d.ledger : null;
    // The sender's CURRENT "Create as" setting (changed after the draft was made? the new one counts).
    const createAs = canBeOptional(entry.voucherBase) ? sender?.createAs ?? d.createAs ?? 'optional' : 'regular';

    // An earlier try may have created it just before the app closed: never create it twice.
    if (entry.postStartedAt) {
      const existing = await this.#tally.source.byReference(config, company.name, entry.code, d.date);
      if (existing) return this.#created(entry, sender, existing.masterId, existing.voucherNumber, 'Found in Tally (created by the earlier try).', existing.isOptional);
    }
    store.updateEntry(entry.id, { postStartedAt: this.#now() }, this.#now());
    const voucher = {
      voucherType: entry.voucherType,
      base: entry.voucherBase,
      date: d.date,
      party: d.party,
      ledger,
      lines: items ? d.items.map((i) => ({ name: i.name, qty: i.qty, unit: i.unit, rate: i.rate })) : [],
      entries: items ? [] : d.entries.map((e) => ({ ledger: e.ledger, type: e.type, amount: e.amount })),
      optional: createAs !== 'regular',
      // Godown: picked from Tally, never asked (null = "Main Location", as before).
      godown: items ? (await this.#mastersOf(company)).data.godown : null,
      narration: [d.narration, `From WhatsApp (${entry.code})`].filter(Boolean).join(' - '),
      code: entry.code,
    };
    try {
      const result = await this.#tally.source.create(config, company.name, voucher);
      const { masterId, number, optional } = await this.#readBack(entry, company.name, config, result.lastMasterId, voucher);
      return this.#created(entry, sender, masterId, number, null, optional);
    } catch (error) {
      if (isConnectionProblem(error)) throw error;
      // Tally refused it (a name, a date ...): not Failed at once - the AI reads
      // Tally's reason and asks the sender, if the sender can fix it (at most twice).
      const refused = error?.message?.match(/^Tally did not create the voucher: ([\s\S]+)$/)?.[1]?.trim();
      if (refused && sender && (d.rejections ?? 0) < MAX_TALLY_ASKS) {
        const data = { ...d, tallyError: refused, rejections: (d.rejections ?? 0) + 1 };
        store.updateEntry(entry.id, { status: 'collecting', data, error: error.message, question: null, total: null }, this.#now());
        store.addLog(entry.id, 'TALLY REFUSED', `${refused} - the AI checks if the sender can fix it.`, this.#now());
        this.#queueRefused(entry);
        this.#publish();
        return `Tally refused ${entry.code}: ${refused} - asking the sender.`;
      }
      const attempt = (job?.attempts ?? 0) + 1;
      // Tally refused it and the sender cannot fix it (any more): the same voucher would be
      // refused again - Failed now.
      const last = Boolean(refused) || error instanceof PermanentError || job?.inline || attempt >= qstore.getSettings().maxAttempts;
      store.updateEntry(entry.id, { error: error.message, ...(last ? { status: 'failed' } : {}) }, this.#now());
      store.addLog(entry.id, last ? 'FAILED' : 'ERROR', error.message, this.#now());
      if (last && sender) await this.#reply(sender, entry.chatId, `Sorry, ${entry.code} could not be created in Tally. The office will check it.`, entry.id);
      this.#publish();
      // Refused by Tally: not tried again by the queue (it would be refused again).
      throw refused ? new PermanentError(error.message) : error;
    }
  }

  // Tally refused the voucher: the AI reads Tally's reason. The sender can fix it (a name,
  // a quantity, a date ...) -> one question; the sender's answer continues the same voucher (it
  // sees Tally's reason) and it is created again. Only the office can fix it -> Failed and the
  // sender is told, as before.
  async #refused({ entryId }) {
    const entry = store.getEntry(entryId);
    if (!entry || entry.status !== 'collecting' || !entry.data?.tallyError) return 'Skipped: nothing to ask.';
    const sender = store.getSender(entry.senderId);
    const company = getCompany(entry.companyId);
    if (!sender || !company) return 'Skipped: the sender or company was removed.';
    const failed = async (why) => {
      store.updateEntry(entry.id, { status: 'failed', question: null }, this.#now());
      store.addLog(entry.id, 'FAILED', why, this.#now());
      await this.#reply(sender, entry.chatId, `Sorry, ${entry.code} could not be created in Tally. The office will check it.`, entry.id);
      this.#publish();
      return `${entry.code}: ${why}`;
    };
    let answer;
    try {
      const keyInfo = await this.#ai.get(entry.companyId);
      if (!keyInfo?.apiKey?.saved) return failed(`Tally refused it (${entry.data.tallyError}); no OpenAI API key to ask the sender.`);
      const messages = rejectionMessages({
        voucherType: entry.voucherType,
        error: entry.data.tallyError,
        draft: this.#draftForAi(entry.data),
        chat: store.entryMessages(entry.id).slice(-8),
      });
      answer = parseRejectionAnswer(await this.#askAi(sender, messages, { who: sender.name || entry.chatId, model: keyInfo?.model?.name, purpose: 'refused' }));
    } catch (error) {
      if (isConnectionProblem(error) || /cannot reach openai/i.test(error?.message ?? '')) throw error;
      return failed(`Tally refused it (${entry.data.tallyError}); the AI could not be asked: ${error.message}`);
    }
    if (answer.action !== 'ask') return failed(`Tally refused it: ${entry.data.tallyError}${answer.reason ? ` (only the office can fix it: ${answer.reason})` : ''}`);
    store.updateEntry(entry.id, { question: answer.question }, this.#now());
    store.addLog(entry.id, 'ASKED', `${answer.question} (Tally: ${entry.data.tallyError})`, this.#now());
    await this.#reply(sender, entry.chatId, `${answer.question}\n\n(${entry.code})`, entry.id);
    this.#publish();
    return `${entry.code}: Tally refused it - the sender was asked: ${answer.question.split('\n')[0]}`;
  }

  // After the voucher is created: its number, and whether it really is Optional. When
  // Optional was asked for but Tally saved it as Regular, the same voucher is altered to
  // Optional (only the optional tags, like Ctrl+L). Problems here never undo the creation.
  async #readBack(entry, companyName, config, lastMasterId, voucher) {
    const src = this.#tally.source;
    const read = async () => {
      let v = null;
      try {
        if (lastMasterId) v = await src.byMasterId(config, companyName, lastMasterId, voucher.date);
        if (!v) v = await src.byReference(config, companyName, entry.code, voucher.date);
      } catch {
        v = null;
      }
      return v;
    };
    let found = await read();
    const masterId = found?.masterId ?? lastMasterId ?? null;
    let optional = voucher.optional;
    if (voucher.optional && found && !found.isOptional) {
      try {
        await src.makeOptional(config, companyName, { masterId, date: voucher.date, voucherType: voucher.voucherType });
        found = (await read()) ?? found;
        optional = Boolean(found.isOptional);
        store.addLog(
          entry.id,
          optional ? 'OPTIONAL' : 'WARNING',
          optional ? 'Tally saved it as Regular; changed to Optional.' : 'Tally kept the voucher Regular (Optional was asked for).',
          this.#now(),
        );
      } catch (error) {
        optional = false;
        store.addLog(entry.id, 'WARNING', `Created as Regular: could not make it Optional (${error.message})`, this.#now());
      }
    }
    return { masterId, number: found?.voucherNumber || null, optional };
  }

  async #created(entry, sender, masterId, voucherNumber, note = null, optional = null) {
    store.updateEntry(entry.id, { status: 'created', tallyMasterId: masterId ?? null, voucherNumber: voucherNumber || null, error: null }, this.#now());
    store.addLog(entry.id, 'CREATED', note ?? `${entry.voucherType}${voucherNumber ? ` no. ${voucherNumber}` : ''} created in Tally.`, this.#now());
    if (sender) {
      const opt = canBeOptional(entry.voucherBase) && (optional ?? (entry.data.createAs ?? 'optional') !== 'regular');
      const text = `✅ ${entry.code}: ${entry.voucherType}${voucherNumber ? ` no. ${voucherNumber}` : ''} created in Tally${entry.data.party ? ` for ${entry.data.party}` : ''}, total ${money(entry.total ?? this.#total(entry, entry.data))}.${
        opt ? '\n(Optional voucher – it becomes final after approval.)' : ''
      }`;
      if (this.#tallyPdf && this.#pdfDir && masterId) {
        await this.#queue.submit({
          kind: 'vai.pdf',
          companyId: entry.companyId,
          feature: FEATURE,
          title: `Voucher with AI: PDF of ${entry.code} to ${sender.name || entry.chatId}`,
          payload: { entryId: entry.id, text },
          dedupeKey: `vai.pdf:${entry.id}`,
        });
      } else {
        await this.#reply(sender, entry.chatId, text, entry.id);
      }
    }
    this.#publish();
    return `${entry.code} created in Tally${voucherNumber ? ` (no. ${voucherNumber})` : ''}.`;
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
      defaultPrompts: Object.fromEntries([...BASES, ALL_TYPES].map((b) => [b, defaultPromptFor(b)])),
      defaultHistory: DEFAULT_HISTORY,
      bases: BASES.map((b) => ({ name: b, family: KINDS[b].family, canBeOptional: canBeOptional(b) })),
      // "Received on" is automatic: the company's one WhatsApp number (like Voucher Approval).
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
    const patch = {};
    if ('enabled' in input) patch.enabled = input.enabled === true;
    store.saveSettings(companyId, patch, this.#now());
    this.#publish();
    return this.getConfig(companyId);
  }

  async saveSender(companyId, input = {}) {
    requireCompany(companyId);
    const id = input.id ? Number(input.id) : null;
    if (id && store.getSender(id)?.companyId !== companyId) throw new VaiError('Sender not found.');
    const kind = input.kind === 'group' ? 'group' : input.kind === 'number' ? 'number' : null;
    if (!kind) throw new VaiError('Who will send: choose Number or Group.');
    let target;
    if (kind === 'number') {
      target = normalizePhone(input.target);
      if (!target) throw new VaiError('Enter a valid mobile number, e.g. +91 98765 43210.');
    } else {
      target = String(input.target ?? '').trim();
      if (!GROUP_JID.test(target)) throw new VaiError('Choose a WhatsApp group.');
    }
    const name = String(input.name ?? '').trim().slice(0, LIMITS.nameMax);
    // "Received on" is automatic: the company's one WhatsApp number, whatever is sent.
    const accountId = companyNumberId(companyId);
    const account = accountId ? getAccount(accountId) : null;
    if (!account) throw new VaiError('No WhatsApp number is linked to this company: connect one first (3. Connect WhatsApp).');
    if (kind === 'number' && normalizePhone(account.phoneNumber) === target) {
      throw new VaiError('The sender cannot be the receiving WhatsApp number itself.');
    }
    const all = input.voucherBase === ALL_TYPES || input.voucherType === ALL_TYPES;
    const voucherType = all ? ALL_TYPES : String(input.voucherType ?? '').trim();
    if (!voucherType) throw new VaiError('Choose the voucher type.');
    if (all) input = { ...input, voucherBase: ALL_TYPES };
    else if (!BASES.includes(input.voucherBase)) {
      throw new VaiError(`"${voucherType}" cannot be created by Voucher with AI (stock-only and payroll types are not supported). Choose another voucher type.`);
    }
    if (input.createAs !== undefined && !['optional', 'regular'].includes(input.createAs)) throw new VaiError('Create as: choose Optional or Regular.');
    let prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
    if (prompt === defaultPromptFor(input.voucherBase).trim()) prompt = ''; // unchanged = the default (follows app updates)
    if (prompt.length > LIMITS.promptMax) throw new VaiError(`Custom prompt: at most ${LIMITS.promptMax} characters.`);
    const history = input.history === undefined || input.history === null || input.history === '' ? DEFAULT_HISTORY : Number(input.history);
    if (!Number.isInteger(history) || history < LIMITS.historyMin || history > LIMITS.historyMax) {
      throw new VaiError(`Chat history must be a whole number from ${LIMITS.historyMin} to ${LIMITS.historyMax}.`);
    }
    const existing = store.findSender(companyId, kind, target);
    if (existing && existing.id !== id) throw new VaiError(`This ${kind === 'group' ? 'group' : 'number'} is already in the list${existing.name ? ` (${existing.name})` : ''}.`);
    store.saveSender(
      companyId,
      id,
      {
        kind,
        target,
        name,
        accountId: account.id,
        enabled: input.enabled !== false,
        voucherType,
        voucherBase: input.voucherBase,
        prompt: prompt || null,
        history,
        confirm: input.confirm !== false,
        // "All": Optional / Regular for the types that can be Optional (orders etc. are always Regular).
        createAs: input.createAs === 'regular' || (!all && !canBeOptional(input.voucherBase)) ? 'regular' : 'optional',
      },
      this.#now(),
    );
    this.#publish();
    return this.getConfig(companyId);
  }

  async deleteSender(companyId, senderId) {
    requireCompany(companyId);
    if (store.getSender(Number(senderId))?.companyId !== companyId) throw new VaiError('Sender not found.');
    store.deleteSender(Number(senderId));
    this.#publish();
    return this.getConfig(companyId);
  }

  // All voucher types of the company: [{ name, base, supported }] (base null = cannot be created here).
  async listVoucherTypes(companyId) {
    const company = requireCompany(companyId);
    const config = this.#tally.getConfig();
    if (!config) throw new VaiError('Connect to Tally first (License page: Tally URL).');
    const types = await this.#tally.source.voucherTypes(config, company.name);
    return types.map((t) => {
      const base = baseOf(types, t.name);
      return { name: t.name, base, supported: Boolean(base) };
    });
  }

  async listLedgers(companyId) {
    const company = requireCompany(companyId);
    if (!this.#tally.getConfig()) throw new VaiError('Connect to Tally first (License page: Tally URL).');
    const { data } = await this.#mastersOf(company, { fresh: true });
    return { salesLedgers: data.salesLedgers, purchaseLedgers: data.purchaseLedgers, parties: data.parties.length, items: data.items.length };
  }

  async listGroups(companyId, accountId) {
    requireCompany(companyId);
    const account = getAccount(accountId ?? '');
    if (account?.companyId !== companyId) throw new VaiError('Choose a WhatsApp number of this company first.');
    let socket = null;
    try {
      socket = this.#whatsapp.getSocket(account.id);
    } catch {
      socket = null;
    }
    if (!socket) throw new VaiError(`${accountLabel(account)} is not connected, so its WhatsApp groups cannot be read.`);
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
    // In a group: "Group name · member name", so each member's voucher is clear.
    const nameOf = (e) => {
      const base = names.get(e.senderId) ?? 'Removed sender';
      return e.member ? `${base} · ${store.memberName(e.senderId, e.chatId, e.member) || e.member}` : base;
    };
    return { total, page: p, pageSize: size, rows: rows.map((e) => ({ ...e, senderName: nameOf(e) })) };
  }

  getEntry(companyId, entryId) {
    requireCompany(companyId);
    const entry = store.getEntry(Number(entryId));
    if (!entry || entry.companyId !== companyId) throw new VaiError('Entry not found.');
    const sender = store.getSender(entry.senderId);
    const by = entry.member ? ` · ${store.memberName(entry.senderId, entry.chatId, entry.member) || entry.member}` : '';
    return { ...entry, senderName: `${sender ? sender.name || sender.target : 'Removed sender'}${by}`, messages: store.entryMessages(entry.id), log: store.listLog(entry.id) };
  }

  cancelEntry(companyId, entryId) {
    requireCompany(companyId);
    const entry = store.getEntry(Number(entryId));
    if (!entry || entry.companyId !== companyId) throw new VaiError('Entry not found.');
    if (!['collecting', 'confirming', 'queued'].includes(entry.status)) throw new VaiError(`${entry.code} is ${entry.status} and cannot be cancelled.`);
    if (entry.status === 'queued' && entry.postStartedAt) throw new VaiError(`${entry.code} is being created in Tally right now.`);
    this.#cancel(entry, store.getSender(entry.senderId), 'Cancelled from the app.');
    return this.getEntry(companyId, entry.id);
  }

  // Removed companies: turned off only. Settings, senders and entries are kept and come
  // back (off) when the same company is added again.
  // ---------------------------------------------------------------- activity log

  // One list, newest first: WhatsApp messages (received / not read / answers), AI requests,
  // Tally requests and the vouchers' steps (created, failed, cancelled ...).
  activityLog(companyId) {
    const company = getCompany(companyId);
    const rows = [
      ...vaiActivity.list(companyId).map((e) => ({ key: `e${e.id}`, ref: { kind: 'event', id: e.id }, at: e.at, source: e.source, title: e.title, detail: e.detail, status: e.status, voucher: null, ms: e.ms, hasBody: e.hasBody })),
      ...vaiTallyLog.list({ company: company?.name ?? null }).map((e) => ({
        key: `t${e.id}`,
        ref: { kind: 'tally', id: e.id },
        at: e.at,
        source: 'tally',
        title: e.name,
        detail: [e.kind, e.requestId].filter(Boolean).join(' · '),
        voucher: null,
        result: e.error || e.summary,
        status: e.status,
        ms: e.ms,
        bytes: e.bytes,
        hasBody: true,
      })),
      ...store.listCompanyLog(companyId, { limit: 300 }).map((l) => ({
        key: `v${l.id}`,
        ref: null,
        at: l.at,
        source: 'voucher',
        title: VOUCHER_STEP[l.action]?.title ?? l.action,
        detail: [l.code, l.voucherType].filter(Boolean).join(' ') + (l.detail ? ` - ${l.detail}` : ''),
        status: VOUCHER_STEP[l.action]?.status ?? 'idle',
        voucher: { code: l.code, type: l.voucherType || '', number: l.voucherNumber || '' },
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
      const e = vaiTallyLog.get(ref.id);
      return e ? { request: e.request, response: e.response, url: e.url, company: e.company, filter: e.filter, error: e.error } : null;
    }
    const e = vaiActivity.get(ref?.id);
    return e ? { request: e.request, response: e.response } : null;
  }

  // Clears the kept requests and messages; the vouchers' own steps are only hidden on the screen.
  clearActivity(companyId) {
    vaiActivity.clear(companyId);
    vaiTallyLog.clear();
  }

  pruneCompanies() {
    const ids = new Set(listCompanies().map((c) => c.id));
    for (const companyId of store.enabledCompanyIds()) {
      if (!ids.has(companyId)) store.saveSettings(companyId, { enabled: false }, this.#now());
    }
  }
}

export const voucherAiService = new VoucherAiService();
