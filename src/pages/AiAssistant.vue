<script setup>
import { computed, nextTick, onBeforeUnmount, ref, toRef, watch } from 'vue';
import { useStatusStore } from '../stores/status.js';
import { useSelectionStore } from '../stores/selection.js';

const api = () => window.connector.assistant;
const status = useStatusStore();
// Vue keeps forms in reactive Proxies, which Electron cannot pass to the app: send a plain copy.
const plain = (o) => JSON.parse(JSON.stringify(o));

// ---------------------------------------------------------------- company

const companies = computed(() => status.companies);
const companyId = toRef(useSelectionStore(), 'companyId');
watch(
  companies,
  (list) => {
    if (list.length && !list.some((c) => c.id === companyId.value)) companyId.value = list[0].id;
  },
  { immediate: true },
);

const config = ref(null);
const loadMsg = ref(null);
const settingsMsg = ref(null);
const saving = ref(false);

// Yes / No asked inside the page. Electron's own confirm box (window.confirm) leaves the window
// unable to type or click on Windows afterwards, so it is not used here.
const ask = ref(null); // { text, resolve }
function confirmBox(text) {
  if (ask.value) ask.value.resolve(false);
  return new Promise((resolve) => {
    ask.value = { text, resolve };
  });
}
function answerAsk(yes) {
  const a = ask.value;
  ask.value = null;
  a?.resolve(yes);
}

async function loadConfig() {
  if (!companyId.value) return;
  try {
    config.value = await api().getConfig(companyId.value);
    loadMsg.value = null;
  } catch (error) {
    loadMsg.value = { tone: 'bad', text: error.message };
  }
}

// A save that gets no answer must not leave every switch and button disabled.
const SAVE_TIMEOUT_MS = 20_000;
function answerInTime(promise) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('The app did not answer in time. Please try again.')), SAVE_TIMEOUT_MS);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

async function save(patch, okText, msgRef = settingsMsg) {
  saving.value = true;
  msgRef.value = null;
  try {
    config.value = await answerInTime(api().saveSettings(companyId.value, patch));
    if (okText) msgRef.value = { tone: 'ok', text: okText };
    return true;
  } catch (error) {
    msgRef.value = { tone: 'bad', text: error.message };
    return false;
  } finally {
    saving.value = false;
  }
}

async function toggleCompany() {
  const on = !config.value.settings.enabled;
  if (!on && !(await confirmBox(`Turn the AI Assistant OFF for ${config.value.companyName}? Messages of its people then go to the other features as before.`))) return;
  save({ enabled: on }, on ? 'AI Assistant is ON: the people in the list can chat with it on WhatsApp.' : 'AI Assistant is OFF for this company.');
}

const s = computed(() => config.value?.settings ?? {});
const peopleStats = computed(() => {
  const list = config.value?.people ?? [];
  return { total: list.length, active: list.filter((p) => p.enabled).length };
});
const fmt = (n) => Number(n || 0).toLocaleString('en-IN');
const initials = (name) =>
  String(name || '?')
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0])
    .join('')
    .toUpperCase();

// What is still missing before the assistant can be turned ON.
const checklist = computed(() => {
  const c = config.value;
  if (!c) return [];
  const p = c.settings.provider;
  return [
    { key: 'wa', ok: !!c.account, text: c.account ? `WhatsApp ${c.account.label}` : 'Connect WhatsApp', to: c.account ? null : '/whatsapp' },
    { key: 'key', ok: !!c.keys[p]?.saved, text: c.keys[p]?.saved ? `${PROVIDER_INFO[p].name} key saved` : `Save the ${PROVIDER_INFO[p].name} API key` },
    { key: 'people', ok: peopleStats.value.active > 0, text: peopleStats.value.active ? `${peopleStats.value.active} active ${peopleStats.value.active === 1 ? 'person' : 'people'}` : 'Add a person' },
  ];
});
const todayPct = computed(() => {
  const limit = s.value.dailyLimit || 0;
  return limit ? Math.min(100, Math.round(((config.value?.usage.today.messages ?? 0) / limit) * 100)) : 0;
});

// ---------------------------------------------------------------- AI connection

const PROVIDERS = { claude: 'Claude (Anthropic)', openai: 'ChatGPT (OpenAI)' };
const keyInput = ref({ claude: '', openai: '' });
const modelInput = ref({ claude: '', openai: '' });
const aiMsg = ref(null);
const busyKey = ref('');
// Shown on the two provider cards. The model list only suggests names; any model name can be typed.
const PROVIDER_INFO = {
  claude: {
    name: 'Claude', company: 'Anthropic', letter: 'C', keyPrefix: 'sk-ant-', site: 'console.anthropic.com',
    models: [
      { id: 'claude-opus-5-5', note: 'Best quality – recommended' },
      { id: 'claude-sonnet-5-5', note: 'Faster, about half the cost' },
      { id: 'claude-haiku-5-5', note: 'Cheapest, for simple questions' },
      { id: 'claude-fable-5-2', note: 'Most capable, costs the most' },
    ],
  },
  openai: {
    name: 'ChatGPT', company: 'OpenAI', letter: 'G', keyPrefix: 'sk-', site: 'platform.openai.com',
    models: [{ id: 'gpt-6', note: 'Default' }],
  },
};
const replacing = ref({ claude: false, openai: false });
const tested = ref({ claude: null, openai: null });
const keyState = (p) => {
  const k = config.value?.keys[p] ?? {};
  if (k.unreadable && !k.saved) return 'bad';
  return k.saved && !replacing.value[p] ? 'saved' : '';
};
function modelNote(p) {
  const m = PROVIDER_INFO[p].models.find((x) => x.id === modelInput.value[p]?.trim());
  return m ? m.note : 'Pick from the list or type a model name.';
}
// The provider whose settings are open below the two tiles; none until a tile is clicked.
const viewProvider = ref(null);
const vp = computed(() => viewProvider.value);
const openProvider = (p) => {
  viewProvider.value = viewProvider.value === p ? null : p;
};
const modelOf = (p) => (p === 'openai' ? s.value.openaiModel : s.value.claudeModel);
watch(companyId, () => {
  replacing.value = { claude: false, openai: false };
  tested.value = { claude: null, openai: null };
  viewProvider.value = null;
});
watch(config, (c) => {
  if (!c) return;
  modelInput.value = { claude: c.settings.claudeModel, openai: c.settings.openaiModel };
});

async function setProvider(p) {
  if (p === s.value.provider) return;
  await save({ provider: p }, `The assistant now uses ${PROVIDERS[p]}.`, aiMsg);
}
async function saveKey(p) {
  busyKey.value = p;
  aiMsg.value = null;
  try {
    config.value = await api().setApiKey(companyId.value, p, keyInput.value[p]);
    keyInput.value[p] = '';
    replacing.value[p] = false;
    tested.value[p] = null;
    aiMsg.value = { tone: 'ok', text: `${PROVIDERS[p]} API key saved (encrypted on this computer).` };
  } catch (error) {
    aiMsg.value = { tone: 'bad', text: error.message };
  } finally {
    busyKey.value = '';
  }
}
async function testKey(p) {
  busyKey.value = p;
  aiMsg.value = null;
  try {
    const r = await api().testApiKey(companyId.value, p, keyInput.value[p], modelInput.value[p]);
    tested.value[p] = { ok: true };
    aiMsg.value = { tone: 'ok', text: `${PROVIDERS[p]}: the key works and model "${r.model}" is available.` };
  } catch (error) {
    tested.value[p] = { ok: false };
    aiMsg.value = { tone: 'bad', text: error.message };
  } finally {
    busyKey.value = '';
  }
}
async function clearKey(p) {
  if (!(await confirmBox(`Remove the saved ${PROVIDERS[p]} API key?${s.value.provider === p ? ' The assistant uses it, so it will be turned OFF.' : ''}`))) return;
  try {
    config.value = await api().clearApiKey(companyId.value, p);
    tested.value[p] = null;
    replacing.value[p] = false;
    aiMsg.value = { tone: 'ok', text: `${PROVIDERS[p]} API key removed.` };
  } catch (error) {
    aiMsg.value = { tone: 'bad', text: error.message };
  }
}
function saveModel(p) {
  const key = p === 'openai' ? 'openaiModel' : 'claudeModel';
  if (modelInput.value[p].trim() === s.value[key]) return;
  save({ [key]: modelInput.value[p].trim() }, `${PROVIDERS[p]} model saved.`, aiMsg);
}

// ---------------------------------------------------------------- behaviour

const behaviourMsg = ref(null);
const instructions = ref('');
// Saving the instructions has its own "busy": it never locks the switches and other settings.
const savingRules = ref(false);
async function saveInstructions() {
  savingRules.value = true;
  behaviourMsg.value = null;
  try {
    config.value = await answerInTime(api().saveSettings(companyId.value, { instructions: instructions.value }));
    behaviourMsg.value = { tone: 'ok', text: instructions.value.trim() ? 'Instructions saved. The AI follows them from the next message.' : 'Instructions removed.' };
  } catch (error) {
    behaviourMsg.value = { tone: 'bad', text: `Instructions not saved: ${error.message}` };
  } finally {
    savingRules.value = false;
  }
}
// Shown in the empty box: one rule per line, Tally names exactly as in Tally.
const INSTRUCTIONS_EXAMPLE = [
  'For example (one rule per line):',
  'Make sales bills in the "GST Sales" voucher type.',
  'For cash sales use the "Cash" ledger.',
  'New customers get a credit period of 30 days.',
  'Reply in simple Hindi written in English letters, like: "Aapka bill ban gaya hai, PDF saath mein hai."',
  'In messages to customers, always write the total amount due and end with "- Sharma Enterprises".',
].join('\n');
watch(config, (c) => {
  if (c && instructions.value === '') instructions.value = c.settings.instructions;
});
watch(companyId, () => {
  instructions.value = '';
});
function setNumber(key, input, label) {
  const n = Number(input.value);
  if (n === s.value[key]) return;
  input.value = s.value[key];
  save({ [key]: n }, `${label} saved.`, behaviourMsg);
}
async function toggleEdit() {
  const on = !s.value.allowEdit;
  if (on && !(await confirmBox('Allow changing vouchers? Only vouchers made by the AI Assistant can be changed, always after the person replies OK. Try it on a test company first.'))) return;
  save({ allowEdit: on }, on ? 'Changing vouchers is allowed (for people with the "edit" tick).' : 'Changing vouchers is turned off.', behaviourMsg);
}

// ---------------------------------------------------------------- people

const form = ref(null);
const personMsg = ref(null);
const savingPerson = ref(false);
// A new person starts with the read-only things ticked; tick more as needed.
const blank = () => ({ id: null, name: '', number: '', tools: [...(config.value?.roleDefaults?.staff ?? [])], enabled: true });
const startAdd = () => {
  form.value = blank();
  personMsg.value = null;
};
const startEdit = (p) => {
  form.value = { id: p.id, name: p.name, number: p.number, tools: [...p.tools], enabled: p.enabled };
  personMsg.value = null;
};
function tickAll(on) {
  form.value = { ...form.value, tools: on ? [...config.value.permissions] : [] };
}
function toggleTool(key) {
  const t = form.value.tools;
  form.value.tools = t.includes(key) ? t.filter((k) => k !== key) : config.value.permissions.filter((k) => k === key || t.includes(k));
}
async function savePerson() {
  savingPerson.value = true;
  personMsg.value = null;
  try {
    const name = form.value.name;
    const wasNew = !form.value.id;
    config.value = await api().savePerson(companyId.value, plain(form.value));
    personMsg.value = { tone: 'ok', text: wasNew ? `${name} added.` : `${name} saved.` };
    form.value = null;
  } catch (error) {
    personMsg.value = { tone: 'bad', text: error.message };
  } finally {
    savingPerson.value = false;
  }
}
async function togglePerson(p) {
  try {
    config.value = await api().savePerson(companyId.value, plain({ ...p, enabled: !p.enabled }));
  } catch (error) {
    personMsg.value = { tone: 'bad', text: error.message };
  }
}
async function removePerson(p) {
  if (!(await confirmBox(`Remove ${p.name} (+${p.number})? Their messages then go to the other features as before.`))) return;
  try {
    config.value = await api().deletePerson(companyId.value, p.id);
    personMsg.value = { tone: 'ok', text: `${p.name} removed.` };
  } catch (error) {
    personMsg.value = { tone: 'bad', text: error.message };
  }
}
const SHORT = { reports: 'Reports', ledger: 'Ledger', approvals: 'Approvals', send: 'Send', create: 'Create', masters: 'Masters', edit: 'Edit' };
const WRITE_TOOLS = new Set(['send', 'create', 'masters', 'edit']);
// How each permission is shown in the form (display only; the app's own labels stay as they are).
const PERM_UI = {
  reports: { title: 'Reports', desc: 'P&L, Balance Sheet, stock, sales bills, bill print' },
  ledger: { title: 'Ledger & outstanding', desc: 'Ledgers, parties, outstanding' },
  approvals: { title: 'Approval status', desc: 'Voucher Approval status' },
  send: { title: 'Send messages', desc: 'WhatsApp messages and PDFs to others' },
  create: { title: 'Create vouchers', desc: 'New vouchers in Tally' },
  masters: { title: 'Create / change masters', desc: 'Parties, ledgers, items, groups, units, godowns… Never deletes.' },
  edit: { title: 'Change vouchers', desc: 'Only vouchers made by the assistant' },
};
const permTitle = (k) => PERM_UI[k]?.title ?? config.value?.permissionLabels[k] ?? k;
const permDesc = (k) => (PERM_UI[k] ? PERM_UI[k].desc : '');
const permGroups = computed(() => {
  const list = config.value?.permissions ?? [];
  return [
    { key: 'read', title: 'Can see', list: list.filter((k) => !WRITE_TOOLS.has(k)) },
    { key: 'write', title: 'Can do – always asks OK first', list: list.filter((k) => WRITE_TOOLS.has(k)) },
  ].filter((g) => g.list.length);
});

// ---------------------------------------------------------------- chats

const chatNumber = ref('');
const chat = ref({ total: 0, rows: [], pending: null });
const chatMsg = ref(null);
watch(config, (c) => {
  if (c && !c.people.some((p) => p.number === chatNumber.value)) chatNumber.value = c.people[0]?.number ?? '';
});
async function loadChat() {
  if (!companyId.value || !chatNumber.value) {
    chat.value = { total: 0, rows: [], pending: null };
    return;
  }
  try {
    const r = await api().listMessages(companyId.value, chatNumber.value, { page: 1, pageSize: 60 });
    chat.value = { ...r, rows: [...r.rows].reverse() };
    chatMsg.value = null;
  } catch (error) {
    chatMsg.value = { tone: 'bad', text: error.message };
  }
}
async function resetChat() {
  if (!(await confirmBox('Reset this chat? The AI forgets the conversation and any action waiting for OK is dropped.'))) return;
  try {
    await api().resetChat(companyId.value, chatNumber.value);
    chatMsg.value = { tone: 'ok', text: 'Chat reset.' };
    await loadChat();
  } catch (error) {
    chatMsg.value = { tone: 'bad', text: error.message };
  }
}
const waHtml = (text) =>
  String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\*([^*\n]+)\*/g, '<strong>$1</strong>');
// Live = the person's real chat; Example = sample chats that show what the assistant does.
const chatView = ref('example');
const viewPicked = ref(false);
function pickView(v) {
  chatView.value = v;
  viewPicked.value = true;
}
watch(chatNumber, () => {
  viewPicked.value = false;
});

const EXAMPLES = [
  {
    key: 'outstanding',
    label: 'Outstanding',
    chat: [
      { dir: 'in', text: 'Sharma Traders ka outstanding bhejo', time: '10:02' },
      {
        dir: 'out',
        text: '*Sharma Traders* – outstanding as on 14-Dec-2026\nTotal: ₹15,000.00\n• Bill 201 (01-Jun-2026) – ₹10,000.00, 166 days overdue\n• Bill 205 (01-Dec-2026) – ₹5,000.00, not due yet',
        file: 'Outstanding Sharma Traders.pdf',
        time: '10:02',
      },
      { dir: 'in', text: 'Isko Sharma ko WhatsApp par bhej do', time: '10:03' },
      {
        dir: 'out',
        text: '📤 *Send to Sharma Traders* (+91 98111 11111)\n"Namaste, aapka ₹15,000.00 baaki hai. Details PDF mein hain."\n📎 Outstanding Sharma Traders.pdf\n\nReply *OK* to send it, or *CANCEL*.',
        time: '10:03',
      },
      { dir: 'in', text: 'OK', time: '10:03' },
      { dir: 'out', text: '📤 Sending to Sharma Traders now.', time: '10:03' },
    ],
  },
  {
    key: 'ledger',
    label: 'Ledger',
    chat: [
      { dir: 'in', text: 'Gupta Store ka ledger 2 mahine ka', time: '11:15' },
      { dir: 'out', text: '*Gupta Store* – ledger 15-Oct-2026 to 14-Dec-2026\nOpening: ₹0.00\nSales: ₹2,500.00\nClosing: ₹2,500.00 Dr', file: 'Ledger Gupta Store.pdf', time: '11:15' },
    ],
  },
  {
    key: 'voucher',
    label: 'Voucher',
    chat: [
      { dir: 'in', text: 'Gupta ka 10 bag cement 350 ka bill banao', time: '12:40' },
      {
        dir: 'out',
        text: '🧾 *Sales* (Optional) – 14-Dec-2026\nParty: Gupta Store\nLedger: Sales Account\n• Cement OPC – 10 Bags × ₹350.00 = ₹3,500.00\nTotal: ₹3,500.00\n\nReply *OK* to create it in Tally, or *CANCEL*.',
        time: '12:40',
      },
      { dir: 'in', text: 'ok', time: '12:41' },
      { dir: 'out', text: '✅ Sales No. 301 created in Tally (Optional) – 14-Dec-2026, total ₹3,500.00.', time: '12:41' },
    ],
  },
  {
    key: 'master',
    label: 'Master',
    chat: [
      { dir: 'in', text: 'Verma Hardware naam se customer bana do, UP, 30 din credit', time: '15:20' },
      {
        dir: 'out',
        text: '🆕 *New party ledger*\nName: Verma Hardware\nUnder: Sundry Debtors\nGST: Unregistered / Consumer\nState: Uttar Pradesh\nCredit period: 30 days\nBill-wise: Yes\n\nReply *OK* to create it in Tally, or *CANCEL*.',
        time: '15:20',
      },
      { dir: 'in', text: 'OK', time: '15:21' },
      { dir: 'out', text: '✅ Party ledger "Verma Hardware" created in Tally under Sundry Debtors.', time: '15:21' },
    ],
  },
  {
    key: 'reports',
    label: 'Reports',
    chat: [
      { dir: 'in', text: 'Aaj ka cement ka stock kitna hai', time: '17:05' },
      { dir: 'out', text: '*Stock* – 14-Dec-2026\nCement OPC: 120 Bags', file: 'Stock 14-Dec-2026.pdf', time: '17:05' },
      { dir: 'in', text: 'Is mahine ka P&L', time: '17:06' },
      { dir: 'out', text: '*Profit & Loss* – 01-Dec-2026 to 14-Dec-2026\nSales: ₹4,20,000.00\nGross profit: ₹62,500.00\nNet profit: ₹38,200.00', file: 'Profit and Loss 14-Dec-2026.pdf', time: '17:06' },
    ],
  },
];
const exampleKey = ref('outstanding');
const example = computed(() => EXAMPLES.find((e) => e.key === exampleKey.value) ?? EXAMPLES[0]);
watch([chatView, exampleKey], async () => {
  await nextTick();
  // Live: the newest message (bottom); Example: from the start.
  if (chatBox.value) chatBox.value.scrollTop = chatView.value === 'live' ? chatBox.value.scrollHeight : 0;
});
const chatPerson = computed(() => config.value?.people.find((p) => p.number === chatNumber.value) ?? null);
const chatBox = ref(null);
// Show the newest message, like WhatsApp does.
watch(
  () => chat.value.rows,
  async () => {
    await nextTick();
    if (chatBox.value && chatView.value === 'live') chatBox.value.scrollTop = chatBox.value.scrollHeight;
  },
);
// Vouchers / Masters tables: the newest 10 by default; the rest after "Show all".
const SHOW_FIRST = 10;
const allVouchers = ref(false);
const allMasters = ref(false);
const shownVouchers = computed(() => {
  const list = config.value?.vouchers ?? [];
  return allVouchers.value ? list : list.slice(0, SHOW_FIRST);
});
const shownMasters = computed(() => {
  const list = config.value?.masters ?? [];
  return allMasters.value ? list : list.slice(0, SHOW_FIRST);
});
watch(companyId, () => {
  allVouchers.value = false;
  allMasters.value = false;
});
const when = (ms) => new Date(ms).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
// Chat display: the time in each bubble, a date line where the day changes (like WhatsApp).
const timeOnly = (ms) => new Date(ms).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
function dayLabel(ms) {
  const d = new Date(ms);
  const today = new Date();
  const yest = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yest.toDateString()) return 'Yesterday';
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
}
const chatItems = computed(() => {
  let last = '';
  return chat.value.rows.map((m) => {
    const day = new Date(m.createdAt).toDateString();
    const showDay = day !== last;
    last = day;
    return { ...m, dayText: showDay ? dayLabel(m.createdAt) : null };
  });
});

// ---------------------------------------------------------------- log

const log = ref({ total: 0, rows: [] });
const logPage = ref(1);
const logSize = ref(10);
const logPages = computed(() => Math.max(1, Math.ceil(log.value.total / logSize.value)));
const logFrom = computed(() => (log.value.total ? (logPage.value - 1) * logSize.value + 1 : 0));
const logTo = computed(() => Math.min(logPage.value * logSize.value, log.value.total));
// Page buttons: first, last, and two either side of the current page; gaps shown as "…".
const logPageList = computed(() => {
  const last = logPages.value;
  const cur = logPage.value;
  const out = [];
  for (let n = 1; n <= last; n += 1) {
    if (n === 1 || n === last || Math.abs(n - cur) <= 2) out.push(n);
    else if (out[out.length - 1] !== '…') out.push('…');
  }
  return out;
});
function goLogPage(n) {
  logPage.value = Math.min(Math.max(1, n), logPages.value);
}
const openLog = ref(null);
async function loadLog() {
  if (!companyId.value) return;
  try {
    log.value = await api().listLog(companyId.value, { page: logPage.value, pageSize: logSize.value });
    // Entries removed / fewer than before: stay on a page that exists.
    if (logPage.value > logPages.value) logPage.value = logPages.value;
  } catch {
    log.value = { total: 0, rows: [] };
  }
}
const KIND_LABEL = { tool: 'Tool', 'tool-write': 'Asked OK', 'tool-error': 'Tool failed', action: 'Action', answer: 'Answer', error: 'Error', limit: 'Limit', reset: 'Reset' };
const KIND_TONE = { tool: 'info', 'tool-write': 'warn', 'tool-error': 'bad', action: 'ok', answer: '', error: 'bad', limit: 'warn', reset: '' };
const showDate = (ymd) => (ymd ? `${ymd.slice(6, 8)}-${ymd.slice(4, 6)}-${ymd.slice(0, 4)}` : '—');

// ---------------------------------------------------------------- refresh

function reloadAll() {
  loadConfig();
  loadChat();
  loadLog();
}
watch(companyId, () => {
  config.value = null;
  logPage.value = 1;
  reloadAll();
}, { immediate: true });
watch(chatNumber, loadChat);
watch(logPage, () => {
  openLog.value = null;
  loadLog();
});
watch(logSize, () => {
  if (logPage.value === 1) loadLog();
  else logPage.value = 1;
});
watch(
  () => status.snapshot?.assistant?.version,
  () => reloadAll(),
);

// ---------------------------------------------------------------- activity log
// Everything the AI Assistant did, newest first: WhatsApp messages received and answers sent,
// AI requests, tools, Tally requests (with the answer) and actions. Live while open.
const logOpen = ref(false);
const logRows = ref([]);
const logFilter = ref('all');
const logDetail = ref(null);
const logError = ref(null);
let logTimer = null;
const LOG_CLEARED_KEY = (id) => `wtc.as.logClearedAt.${id}`;
const logClearedAt = ref(0);
function readLogClearedAt() {
  try {
    logClearedAt.value = Number(localStorage.getItem(LOG_CLEARED_KEY(companyId.value))) || 0;
  } catch {
    logClearedAt.value = 0;
  }
}
async function loadActivity() {
  if (!companyId.value) return;
  try {
    logRows.value = await api().activityLog(companyId.value);
    logError.value = null;
  } catch (error) {
    logError.value = error.message;
  }
}
function stopLogTimer() {
  clearInterval(logTimer);
  logTimer = null;
}
function toggleLog() {
  logOpen.value = !logOpen.value;
  stopLogTimer();
  if (logOpen.value) {
    readLogClearedAt();
    loadActivity();
    logTimer = setInterval(loadActivity, 2000);
  }
}
async function clearLog() {
  if (!(await confirmBox('Clear the activity log? It starts empty from now. Chats and the saved log are not changed.'))) return;
  try {
    await api().clearActivity(companyId.value);
    logClearedAt.value = Date.now();
    try {
      localStorage.setItem(LOG_CLEARED_KEY(companyId.value), String(logClearedAt.value));
    } catch {
      // storage not available: cleared for this session only
    }
    logDetail.value = null;
    loadActivity();
  } catch (error) {
    logError.value = error.message;
  }
}
const LOG_FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'whatsapp', label: 'WhatsApp' },
  { value: 'ai', label: 'AI' },
  { value: 'tool', label: 'Tools' },
  { value: 'tally', label: 'Tally requests' },
  { value: 'action', label: 'Actions' },
];
const SOURCE = { whatsapp: 'WhatsApp', ai: 'AI', tally: 'Tally', tool: 'Tool', action: 'Action' };
const RESULT = { ok: 'OK', running: 'Waiting…', wait: 'Waiting', idle: 'Info', error: 'Failed', timeout: 'Timed out', 'tally-error': 'Tally error' };
const logVisible = computed(() => logRows.value.filter((r) => r.at >= logClearedAt.value));
const logShown = computed(() => (logFilter.value === 'all' ? logVisible.value : logVisible.value.filter((r) => r.source === logFilter.value)));
async function openLogRow(row) {
  if (logDetail.value?.key === row.key) {
    logDetail.value = null;
    return;
  }
  if (!row.ref || !row.hasBody) {
    logDetail.value = { key: row.key, row };
    return;
  }
  try {
    // Plain values: a Vue (reactive) object cannot cross the Electron bridge.
    const full = await api().activityEntry({ kind: row.ref.kind, id: row.ref.id });
    logDetail.value = { key: row.key, row, ...(full ?? { request: '', response: '(no longer kept)' }) };
  } catch (error) {
    logError.value = error.message;
  }
}
const size = (bytes) => (bytes === null || bytes === undefined ? '' : bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1048576).toFixed(1)} MB`);
const copyText = (text) => navigator.clipboard?.writeText(text ?? '');
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const took = (ms) => (ms === null || ms === undefined ? '—' : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);
watch(companyId, () => {
  logDetail.value = null;
  readLogClearedAt();
  if (logOpen.value) loadActivity();
});
onBeforeUnmount(stopLogTimer);
</script>

<template>
  <header class="page-header">
    <div>
      <h1>AI Assistant</h1>
      <p class="muted sub">Chosen people chat with an AI on WhatsApp – it reads Tally, sends PDFs and makes vouchers after their OK.</p>
    </div>
  </header>

  <section v-if="companies.length === 0" class="card empty">
    <p>Connect a Tally company first.</p>
    <router-link to="/companies" class="btn btn--primary">Connect Company</router-link>
  </section>

  <template v-else>
    <div class="company-pick">
      <label for="as-company">Company</label>
      <select id="as-company" v-model="companyId">
        <option v-for="c in companies" :key="c.id" :value="c.id">{{ c.name }}</option>
      </select>
    </div>

    <p v-if="loadMsg" class="alert" :class="`alert--${loadMsg.tone}`">{{ loadMsg.text }}</p>
    <section v-else-if="!config" class="card empty muted">Loading…</section>

    <template v-if="config">
      <!-- ============================== STATUS ============================== -->
      <section class="card hero" :class="{ off: !s.enabled }">
        <div class="hero__main">
          <span class="hero__icon" :class="{ on: s.enabled }" aria-hidden="true">AI</span>
          <div class="hero__title">
            <h2>{{ config.companyName }}</h2>
            <span class="hero__sub">
              <span class="state" :class="{ on: s.enabled }">{{ s.enabled ? 'Answering on WhatsApp' : 'Off' }}</span>
              <span class="dot" aria-hidden="true">·</span>
              {{ PROVIDER_INFO[s.provider].name }}
              <span class="mono">{{ s.provider === 'openai' ? s.openaiModel : s.claudeModel }}</span>
            </span>
          </div>
          <button type="button" class="switch" :class="{ on: s.enabled }" role="switch" :aria-checked="s.enabled" :disabled="saving" @click="toggleCompany">
            <span class="switch__knob" />
            <span>{{ s.enabled ? 'ON' : 'OFF' }}</span>
          </button>
        </div>

        <div v-if="!s.enabled && checklist.some((c) => !c.ok)" class="setup">
          <span class="setup__title">To turn on <span class="setup__count">{{ checklist.filter((c) => c.ok).length }}/{{ checklist.length }}</span></span>
          <ol class="setup__steps">
            <li v-for="(c, i) in checklist" :key="c.key" :class="{ done: c.ok }">
              <span class="setup__mark" aria-hidden="true">{{ c.ok ? '✓' : i + 1 }}</span>
              <router-link v-if="c.to && !c.ok" :to="c.to">{{ c.text }}</router-link>
              <span v-else>{{ c.text }}</span>
            </li>
          </ol>
        </div>

        <div v-if="settingsMsg" class="alert msg" :class="`alert--${settingsMsg.tone}`">
          <span>{{ settingsMsg.text }}</span>
          <button type="button" class="msg__close" aria-label="Close" @click="settingsMsg = null">×</button>
        </div>

        <div class="stats">
          <div class="stat">
            <span class="stat__label">People active</span>
            <span class="stat__value">{{ peopleStats.active }}<span class="stat__of">/{{ peopleStats.total }}</span></span>
          </div>
          <div class="stat" :class="{ 'stat--bad': todayPct >= 100 }">
            <span class="stat__label">Messages today</span>
            <span class="stat__value">{{ fmt(config.usage.today.messages) }}<span class="stat__of">/{{ fmt(s.dailyLimit) }}</span></span>
            <span class="meter"><span class="meter__fill" :class="{ warn: todayPct >= 80 }" :style="{ width: `${todayPct}%` }" /></span>
          </div>
          <div class="stat">
            <span class="stat__label">AI calls · month</span>
            <span class="stat__value">{{ fmt(config.usage.month.aiCalls) }}</span>
          </div>
          <div class="stat">
            <span class="stat__label">Tokens · month</span>
            <span class="stat__value">{{ fmt(config.usage.month.inputTokens + config.usage.month.outputTokens) }}</span>
            <span class="stat__hint">{{ fmt(config.usage.month.inputTokens) }} in · {{ fmt(config.usage.month.outputTokens) }} out</span>
          </div>
        </div>
      </section>

      <div class="split">
        <div class="col">
          <!-- ============================== AI CONNECTION ============================== -->
          <section class="card">
            <div class="bar">
              <div class="bar__title">
                <h2><span class="step">1</span> AI connection</h2>
              </div>
            </div>
            <div class="ai-pick">
              <button
                v-for="(info, p) in PROVIDER_INFO"
                :key="p"
                type="button"
                class="ai-opt"
                :class="{ open: vp === p, used: s.provider === p }"
                :aria-expanded="vp === p"
                @click="openProvider(p)"
              >
                <span class="provider__logo" :class="`provider__logo--${p}`" aria-hidden="true">{{ info.letter }}</span>
                <span class="ai-opt__name">
                  <strong>{{ info.name }} <span v-if="s.provider === p" class="ai-opt__used">In use</span></strong>
                  <span class="mono">{{ modelOf(p) }}</span>
                </span>
                <span class="ai-opt__key" :class="{ ok: config.keys[p].saved, bad: config.keys[p].unreadable && !config.keys[p].saved }">
                  {{ config.keys[p].saved ? 'Key ✓' : 'No key' }}
                </span>
                <span class="ai-opt__chev" aria-hidden="true">{{ vp === p ? '▴' : '▾' }}</span>
              </button>
            </div>

            <div v-if="vp" class="ai-cfg">
              <div class="cfg-row">
                <span class="cfg-row__label">API key</span>
                <div class="cfg-row__value">
                  <div v-if="config.keys[vp].saved && !replacing[vp]" class="key-saved">
                    <span class="key-saved__icon" aria-hidden="true">✓</span>
                    <span>Saved</span>
                    <span class="mono muted">{{ config.keys[vp].hint }}</span>
                    <span class="key-saved__actions">
                      <button type="button" class="link-btn" @click="replacing[vp] = true">Replace</button>
                      <button type="button" class="link-btn link-btn--bad" @click="clearKey(vp)">Remove</button>
                    </span>
                  </div>
                  <template v-else>
                    <div class="inline">
                      <input
                        v-model="keyInput[vp]"
                        type="password"
                        autocomplete="off"
                        spellcheck="false"
                        :placeholder="PROVIDER_INFO[vp].keyPrefix + '…'"
                        @keyup.enter="keyInput[vp] && saveKey(vp)"
                      />
                      <button type="button" class="btn btn--primary btn--sm" :disabled="!keyInput[vp] || busyKey === vp" @click="saveKey(vp)">
                        {{ busyKey === vp ? 'Saving…' : 'Save key' }}
                      </button>
                      <button v-if="replacing[vp]" type="button" class="btn btn--sm btn--ghost" @click="replacing[vp] = false; keyInput[vp] = ''">Cancel</button>
                    </div>
                    <span class="field-hint" :class="{ bad: config.keys[vp].unreadable }">
                      <template v-if="config.keys[vp].unreadable">The saved key cannot be read – paste it again.</template>
                      <template v-else>Get it from <span class="mono">{{ PROVIDER_INFO[vp].site }}</span> · encrypted on this computer</template>
                    </span>
                  </template>
                </div>
              </div>

              <div class="cfg-row">
                <label class="cfg-row__label" :for="`as-model-${vp}`">Model</label>
                <div class="cfg-row__value">
                  <input
                    :id="`as-model-${vp}`"
                    v-model="modelInput[vp]"
                    type="text"
                    class="mono cfg-input"
                    :list="`as-models-${vp}`"
                    spellcheck="false"
                    :placeholder="vp === 'claude' ? config.defaults.claudeModel : config.defaults.openaiModel"
                    @change="saveModel(vp)"
                  />
                  <datalist :id="`as-models-${vp}`">
                    <option v-for="m in PROVIDER_INFO[vp].models" :key="m.id" :value="m.id">{{ m.note }}</option>
                  </datalist>
                  <span v-if="PROVIDER_INFO[vp].models.some((m) => m.id === modelInput[vp]?.trim())" class="field-hint">{{ modelNote(vp) }}</span>
                </div>
              </div>

              <div class="cfg-foot">
                <button type="button" class="link-btn cfg-close" @click="viewProvider = null">Close</button>
                <span v-if="tested[vp]" class="test-result" :class="tested[vp].ok ? 'ok' : 'bad'">{{ tested[vp].ok ? '✓ Working' : '✕ Failed' }}</span>
                <button
                  type="button"
                  class="btn btn--sm"
                  :disabled="busyKey === vp || (!keyInput[vp] && !config.keys[vp].saved)"
                  @click="testKey(vp)"
                >
                  {{ busyKey === vp ? 'Checking…' : 'Test connection' }}
                </button>
                <button v-if="s.provider !== vp" type="button" class="btn btn--primary btn--sm" :disabled="saving" @click="setProvider(vp)">
                  Use {{ PROVIDER_INFO[vp].name }}
                </button>
                <span v-else class="in-use">● {{ PROVIDER_INFO[vp].name }} is in use</span>
              </div>
            </div>
            <div v-if="aiMsg" class="alert msg" :class="`alert--${aiMsg.tone}`">
              <span>{{ aiMsg.text }}</span>
              <button type="button" class="msg__close" aria-label="Close" @click="aiMsg = null">×</button>
            </div>
          </section>

          <!-- ============================== BEHAVIOUR ============================== -->
          <section class="card">
            <div class="bar">
              <div class="bar__title">
                <h2><span class="step">2</span> How it works</h2>
              </div>
            </div>
            <div class="fields">
              <label class="mini-field">
                New vouchers are made as
                <select :value="s.createAs" :disabled="saving" @change="save({ createAs: $event.target.value }, 'Saved.', behaviourMsg)">
                  <option value="optional">Optional (check in Tally first)</option>
                  <option value="regular">Regular</option>
                </select>
              </label>
              <label class="mini-field">
                Messages per day
                <span class="unit"><input type="number" :min="config.limits.dailyMin" :max="config.limits.dailyMax" :value="s.dailyLimit" @change="setNumber('dailyLimit', $event.target, 'Daily limit')" /> max</span>
              </label>
              <label class="mini-field">
                Chat memory
                <span class="unit"><input type="number" :min="config.limits.memoryMin" :max="config.limits.memoryMax" :value="s.memoryHours" @change="setNumber('memoryHours', $event.target, 'Chat memory')" /> hours</span>
              </label>
            </div>
            <div class="setting">
              <div>
                <div class="setting__label">Report period</div>
                <p class="setting__help">No dates given: last 12 months. Any period in own words works – “aaj ka”, “pichhle mahine ka”, “April se”. Balance Sheet and outstanding: as on today.</p>
              </div>
            </div>
            <div class="setting">
              <div>
                <div class="setting__label">Change vouchers</div>
                <p class="setting__help">Only its own vouchers, after the person's OK. Try on a test company first.</p>
              </div>
              <button type="button" class="switch" :class="{ on: s.allowEdit }" role="switch" :aria-checked="s.allowEdit" :disabled="saving" @click="toggleEdit">
                <span class="switch__knob" />
                <span>{{ s.allowEdit ? 'ON' : 'OFF' }}</span>
              </button>
            </div>
            <div class="setting setting--col">
              <label class="setting__label" for="as-instructions">Instructions for the AI <span class="muted small">(optional)</span></label>
              <textarea id="as-instructions" v-model="instructions" rows="6" :maxlength="config.limits.instructionsMax" :placeholder="INSTRUCTIONS_EXAMPLE" />
              <div class="textarea-foot">
                <span class="muted small">{{ instructions.length }} / {{ config.limits.instructionsMax }}</span>
                <button type="button" class="btn btn--primary btn--sm" :disabled="savingRules || instructions === s.instructions" @click="saveInstructions">{{ savingRules ? 'Saving…' : 'Save instructions' }}</button>
              </div>
            </div>
            <div v-if="behaviourMsg" class="alert msg" :class="`alert--${behaviourMsg.tone}`">
              <span>{{ behaviourMsg.text }}</span>
              <button type="button" class="msg__close" aria-label="Close" @click="behaviourMsg = null">×</button>
            </div>
          </section>

          <!-- ============================== PEOPLE ============================== -->
          <section class="card">
            <div class="bar">
              <div class="bar__title">
                <h2><span class="step">3</span> People <span class="pill">{{ peopleStats.total }}</span></h2>
                <span class="muted small">Only these numbers can chat with it.</span>
              </div>
              <button v-if="!form" type="button" class="btn btn--primary btn--sm" @click="startAdd">+ Add person</button>
            </div>

            <div v-if="personMsg" class="alert msg msg--top" :class="`alert--${personMsg.tone}`">
              <span>{{ personMsg.text }}</span>
              <button type="button" class="msg__close" aria-label="Close" @click="personMsg = null">×</button>
            </div>

            <div v-if="form" class="user-form">
              <h3 class="user-form__title">{{ form.id ? `Edit ${form.name || 'person'}` : 'Add a person' }}</h3>
              <div class="user-form__row">
                <label class="mini-field">Name <input v-model="form.name" type="text" maxlength="60" placeholder="Ramesh" /></label>
                <label class="mini-field">WhatsApp number <input v-model="form.number" type="text" placeholder="98765 43210" /></label>
              </div>
              <div class="perm">
                <div class="perm__head">
                  <span>May do <span class="perm__count">{{ form.tools.length }}/{{ config.permissions.length }}</span></span>
                  <span class="may-do__all">
                    <button type="button" class="link-btn" @click="tickAll(true)">Tick all</button>
                    <button type="button" class="link-btn" @click="tickAll(false)">Clear</button>
                  </span>
                </div>
                <div v-for="g in permGroups" :key="g.key" class="perm__group">
                  <span class="perm__group-title" :class="{ write: g.key === 'write' }">{{ g.title }}</span>
                  <div class="perm__grid">
                    <button
                      v-for="k in g.list"
                      :key="k"
                      type="button"
                      class="perm__item"
                      :class="{ on: form.tools.includes(k), write: WRITE_TOOLS.has(k) }"
                      role="checkbox"
                      :aria-checked="form.tools.includes(k)"
                      :title="config.permissionLabels[k]"
                      @click="toggleTool(k)"
                    >
                      <span class="perm__box" aria-hidden="true">{{ form.tools.includes(k) ? '✓' : '' }}</span>
                      <span class="perm__text">
                        <strong>{{ permTitle(k) }}</strong>
                        <span v-if="permDesc(k)">{{ permDesc(k) }}</span>
                      </span>
                    </button>
                  </div>
                </div>
              </div>
              <div class="form-actions">
                <label class="tick"><input v-model="form.enabled" type="checkbox" /> Active</label>
                <button type="button" class="btn btn--sm" @click="form = null">Cancel</button>
                <button type="button" class="btn btn--primary btn--sm" :disabled="savingPerson" @click="savePerson">{{ savingPerson ? 'Saving…' : 'Save' }}</button>
              </div>
            </div>

            <ul v-if="config.people.length" class="people">
              <li v-for="p in config.people" :key="p.id" class="person" :class="{ dim: !p.enabled }">
                <span class="avatar">{{ initials(p.name) }}</span>
                <div class="person__main">
                  <div class="person__name">
                    <span class="person__title">{{ p.name }}</span>
                    <span class="person__num mono">+{{ p.number }}</span>
                    <span v-if="!p.enabled" class="person__paused">Paused</span>
                  </div>
                  <div class="person__access">
                    <span v-if="p.tools.length === config.permissions.length" class="role role--all">All access</span>
                    <template v-else-if="p.tools.length">
                      <span v-if="p.tools.some((k) => !WRITE_TOOLS.has(k))" class="access">
                        <span class="access__label">Sees</span>{{ p.tools.filter((k) => !WRITE_TOOLS.has(k)).map((k) => SHORT[k]).join(', ') }}
                      </span>
                      <span v-if="p.tools.some((k) => WRITE_TOOLS.has(k))" class="access access--write">
                        <span class="access__label">Does</span>{{ p.tools.filter((k) => WRITE_TOOLS.has(k)).map((k) => SHORT[k]).join(', ') }}
                      </span>
                    </template>
                    <span v-else class="muted small">Nothing ticked</span>
                    <span
                      v-if="p.usedBy.length"
                      class="person__also"
                      :title="`While the assistant is ON, this number's messages come here, not to ${p.usedBy.join(', ')}.`"
                    >Also in {{ p.usedBy.join(', ') }}</span>
                  </div>
                </div>
                <div class="person__actions">
                  <button type="button" class="switch switch--sm" :class="{ on: p.enabled }" role="switch" :aria-checked="p.enabled" :title="p.enabled ? 'Active – click to pause' : 'Paused – click to turn on'" @click="togglePerson(p)">
                    <span class="switch__knob" />
                  </button>
                  <button type="button" class="act-btn" title="Edit" @click="startEdit(p)">Edit</button>
                  <button type="button" class="act-btn act-btn--bad" title="Remove" @click="removePerson(p)">Remove</button>
                </div>
              </li>
            </ul>
            <div v-else-if="!form" class="empty-people">
              <p class="muted">No one yet.</p>
              <button type="button" class="btn btn--primary btn--sm" @click="startAdd">+ Add person</button>
            </div>
          </section>
        </div>

        <!-- ============================== CHATS ============================== -->
        <aside class="card phone">
          <div class="bar">
            <div class="bar__title">
              <h2>Example chats</h2>
            </div>
            <span class="example-tag">Sample</span>
          </div>
          <div class="example-pick" role="tablist" aria-label="Example">
            <button
              v-for="e in EXAMPLES"
              :key="e.key"
              type="button"
              role="tab"
              class="chip"
              :class="{ active: exampleKey === e.key }"
              :aria-selected="exampleKey === e.key"
              @click="exampleKey = e.key"
            >
              {{ e.label }}
            </button>
          </div>
          <div class="phone__bar">
            <span class="phone__who">
              <span class="phone__avatar">AI</span>
              <span class="phone__name">
                {{ config.companyName }}
                <small>AI Assistant</small>
              </span>
            </span>
          </div>
          <div ref="chatBox" class="phone__chat">
            <p class="chat-day">Today</p>
            <div v-for="(m, i) in example.chat" :key="`${exampleKey}-${i}`" class="bubble" :class="m.dir === 'out' ? 'bubble--out' : 'bubble--in'">
              <div v-if="m.file" class="doc">
                <span class="doc__icon">PDF</span>
                <span class="doc__name">{{ m.file }}</span>
              </div>
              <div v-html="waHtml(m.text)" />
              <div class="bubble__time">{{ m.time }}<span v-if="m.dir === 'out'" class="ticks">✓✓</span></div>
            </div>
          </div>
          <p class="phone__foot muted">Example only – nothing is sent and nothing goes to Tally.</p>
        </aside>
      </div>

      <!-- ============================== VOUCHERS ============================== -->
      <section v-if="config.vouchers.length" class="card">
        <div class="bar">
          <div class="bar__title">
            <h2>Vouchers made by the assistant <span class="pill">{{ config.vouchers.length }}</span></h2>
            <span class="muted small">The code is in Tally's Reference and Narration.</span>
          </div>
          <button v-if="config.vouchers.length > SHOW_FIRST" type="button" class="btn btn--sm" @click="allVouchers = !allVouchers">
            {{ allVouchers ? 'Show less' : `Show all ${config.vouchers.length}` }}
          </button>
        </div>
        <div class="table-wrap">
          <table class="table">
            <thead><tr><th>Code</th><th>Type</th><th>No.</th><th>Date</th><th>Asked by</th></tr></thead>
            <tbody>
              <tr v-for="v in shownVouchers" :key="v.id">
                <td class="mono">{{ v.code }}</td>
                <td>{{ v.voucherType }}</td>
                <td>{{ v.voucherNo || '—' }}</td>
                <td class="nowrap">{{ showDate(v.date) }}</td>
                <td class="mono">+{{ v.number }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <!-- ============================== MASTERS ============================== -->
      <section v-if="config.masters?.length" class="card">
        <div class="bar">
          <div class="bar__title">
            <h2>Masters made by the assistant <span class="pill">{{ config.masters.length }}</span></h2>
            <span class="muted small">Created after the person's OK.</span>
          </div>
          <button v-if="config.masters.length > SHOW_FIRST" type="button" class="btn btn--sm" @click="allMasters = !allMasters">
            {{ allMasters ? 'Show less' : `Show all ${config.masters.length}` }}
          </button>
        </div>
        <div class="table-wrap">
          <table class="table">
            <thead><tr><th>Type</th><th>Name</th><th>Under</th><th>When</th><th>Asked by</th></tr></thead>
            <tbody>
              <tr v-for="x in shownMasters" :key="x.id">
                <td><span class="pill pill--info">{{ x.typeLabel }}</span></td>
                <td>{{ x.name }}</td>
                <td>{{ x.group || '—' }}</td>
                <td class="nowrap">{{ when(x.createdAt) }}</td>
                <td class="mono">+{{ x.number }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <!-- ============================== LOG ============================== -->
      <section class="card">
        <div class="bar">
          <div class="bar__title">
            <h2>Log <span class="pill">{{ fmt(log.total) }}</span></h2>
            <span class="muted small">Click a row for details.</span>
          </div>
          <button type="button" class="btn btn--sm" @click="loadLog">Refresh</button>
        </div>
        <div v-if="log.rows.length" class="table-wrap">
          <table class="table log">
            <thead><tr><th>When</th><th>Number</th><th>Kind</th><th>What</th></tr></thead>
            <tbody>
              <template v-for="r in log.rows" :key="r.id">
                <tr class="click" :class="{ open: openLog === r.id }" @click="openLog = openLog === r.id ? null : r.id">
                  <td class="nowrap">{{ when(r.createdAt) }}</td>
                  <td class="mono nowrap">{{ r.number ? `+${r.number}` : '—' }}</td>
                  <td><span class="pill" :class="KIND_TONE[r.kind] ? `pill--${KIND_TONE[r.kind]}` : ''">{{ KIND_LABEL[r.kind] ?? r.kind }}</span></td>
                  <td class="text">{{ r.title }} <span v-if="r.detail" class="chev">{{ openLog === r.id ? '▴' : '▾' }}</span></td>
                </tr>
                <tr v-if="openLog === r.id && r.detail" class="detail-row"><td colspan="4"><pre class="detail">{{ r.detail }}</pre></td></tr>
              </template>
            </tbody>
          </table>
        </div>
        <p v-else class="empty-row muted">No entries yet.</p>
        <nav v-if="log.total" class="pager" aria-label="Log pages">
          <span class="muted small">Showing {{ fmt(logFrom) }}–{{ fmt(logTo) }} of {{ fmt(log.total) }}</span>
          <div v-if="logPages > 1" class="pages">
            <button type="button" class="page-btn" :disabled="logPage <= 1" aria-label="Previous page" @click="goLogPage(logPage - 1)">‹ Prev</button>
            <template v-for="(n, i) in logPageList" :key="`${n}-${i}`">
              <span v-if="n === '…'" class="gap">…</span>
              <button v-else type="button" class="page-btn" :class="{ on: n === logPage }" :aria-current="n === logPage ? 'page' : undefined" @click="goLogPage(n)">{{ n }}</button>
            </template>
            <button type="button" class="page-btn" :disabled="logPage >= logPages" aria-label="Next page" @click="goLogPage(logPage + 1)">Next ›</button>
          </div>
        </nav>
      </section>

      <!-- ============================== ACTIVITY LOG ============================== -->
      <section class="card log-card">
        <div class="head">
          <button type="button" class="log-toggle" :aria-expanded="logOpen" @click="toggleLog">
            <svg class="log-toggle__chevron" :class="{ open: logOpen }" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>
            <h2>Activity log · {{ config.companyName }}</h2>
          </button>
          <span v-if="logOpen" class="log-actions">
            <span class="muted small">Live · {{ logShown.length }} entr{{ logShown.length === 1 ? 'y' : 'ies' }}</span>
            <button type="button" class="btn btn--sm btn--danger-line" :disabled="!logVisible.length" @click="clearLog">Clear logs</button>
          </span>
        </div>
        <p class="muted small">Live: WhatsApp messages, AI requests, tools, requests to Tally (with the answer) and replies. Click a row for details.</p>

        <template v-if="logOpen">
          <div class="log-filters">
            <button
              v-for="f in LOG_FILTERS"
              :key="f.value"
              type="button"
              class="log-chip"
              :class="{ on: logFilter === f.value }"
              @click="logFilter = f.value"
            >
              {{ f.label }}
            </button>
          </div>
          <p v-if="logError" class="alert alert--bad">{{ logError }}</p>
          <p v-if="!logShown.length" class="muted small">Nothing yet. Each step shows here as soon as someone sends a message.</p>
          <div v-else class="table-wrap">
            <table class="table log-table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>What happened</th>
                  <th>Took</th>
                  <th>Result</th>
                </tr>
              </thead>
              <tbody>
                <template v-for="row in logShown" :key="row.key">
                  <tr class="log-row" :class="{ open: logDetail?.key === row.key }" @click="openLogRow(row)">
                    <td class="mono">{{ clock(row.at) }}<div class="muted small">{{ new Date(row.at).toLocaleDateString() }}</div></td>
                    <td>
                      <span class="log-src" :class="`log-src--${row.source}`">{{ SOURCE[row.source] ?? row.source }}</span>
                      <strong>{{ row.title }}</strong>
                      <div class="muted small" :class="{ mono: row.source === 'tally' }">{{ row.detail }}</div>
                    </td>
                    <td class="mono" :class="{ slow: row.ms >= 10000 }">{{ took(row.ms) }}</td>
                    <td>
                      <span class="log-badge" :class="`log-badge--${row.status}`">{{ RESULT[row.status] ?? row.status }}</span>
                      <div v-if="row.result || row.bytes" class="muted small">{{ row.result }}<template v-if="row.bytes !== null && row.bytes !== undefined"> · {{ size(row.bytes) }}</template></div>
                    </td>
                  </tr>

                  <!-- details -->
                  <tr v-if="logDetail?.key === row.key" class="log-detail">
                    <td colspan="4">
                      <div class="log-meta">
                        <span><span class="muted">When:</span> {{ new Date(row.at).toLocaleString() }}</span>
                        <template v-if="row.source === 'tally'">
                          <span v-if="logDetail.url"><span class="muted">Address:</span> <span class="mono">{{ logDetail.url }}</span></span>
                          <span v-if="logDetail.company"><span class="muted">Company:</span> {{ logDetail.company }}</span>
                          <span v-if="logDetail.filter"><span class="muted">Filter:</span> <span class="mono">{{ logDetail.filter }}</span></span>
                        </template>
                      </div>
                      <div v-if="row.hasBody" class="log-xml">
                        <div>
                          <div class="log-xml__head">
                            <strong>{{ row.source === 'tally' ? 'Request sent to Tally' : row.source === 'ai' ? 'Sent to the AI' : 'Text' }}</strong>
                            <button type="button" class="btn btn--sm btn--link" @click.stop="copyText(logDetail.request)">Copy</button>
                          </div>
                          <pre>{{ logDetail.request || (row.source === 'tally' ? '(no body: a plain check that Tally is running)' : '(nothing)') }}</pre>
                        </div>
                        <div>
                          <div class="log-xml__head">
                            <strong>{{ row.source === 'tally' ? "Tally's answer" : row.source === 'ai' ? "AI's answer" : row.source === 'tool' ? 'Tool call and result' : 'Message' }}</strong>
                            <button type="button" class="btn btn--sm btn--link" @click.stop="copyText(logDetail.response)">Copy</button>
                          </div>
                          <pre>{{ logDetail.response || logDetail.error || (row.status === 'running' ? 'Waiting…' : '(nothing)') }}</pre>
                        </div>
                      </div>
                      <pre v-else-if="row.detail" class="log-text">{{ row.detail }}</pre>
                      <p v-else class="muted small">No text.</p>
                    </td>
                  </tr>
                </template>
              </tbody>
            </table>
          </div>
        </template>
      </section>
    </template>
  </template>

  <div v-if="ask" class="ask" role="dialog" aria-modal="true" @keydown.esc="answerAsk(false)">
    <div class="ask__box">
      <p class="ask__text">{{ ask.text }}</p>
      <div class="ask__buttons">
        <button type="button" class="btn btn--sm" @click="answerAsk(false)">Cancel</button>
        <button type="button" class="btn btn--primary btn--sm" autofocus @click="answerAsk(true)">Yes</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.ask {
  position: fixed; inset: 0; z-index: 50; display: flex; align-items: center; justify-content: center;
  background: rgba(15, 23, 42, 0.35);
}
.ask__box {
  width: min(440px, calc(100vw - 40px)); background: var(--surface); border: 1px solid var(--line);
  border-radius: 12px; padding: 18px 20px; box-shadow: 0 12px 32px rgba(0, 0, 0, 0.18);
}
.ask__text { margin: 0 0 16px; font-size: 14px; line-height: 1.5; }
.ask__buttons { display: flex; justify-content: flex-end; gap: 8px; }
.sub { margin: 4px 0 0; font-size: 13px; }
.small { font-size: 12px; }
.mono { font-family: var(--font-mono); }
.nowrap { white-space: nowrap; }
.empty { text-align: center; padding: 32px; }
/* Same as Customer Requests with AI */
.company-pick { display: flex; align-items: center; gap: 10px; margin-bottom: 16px; }
.company-pick label { font-weight: 600; font-size: 13px; }
select, textarea {
  font: inherit; padding: 7px 10px; border-radius: 8px;
  border: 1px solid var(--line); background: var(--bg); color: var(--fg);
}
select:focus, textarea:focus { outline: 2px solid var(--accent); outline-offset: -1px; }

.card { padding: 0; overflow: hidden; }
.bar {
  display: flex; align-items: center; gap: 10px; padding: 12px 18px; min-height: 54px; box-sizing: border-box;
  border-bottom: 1px solid var(--line); flex-wrap: wrap;
}
.bar__title { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.bar__title h2 { margin: 0; font-size: 14.5px; font-weight: 600; display: flex; align-items: center; gap: 8px; }
.step {
  width: 20px; height: 20px; border-radius: 50%; background: var(--accent); color: #fff;
  font-size: 11px; font-weight: 700; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
}
.btn--sm { padding: 5px 12px; font-size: 12.5px; }
.btn--ghost { background: none; }
.btn--danger { color: var(--bad); }
.btn--danger:not(:disabled):hover { background: var(--bad-bg); border-color: var(--bad-bg); }
.msg {
  margin: 12px 18px; display: flex; align-items: center; gap: 10px;
  font-size: 12.5px; line-height: 1.4; padding: 10px 14px; border-radius: 10px;
}
.msg.alert--warn { border: 1px solid color-mix(in srgb, var(--warn) 25%, transparent); }
.msg.alert--bad { border: 1px solid color-mix(in srgb, var(--bad) 25%, transparent); }
.msg.alert--ok { border: 1px solid color-mix(in srgb, var(--ok) 25%, transparent); }
.msg + .people, .msg + .user-form { border-top: 1px solid var(--line); }
.msg__close { margin-left: auto; border: 0; background: none; color: inherit; font-size: 16px; line-height: 1; cursor: pointer; }

/* status */
.hero__main { display: flex; align-items: center; gap: 12px; padding: 14px 18px; }
.hero__icon {
  width: 36px; height: 36px; border-radius: 10px; display: inline-flex; align-items: center; justify-content: center;
  font-weight: 800; font-size: 12.5px; letter-spacing: 0.04em; background: var(--idle-bg); color: var(--muted); flex-shrink: 0;
}
.hero__icon.on { background: linear-gradient(135deg, var(--accent), #0b5f8a); color: #fff; }
.hero__title { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.hero__title h2 { margin: 0; font-size: 15px; font-weight: 600; line-height: 1.3; }
.hero__sub { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12px; color: var(--muted); }
.hero__sub .mono { font-size: 11.5px; }
.hero__sub .dot { opacity: 0.6; }
.state { font-weight: 600; }
.state.on { color: var(--ok); }
.setup {
  display: flex; align-items: center; gap: 10px 16px; flex-wrap: wrap;
  margin: 0 18px 14px; padding: 9px 12px; border-radius: 10px;
  background: var(--bg); border: 1px solid var(--line);
}
.setup__title { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); }
.setup__count { margin-left: 4px; color: var(--warn); }
.setup__steps { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: 6px 18px; }
.setup__steps li { display: inline-flex; align-items: center; gap: 7px; font-size: 12.5px; font-weight: 500; color: var(--fg); }
.setup__steps li.done { color: var(--muted); }
.setup__steps a { color: var(--accent); font-weight: 600; text-decoration: none; }
.setup__steps a:hover { text-decoration: underline; }
.setup__mark {
  width: 18px; height: 18px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center;
  font-size: 10.5px; font-weight: 700; border: 1.5px solid var(--warn); color: var(--warn); flex-shrink: 0;
}
.setup__steps li.done .setup__mark { background: var(--ok); border-color: var(--ok); color: #fff; }
.stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); border-top: 1px solid var(--line); }
.stat { display: flex; flex-direction: column; padding: 11px 18px 12px; gap: 4px; }
.stat + .stat { border-left: 1px solid var(--line); }
.stat__value { font-size: 18px; font-weight: 650; line-height: 1.2; font-variant-numeric: tabular-nums; }
.stat__of { font-size: 12.5px; color: var(--muted); font-weight: 500; margin-left: 1px; }
.stat__label { font-size: 10.5px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); }
.stat__hint { font-size: 11px; color: var(--muted); }
.stat--bad .stat__value { color: var(--bad); }
.meter { height: 5px; border-radius: 999px; background: var(--idle-bg); overflow: hidden; margin-top: 4px; }
.meter__fill { display: block; height: 100%; background: var(--accent); border-radius: inherit; transition: width 0.3s; }
.meter__fill.warn { background: var(--warn); }
.hero.off .stat__value { color: var(--muted); }

/* layout */
.split { display: grid; grid-template-columns: minmax(0, 1fr) 360px; gap: 16px; align-items: start; margin: 16px 0; }
.col { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.col > .card, .split > .card { margin-bottom: 0; }

/* AI connection */
.ai-pick { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; padding: 14px 18px; }
.ai-opt {
  display: flex; align-items: center; gap: 10px; font: inherit; text-align: left; cursor: pointer;
  padding: 10px 12px; border-radius: 10px; border: 1px solid var(--line); background: var(--bg); color: var(--fg);
  transition: border-color 0.12s, background 0.12s;
}
.ai-opt:hover { border-color: var(--accent); }
.ai-opt.used { background: var(--surface); }
.ai-opt.open { border-color: var(--accent); background: var(--surface); }
.ai-opt__used {
  margin-left: 6px; font-size: 10.5px; font-weight: 700; padding: 1px 7px; border-radius: 999px;
  background: var(--ok-bg); color: var(--ok); vertical-align: 1px;
}
.ai-opt__key { font-size: 11.5px; font-weight: 600; color: var(--muted); white-space: nowrap; }
.ai-opt__key.ok { color: var(--ok); }
.ai-opt__key.bad { color: var(--bad); }
.ai-opt__chev { font-size: 11px; color: var(--muted); width: 12px; text-align: center; }
.ai-opt__name { flex: 1; min-width: 0; display: flex; flex-direction: column; line-height: 1.25; }
.ai-opt__name strong { font-size: 13.5px; font-weight: 600; }
.ai-opt__name > span { font-size: 11.5px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pill--idle { background: var(--idle-bg); color: var(--muted); }
.provider__logo {
  width: 28px; height: 28px; border-radius: 7px; display: inline-flex; align-items: center; justify-content: center;
  color: #fff; font-weight: 800; font-size: 13px; flex-shrink: 0;
}
.provider__logo--claude { background: #d97757; }
.provider__logo--openai { background: #10a37f; }

.ai-cfg { margin: 0 18px 16px; border: 1px solid var(--line); border-radius: 10px; background: var(--surface); }
.cfg-row { display: grid; grid-template-columns: 110px minmax(0, 1fr); gap: 12px; align-items: start; padding: 12px 14px; }
.cfg-row + .cfg-row { border-top: 1px solid var(--line); }
.cfg-row__label { font-size: 12.5px; font-weight: 600; color: var(--muted); padding-top: 7px; }
.cfg-row__value { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.cfg-input, .inline input {
  font: inherit; font-size: 13px; padding: 6px 10px; border-radius: 8px;
  border: 1px solid var(--line); background: var(--bg); color: var(--fg); min-width: 0;
}
.cfg-input { max-width: 320px; }
.inline { display: flex; gap: 6px; max-width: 460px; }
.inline input { flex: 1; }
.key-saved {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 13px; font-weight: 600; color: var(--ok);
  padding: 6px 4px 6px 10px; border-radius: 8px; background: var(--ok-bg); max-width: 460px;
}
.key-saved .mono { font-weight: 400; font-size: 12px; }
.key-saved__icon {
  width: 18px; height: 18px; border-radius: 50%; background: var(--ok); color: #fff; font-size: 11px;
  display: inline-flex; align-items: center; justify-content: center;
}
.key-saved__actions { margin-left: auto; display: inline-flex; gap: 4px; }
.link-btn {
  border: 0; background: none; font: inherit; font-size: 12.5px; font-weight: 600; color: var(--accent);
  cursor: pointer; padding: 4px 6px; border-radius: 6px;
}
.link-btn:hover { background: var(--surface); }
.link-btn--bad { color: var(--bad); }
.field-hint { font-size: 11.5px; font-weight: 400; color: var(--muted); }
.field-hint.bad { color: var(--bad); font-weight: 600; }
.cfg-foot {
  display: flex; align-items: center; justify-content: flex-end; gap: 8px;
  padding: 10px 14px; border-top: 1px solid var(--line); background: var(--bg); border-radius: 0 0 10px 10px;
}
.test-result { font-size: 12.5px; font-weight: 700; margin-right: auto; }
.test-result.ok { color: var(--ok); }
.test-result.bad { color: var(--bad); }
.in-use { font-size: 12.5px; font-weight: 600; color: var(--ok); }
.cfg-close { margin-right: auto; color: var(--muted); }
.cfg-close + .test-result { margin-right: 0; }

/* behaviour */
.fields { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px 14px; padding: 14px 18px; }
.mini-field { display: flex; flex-direction: column; gap: 5px; font-size: 12px; font-weight: 600; color: var(--muted); min-width: 0; }
.mini-field input, .mini-field select, .mini-field .unit { color: var(--fg); }
.mini-field input, .mini-field select {
  font: inherit; font-weight: 400; padding: 7px 10px; border-radius: 8px;
  border: 1px solid var(--line); background: var(--surface); color: var(--fg);
}
.unit { display: flex; align-items: center; gap: 8px; font-weight: 400; color: var(--muted); }
.unit input { width: 80px; }
.setting { display: flex; align-items: center; gap: 16px; padding: 12px 18px; border-top: 1px solid var(--line); }
.setting > div { flex: 1; }
.setting--col { flex-direction: column; align-items: stretch; gap: 8px; }
.setting__label { font-size: 13px; font-weight: 600; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.setting__help { margin: 3px 0 0; font-size: 12px; line-height: 1.5; color: var(--muted); }
textarea { width: 100%; box-sizing: border-box; resize: vertical; min-height: 120px; line-height: 1.5; font-size: 13px; }
textarea::placeholder { color: var(--muted); opacity: 0.7; font-style: italic; }
.textarea-foot { display: flex; align-items: center; justify-content: space-between; gap: 10px; }

/* switch */
.switch {
  display: inline-flex; align-items: center; gap: 8px; border: 1px solid var(--line);
  background: var(--idle-bg); border-radius: 999px; padding: 3px 12px 3px 3px; cursor: pointer;
  font: inherit; font-size: 12.5px; font-weight: 700; color: var(--muted); flex-shrink: 0;
}
.switch:disabled { cursor: not-allowed; opacity: 0.6; }
.switch__knob {
  width: 20px; height: 20px; border-radius: 50%; background: var(--surface);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2); transition: transform 0.15s;
}
.switch.on { background: var(--accent); border-color: var(--accent); color: #fff; }
.switch--sm { padding: 2px; width: 38px; }
.switch--sm.on .switch__knob { transform: translateX(16px); }

/* people */
.user-form {
  display: flex; flex-direction: column; gap: 12px; padding: 14px 18px;
  border-bottom: 1px solid var(--line); background: var(--bg);
}
.user-form__title { margin: 0; font-size: 14px; }
.user-form__row { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.chips-pick { display: flex; flex-wrap: wrap; gap: 8px; }
.pick {
  font: inherit; font-size: 12.5px; font-weight: 500; padding: 6px 12px; border-radius: 8px;
  border: 1px solid var(--line); background: var(--surface); color: var(--muted); cursor: pointer;
}
.pick.active { border-color: var(--accent); background: var(--ok-bg); color: var(--fg); font-weight: 600; }
.pick.write.active { border-color: var(--warn); background: var(--warn-bg); }
.seg { display: inline-flex; border-radius: 999px; padding: 2px; background: var(--surface); border: 1px solid var(--line); align-self: flex-start; }
.seg button {
  border: 0; background: none; font: inherit; font-size: 12px; font-weight: 600; color: var(--muted);
  padding: 4px 12px; border-radius: 999px; cursor: pointer;
}
.seg button.active { background: var(--accent); color: #fff; }
.tick { display: flex; align-items: center; gap: 6px; font-size: 13px; }
.tick input { accent-color: var(--accent); }
.form-actions { display: flex; gap: 8px; justify-content: flex-end; align-items: center; padding-top: 12px; border-top: 1px solid var(--line); }
.form-actions .tick { margin-right: auto; }
.perm { display: flex; flex-direction: column; gap: 12px; }
.perm__head { display: flex; align-items: center; gap: 8px; font-size: 12px; font-weight: 600; color: var(--muted); }
.perm__count { margin-left: 4px; font-size: 11px; padding: 1px 7px; border-radius: 999px; background: var(--idle-bg); }
.perm__group { display: flex; flex-direction: column; gap: 6px; }
.perm__group-title { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
.perm__group-title.write { color: var(--warn); }
.perm__grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.perm__item {
  display: flex; align-items: flex-start; gap: 10px; text-align: left; font: inherit; cursor: pointer;
  padding: 9px 11px; border-radius: 8px; border: 1px solid var(--line); background: var(--surface); color: var(--fg);
  transition: border-color 0.12s, background 0.12s;
}
.perm__item:hover { border-color: var(--accent); }
.perm__box {
  width: 16px; height: 16px; margin-top: 1px; border-radius: 4px; border: 1.5px solid var(--line); flex-shrink: 0;
  display: inline-flex; align-items: center; justify-content: center; font-size: 11px; font-weight: 800; color: #fff;
}
.perm__item.on { border-color: var(--accent); background: var(--ok-bg); }
.perm__item.on .perm__box { background: var(--accent); border-color: var(--accent); }
.perm__item.write.on { border-color: var(--warn); background: var(--warn-bg); }
.perm__item.write.on .perm__box { background: var(--warn); border-color: var(--warn); }
.perm__text { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.perm__text strong { font-size: 13px; font-weight: 600; }
.perm__text span { font-size: 11.5px; color: var(--muted); line-height: 1.35; }
.people { list-style: none; margin: 0; padding: 0; }
.person { display: flex; align-items: center; gap: 12px; padding: 12px 18px; border-bottom: 1px solid var(--line); transition: background 0.12s; }
.person:hover { background: var(--bg); }
.person:last-child { border-bottom: 0; }
.person.dim .person__main, .person.dim .avatar { opacity: 0.5; }
.avatar {
  width: 32px; height: 32px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center;
  font-weight: 700; font-size: 12px; color: #fff; flex-shrink: 0; background: #7c5cff;
}
.may-do { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.may-do__all { margin-left: auto; display: inline-flex; gap: 12px; }
.link-btn { background: none; border: 0; padding: 0; font: inherit; font-size: 12px; font-weight: 600; color: var(--accent); cursor: pointer; }
.link-btn:hover { text-decoration: underline; }
.person__main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 5px; }
.person__name { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.person__title { font-weight: 600; font-size: 13.5px; }
.person__num { font-size: 12px; color: var(--muted); }
.person__paused { font-size: 10.5px; font-weight: 700; padding: 1px 7px; border-radius: 999px; background: var(--idle-bg); color: var(--muted); }
.person__access { display: flex; align-items: center; gap: 6px 14px; flex-wrap: wrap; font-size: 12px; }
.access { color: var(--fg); }
.access__label {
  font-size: 10.5px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: var(--info); margin-right: 6px;
}
.access--write .access__label { color: var(--warn); }
.person__also {
  font-size: 11.5px; color: var(--warn); cursor: help; border-bottom: 1px dashed color-mix(in srgb, var(--warn) 50%, transparent);
}
.person__also::before { content: '⚠ '; }
.act-btn {
  font: inherit; font-size: 12.5px; font-weight: 600; padding: 5px 10px; border-radius: 7px; cursor: pointer;
  border: 1px solid transparent; background: none; color: var(--muted);
}
.act-btn:hover { background: var(--surface); border-color: var(--line); color: var(--fg); }
.act-btn--bad:hover { color: var(--bad); border-color: color-mix(in srgb, var(--bad) 30%, transparent); background: var(--bad-bg); }
.role { font-size: 11px; font-weight: 700; padding: 1px 8px; border-radius: 999px; }
.role--all { background: #efeaff; color: #5b3fd6; }
.person__tools { display: flex; flex-wrap: wrap; }
.person__warn { font-size: 12px; color: var(--warn); background: var(--warn-bg); padding: 4px 8px; border-radius: 6px; align-self: flex-start; }
.person__actions { display: flex; align-items: center; gap: 4px; }
.person__actions .switch { margin-right: 6px; }
.empty-people { padding: 24px 20px; text-align: center; font-size: 13px; }
.empty-people p { margin: 0 0 10px; }

/* chat */
.phone { position: sticky; top: 16px; display: flex; flex-direction: column; }
.chat-pick { max-width: 130px; padding: 4px 8px; font-size: 12.5px; }
.phone__bar {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 9px 12px; background: #075e54; color: #fff; font-size: 13px; font-weight: 600;
}
.phone__who { display: flex; align-items: center; gap: 9px; min-width: 0; flex: 1; }
.phone__name { display: flex; flex-direction: column; min-width: 0; }
.phone__select {
  appearance: auto; border: 0; background: transparent; color: #fff; font: inherit; font-size: 13.5px; font-weight: 600;
  padding: 0; margin-left: -3px; max-width: 200px; cursor: pointer;
}
.phone__select:focus { outline: 1px solid rgba(255, 255, 255, 0.5); outline-offset: 1px; }
.phone__select option { color: var(--fg); background: var(--surface); }
.phone__who small { display: block; font-weight: 400; opacity: 0.8; font-size: 11px; }
.phone__avatar {
  width: 30px; height: 30px; border-radius: 50%; background: rgba(255, 255, 255, 0.22);
  display: inline-flex; align-items: center; justify-content: center; font-size: 12px; flex-shrink: 0;
}
.phone__tools { display: flex; gap: 2px; }
.icon-btn {
  border: 0; background: none; color: #fff; font-size: 16px; width: 30px; height: 30px; border-radius: 50%; cursor: pointer;
}
.icon-btn:not(:disabled):hover { background: rgba(255, 255, 255, 0.16); }
.icon-btn:disabled { opacity: 0.4; cursor: default; }
.icon-btn--text { width: auto; height: 26px; padding: 0 10px; border-radius: 999px; font-size: 11.5px; font-weight: 600; border: 1px solid rgba(255, 255, 255, 0.35); }
.pending { background: #fff3c4; color: #6b4e00; font-size: 12.5px; padding: 7px 12px; border-bottom: 1px solid #f0dc8c; }
.phone__chat {
  background: #efeae2; padding: 12px 14px; display: flex; flex-direction: column; gap: 6px;
  height: clamp(380px, calc(100vh - 300px), 620px); overflow-y: auto; scrollbar-width: thin;
}
.chat-empty { margin: auto; text-align: center; font-size: 12.5px; color: #54656f; background: rgba(255, 255, 255, 0.7); padding: 8px 14px; border-radius: 8px; }
.bubble {
  max-width: 82%; padding: 6px 9px 4px; border-radius: 8px; font-size: 13px; line-height: 1.45;
  white-space: pre-wrap; word-break: break-word; color: #111; box-shadow: 0 1px 1px rgba(0, 0, 0, 0.08);
}
.bubble--out { align-self: flex-end; background: #d9fdd3; border-top-right-radius: 2px; }
.bubble--in { align-self: flex-start; background: #fff; border-top-left-radius: 2px; }
.bubble__time { font-size: 10.5px; color: #667781; text-align: right; margin-top: 1px; }
.bubble--in + .bubble--out, .bubble--out + .bubble--in { margin-top: 6px; }
.example-tag {
  font-size: 10.5px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em;
  padding: 2px 8px; border-radius: 999px; background: var(--idle-bg); color: var(--muted);
}
.example-pick { display: flex; padding: 0 8px; border-bottom: 1px solid var(--line); }
.chip {
  flex: 1 1 auto; min-width: 0; white-space: nowrap; font: inherit; font-size: 12px; font-weight: 600;
  padding: 10px 4px 8px; margin-bottom: -1px; border: 0; border-bottom: 2px solid transparent; border-radius: 0;
  background: transparent; color: var(--muted); cursor: pointer; transition: color 0.12s, border-color 0.12s;
}
.chip:not(.active):hover { color: var(--fg); border-bottom-color: var(--line); }
.chip.active { color: var(--accent); border-bottom-color: var(--accent); }
.ticks { margin-left: 4px; color: #53bdeb; font-size: 10px; letter-spacing: -2px; }
.chat-day {
  align-self: center; margin: 6px 0; font-size: 11px; font-weight: 500; color: #54656f; background: #fff;
  padding: 3px 10px; border-radius: 6px; box-shadow: 0 1px 1px rgba(0, 0, 0, 0.06);
}
.doc {
  display: flex; align-items: center; gap: 8px; background: rgba(0, 0, 0, 0.05); border-radius: 6px;
  padding: 7px 8px; margin-bottom: 5px; white-space: normal;
}
.doc__icon { background: #e53935; color: #fff; font-size: 9px; font-weight: 800; padding: 3px 4px; border-radius: 3px; }
.doc__name { font-size: 12px; font-weight: 600; }
.chat-empty .link-btn { margin-top: 6px; }
.phone__foot { font-size: 11.5px; margin: 0; padding: 8px 14px; border-top: 1px solid var(--line); text-align: center; }

/* tables + pills */
.table-wrap { overflow-x: auto; }
.table { width: 100%; border-collapse: collapse; font-size: 13px; }
.table th {
  text-align: left; font-size: 11.5px; text-transform: uppercase; letter-spacing: 0.03em; color: var(--muted);
  font-weight: 600; padding: 9px 14px; border-bottom: 1px solid var(--line); background: var(--bg);
}
.table td { padding: 9px 14px; border-bottom: 1px solid var(--line); vertical-align: middle; }
.table tbody tr:last-child td { border-bottom: 0; }
.table td.text { word-break: break-word; }
.log .click { cursor: pointer; }
.log .click:hover td, .log .open td { background: var(--bg); }
.chev { color: var(--muted); font-size: 11px; margin-left: 4px; }
.detail-row td { background: var(--bg); padding-top: 0; }
.detail {
  white-space: pre-wrap; font-family: var(--font-mono); font-size: 12px; background: var(--surface);
  border: 1px solid var(--line); padding: 10px; border-radius: 8px; margin: 0; max-height: 280px; overflow: auto;
}
.pill {
  display: inline-block; font-size: 11.5px; font-weight: 600; padding: 2px 9px; margin: 1px 4px 1px 0;
  border-radius: 999px; background: var(--idle-bg); color: var(--muted); white-space: nowrap;
}
h2 .pill { margin: 0; }
.pill--ok { background: var(--ok-bg); color: var(--ok); }
.pill--warn { background: var(--warn-bg); color: var(--warn); }
.pill--bad { background: var(--bad-bg); color: var(--bad); }
.pill--info { background: var(--info-bg); color: var(--info); }
.empty-row { padding: 18px 20px; margin: 0; font-size: 13px; }
.pager {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px 16px;
  padding: 12px 20px; border-top: 1px solid var(--line);
}
.pages { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.page-btn {
  font: inherit; font-size: 12.5px; min-width: 32px; height: 30px; padding: 0 10px; border-radius: 8px;
  border: 1px solid var(--line); background: var(--surface); color: var(--fg); cursor: pointer;
}
.page-btn:hover:not(:disabled) { border-color: var(--accent); }
.page-btn.on { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 600; }
.page-btn:disabled { opacity: 0.45; cursor: default; }
.gap { padding: 0 4px; color: var(--muted); }

@media (prefers-color-scheme: dark) {
  .role--all { background: #2c2450; color: #c4b5fd; }
  .pending { background: #3a2b12; color: #f0b860; border-color: #4d3a17; }
}
@media (max-width: 1280px) {
  .split { grid-template-columns: 1fr; }
  .phone { position: static; }
}
@media (max-width: 1100px) {
  .fields { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 760px) {
  .ai-pick { grid-template-columns: 1fr; }
  .cfg-row { grid-template-columns: 1fr; gap: 6px; }
  .cfg-row__label { padding-top: 0; }
  .perm__grid { grid-template-columns: 1fr; }
  .fields, .user-form__row { grid-template-columns: 1fr; }
  .stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .stat:nth-child(3) { border-left: 0; }
  .stat:nth-child(n + 3) { border-top: 1px solid var(--line); }
  .person { flex-wrap: wrap; }
}

/* ---- activity log (as in Voucher with AI) */
.card.log-card {
  padding: 18px 22px;
}
.head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  margin-bottom: 6px;
}
.log-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: 0;
  background: none;
  padding: 0;
  cursor: pointer;
  color: inherit;
  font: inherit;
}
.log-toggle h2 {
  margin: 0;
}
.log-toggle__chevron {
  width: 16px;
  height: 16px;
  fill: none;
  stroke: currentColor;
  stroke-width: 2.2;
  transition: transform 0.15s;
}
.log-toggle__chevron.open {
  transform: rotate(90deg);
}
.log-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.btn--danger-line {
  border-color: var(--bad);
  color: var(--bad);
  background: transparent;
}
.btn--danger-line:not(:disabled):hover {
  background: var(--bad-bg, #fdecec);
}
.log-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 6px 0 10px;
}
.log-chip {
  border: 1px solid var(--line);
  background: var(--surface);
  border-radius: 999px;
  padding: 4px 12px;
  font: inherit;
  font-size: 12.5px;
  color: var(--muted);
  cursor: pointer;
}
.log-chip.on {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
  font-weight: 600;
}
.log-src {
  display: inline-block;
  margin-right: 6px;
  padding: 0 6px;
  border-radius: 4px;
  font-size: 10.5px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  background: var(--idle-bg);
  color: var(--muted);
  vertical-align: 1px;
}
.log-src--tally {
  background: #e8effa;
  color: #2a67b1;
}
.log-src--whatsapp {
  background: var(--ok-bg);
  color: var(--ok);
}
.log-src--ai {
  background: #f3e8ff;
  color: #7b3fbf;
}
.log-src--request {
  background: #fff4e0;
  color: #9a5b00;
}
.log-text {
  margin: 0;
  padding: 10px;
  max-height: 240px;
  overflow: auto;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface);
  font-size: 12px;
  white-space: pre-wrap;
}
.log-table td {
  vertical-align: top;
}
.log-row {
  cursor: pointer;
}
.log-row:hover td,
.log-row.open td {
  background: var(--idle-bg);
}
.log-table .slow {
  color: var(--bad);
  font-weight: 700;
}
.log-badge {
  display: inline-block;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 700;
  background: var(--idle-bg);
  color: var(--muted);
}
.log-badge--ok {
  background: var(--ok-bg);
  color: var(--ok);
}
.log-badge--wait,
.log-badge--running {
  background: #fff4e0;
  color: #9a5b00;
}
.log-badge--error,
.log-badge--timeout,
.log-badge--tally-error {
  background: var(--bad-bg, #fdecec);
  color: var(--bad);
}
.log-detail td {
  background: var(--bg);
}
.log-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 18px;
  font-size: 12.5px;
  margin-bottom: 8px;
}
.log-xml {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}
.log-xml__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12.5px;
  margin-bottom: 4px;
}
.log-xml pre {
  margin: 0;
  max-height: 320px;
  overflow: auto;
  padding: 10px;
  border: 1px solid var(--line);
  border-radius: 8px;
  background: var(--surface);
  font-size: 11.5px;
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-all;
}
@media (max-width: 800px) {
  .log-xml {
    grid-template-columns: 1fr;
  }
}
.btn--link {
  border-color: transparent;
  background: transparent;
  color: var(--muted);
  padding-left: 6px;
  padding-right: 6px;
}
.btn--link:not(:disabled):hover {
  color: var(--fg);
  text-decoration: underline;
}
.btn--link:disabled {
  background: transparent;
  border-color: transparent;
}
.log-src--tool {
  background: #efeaff;
  color: #5b3fd6;
}
.log-src--action {
  background: var(--warn-bg);
  color: var(--warn);
}
.card.log-card { margin-top: 16px; }
</style>
