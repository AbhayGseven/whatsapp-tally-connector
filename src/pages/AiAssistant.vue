<script setup>
import { computed, nextTick, ref, toRef, watch } from 'vue';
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
    { key: 'wa', ok: !!c.account, text: c.account ? `WhatsApp: ${c.account.label}` : 'Connect a WhatsApp number', to: c.account ? null : '/whatsapp' },
    { key: 'key', ok: !!c.keys[p]?.saved, text: c.keys[p]?.saved ? `${PROVIDERS[p]} key saved` : `Save the ${PROVIDERS[p]} API key (step 1)` },
    { key: 'people', ok: peopleStats.value.active > 0, text: peopleStats.value.active ? `${peopleStats.value.active} active ${peopleStats.value.active === 1 ? 'person' : 'people'}` : 'Add at least one person (step 3)' },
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
watch(companyId, () => {
  replacing.value = { claude: false, openai: false };
  tested.value = { claude: null, openai: null };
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
const chatView = ref('live');
const viewPicked = ref(false);
function pickView(v) {
  chatView.value = v;
  viewPicked.value = true;
}
watch(chatNumber, () => {
  viewPicked.value = false;
});
watch(chat, (c) => {
  if (!viewPicked.value) chatView.value = c.rows.length ? 'live' : 'example';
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
    if (chatBox.value) chatBox.value.scrollTop = chatBox.value.scrollHeight;
  },
);
const when = (ms) => new Date(ms).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });

// ---------------------------------------------------------------- log

const log = ref({ total: 0, rows: [] });
const logPage = ref(1);
const LOG_SIZES = [10, 20, 50, 100];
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
</script>

<template>
  <header class="page-header">
    <div>
      <h1>AI Assistant</h1>
      <p class="muted sub">The people in the list chat with an AI on WhatsApp. It reads TallyPrime, sends PDFs and messages, and makes vouchers – writing only after the person replies OK.</p>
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
            <span class="muted small">
              <template v-if="s.enabled">Answering on WhatsApp</template>
              <template v-else>Turned off – messages go to the other features as before</template>
              · {{ PROVIDERS[s.provider] }} <span class="mono">{{ s.provider === 'openai' ? s.openaiModel : s.claudeModel }}</span>
            </span>
          </div>
          <button type="button" class="switch" :class="{ on: s.enabled }" role="switch" :aria-checked="s.enabled" :disabled="saving" @click="toggleCompany">
            <span class="switch__knob" />
            <span>{{ s.enabled ? 'ON' : 'OFF' }}</span>
          </button>
        </div>

        <ul v-if="!s.enabled" class="checklist">
          <li v-for="c in checklist" :key="c.key" :class="{ done: c.ok }">
            <span class="checklist__mark" aria-hidden="true">{{ c.ok ? '✓' : '!' }}</span>
            <router-link v-if="c.to" :to="c.to">{{ c.text }}</router-link>
            <span v-else>{{ c.text }}</span>
          </li>
        </ul>

        <div v-if="settingsMsg" class="alert msg" :class="`alert--${settingsMsg.tone}`">
          <span>{{ settingsMsg.text }}</span>
          <button type="button" class="msg__close" aria-label="Close" @click="settingsMsg = null">×</button>
        </div>

        <div class="stats">
          <div class="stat">
            <span class="stat__value">{{ peopleStats.active }}<span class="stat__of">/{{ peopleStats.total }}</span></span>
            <span class="stat__label">People active</span>
            <span class="stat__hint">can chat with it</span>
          </div>
          <div class="stat" :class="{ 'stat--bad': todayPct >= 100 }">
            <span class="stat__value">{{ fmt(config.usage.today.messages) }}<span class="stat__of">/{{ fmt(s.dailyLimit) }}</span></span>
            <span class="stat__label">Messages today</span>
            <span class="meter"><span class="meter__fill" :class="{ warn: todayPct >= 80 }" :style="{ width: `${todayPct}%` }" /></span>
          </div>
          <div class="stat">
            <span class="stat__value">{{ fmt(config.usage.month.aiCalls) }}</span>
            <span class="stat__label">AI calls</span>
            <span class="stat__hint">this month</span>
          </div>
          <div class="stat">
            <span class="stat__value">{{ fmt(config.usage.month.inputTokens + config.usage.month.outputTokens) }}</span>
            <span class="stat__label">Tokens this month</span>
            <span class="stat__hint">{{ fmt(config.usage.month.inputTokens) }} in · {{ fmt(config.usage.month.outputTokens) }} out</span>
          </div>
        </div>
        <p class="footnote muted">
          Separate from the other features: its own settings, API key and data. When it is OFF, or a number is not in its list, every message goes to the other features exactly as before.
          Voucher Approval replies (YES / NO, APR codes) always stay with Voucher Approval.
        </p>
      </section>

      <div class="split">
        <div class="col">
          <!-- ============================== AI CONNECTION ============================== -->
          <section class="card">
            <div class="bar">
              <div class="bar__title">
                <h2><span class="step">1</span> AI connection</h2>
                <span class="muted small">The assistant's own key – not the OpenAI key of Settings. Encrypted by Windows on this computer, never shown again.</span>
              </div>
            </div>
            <div class="providers">
              <div
                v-for="(info, p) in PROVIDER_INFO"
                :key="p"
                class="provider"
                :class="{ active: s.provider === p }"
              >
                <div class="provider__head">
                  <span class="provider__logo" :class="`provider__logo--${p}`" aria-hidden="true">{{ info.letter }}</span>
                  <div class="provider__name">
                    <strong>{{ info.name }}</strong>
                    <span class="muted small">{{ info.company }}</span>
                  </div>
                  <span v-if="s.provider === p" class="pill pill--ok">● In use</span>
                  <button v-else type="button" class="btn btn--sm" :disabled="saving" @click="setProvider(p)">Use this</button>
                </div>

                <!-- key -->
                <div class="keybox" :class="keyState(p)">
                  <template v-if="config.keys[p].saved && !replacing[p]">
                    <span class="keybox__icon" aria-hidden="true">✓</span>
                    <div class="keybox__text">
                      <strong>Key saved</strong>
                      <span class="mono small">{{ config.keys[p].hint }}</span>
                    </div>
                    <button type="button" class="link-btn" @click="replacing[p] = true">Replace</button>
                    <button type="button" class="link-btn link-btn--bad" @click="clearKey(p)">Remove</button>
                  </template>
                  <template v-else>
                    <div class="keybox__form">
                      <span class="keybox__label">
                        <template v-if="config.keys[p].unreadable">The saved key cannot be read – paste it again</template>
                        <template v-else-if="replacing[p]">Paste the new key</template>
                        <template v-else>No key yet – get one from <span class="mono">{{ info.site }}</span></template>
                      </span>
                      <div class="inline">
                        <input
                          v-model="keyInput[p]"
                          type="password"
                          autocomplete="off"
                          spellcheck="false"
                          :placeholder="info.keyPrefix + '…'"
                          @keyup.enter="keyInput[p] && saveKey(p)"
                        />
                        <button type="button" class="btn btn--primary btn--sm" :disabled="!keyInput[p] || busyKey === p" @click="saveKey(p)">
                          {{ busyKey === p ? 'Saving…' : 'Save key' }}
                        </button>
                        <button v-if="replacing[p]" type="button" class="btn btn--sm btn--ghost" @click="replacing[p] = false; keyInput[p] = ''">Cancel</button>
                      </div>
                    </div>
                  </template>
                </div>

                <!-- model -->
                <label class="mini-field">
                  Model
                  <input
                    v-model="modelInput[p]"
                    type="text"
                    class="mono"
                    :list="`as-models-${p}`"
                    spellcheck="false"
                    :placeholder="p === 'claude' ? config.defaults.claudeModel : config.defaults.openaiModel"
                    @change="saveModel(p)"
                  />
                  <datalist :id="`as-models-${p}`">
                    <option v-for="m in info.models" :key="m.id" :value="m.id">{{ m.note }}</option>
                  </datalist>
                  <span class="field-hint">{{ modelNote(p) }}</span>
                </label>

                <div class="provider__foot">
                  <span v-if="tested[p]" class="test-result" :class="tested[p].ok ? 'ok' : 'bad'">
                    {{ tested[p].ok ? '✓ Working' : '✕ Failed' }}
                  </span>
                  <button
                    type="button"
                    class="btn btn--sm"
                    :disabled="busyKey === p || (!keyInput[p] && !config.keys[p].saved)"
                    @click="testKey(p)"
                  >
                    {{ busyKey === p ? 'Checking…' : 'Test connection' }}
                  </button>
                </div>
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
                <span class="muted small">Limits and rules for every chat of this company.</span>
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
                <div class="setting__label">Report period <span class="pill pill--info">Last 12 months by default</span></div>
                <p class="setting__help">Ledger, sales bills, P&amp;L and stock come for the last 12 months when no dates are given. The person can ask for any period in their own words – “aaj ka”, “pichhle mahine ka”, “2 mahine ka”, “April se”, “last year” – and the AI uses exactly that. Every report reply says its period. Balance Sheet is as on today, outstanding is always as on today.</p>
              </div>
            </div>
            <div class="setting">
              <div>
                <div class="setting__label">Change vouchers <span class="pill pill--warn">Try on a test company first</span></div>
                <p class="setting__help">Only vouchers made by the AI Assistant, shown before → after, changed only after the person replies OK.</p>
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
                <span class="muted small">Only these numbers can chat with the assistant (personal chats). Each one gets only the ticked things.</span>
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
              <div class="mini-field">
                <span class="may-do">
                  May do <span class="muted small">(only the ticked things)</span>
                  <span class="may-do__all">
                    <button type="button" class="link-btn" @click="tickAll(true)">Tick all</button>
                    <button type="button" class="link-btn" @click="tickAll(false)">Clear</button>
                  </span>
                </span>
                <div class="chips-pick">
                  <button v-for="k in config.permissions" :key="k" type="button" class="pick" :class="{ active: form.tools.includes(k), write: WRITE_TOOLS.has(k) }" :title="config.permissionLabels[k]" @click="toggleTool(k)">
                    {{ form.tools.includes(k) ? '✓ ' : '' }}{{ config.permissionLabels[k] }}
                  </button>
                </div>
              </div>
              <label class="tick"><input v-model="form.enabled" type="checkbox" /> Active</label>
              <div class="form-actions">
                <button type="button" class="btn btn--sm" @click="form = null">Cancel</button>
                <button type="button" class="btn btn--primary btn--sm" :disabled="savingPerson" @click="savePerson">{{ savingPerson ? 'Saving…' : 'Save' }}</button>
              </div>
            </div>

            <ul v-if="config.people.length" class="people">
              <li v-for="p in config.people" :key="p.id" class="person" :class="{ dim: !p.enabled }">
                <span class="avatar">{{ initials(p.name) }}</span>
                <div class="person__main">
                  <div class="person__name">
                    {{ p.name }}
                    <span v-if="p.tools.length === config.permissions.length" class="role role--all">All access</span>
                    <span class="muted small mono">+{{ p.number }}</span>
                  </div>
                  <div class="person__tools">
                    <span v-for="k in p.tools" :key="k" class="pill" :class="WRITE_TOOLS.has(k) ? 'pill--warn' : 'pill--info'">{{ SHORT[k] }}</span>
                    <span v-if="!p.tools.length" class="muted small">Nothing ticked</span>
                  </div>
                  <div v-if="p.usedBy.length" class="person__warn">Also in {{ p.usedBy.join(', ') }}: while the assistant is ON, this number's messages come here.</div>
                </div>
                <div class="person__actions">
                  <button type="button" class="switch switch--sm" :class="{ on: p.enabled }" role="switch" :aria-checked="p.enabled" :title="p.enabled ? 'Active' : 'Paused'" @click="togglePerson(p)">
                    <span class="switch__knob" />
                  </button>
                  <button type="button" class="btn btn--sm btn--ghost" @click="startEdit(p)">Edit</button>
                  <button type="button" class="btn btn--sm btn--ghost btn--danger" @click="removePerson(p)">Remove</button>
                </div>
              </li>
            </ul>
            <div v-else-if="!form" class="empty-people">
              <p class="muted">No one yet. Add a person and tick what they may do.</p>
              <button type="button" class="btn btn--primary btn--sm" @click="startAdd">+ Add person</button>
            </div>
          </section>
        </div>

        <!-- ============================== CHATS ============================== -->
        <aside class="card phone">
          <div class="bar">
            <div class="bar__title">
              <h2><span class="step">4</span> Chat preview</h2>
            </div>
            <select v-model="chatNumber" class="chat-pick" :disabled="!config.people.length" aria-label="Person">
              <option v-for="p in config.people" :key="p.number" :value="p.number">{{ p.name }}</option>
            </select>
          </div>
          <div class="view-row">
            <div class="seg seg--lg" role="tablist" aria-label="Chat view">
              <button type="button" role="tab" :aria-selected="chatView === 'live'" :class="{ active: chatView === 'live' }" @click="pickView('live')">Live chat</button>
              <button type="button" role="tab" :aria-selected="chatView === 'example'" :class="{ active: chatView === 'example' }" @click="pickView('example')">Example</button>
            </div>
          </div>
          <div v-if="chatView === 'example'" class="example-pick">
            <button v-for="e in EXAMPLES" :key="e.key" type="button" class="chip" :class="{ active: exampleKey === e.key }" @click="exampleKey = e.key">{{ e.label }}</button>
          </div>
          <div class="phone__bar">
            <span class="phone__who">
              <span class="phone__avatar">{{ chatView === 'example' ? 'R' : chatPerson ? initials(chatPerson.name) : '?' }}</span>
              <span v-if="chatView === 'example'">
                Ramesh (Owner)
                <small>Example chat</small>
              </span>
              <span v-else>
                {{ chatPerson?.name ?? 'No person' }}
                <small v-if="chatPerson">+{{ chatPerson.number }}</small>
              </span>
            </span>
            <span v-if="chatView === 'live'" class="phone__tools">
              <button type="button" class="icon-btn" :disabled="!chatNumber" title="Refresh" aria-label="Refresh" @click="loadChat">⟳</button>
              <button type="button" class="icon-btn" :disabled="!chatNumber" title="Reset chat – the AI forgets it" aria-label="Reset chat" @click="resetChat">⌫</button>
            </span>
          </div>
          <div v-if="chatView === 'live' && chat.pending" class="pending">
            Waiting for <strong>OK</strong> ({{ chat.pending.kind }}) until {{ when(chat.pending.expiresAt) }}
          </div>
          <div v-if="chatView === 'example'" ref="chatBox" class="phone__chat">
            <p class="chat-day">Example – not a real chat</p>
            <div v-for="(m, i) in example.chat" :key="i" class="bubble" :class="m.dir === 'out' ? 'bubble--out' : 'bubble--in'">
              <div v-if="m.file" class="doc"><span class="doc__icon">PDF</span><span class="doc__name">{{ m.file }}</span></div>
              <div v-html="waHtml(m.text)" />
              <div class="bubble__time">{{ m.time }}</div>
            </div>
          </div>
          <div v-else ref="chatBox" class="phone__chat">
            <p v-if="!chatNumber" class="chat-empty">Add a person to see their chat here.</p>
            <p v-else-if="!chat.rows.length" class="chat-empty">No messages yet.<br />Ask them to send "hi" on WhatsApp.<br /><button type="button" class="link-btn" @click="pickView('example')">See an example chat</button></p>
            <div v-for="m in chat.rows" :key="m.id" class="bubble" :class="m.direction === 'out' ? 'bubble--out' : 'bubble--in'">
              <div v-html="waHtml(m.text)" />
              <div class="bubble__time">{{ when(m.createdAt) }}</div>
            </div>
          </div>
          <div v-if="chatMsg" class="alert msg msg--top" :class="`alert--${chatMsg.tone}`">
            <span>{{ chatMsg.text }}</span>
            <button type="button" class="msg__close" aria-label="Close" @click="chatMsg = null">×</button>
          </div>
          <p v-if="chatView === 'example'" class="phone__foot muted">Shows how a chat looks. Nothing is sent and nothing goes to Tally.</p>
          <p v-else class="phone__foot muted">Last {{ chat.rows.length }} of {{ fmt(chat.total) }} messages</p>
        </aside>
      </div>

      <!-- ============================== VOUCHERS ============================== -->
      <section v-if="config.vouchers.length" class="card">
        <div class="bar">
          <div class="bar__title">
            <h2>Vouchers made by the assistant <span class="pill">{{ config.vouchers.length }}</span></h2>
            <span class="muted small">Each one has its code in the Reference and Narration in Tally.</span>
          </div>
        </div>
        <div class="table-wrap">
          <table class="table">
            <thead><tr><th>Code</th><th>Type</th><th>No.</th><th>Date</th><th>Asked by</th></tr></thead>
            <tbody>
              <tr v-for="v in config.vouchers" :key="v.id">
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
            <span class="muted small">Created in Tally after the person replied OK.</span>
          </div>
        </div>
        <div class="table-wrap">
          <table class="table">
            <thead><tr><th>Type</th><th>Name</th><th>Under</th><th>When</th><th>Asked by</th></tr></thead>
            <tbody>
              <tr v-for="x in config.masters" :key="x.id">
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
            <h2><span class="step">5</span> Log <span class="pill">{{ fmt(log.total) }}</span></h2>
            <span class="muted small">Everything the assistant did. Click a row for details.</span>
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
        <p v-else class="empty-row muted">Nothing yet.</p>
        <div v-if="log.total" class="pager">
          <div class="pager__info">
            <span class="muted small">Showing <b>{{ fmt(logFrom) }}–{{ fmt(logTo) }}</b> of {{ fmt(log.total) }}</span>
            <label class="pager__size muted small">
              Rows
              <select v-model.number="logSize">
                <option v-for="n in LOG_SIZES" :key="n" :value="n">{{ n }}</option>
              </select>
            </label>
          </div>
          <div v-if="logPages > 1" class="pager__pages">
            <button type="button" class="btn btn--sm" :disabled="logPage <= 1" title="Newest" @click="goLogPage(1)">«</button>
            <button type="button" class="btn btn--sm" :disabled="logPage <= 1" @click="goLogPage(logPage - 1)">‹ Newer</button>
            <template v-for="(n, i) in logPageList" :key="`${n}-${i}`">
              <span v-if="n === '…'" class="pager__gap muted">…</span>
              <button v-else type="button" class="btn btn--sm pager__num" :class="{ 'pager__num--on': n === logPage }" :aria-current="n === logPage ? 'page' : null" @click="goLogPage(n)">{{ n }}</button>
            </template>
            <button type="button" class="btn btn--sm" :disabled="logPage >= logPages" @click="goLogPage(logPage + 1)">Older ›</button>
            <button type="button" class="btn btn--sm" :disabled="logPage >= logPages" title="Oldest" @click="goLogPage(logPages)">»</button>
          </div>
        </div>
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
.sub { margin: 2px 0 0; font-size: 13px; }
.small { font-size: 12px; }
.mono { font-family: var(--font-mono); }
.nowrap { white-space: nowrap; }
.empty { text-align: center; padding: 32px; }
.company-pick { display: flex; align-items: center; gap: 10px; margin-bottom: 16px; }
.company-pick label { font-weight: 600; font-size: 13px; }
.company-pick select { min-width: 240px; }
select, textarea {
  font: inherit; padding: 7px 10px; border-radius: 8px;
  border: 1px solid var(--line); background: var(--bg); color: var(--fg);
}
select:focus, textarea:focus { outline: 2px solid var(--accent); outline-offset: -1px; }

.card { padding: 0; overflow: hidden; }
.bar {
  display: flex; align-items: center; gap: 12px; padding: 14px 20px;
  border-bottom: 1px solid var(--line); flex-wrap: wrap;
}
.bar__title { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.bar__title h2 { margin: 0; font-size: 15px; display: flex; align-items: center; gap: 8px; }
.step {
  width: 22px; height: 22px; border-radius: 50%; background: var(--accent); color: #fff;
  font-size: 12px; font-weight: 700; display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
}
.btn--sm { padding: 5px 12px; font-size: 12.5px; }
.btn--ghost { background: none; }
.btn--danger { color: var(--bad); }
.btn--danger:not(:disabled):hover { background: var(--bad-bg); border-color: var(--bad-bg); }
.msg { margin: 12px 20px; display: flex; align-items: flex-start; gap: 10px; }
.msg--top { margin-top: 12px; }
.msg__close { margin-left: auto; border: 0; background: none; color: inherit; font-size: 16px; line-height: 1; cursor: pointer; }

/* status */
.hero__main { display: flex; align-items: center; gap: 14px; padding: 16px 20px 12px; }
.hero__icon {
  width: 42px; height: 42px; border-radius: 12px; display: inline-flex; align-items: center; justify-content: center;
  font-weight: 800; font-size: 14px; letter-spacing: 0.04em; background: var(--idle-bg); color: var(--muted); flex-shrink: 0;
}
.hero__icon.on { background: linear-gradient(135deg, var(--accent), #0b5f8a); color: #fff; }
.hero__title { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.hero__title h2 { margin: 0; font-size: 16px; }
.checklist { list-style: none; margin: 0 20px 14px; padding: 0; display: flex; flex-wrap: wrap; gap: 8px; }
.checklist li {
  display: inline-flex; align-items: center; gap: 7px; font-size: 12.5px; padding: 5px 12px 5px 6px;
  border-radius: 999px; background: var(--warn-bg); color: var(--warn); font-weight: 600;
}
.checklist li.done { background: var(--ok-bg); color: var(--ok); }
.checklist a { color: inherit; }
.checklist__mark {
  width: 18px; height: 18px; border-radius: 50%; background: var(--surface); display: inline-flex;
  align-items: center; justify-content: center; font-size: 11px;
}
.stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); border-top: 1px solid var(--line); }
.stat { display: flex; flex-direction: column; padding: 12px 20px; gap: 2px; }
.stat + .stat { border-left: 1px solid var(--line); }
.stat__value { font-size: 22px; font-weight: 700; line-height: 1.1; }
.stat__of { font-size: 14px; color: var(--muted); font-weight: 600; }
.stat__label { font-size: 12px; font-weight: 600; }
.stat__hint { font-size: 11.5px; color: var(--muted); }
.stat--bad .stat__value { color: var(--bad); }
.meter { height: 5px; border-radius: 999px; background: var(--idle-bg); overflow: hidden; margin-top: 4px; }
.meter__fill { display: block; height: 100%; background: var(--accent); border-radius: inherit; transition: width 0.3s; }
.meter__fill.warn { background: var(--warn); }
.hero.off .stats { opacity: 0.6; }
.footnote { font-size: 12px; padding: 10px 20px; border-top: 1px solid var(--line); background: var(--bg); }

/* layout */
.split { display: grid; grid-template-columns: minmax(0, 1fr) 360px; gap: 16px; align-items: start; margin-bottom: 18px; }
.col { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.col > .card, .split > .card { margin-bottom: 0; }

/* providers */
.providers { display: grid; grid-template-columns: repeat(auto-fit, minmax(270px, 1fr)); gap: 14px; padding: 16px 20px; }
.provider {
  border: 1px solid var(--line); border-radius: 12px; padding: 14px; display: flex; flex-direction: column;
  gap: 12px; background: var(--surface); transition: border-color 0.15s, box-shadow 0.15s; min-width: 0;
}
.provider:not(.active) { background: var(--bg); }
.provider.active { border-color: var(--accent); box-shadow: 0 0 0 3px var(--ok-bg); }
.provider__head { display: flex; align-items: center; gap: 10px; }
.provider__name { flex: 1; min-width: 0; display: flex; flex-direction: column; line-height: 1.25; }
.provider__name strong { font-size: 14px; }
.provider__head .pill { margin: 0; }
.provider__logo {
  width: 34px; height: 34px; border-radius: 9px; display: inline-flex; align-items: center; justify-content: center;
  color: #fff; font-weight: 800; font-size: 15px; flex-shrink: 0;
}
.provider__logo--claude { background: #d97757; }
.provider__logo--openai { background: #10a37f; }
.provider:not(.active) .provider__logo { opacity: 0.75; }

.keybox {
  display: flex; align-items: center; gap: 10px; padding: 10px 12px; border-radius: 10px;
  border: 1px dashed var(--line); background: var(--surface);
}
.keybox.saved { border-style: solid; border-color: transparent; background: var(--ok-bg); }
.keybox.bad { border-style: solid; border-color: var(--bad); background: var(--bad-bg); }
.keybox__icon {
  width: 24px; height: 24px; border-radius: 50%; background: var(--ok); color: #fff; flex-shrink: 0;
  display: inline-flex; align-items: center; justify-content: center; font-size: 13px; font-weight: 700;
}
.keybox__text { flex: 1; min-width: 0; display: flex; flex-direction: column; line-height: 1.3; color: var(--ok); }
.keybox__text .mono { color: var(--fg); opacity: 0.75; }
.keybox__form { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 7px; }
.keybox__label { font-size: 12px; color: var(--muted); }
.keybox.bad .keybox__label { color: var(--bad); font-weight: 600; }
.link-btn {
  border: 0; background: none; font: inherit; font-size: 12.5px; font-weight: 600; color: var(--accent);
  cursor: pointer; padding: 4px 6px; border-radius: 6px;
}
.link-btn:hover { background: var(--surface); }
.link-btn--bad { color: var(--bad); }
.inline { display: flex; gap: 6px; }
.inline input { flex: 1; min-width: 0; padding: 6px 10px; font-size: 13px; background: var(--bg); }
.field-hint { font-size: 11.5px; font-weight: 400; color: var(--muted); }
.provider__foot { display: flex; align-items: center; justify-content: flex-end; gap: 10px; padding-top: 10px; border-top: 1px solid var(--line); margin-top: auto; }
.test-result { font-size: 12.5px; font-weight: 700; margin-right: auto; }
.test-result.ok { color: var(--ok); }
.test-result.bad { color: var(--bad); }

/* behaviour */
.fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px 16px; padding: 16px 20px; }
.mini-field { display: flex; flex-direction: column; gap: 5px; font-size: 12.5px; font-weight: 600; min-width: 0; }
.mini-field input, .mini-field select {
  font: inherit; font-weight: 400; padding: 7px 10px; border-radius: 8px;
  border: 1px solid var(--line); background: var(--surface); color: var(--fg);
}
.providers .mini-field input { background: var(--bg); font-size: 13px; padding: 6px 10px; }
.unit { display: flex; align-items: center; gap: 8px; font-weight: 400; color: var(--muted); }
.unit input { width: 90px; }
.setting { display: flex; align-items: center; gap: 16px; padding: 14px 20px; border-top: 1px solid var(--line); }
.setting > div { flex: 1; }
.setting--col { flex-direction: column; align-items: stretch; gap: 8px; }
.setting__label { font-size: 13.5px; font-weight: 600; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.setting__help { margin: 4px 0 0; font-size: 12.5px; line-height: 1.5; color: var(--muted); }
textarea { width: 100%; resize: vertical; min-height: 130px; line-height: 1.5; }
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
  display: flex; flex-direction: column; gap: 14px; padding: 16px 20px;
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
  border: 0; background: none; font: inherit; font-size: 12.5px; font-weight: 600; color: var(--muted);
  padding: 5px 16px; border-radius: 999px; cursor: pointer;
}
.seg button.active { background: var(--accent); color: #fff; }
.tick { display: flex; align-items: center; gap: 6px; font-size: 13px; }
.tick input { accent-color: var(--accent); }
.form-actions { display: flex; gap: 8px; justify-content: flex-end; }
.people { list-style: none; margin: 0; padding: 0; }
.person { display: flex; align-items: center; gap: 14px; padding: 12px 20px; border-bottom: 1px solid var(--line); }
.person:last-child { border-bottom: 0; }
.person.dim .person__main, .person.dim .avatar { opacity: 0.5; }
.avatar {
  width: 36px; height: 36px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center;
  font-weight: 700; font-size: 13px; color: #fff; flex-shrink: 0; background: #7c5cff;
}
.may-do { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.may-do__all { margin-left: auto; display: inline-flex; gap: 12px; }
.link-btn { background: none; border: 0; padding: 0; font: inherit; font-size: 12px; font-weight: 600; color: var(--accent); cursor: pointer; }
.link-btn:hover { text-decoration: underline; }
.person__main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.person__name { font-weight: 600; font-size: 13.5px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.role { font-size: 11px; font-weight: 700; padding: 1px 8px; border-radius: 999px; }
.role--all { background: #efeaff; color: #5b3fd6; }
.person__tools { display: flex; flex-wrap: wrap; }
.person__warn { font-size: 12px; color: var(--warn); background: var(--warn-bg); padding: 4px 8px; border-radius: 6px; align-self: flex-start; }
.person__actions { display: flex; align-items: center; gap: 6px; }
.empty-people { padding: 24px 20px; text-align: center; font-size: 13px; }
.empty-people p { margin: 0 0 10px; }

/* chat */
.phone { position: sticky; top: 16px; display: flex; flex-direction: column; }
.chat-pick { max-width: 170px; padding: 5px 8px; font-size: 12.5px; }
.phone__bar {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 9px 12px; background: #075e54; color: #fff; font-size: 13px; font-weight: 600;
}
.phone__who { display: flex; align-items: center; gap: 9px; min-width: 0; }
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
.pending { background: #fff3c4; color: #6b4e00; font-size: 12.5px; padding: 7px 12px; border-bottom: 1px solid #f0dc8c; }
.phone__chat {
  background: #efeae2; padding: 14px; display: flex; flex-direction: column; gap: 8px;
  height: 520px; overflow-y: auto;
}
.chat-empty { margin: auto; text-align: center; font-size: 12.5px; color: #54656f; background: rgba(255, 255, 255, 0.7); padding: 8px 14px; border-radius: 8px; }
.bubble {
  max-width: 88%; padding: 6px 9px 4px; border-radius: 8px; font-size: 12.5px; line-height: 1.45;
  white-space: pre-wrap; word-break: break-word; color: #111; box-shadow: 0 1px 1px rgba(0, 0, 0, 0.08);
}
.bubble--out { align-self: flex-end; background: #d9fdd3; border-top-right-radius: 2px; }
.bubble--in { align-self: flex-start; background: #fff; border-top-left-radius: 2px; }
.bubble__time { font-size: 10px; color: #667781; text-align: right; margin-top: 2px; }
.view-row { padding: 10px 12px; border-bottom: 1px solid var(--line); display: flex; justify-content: center; }
.view-row .seg { align-self: center; }
.example-pick { display: flex; flex-wrap: wrap; gap: 6px; padding: 8px 12px; border-bottom: 1px solid var(--line); background: var(--bg); }
.chip {
  font: inherit; font-size: 12px; padding: 3px 10px; border-radius: 999px; border: 1px solid var(--line);
  background: var(--surface); color: var(--muted); cursor: pointer;
}
.chip.active { background: var(--accent); border-color: var(--accent); color: #fff; }
.chat-day {
  align-self: center; margin: 0 0 4px; font-size: 11px; color: #54656f; background: rgba(255, 255, 255, 0.8);
  padding: 3px 10px; border-radius: 6px; text-transform: uppercase; letter-spacing: 0.03em;
}
.doc {
  display: flex; align-items: center; gap: 8px; background: rgba(0, 0, 0, 0.05); border-radius: 6px;
  padding: 7px 8px; margin-bottom: 5px; white-space: normal;
}
.doc__icon { background: #e53935; color: #fff; font-size: 9px; font-weight: 800; padding: 3px 4px; border-radius: 3px; }
.doc__name { font-size: 12px; font-weight: 600; }
.chat-empty .link-btn { margin-top: 6px; }
.phone__foot { font-size: 11.5px; padding: 8px 14px; border-top: 1px solid var(--line); text-align: center; }

/* tables + pills */
.table-wrap { overflow-x: auto; }
.table { width: 100%; border-collapse: collapse; font-size: 13px; }
.table th {
  text-align: left; font-size: 11.5px; text-transform: uppercase; letter-spacing: 0.03em; color: var(--muted);
  font-weight: 600; padding: 9px 12px; border-bottom: 1px solid var(--line); background: var(--bg);
}
.table td { padding: 9px 12px; border-bottom: 1px solid var(--line); vertical-align: middle; }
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
.pager__pages { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.pager__info { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 16px; }
.pager__size { display: inline-flex; align-items: center; gap: 6px; }
.pager__size select { padding: 3px 6px; font-size: 12px; }
.pager__num { min-width: 32px; justify-content: center; }
.pager__num--on, .pager__num--on:hover { background: var(--accent); border-color: var(--accent); color: #fff; }
.pager__gap { padding: 0 2px; }

@media (prefers-color-scheme: dark) {
  .role--all { background: #2c2450; color: #c4b5fd; }
  .pending { background: #3a2b12; color: #f0b860; border-color: #4d3a17; }
}
@media (max-width: 1280px) {
  .split { grid-template-columns: 1fr; }
  .phone { position: static; }
}
@media (max-width: 760px) {
  .fields, .user-form__row { grid-template-columns: 1fr; }
  .stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .stat:nth-child(3) { border-left: 0; }
  .stat:nth-child(n + 3) { border-top: 1px solid var(--line); }
  .person { flex-wrap: wrap; }
}
</style>
