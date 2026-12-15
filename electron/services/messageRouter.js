// Shared router for incoming WhatsApp messages. Every feature that reads
// replies registers a handler; each live message is turned into one clean
// object and offered to the handlers in order until one handles it.
//
//   messageRouter.register('voucher-approval', async (msg) => { ...; return true; })
//
// msg = {
//   accountId, companyId, messageId, chatId, isGroup,
//   senderNumber   digits only, e.g. '919876543210' (resolved from WhatsApp's
//                  privacy IDs (@lid) when needed), or null if unknown
//   senderName, text, quotedId (id of the message being replied to, or null),
//   quotedText     the text of the message being replied to, or ''
//   reply(text)    sends a reply in the same chat, quoting the message
//   image          { mimetype, size } when the message is a photo, else null
//   downloadImage() the photo as a Buffer (only when image is set)
// }
import { getAccount } from './database.js';

// Messages that reached the number while this computer was off (or the app closed)
// arrive as 'append' when WhatsApp reconnects. They are handled too, in order - but
// only if at most this old (never old chat history).
export const OFFLINE_MAX_AGE_MS = 7 * 86_400_000;

// When the message was sent (ms), from WhatsApp's seconds timestamp (number or Long).
export function messageTime(raw) {
  const t = raw?.messageTimestamp;
  const n = typeof t === 'object' && t !== null ? Number(t.low ?? t.toNumber?.() ?? NaN) : Number(t);
  return Number.isFinite(n) && n > 0 ? n * 1000 : null;
}

function unwrap(message) {
  let m = message;
  for (let i = 0; i < 3; i += 1) {
    const inner = m?.ephemeralMessage?.message ?? m?.viewOnceMessage?.message ?? m?.documentWithCaptionMessage?.message;
    if (!inner) break;
    m = inner;
  }
  return m;
}

export function messageText(message) {
  const m = unwrap(message);
  return (
    m?.conversation ??
    m?.extendedTextMessage?.text ??
    m?.imageMessage?.caption ??
    m?.documentMessage?.caption ??
    m?.buttonsResponseMessage?.selectedDisplayText ??
    m?.templateButtonReplyMessage?.selectedDisplayText ??
    m?.listResponseMessage?.title ??
    m?.reactionMessage?.text ??
    ''
  ).trim();
}

export function quotedMessageId(message) {
  const m = unwrap(message);
  const context =
    m?.extendedTextMessage?.contextInfo ?? m?.imageMessage?.contextInfo ?? m?.documentMessage?.contextInfo ?? null;
  // A reaction (👍 on our message) points at the message it reacts to.
  return context?.stanzaId ?? m?.reactionMessage?.key?.id ?? null;
}

// The text of the message being replied to (WhatsApp sends a copy with the reply), or ''.
export function quotedMessageText(message) {
  const m = unwrap(message);
  const context =
    m?.extendedTextMessage?.contextInfo ?? m?.imageMessage?.contextInfo ?? m?.documentMessage?.contextInfo ?? null;
  return context?.quotedMessage ? messageText(context.quotedMessage) : '';
}

const digitsOf = (jid) => (typeof jid === 'string' && jid.endsWith('@s.whatsapp.net') ? jid.split('@')[0].split(':')[0] : null);

// The sender's phone number. WhatsApp may show a privacy ID (…@lid) instead of
// the number; the alternative fields or the session's mapping give the number.
export async function senderNumber(socket, key, isGroup) {
  const candidates = isGroup
    ? [key.participantAlt, key.participant, key.participantPn, key.senderPn]
    : [key.remoteJidAlt, key.remoteJid, key.senderPn];
  for (const jid of candidates) {
    const digits = digitsOf(jid);
    if (digits) return digits;
  }
  const lid = candidates.find((jid) => typeof jid === 'string' && jid.endsWith('@lid'));
  if (lid) {
    try {
      return digitsOf(await socket?.signalRepository?.lidMapping?.getPNForLID(lid)) ?? null;
    } catch {
      return null;
    }
  }
  return null;
}

// A photo's bytes from WhatsApp (Baileys). Loaded only when a photo is actually read.
const SILENT = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return SILENT; } };
async function downloadPhoto(raw, socket) {
  const { downloadMediaMessage } = await import('baileys');
  return downloadMediaMessage(raw, 'buffer', {}, { logger: SILENT, reuploadRequest: (m) => socket.updateMediaMessage(m) });
}

// What a message carries besides text: { type, mimetype, filename, caption } or null.
export function mediaSummary(message) {
  const m = unwrap(message);
  const kinds = [
    ['image', m?.imageMessage],
    ['video', m?.videoMessage],
    ['audio', m?.audioMessage],
    ['document', m?.documentMessage],
    ['sticker', m?.stickerMessage],
  ];
  for (const [type, part] of kinds) {
    if (part) {
      return { type, mimetype: part.mimetype ?? null, filename: part.fileName ?? null, caption: part.caption ?? null };
    }
  }
  if (m?.locationMessage) return { type: 'location', latitude: m.locationMessage.degreesLatitude ?? null, longitude: m.locationMessage.degreesLongitude ?? null };
  if (m?.contactMessage) return { type: 'contact', name: m.contactMessage.displayName ?? null };
  return null;
}

export class MessageRouter {
  #handlers = [];
  #taps = [];
  #download;

  // downloadMedia(raw, socket) -> Buffer (tests pass a fake one).
  constructor({ downloadMedia = downloadPhoto } = {}) {
    this.#download = downloadMedia;
  }

  // handler(msg) -> true when it handled the message (later handlers are skipped).
  register(name, handler) {
    this.#handlers = this.#handlers.filter((h) => h.name !== name);
    this.#handlers.push({ name, handler });
    return () => {
      this.#handlers = this.#handlers.filter((h) => h.handler !== handler);
    };
  }

  // tap(msg) sees every message first and never handles it (e.g. Cloud API webhooks).
  tap(fn) {
    this.#taps.push(fn);
    return () => {
      this.#taps = this.#taps.filter((t) => t !== fn);
    };
  }

  // whatsapp: the WhatsAppService (emits 'upsert' with { accountId, socket, upsert }).
  attach(whatsapp) {
    whatsapp.on('upsert', (event) => {
      this.dispatch(event).catch((error) => console.error('[router] message handling failed:', error?.message ?? error));
    });
  }

  async dispatch({ accountId, socket, upsert, now = Date.now() }) {
    // 'notify' = live; 'append' = received while offline (also own / system messages,
    // which are skipped below). History sync never comes here.
    const offline = upsert?.type === 'append';
    if (upsert?.type !== 'notify' && !offline) return;
    // Oldest first, so replies are handled in the order they were written.
    const list = [...(upsert.messages ?? [])];
    if (offline) list.sort((a, b) => (messageTime(a) ?? 0) - (messageTime(b) ?? 0));
    for (const raw of list) {
      if (!raw?.message || raw.key?.fromMe) continue;
      const chatId = raw.key?.remoteJid;
      if (!chatId || chatId === 'status@broadcast' || chatId.endsWith('@newsletter')) continue;
      if (offline) {
        const at = messageTime(raw);
        if (!at || now - at > OFFLINE_MAX_AGE_MS) continue;
      }
      const isGroup = chatId.endsWith('@g.us');
      const photo = unwrap(raw.message)?.imageMessage ?? null;
      const msg = {
        accountId,
        companyId: getAccount(accountId)?.companyId ?? null,
        messageId: raw.key.id,
        chatId,
        isGroup,
        senderNumber: await senderNumber(socket, raw.key, isGroup),
        // Who wrote it (in a group: the member's WhatsApp ID).
        senderJid: (isGroup ? raw.key.participant : raw.key.remoteJid) ?? null,
        senderName: raw.pushName ?? null,
        text: messageText(raw.message),
        quotedId: quotedMessageId(raw.message),
        quotedText: quotedMessageText(raw.message),
        offline, // arrived while the app was not connected
        sentAt: messageTime(raw),
        // Enough of the message to quote it later (a reply sent from the action queue).
        quoted: { key: { remoteJid: raw.key.remoteJid, id: raw.key.id, fromMe: false, participant: raw.key.participant ?? undefined }, message: { conversation: messageText(raw.message) } },
        reply: (text) => socket.sendMessage(chatId, { text }, { quoted: raw }).catch(() => null),
        image: photo ? { mimetype: photo.mimetype ?? 'image/jpeg', size: Number(photo.fileLength ?? 0) || null } : null,
        downloadImage: photo ? () => this.#download(raw, socket) : null,
        media: mediaSummary(raw.message),
      };
      for (const tap of this.#taps) {
        try {
          tap(msg);
        } catch (error) {
          console.error('[router] tap failed:', error?.message ?? error);
        }
      }
      for (const { name, handler } of this.#handlers) {
        try {
          if (await handler(msg)) break;
        } catch (error) {
          console.error(`[router] ${name} failed:`, error?.message ?? error);
        }
      }
    }
  }
}

export const messageRouter = new MessageRouter();
