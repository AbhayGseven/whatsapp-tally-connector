// Reads a WhatsApp reply: YES / NO and an optional approval ID.
//   "YES"                      -> { decision: 'yes', code: null }
//   "no APR-000123 wrong rate" -> { decision: 'no',  code: 'APR-000123', remark: 'wrong rate' }
//   "👍"                       -> { decision: 'yes' }
//   "APR-000123"               -> { decision: null, code: 'APR-000123' }  (ID without an answer)
//   "hello"                    -> null                                       (not for us)

const YES_WORDS = new Set(['yes', 'y', 'ok', 'okay', 'approve', 'approved', 'haan', 'han', 'ha', 'haa']);
const NO_WORDS = new Set(['no', 'n', 'reject', 'rejected', 'nahi', 'nahin', 'nhi']);
const YES_EMOJI = ['✅', '👍', '✔️', '✔'];
const NO_EMOJI = ['❌', '👎', '✖️', '✖'];

// APR-000123, apr 123, APR123 -> APR-000123
const CODE = /\bAPR[\s-]?(\d{1,9})\b/i;

const formatCode = (n) => `APR-${String(Number(n)).padStart(6, '0')}`;

function emojiDecision(token) {
  // Skin-tone modifiers / variation selectors after 👍 etc.
  const base = token.replace(/[\u{1F3FB}-\u{1F3FF}️]/gu, '');
  if (YES_EMOJI.some((e) => base === e.replace(/️/g, ''))) return 'yes';
  if (NO_EMOJI.some((e) => base === e.replace(/️/g, ''))) return 'no';
  return null;
}

export function parseReply(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const codeMatch = raw.match(CODE);
  const code = codeMatch ? formatCode(codeMatch[1]) : null;
  const rest = (codeMatch ? raw.replace(codeMatch[0], ' ') : raw).replace(/[*_~.,!?:;]/g, ' ').trim();
  const tokens = rest.split(/\s+/).filter(Boolean);

  let decision = null;
  let used = 0;
  const first = tokens[0] ?? '';
  const word = first.toLowerCase();
  if (YES_WORDS.has(word)) decision = 'yes';
  else if (NO_WORDS.has(word)) decision = 'no';
  else decision = emojiDecision(first);
  if (decision) used = 1;

  if (!decision && !code) return null;
  return { decision, code, remark: tokens.slice(used).join(' ').slice(0, 300) };
}
