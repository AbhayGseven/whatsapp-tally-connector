// The approval flow: new vouchers -> approvals, WhatsApp sending, replies,
// posting to Tally. Every status change goes through stateMachine.transition().
//
// Never throws to its callers for Tally / WhatsApp problems: they are stored on
// the approval (error) and in the log, and retried by the scheduler.
import fs from 'node:fs';
import path from 'node:path';
import { getAccount, getCompany } from '../database.js';
import { TallyError } from '../tallyApi.js';
import * as store from './store.js';
import { matchRule } from './rules.js';
import { STATUS as S, PENDING_STATUSES, levelOf, startStatus, transition, TransitionError } from './stateMachine.js';
import { parseReply } from './replyParser.js';
import { money } from './pdf.js';
import { companyNumberId } from './companyNumber.js';

const TALLY_PDF_NOTE = "PDF: Tally's original invoice print.";

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// 12-Dec-2026 (date only, no time).
const dayText = (ms) => {
  const d = new Date(ms);
  return `${String(d.getDate()).padStart(2, '0')}-${MONTHS[d.getMonth()]}-${d.getFullYear()}`;
};

// The lines written in the voucher's narration in Tally when an approval is posted
// (or rejected), one per answer (Checker, then Approver), below the old narration:
//   Checked: abhishek - 9651292995 - yes rate ok - 12-Dec-2026
//   Approved: Test approval group 01 - 9651292995 - yes - 12-Dec-2026
//   Rejected: naman - 9625441390 - no rate galat hai - 12-Dec-2026
// A person: their name and number; a group: the group's name and the number of the
// member who answered. Then the reply as written (without the approval ID; an emoji
// answer is written as YES / NO), then the date (no time). Plain "-" only: Tally
// does not show "–" or emoji correctly.
// The reply as written, e.g. "yes rate ok" / "No, rate is wrong" (at most 120 characters).
function replyText(answer) {
  const words = String(answer.rawText ?? '').replace(/\bAPR[\s-]?\d{1,9}\b/gi, ' ').replace(/[*_~]/g, ' ').trim().split(/\s+/).filter(Boolean);
  // 👍 / ✅ / ❌ ... as the answer: YES / NO.
  if (!words.length || /[^\x00-\x7F]/.test(words[0])) words[0] = answer.action === 'NO' ? 'NO' : 'YES';
  return words.join(' ').slice(0, 120);
}
const shortPhone = (n) => (/^91\d{10}$/.test(String(n ?? '')) ? String(n).slice(2) : String(n ?? ''));
export function approvalLines(approval, log) {
  const lines = [];
  for (const level of ['checker', 'approver']) {
    const answer = log.filter((l) => l.level === level && (l.action === 'YES' || l.action === 'NO')).at(-1);
    if (!answer) continue;
    const target = approval[level];
    const number = shortPhone(target?.type === 'number' ? target.value : answer.actorNumber);
    const parts = [target?.name, number, replyText(answer), dayText(answer.createdAt)].filter(Boolean);
    const label = answer.action === 'NO' ? 'Rejected' : level === 'checker' ? 'Checked' : 'Approved';
    lines.push(`${label}: ${parts.join(' - ')}`);
  }
  return lines;
}

const plainLines = (text) => String(text ?? '').replace(/\r\n?/g, '\n').replace(/\s+$/, '');
// Does the narration already end with this approval's lines? (Written by an earlier attempt.)
export function hasApprovalLines(narration, approval, log) {
  const lines = approvalLines(approval, log);
  return lines.length > 0 && plainLines(narration).endsWith(lines.join('\n'));
}

// The new narration: the old one, then this approval's lines on new lines. null (the
// narration is not sent, left as it is) when there is no answer in the log or the lines
// are already there.
export function approvalNarration(approval, oldNarration, log) {
  const lines = approvalLines(approval, log);
  if (!lines.length || hasApprovalLines(oldNarration, approval, log)) return null;
  return [plainLines(oldNarration), ...lines].filter(Boolean).join('\n');
}

export const ACTIVE_STATUSES = Object.freeze([S.PENDING_CHECKER, S.PENDING_APPROVER, S.APPROVED, S.POST_FAILED]);

// Sent with the voucher PDF. The voucher details are in the PDF itself.
export const DEFAULT_TEMPLATE = 'Approval needed ({level})\nID: {id}\nPlease reply with YES or NO for approval.';

const LEVEL_LABEL = { checker: 'Checker', approver: 'Approver' };

export function renderCaption(template, approval) {
  const values = {
    level: LEVEL_LABEL[levelOf(approval.status)] ?? '',
    id: approval.code,
    voucher_id: approval.voucherUid ?? '',
    type: approval.voucherType ?? '',
    number: approval.voucherNo ?? '',
    date: approval.voucherDate ?? '',
    party: approval.party || '-',
    amount: money(approval.amount),
  };
  return (template || DEFAULT_TEMPLATE).replace(/\{(\w+)\}/g, (all, key) => (key in values ? values[key] : all));
}

const errorText = (error) => (error instanceof Error ? error.message : String(error));

// Texts only the app itself sends (a person never answers like this). Read on another
// connected number they must never trigger an answer, or two numbers loop forever.
const OWN_MESSAGE = [
  /^\s*Reply YES or NO for APR-\d+/i,
  /^\s*Approval needed \(/i, // the standard caption
  /^\s*Reminder\s*\n/i, // a reminder caption
  /^\s*APR-\d+ is cancelled:/i,
  /^\s*APR-\d+ approved\. Sent to Approver\./i,
  /\nStill waiting: APR-\d+/i,
];
export const isOwnMessage = (text) => OWN_MESSAGE.some((re) => re.test(String(text ?? '')));

// "Reply YES or NO for ..." at most once per approval and chat in this time.
const ASK_AGAIN_MS = 10 * 60_000;

export class ApprovalFlow {
  #asked = new Map(); // `${approvalId}|${chatId}` -> when "Reply YES or NO" was last sent

  // ctx: { source (createVoucherSource), getTallyConfig, whatsapp, tallyPdf, pdfDir, onChange }
  constructor(ctx) {
    this.ctx = ctx;
  }

  #changed() {
    try {
      this.ctx.onChange?.();
    } catch {
      // UI refresh only
    }
  }

  #config() {
    const config = this.ctx.getTallyConfig();
    if (!config) throw new TallyError('Tally is not configured.');
    return config;
  }

  // The WhatsApp number an approval is sent from: the one it was first sent from
  // (all its messages stay on one number), else its rule's "Send approvals from",
  // (older data only: the company-level number once set in Voucher Approval settings).
  // One WhatsApp number per company. An approval already sent stays on the number it was
  // sent from while that number is still this company's linked number (the replies come
  // back there); otherwise - not sent yet, or that number was logged out - the company's
  // number is used.
  #senderId(approval) {
    const own = approval.senderSessionId ? getAccount(approval.senderSessionId) : null;
    if (approval.senderNumber && own && own.companyId === approval.companyId && own.phoneNumber) return approval.senderSessionId;
    return companyNumberId(approval.companyId);
  }

  // The WhatsApp number this approval's messages go from now (the queue waits for it).
  senderOf(approval) {
    return approval ? this.#senderId(approval) : null;
  }

  #socket(approval) {
    const senderSessionId = this.#senderId(approval);
    if (!senderSessionId) throw new Error('No sending WhatsApp number: set "Send approvals from" in the approval rule.');
    let socket = null;
    try {
      socket = this.ctx.whatsapp.getSocket(senderSessionId);
    } catch {
      socket = null;
    }
    if (!socket) throw new Error('The sending WhatsApp number is not connected.');
    const phone = getAccount(senderSessionId)?.phoneNumber;
    return { socket, senderSessionId, senderNumber: phone ? String(phone).replace(/^\+/, '') : null };
  }

  // Message text: the rule's own, else the standard text (the old company-level text
  // only when the rule no longer exists).
  #template(approval) {
    const rule = approval.ruleId ? store.getRule(approval.ruleId) : null;
    return rule ? rule.messageTemplate : store.getSettings(approval.companyId).messageTemplate;
  }

  // ---------------------------------------------------------------- new / changed vouchers

  // One voucher from a Tally scan. Returns what happened (for tests and logs).
  // recheck: a voucher whose latest approval is NO_RULE is matched again even
  // though Tally did not change it (a rule was added after it was scanned).
  // restart: start a new round for a voucher whose latest approval is finished
  // (Rejected / Cancelled / No rule) - used to send the same voucher again.
  async processVoucher(company, voucher, rules, { recheck = false, restart = false } = {}) {
    const existing = store.latestForGuid(company.id, voucher.guid);
    const recheckNoRule = recheck && existing?.status === S.NO_RULE;
    const restartFinished = restart && [S.REJECTED, S.CANCELLED, S.NO_RULE].includes(existing?.status);
    if (existing && existing.alterId >= voucher.alterId && !recheckNoRule && !restartFinished) return 'unchanged';
    if ((recheckNoRule || restartFinished) && !matchRule(rules, voucher)) return 'still_no_rule';
    const live = voucher.isOptional && !voucher.isCancelled && !voucher.isDeleted;

    // Approved by both, and the voucher is now Regular in Tally (posted by this
    // app, or approved inside Tally): that is a completed approval, not a cancel.
    const approvedNowRegular =
      existing && [S.APPROVED, S.POST_FAILED].includes(existing.status) && !voucher.isOptional && !voucher.isCancelled && !voucher.isDeleted;
    if (approvedNowRegular) {
      transition(existing.id, existing.status, S.POSTED);
      store.setPostFlags(existing.id, { autoRetry: false, blocked: false });
      store.addLog(existing.id, { level: 'system', action: 'POSTED', rawText: 'The voucher is Regular in Tally.' });
      this.#changed();
      return 'unchanged';
    }
    if (existing && ACTIVE_STATUSES.includes(existing.status)) {
      const reason = live
        ? 'The voucher was edited in Tally. A new approval has been started.'
        : voucher.isCancelled
          ? 'The voucher was cancelled in Tally.'
          : 'The voucher is no longer Optional in Tally.';
      await this.cancel(existing, reason, { notify: true });
      if (!live) return 'cancelled';
    }
    // A finished approval's voucher changed but is not Optional (e.g. our own
    // posting made it Regular): nothing to do.
    if (!live) return 'ignored';

    const rule = matchRule(rules, voucher);
    const status = startStatus(rule);
    const contact = (type, value, name) => (type ? { type, value, name } : null);
    const approval = store.insertApproval({
      companyId: company.id,
      guid: voucher.guid,
      alterId: voucher.alterId,
      voucherType: voucher.voucherType,
      voucherNo: voucher.voucherNo,
      voucherDate: voucher.date,
      party: voucher.party,
      amount: voucher.amount,
      ruleId: rule?.id ?? null,
      status,
      checker: rule ? contact(rule.checkerType, rule.checkerValue, rule.checkerName) : null,
      approver: rule ? contact(rule.approverType, rule.approverValue, rule.approverName) : null,
      senderSessionId: companyNumberId(company.id), // the company's one WhatsApp number
      error: rule ? null : `No rule covers ${voucher.voucherType} for ${money(voucher.amount)}.`,
    });
    if (status === S.NO_RULE) {
      store.addLog(approval.id, { action: 'NO_RULE', rawText: approval.error });
      this.#changed();
      return 'no_rule';
    }
    try {
      await this.#makePdf(approval, company, voucher);
    } catch (error) {
      store.setError(approval.id, `PDF: ${errorText(error)}`);
    }
    await this.queueSend(approval.id);
    return 'created';
  }

  // Only Tally's original invoice print is ever sent (read from TallyPrime over
  // the API). If Tally cannot give it (closed / busy) this throws: nothing is
  // sent, and the approval is sent at the next scan once Tally answers.
  async #makePdf(approval, company, voucher) {
    const file = path.join(this.ctx.pdfDir, `${approval.code}.pdf`);
    try {
      await this.ctx.tallyPdf.export(this.#config(), company.name, voucher, file);
    } catch (error) {
      throw new Error(`Tally's invoice print could not be read: ${errorText(error)}`);
    }
    store.setPdfPath(approval.id, file);
    store.addLog(approval.id, { level: 'system', action: 'PDF', rawText: TALLY_PDF_NOTE });
    return file;
  }

  // Was this approval's saved PDF made from Tally's print? (Older approvals may
  // have an app-made PDF: those are replaced by Tally's print before sending.)
  #hasTallyPdf(approval) {
    if (!approval.pdfPath || !fs.existsSync(approval.pdfPath)) return false;
    const last = store.listLog(approval.id).filter((l) => l.action === 'PDF').at(-1);
    return Boolean(last?.rawText?.startsWith("PDF: Tally's original") || last?.rawText?.startsWith("PDF: Tally's own invoice print"));
  }

  async #ensurePdf(approval, company) {
    if (this.#hasTallyPdf(approval)) return approval.pdfPath;
    const voucher = await this.ctx.source.full(this.#config(), company.name, approval.guid, { voucherType: approval.voucherType });
    if (!voucher) throw new Error('The voucher no longer exists in Tally.');
    return this.#makePdf(approval, company, voucher);
  }

  // ---------------------------------------------------------------- sending

  // Sends the voucher to the person/group of the current level. Throws on failure.
  async send(approval, { reminder = false } = {}) {
    if (!PENDING_STATUSES.includes(approval.status)) throw new Error(`${approval.code} is ${approval.status}; nothing to send.`);
    const level = levelOf(approval.status);
    const target = approval[level];
    if (!target) throw new Error(`No ${LEVEL_LABEL[level]} is set for ${approval.code}.`);
    const company = getCompany(approval.companyId);
    if (!company) throw new Error('Company not found.');
    const { socket, senderSessionId, senderNumber } = this.#socket(approval);
    const pdf = await this.#ensurePdf(approval, company);

    let jid = target.value;
    if (target.type === 'number') {
      const [found] = (await socket.onWhatsApp(target.value)) ?? [];
      if (!found?.exists) throw new Error(`+${target.value} is not on WhatsApp.`);
      jid = found.jid;
    }
    const caption = renderCaption(this.#template(approval), approval);
    const fileName = `${approval.code} ${approval.voucherType ?? ''} ${approval.voucherNo ?? ''}`.trim().replace(/[\\/:*?"<>|]/g, '-');
    const sent = await socket.sendMessage(jid, {
      document: fs.readFileSync(pdf),
      mimetype: 'application/pdf',
      fileName: `${fileName}.pdf`,
      caption: reminder ? `Reminder\n${caption}` : caption,
    });
    store.addLog(approval.id, {
      level,
      action: reminder ? 'REMINDER' : 'SENT',
      actorNumber: target.type === 'number' ? target.value : null,
      chatId: jid,
      waMessageId: sent?.key?.id ?? null,
      rawText: caption,
      senderNumber,
    });
    if (approval.senderSessionId !== senderSessionId || approval.senderNumber !== senderNumber) {
      store.setSender(approval.id, senderSessionId, senderNumber);
    }
    store.setError(approval.id, null);
    this.#changed();
  }

  // A rule was edited: its waiting approvals take the new Checker / Approver and
  // "Send approvals from". Whoever already answered is kept (an approval with the
  // Approver keeps its Checker). If the person/group or number of the current level
  // changed, the voucher is sent again now - to the new one, from the new number.
  async applyRuleChange(rule) {
    if (!rule?.active) return 0;
    const contact = (type, value, name) => (type ? { type, value, name } : null);
    const checker = contact(rule.checkerType, rule.checkerValue, rule.checkerName);
    const approver = contact(rule.approverType, rule.approverValue, rule.approverName);
    const same = (a, b) => (a?.type ?? null) === (b?.type ?? null) && (a?.value ?? null) === (b?.value ?? null);
    let resent = 0;
    for (const old of store.listByStatus(rule.companyId, PENDING_STATUSES).filter((a) => a.ruleId === rule.id)) {
      let approval = old;
      let changed = false;
      if (levelOf(approval.status) === 'checker') {
        changed = !same(approval.checker, checker);
        store.setContacts(approval.id, checker, approver);
        // The Checker was removed from the rule: straight to the Approver.
        if (!checker) transition(approval.id, approval.status, S.PENDING_APPROVER);
      } else {
        changed = !same(approval.approver, approver);
        store.setContacts(approval.id, approval.checker, approver);
      }
      if (rule.senderSessionId && approval.senderSessionId !== rule.senderSessionId) {
        store.setSender(approval.id, rule.senderSessionId, null); // the number is filled in when sent
        changed = true;
      }
      approval = store.getApproval(approval.id);
      if (changed && (await this.queueSend(approval.id, { force: true }))) resent += 1;
    }
    if (resent) this.#changed();
    return resent;
  }

  // Sending goes through the action queue (speed limit, waits for the WhatsApp number,
  // retries). Returns trySend()'s result when the queue runs it at once (tests), else
  // { queued }. force: send again even though this level already got it (rule edited).
  queueSend(approvalId, { reminder = false, force = false } = {}) {
    const approval = store.getApproval(approvalId);
    const level = approval && PENDING_STATUSES.includes(approval.status) ? levelOf(approval.status) : null;
    return this.ctx.queue.submit({
      kind: 'va.send',
      companyId: approval?.companyId ?? null,
      feature: 'voucher-approval',
      title: `${reminder ? 'Reminder' : 'Send'} ${approval?.code ?? approvalId} to ${LEVEL_LABEL[level] ?? '-'}`,
      payload: { approvalId, reminder, force, level },
      dedupeKey: `va.send:${approvalId}:${level}`,
      skipIfFailed: !force, // Failed (real error): not re-added by every scan - Retry / Resend / fix the rule
    });
  }

  // Posting to Tally through the queue (waits until Tally and the company are open).
  queuePost(approval) {
    return this.ctx.queue.submit({
      kind: 'va.post',
      companyId: approval.companyId,
      feature: 'voucher-approval',
      title: `Post ${approval.code} to Tally (make Regular)`,
      payload: { approvalId: approval.id },
      dedupeKey: `va.post:${approval.id}`,
    });
  }

  // Rejected: write the rejection in the voucher's narration in Tally (queued, waits for Tally).
  queueRejectNote(approval) {
    return this.ctx.queue.submit({
      kind: 'va.note',
      companyId: approval.companyId,
      feature: 'voucher-approval',
      title: `Write ${approval.code} rejection in the Tally narration`,
      payload: { approvalId: approval.id },
      dedupeKey: `va.note:${approval.id}`,
    });
  }

  // send() that never throws: the error is kept on the approval and retried later.
  async trySend(approvalId, options) {
    const approval = store.getApproval(approvalId);
    try {
      await this.send(approval, options);
      return true;
    } catch (error) {
      store.setError(approvalId, `Not sent: ${errorText(error)}`);
      this.#changed();
      return false;
    }
  }

  // Tells the chat that last received the current level's message.
  async #notifyCurrentChat(approval, text) {
    const level = levelOf(approval.status);
    const last = store.listLog(approval.id).filter((l) => l.level === level && (l.action === 'SENT' || l.action === 'REMINDER')).at(-1);
    if (!last?.chatId) return;
    try {
      await this.ctx.queue.submit({
        kind: 'va.text',
        companyId: approval.companyId,
        feature: 'voucher-approval',
        title: `Tell ${LEVEL_LABEL[level]}: ${approval.code} cancelled`,
        payload: { accountId: this.#senderId(approval), chatId: last.chatId, text },
      });
    } catch {
      // best effort
    }
  }

  // ---------------------------------------------------------------- cancel

  async cancel(approval, reason, { notify = false } = {}) {
    try {
      transition(approval.id, approval.status, S.CANCELLED, { error: reason });
    } catch (error) {
      if (error instanceof TransitionError) return false;
      throw error;
    }
    store.addLog(approval.id, { level: 'system', action: 'CANCELLED', rawText: reason });
    if (notify && PENDING_STATUSES.includes(approval.status)) {
      await this.#notifyCurrentChat(approval, `${approval.code} is cancelled: ${reason}`);
    }
    this.#changed();
    return true;
  }

  // ---------------------------------------------------------------- replies

  // Handler for the shared message router. Returns true when the message was ours.
  async handleReply(msg) {
    // The app's own messages (approval captions, "Reply YES or NO for ...", "APR-... approved.")
    // are never read as replies - when two connected numbers chat, they would answer each
    // other forever.
    if (isOwnMessage(msg.text)) return false;
    const parsed = parseReply(msg.text);
    if (!parsed) return false;
    // Delivered again (e.g. the offline messages after the computer was off): already done.
    if (store.replyHandled(msg.messageId)) return true;

    let approval = msg.quotedId ? store.approvalForMessage(msg.quotedId) : null;
    if (!approval && parsed.code) approval = store.getApprovalByCode(parsed.code);
    // A reply counts only on the WhatsApp number that sent this approval. (The Approver's
    // number may itself be connected to the app: there the approval is an incoming message,
    // not a reply.)
    if (approval && approval.senderSessionId && msg.accountId && approval.senderSessionId !== msg.accountId && getAccount(approval.senderSessionId)) {
      return false;
    }
    let stillWaiting = []; // other vouchers waiting in this chat (told after a plain YES/NO)
    if (!approval) {
      if (parsed.code || !parsed.decision) return false; // unknown ID: not for us
      // Plain YES/NO (not a reply to a voucher message, no ID): it answers the
      // voucher message sent LAST in this chat - the one the person just saw.
      const chatKey = msg.isGroup ? msg.chatId : msg.senderNumber ? `${msg.senderNumber}@s.whatsapp.net` : msg.chatId;
      // Rules can send from different WhatsApp numbers: a plain YES/NO answers only
      // vouchers sent from the number it was written to.
      const waiting = store
        .pendingInChat(chatKey)
        .filter((a) => !a.senderSessionId || !msg.accountId || a.senderSessionId === msg.accountId || !getAccount(a.senderSessionId));
      if (waiting.length === 0) return false; // an ordinary "yes" in a chat
      const order = new Map(waiting.map((a) => [a.id, store.lastSentOrderInChat(a.id, chatKey)]));
      waiting.sort((a, b) => order.get(b.id) - order.get(a.id));
      approval = waiting[0];
      stillWaiting = waiting.slice(1);
    }
    // After a plain YES/NO with several vouchers waiting: say which ones still wait.
    const waitingNote = stillWaiting.length
      ? `\nStill waiting: ${stillWaiting.map((a) => a.code).join(', ')} — reply YES or NO to its message, or write e.g. "YES ${stillWaiting[0].code}".`
      : '';

    const log = (action, level = levelOf(approval.status)) =>
      store.addLog(approval.id, {
        level,
        action,
        actorNumber: msg.senderNumber,
        chatId: msg.chatId,
        waMessageId: msg.messageId,
        rawText: msg.text,
      });

    if (!parsed.decision) {
      // An ID without YES/NO: ask once - only the person/group of the current level, at
      // most once per approval and chat every 10 minutes (never a back-and-forth).
      const lvl = PENDING_STATUSES.includes(approval.status) ? levelOf(approval.status) : null;
      const t = lvl ? approval[lvl] : null;
      const fromTarget =
        t?.type === 'group' ? msg.chatId === t.value : t?.type === 'number' && !msg.isGroup && msg.senderNumber === t.value;
      const key = `${approval.id}|${msg.chatId}`;
      const now = Date.now();
      if (!fromTarget || now - (this.#asked.get(key) ?? 0) < ASK_AGAIN_MS) return true;
      this.#asked.set(key, now);
      await msg.reply(`Reply YES or NO for ${approval.code}.`);
      return true;
    }
    // Late or duplicate reply.
    if (!PENDING_STATUSES.includes(approval.status)) {
      log('IGNORED_REPLY', 'system');
      this.#changed();
      return true;
    }
    // Authorisation for the CURRENT level.
    const level = levelOf(approval.status);
    const target = approval[level];
    const allowed =
      target?.type === 'group'
        ? msg.chatId === target.value
        : target?.type === 'number' && !msg.isGroup && msg.senderNumber === target.value;
    if (!allowed) {
      log('IGNORED_REPLY');
      this.#changed();
      return true;
    }

    const next = parsed.decision === 'no' ? S.REJECTED : level === 'checker' ? S.PENDING_APPROVER : S.APPROVED;
    try {
      transition(approval.id, approval.status, next);
    } catch (error) {
      if (error instanceof TransitionError) {
        log('IGNORED_REPLY'); // someone else answered first
        this.#changed();
        return true;
      }
      throw error;
    }
    log(parsed.decision === 'no' ? 'NO' : 'YES', level);
    this.#changed();

    if (next === S.REJECTED) {
      await msg.reply(`${approval.code} rejected.${waitingNote}`);
      // The voucher stays Optional in Tally; only the narration gets the rejection line.
      try {
        await this.queueRejectNote(store.getApproval(approval.id));
      } catch {
        // never blocks the reply; the log shows the narration result
      }
    } else if (next === S.PENDING_APPROVER) {
      await msg.reply(`${approval.code} approved. Sent to Approver.${waitingNote}`);
      await this.queueSend(approval.id);
    } else {
      // Only "approved" is sent on WhatsApp; the Tally result is shown in the app's log.
      await msg.reply(`${approval.code} approved.${waitingNote}`);
      await this.queuePost(store.getApproval(approval.id));
    }
    return true;
  }

  // ---------------------------------------------------------------- rejected: narration

  // REJECTED: only the voucher's NARRATION is changed in Tally (it stays Optional).
  // Tally gives the voucher a new AlterID for this; it is saved on the approval so the
  // next scan does not take it as an edit and start a new approval.
  // Throws only when Tally could not be read (the queue tries again later).
  async writeRejectNote(approval) {
    const note = (text) => {
      store.addLog(approval.id, { level: 'system', action: 'NARRATION', rawText: text });
      this.#changed();
      return text;
    };
    const company = getCompany(approval.companyId);
    if (!company) return note('Narration not written: company not found.');
    const config = this.#config();
    const voucher = await this.ctx.source.full(config, company.name, approval.guid, { voucherType: approval.voucherType });
    if (!voucher) return note('Narration not written: the voucher was deleted in Tally.');
    if (voucher.isCancelled) return note('Narration not written: the voucher was cancelled in Tally.');
    if (!voucher.isOptional) return note('Narration not written: the voucher is no longer Optional in Tally.');
    if (voucher.alterId !== approval.alterId) return note('Narration not written: the voucher was edited in Tally after it was sent.');
    const narration = approvalNarration(approval, voucher.narration, store.listLog(approval.id));
    if (narration === null) return note('Narration not written: it already has this approval.');

    let result = null;
    let sendError = null;
    try {
      result = await this.ctx.source.narrate(config, company.name, voucher, narration);
    } catch (error) {
      if (error.notSent) return note(`Narration not written: ${errorText(error)}`);
      sendError = error; // no answer: Tally may have changed it - read it back
    }
    const after = await this.ctx.source.full(config, company.name, approval.guid, { voucherType: approval.voucherType }).catch(() => null);
    if (after && hasApprovalLines(after.narration, approval, store.listLog(approval.id))) {
      store.setAlterId(approval.id, after.alterId);
      return note(`Rejection written in the Tally narration (the voucher stays Optional).`);
    }
    if (result?.created > 0) {
      const reason =
        `Tally created a new voucher instead of changing the narration of ${approval.code} (${approval.voucherType} #${approval.voucherNo}). ` +
        'Delete the extra voucher in the Day Book, then click Resume posting.';
      store.saveSettings(approval.companyId, { postingPaused: true, postingPausedReason: reason });
      return note(`Narration not written: ${reason}`);
    }
    if (sendError) return note(`Narration not written: no answer from Tally (${errorText(sendError)}). Check the voucher in Tally.`);
    return note(`Narration not written: Tally did not accept the change${result?.lineError ? `: ${result.lineError}` : ''}.`);
  }

  // ---------------------------------------------------------------- posting

  // APPROVED / POST_FAILED -> Optional becomes Regular in Tally.
  async post(approval) {
    const company = getCompany(approval.companyId);
    // retry: true only when Tally could not be reached (safe to try again).
    // blocked: Tally answered but did not alter the voucher - never post again,
    // because sending it again could create another voucher.
    const fail = (reason, { retry = false, blocked = false } = {}) => {
      try {
        transition(approval.id, approval.status, S.POST_FAILED, { error: reason });
      } catch (error) {
        if (!(error instanceof TransitionError)) throw error;
      }
      store.setPostFlags(approval.id, { autoRetry: retry, blocked });
      store.addLog(approval.id, { level: 'system', action: 'POST_FAILED', rawText: reason });
      this.#changed();
      return {
        result: 'failed',
        message: retry
          ? `${approval.code}: Tally could not be reached (${reason}). It will be retried automatically.`
          : `${approval.code}: Tally was NOT updated (${reason}). Please check this voucher in Tally.`,
      };
    };
    if (approval.postBlocked) {
      return { result: 'failed', message: `${approval.code}: posting is stopped for this voucher (${approval.error}). Make it regular in Tally yourself.` };
    }
    // Posting paused for the company (Tally made a copy earlier): stay APPROVED,
    // changed in Tally after the user resumes posting.
    if (store.getSettings(approval.companyId).postingPaused) {
      return {
        result: 'paused',
        message: `${approval.code} approved. It will be updated in Tally when posting is resumed in the app.`,
      };
    }
    const cancelled = async (reason) => {
      await this.cancel(approval, reason);
      return { result: 'cancelled', message: `${approval.code} cancelled: ${reason}` };
    };
    if (!company) return fail('Company not found.');

    let config;
    let voucher;
    try {
      config = this.#config();
      voucher = await this.ctx.source.full(config, company.name, approval.guid, { voucherType: approval.voucherType });
    } catch (error) {
      return fail(errorText(error), { retry: true }); // could not read: nothing was sent to Tally
    }
    if (!voucher) return cancelled('The voucher was deleted in Tally.');
    if (voucher.isCancelled) return cancelled('The voucher was cancelled in Tally.');
    // Already approved inside Tally (someone removed Optional there): done.
    if (!voucher.isOptional) {
      transition(approval.id, approval.status, S.POSTED);
      store.setPostFlags(approval.id, { autoRetry: false, blocked: false });
      store.addLog(approval.id, { level: 'system', action: 'POSTED', rawText: 'The voucher is already Regular in Tally.' });
      this.#changed();
      return { result: 'posted', message: `${approval.code}: the voucher is Regular in Tally.` };
    }
    if (voucher.alterId !== approval.alterId) return cancelled('The voucher was edited in Tally after approval. A new approval will be sent.');
    let result;
    try {
      const narration = approvalNarration(approval, voucher.narration, store.listLog(approval.id));
      result = await this.ctx.source.approve(config, company.name, voucher, { narration });
    } catch (error) {
      if (error.notSent) return fail(errorText(error)); // nothing was sent to Tally
      // No answer: Tally may or may not have applied it. Never resend blindly.
      return fail(`No answer from Tally while changing the voucher (${errorText(error)}). Check the voucher in Tally.`, { blocked: true });
    }
    if (result.created > 0) {
      // Tally did not find the voucher and made a copy: stop ALL posting for this
      // company until the user fixes Tally's setting, so no second copy is made.
      const reason =
        `Tally created a new voucher instead of changing ${approval.code} (${approval.voucherType} #${approval.voucherNo}). ` +
        'Delete the extra voucher in the Day Book, then click Resume posting.';
      store.saveSettings(approval.companyId, { postingPaused: true, postingPausedReason: reason });
      return fail('Tally created a new voucher instead of changing this one. Delete the extra voucher in the Day Book.', { blocked: true });
    }
    if (result.errors > 0 || result.altered < 1) {
      return fail(`Tally did not accept the change${result.lineError ? `: ${result.lineError}` : ''}.`, { blocked: true });
    }

    // Read it back: the same voucher must now be Regular, with the same amount and lines.
    const after = await this.ctx.source.full(config, company.name, approval.guid, { voucherType: approval.voucherType }).catch(() => null);
    if (!after || after.isOptional) return fail('Tally answered OK but the voucher is still Optional.', { blocked: true });
    transition(approval.id, approval.status, S.POSTED);
    store.setPostFlags(approval.id, { autoRetry: false, blocked: false });
    const same =
      Math.abs(after.amount - voucher.amount) < 0.005 &&
      after.ledgerLines.length === voucher.ledgerLines.length &&
      after.itemLines.length === voucher.itemLines.length;
    store.addLog(approval.id, {
      level: 'system',
      action: 'POSTED',
      rawText: `Approved in Tally: the same voucher (Master ID ${voucher.masterId}) is now Regular.` +
        (same ? '' : ` Check it in Tally: amount ${money(voucher.amount)} -> ${money(after.amount)}.`),
    });
    this.#changed();
    return { result: 'posted', message: `${approval.code}: the voucher is now Regular in Tally.` };
  }
}
