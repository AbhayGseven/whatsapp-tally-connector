<script setup>
import { confirmBox } from '../utils/confirmBox.js';
import { computed, onBeforeUnmount, ref, toRef, watch } from 'vue';
import { useStatusStore } from '../stores/status.js';
import { useSelectionStore } from '../stores/selection.js';

const api = () => window.connector.mai;
const status = useStatusStore();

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

async function loadConfig() {
  if (!companyId.value) return;
  try {
    config.value = await api().getConfig(companyId.value);
    loadMsg.value = null;
  } catch (error) {
    loadMsg.value = { tone: 'bad', text: error.message };
  }
}

async function toggleCompany() {
  const on = !config.value.settings.enabled;
  if (!on && !await confirmBox(`Turn Master with AI OFF for ${config.value.companyName}? Messages from its senders will not be read until it is on again.`)) return;
  settingsMsg.value = null;
  try {
    config.value = await api().saveSettings(companyId.value, { enabled: on });
    settingsMsg.value = { tone: 'ok', text: on ? 'Master with AI is ON for this company.' : 'Master with AI is OFF for this company.' };
  } catch (error) {
    settingsMsg.value = { tone: 'bad', text: error.message };
  }
}

// ---------------------------------------------------------------- senders

const editing = ref(null);
const senderMsg = ref(null);
const savingSender = ref(false);
const groups = ref([]);
const groupsMsg = ref(null);
const loadingGroups = ref(false);

const defaultPrompt = computed(() => config.value?.defaultPrompt ?? '');
const promptIsDefault = computed(() => !!editing.value && editing.value.prompt.trim() === defaultPrompt.value.trim());

function openSender(row = null) {
  senderMsg.value = null;
  savedKind = null;
  groups.value = [];
  groupsMsg.value = null;
  const own = config.value?.companyAccountId ?? '';
  editing.value = row
    ? { ...row, types: [...row.types], accountId: own, prompt: row.prompt ?? defaultPrompt.value }
    : {
        id: null,
        kind: 'number',
        target: '',
        name: '',
        accountId: own,
        enabled: true,
        types: ['party'],
        canEdit: false,
        prompt: defaultPrompt.value,
        history: config.value?.defaultHistory ?? 4,
        confirm: true,
      };
  if (editing.value.kind === 'group') loadGroups();
}

// Number <-> Group: the number / group and the name belong to the old choice, so they are
// cleared (back to the saved ones when switching back to the sender's own kind).
let savedKind = null;
function switchKind(kind) {
  const e = editing.value;
  if (!e || e.kind === kind) return;
  savedKind ??= e.id ? { kind: e.kind, target: e.target, name: e.name } : null;
  e.kind = kind;
  const back = savedKind && savedKind.kind === kind;
  e.target = back ? savedKind.target : '';
  e.name = back ? savedKind.name : '';
  if (kind === 'group') loadGroups();
}

async function loadGroups() {
  if (!editing.value?.accountId) return;
  loadingGroups.value = true;
  groupsMsg.value = null;
  try {
    groups.value = await api().groups(companyId.value, editing.value.accountId);
  } catch (error) {
    groups.value = [];
    groupsMsg.value = error.message;
  } finally {
    loadingGroups.value = false;
  }
}

function resetPrompt() {
  if (editing.value) editing.value.prompt = defaultPrompt.value;
}

async function saveSender() {
  const e = editing.value;
  savingSender.value = true;
  senderMsg.value = null;
  try {
    config.value = await api().saveSender(
      companyId.value,
      plain({ ...e, name: e.kind === 'group' && !e.name ? groups.value.find((g) => g.id === e.target)?.name ?? '' : e.name }),
    );
    editing.value = null;
    settingsMsg.value = { tone: 'ok', text: 'Sender saved.' };
  } catch (error) {
    senderMsg.value = { tone: 'bad', text: error.message };
  } finally {
    savingSender.value = false;
  }
}

async function toggleSender(row) {
  try {
    config.value = await api().saveSender(companyId.value, plain({ ...row, prompt: row.prompt ?? '', enabled: !row.enabled }));
  } catch (error) {
    settingsMsg.value = { tone: 'bad', text: error.message };
  }
}

async function deleteSender(row) {
  if (!await confirmBox(`Remove ${row.name || row.target} from Master with AI? Its messages will no longer be read.`)) return;
  try {
    config.value = await api().deleteSender(companyId.value, row.id);
    if (editing.value?.id === row.id) editing.value = null;
  } catch (error) {
    settingsMsg.value = { tone: 'bad', text: error.message };
  }
}

// A plain copy for the main process (a Vue reactive array cannot be sent: "An object could not be cloned").
const plain = (o) => JSON.parse(JSON.stringify(o));

const accountName = (id) => config.value?.accounts.find((a) => a.id === id)?.label ?? 'Not set';
const accountMissing = (id) => !config.value?.accounts.some((a) => a.id === id);
const targetText = (row) => (row.kind === 'group' ? 'WhatsApp group' : `+${row.target}`);
const typeLabel = (key) => config.value?.types.find((t) => t.key === key)?.label ?? key;

// ---------------------------------------------------------------- entries

const entries = ref({ total: 0, rows: [] });
const page = ref(1);
const pageSize = ref(10); // 10 per page, like Voucher with AI
const statusFilter = ref('');
const openEntry = ref(null);
const entryMsg = ref(null);
const pages = computed(() => Math.max(1, Math.ceil(entries.value.total / pageSize.value)));
const shownFrom = computed(() => (entries.value.total ? (page.value - 1) * pageSize.value + 1 : 0));
const shownTo = computed(() => Math.min(page.value * pageSize.value, entries.value.total));
// Page buttons: the first, the last and two either side of this page ("…" for the gaps).
const pageButtons = computed(() => {
  const out = [];
  for (let p = 1; p <= pages.value; p += 1) {
    if (p === 1 || p === pages.value || Math.abs(p - page.value) <= 2) out.push(p);
    else if (out.at(-1) !== '…') out.push('…');
  }
  return out;
});

async function loadEntries() {
  if (!companyId.value) return;
  try {
    entries.value = await api().listEntries(companyId.value, { page: page.value, pageSize: pageSize.value, status: statusFilter.value });
    if (page.value > pages.value) page.value = pages.value;
    if (openEntry.value) openEntry.value = await api().getEntry(companyId.value, openEntry.value.id);
  } catch (error) {
    entryMsg.value = { tone: 'bad', text: error.message };
  }
}

async function toggleEntry(row) {
  entryMsg.value = null;
  if (openEntry.value?.id === row.id) {
    openEntry.value = null;
    return;
  }
  try {
    openEntry.value = await api().getEntry(companyId.value, row.id);
  } catch (error) {
    entryMsg.value = { tone: 'bad', text: error.message };
  }
}

async function cancelEntry(e) {
  if (!await confirmBox(`Cancel ${e.code}? The sender is told that nothing was created.`)) return;
  try {
    openEntry.value = await api().cancelEntry(companyId.value, e.id);
    await loadEntries();
  } catch (error) {
    entryMsg.value = { tone: 'bad', text: error.message };
  }
}

watch([statusFilter], () => {
  page.value = 1;
  loadEntries();
});
watch(pageSize, () => {
  page.value = 1;
  loadEntries();
});
watch(page, loadEntries);
watch(
  () => status.snapshot?.masterAi?.version,
  () => {
    loadEntries();
    if (!editing.value) loadConfig();
  },
);
watch(
  companyId,
  (id) => {
    config.value = null;
    editing.value = null;
    openEntry.value = null;
    settingsMsg.value = null;
    page.value = 1;
    if (!id) return;
    loadConfig();
    loadEntries();
  },
  { immediate: true },
);

// ---------------------------------------------------------------- helpers

const STATUS = {
  collecting: { label: 'Asking sender', tone: 'warn' },
  confirming: { label: 'Waiting for OK', tone: 'info' },
  queued: { label: 'Creating in Tally', tone: 'info' },
  created: { label: 'Created', tone: 'ok' },
  exists: { label: 'Already exists', tone: 'idle' },
  failed: { label: 'Failed', tone: 'bad' },
  cancelled: { label: 'Cancelled', tone: 'idle' },
};
// A finished edit is kept as "created": shown as Updated.
const statusLabel = (e) => (e.status === 'created' && e.data?.op === 'alter' ? 'Updated' : STATUS[e.status]?.label ?? e.status);
const FILTERS = [
  { value: '', label: 'All' },
  { value: 'collecting', label: 'Asking' },
  { value: 'confirming', label: 'Waiting OK' },
  { value: 'created', label: 'Created / updated' },
  { value: 'exists', label: 'Already exists' },
  { value: 'failed', label: 'Failed' },
  { value: 'cancelled', label: 'Cancelled' },
];
const DETAIL_FIELDS = [
  ['group', 'Group'],
  ['gstin', 'GSTIN'],
  ['registrationType', 'GST type'],
  ['state', 'State'],
  ['pincode', 'PIN'],
  ['mobile', 'Mobile'],
  ['email', 'Email'],
  ['pan', 'PAN'],
  ['creditDays', 'Credit days'],
  ['unit', 'Unit'],
  ['hsn', 'HSN'],
  ['gstRate', 'GST %'],
  ['rate', 'Rate'],
];
const shown = (v) => v !== null && v !== undefined && v !== '' && !(Array.isArray(v) && !v.length);
const time = (ms) => (ms ? new Date(ms).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');

// ---------------------------------------------------------------- activity log
// Everything Master with AI did, newest first: WhatsApp messages received / not read and
// answers sent, AI requests, Tally requests, and each master's steps. Live while open.
const logOpen = ref(false);
const logRows = ref([]);
const logFilter = ref('all');
const logDetail = ref(null);
const logError = ref(null);
let logTimer = null;
const LOG_CLEARED_KEY = (id) => `wtc.mai.logClearedAt.${id}`;
const logClearedAt = ref(0);
function readLogClearedAt() {
  try {
    logClearedAt.value = Number(localStorage.getItem(LOG_CLEARED_KEY(companyId.value))) || 0;
  } catch {
    logClearedAt.value = 0;
  }
}
async function loadLog() {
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
    loadLog();
    logTimer = setInterval(loadLog, 2000);
  }
}
async function clearLog() {
  if (!await confirmBox('Clear the activity log? It starts empty from now. Masters are not changed.')) return;
  try {
    await api().clearActivity(companyId.value);
    logClearedAt.value = Date.now();
    try {
      localStorage.setItem(LOG_CLEARED_KEY(companyId.value), String(logClearedAt.value));
    } catch {
      // storage not available: cleared for this session only
    }
    logDetail.value = null;
    loadLog();
  } catch (error) {
    logError.value = error.message;
  }
}
const LOG_FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'whatsapp', label: 'WhatsApp' },
  { value: 'ai', label: 'AI' },
  { value: 'tally', label: 'Tally requests' },
  { value: 'master', label: 'Masters' },
];
const SOURCE = { whatsapp: 'WhatsApp', ai: 'AI', tally: 'Tally', master: 'Master' };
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
  if (logOpen.value) loadLog();
});
onBeforeUnmount(stopLogTimer);
</script>

<template>
  <header class="page-header">
    <div>
      <h1>Master with AI</h1>
      <p class="muted sub">WhatsApp messages from your senders → AI reads them → NEW ledger / stock item in Tally (never a duplicate).</p>
    </div>
  </header>

  <section v-if="companies.length === 0" class="card empty">
    <p>Connect a Tally company first.</p>
    <router-link to="/companies" class="btn btn--primary">Connect Company</router-link>
  </section>

  <template v-else>
    <div class="company-pick">
      <label for="mai-company">Company</label>
      <select id="mai-company" v-model="companyId">
        <option v-for="c in companies" :key="c.id" :value="c.id">{{ c.name }}</option>
      </select>
    </div>

    <p v-if="loadMsg" class="alert" :class="`alert--${loadMsg.tone}`">{{ loadMsg.text }}</p>

    <template v-if="config">
      <!-- ============================== COMPANY ============================== -->
      <section class="card company" :class="{ off: !config.settings.enabled }">
        <header class="bar">
          <div class="bar__title">
            <h2>{{ config.companyName }}</h2>
            <span class="muted small">
              AI model <span class="mono">{{ config.ai.model ?? '—' }}</span> ·
              <template v-if="config.ai.keySaved">API key saved</template>
              <router-link v-else to="/settings" class="warn-link">No API key – add it in Settings</router-link>
            </span>
          </div>
          <button type="button" class="switch" :class="{ on: config.settings.enabled }" role="switch" :aria-checked="config.settings.enabled" @click="toggleCompany">
            <span class="switch__knob" />
            <span class="switch__text">{{ config.settings.enabled ? 'Company ON' : 'Company OFF' }}</span>
          </button>
        </header>

        <p v-if="settingsMsg" class="alert msg" :class="`alert--${settingsMsg.tone}`">
          {{ settingsMsg.text }}
          <button type="button" class="msg__close" aria-label="Close" @click="settingsMsg = null">×</button>
        </p>
        <p v-if="!config.settings.enabled" class="note note--connect">
          <span>OFF: no message is read for this company. Each sender below also has its own ON/OFF.</span>
        </p>
      </section>

      <!-- ============================== SENDERS ============================== -->
      <section class="card senders">
        <header class="bar">
          <div class="bar__title">
            <h2>Senders</h2>
            <span class="muted small">Who may send master details, and what they may create.</span>
          </div>
          <button type="button" class="btn btn--sm btn--primary" :disabled="!config.accounts.length" @click="openSender()">+ Add sender</button>
        </header>
        <p v-if="!config.accounts.length" class="note note--connect">
          <span>Connect a WhatsApp number for this company first.</span>
        </p>

        <div v-if="editing" class="sender-form">
          <h3>{{ editing.id ? 'Edit sender' : 'Add sender' }}</h3>
          <p v-if="senderMsg" class="alert" :class="`alert--${senderMsg.tone}`">{{ senderMsg.text }}</p>
          <div class="grid">
            <label class="field">
              <span class="field__label">Who will send</span>
              <div class="seg">
                <label :class="{ active: editing.kind === 'number' }"><input :checked="editing.kind === 'number'" type="radio" value="number" @change="switchKind('number')" />Number</label>
                <label :class="{ active: editing.kind === 'group' }"><input :checked="editing.kind === 'group'" type="radio" value="group" @change="switchKind('group')" />Group</label>
              </div>
            </label>
            <label class="field">
              <span class="field__label">Received on (connected WhatsApp)</span>
              <input :value="editing.accountId ? accountName(editing.accountId) : 'No WhatsApp number'" readonly disabled />
              <span class="help">Automatic: this company's WhatsApp number.</span>
            </label>
            <label v-if="editing.kind === 'number'" class="field">
              <span class="field__label">Mobile number</span>
              <input v-model="editing.target" type="tel" placeholder="+91 98765 43210" />
            </label>
            <label v-else class="field">
              <span class="field__label">Group</span>
              <select v-model="editing.target" :disabled="loadingGroups">
                <option value="" disabled>{{ loadingGroups ? 'Loading groups…' : 'Choose a group' }}</option>
                <option v-for="g in groups" :key="g.id" :value="g.id">{{ g.name }}</option>
              </select>
              <span v-if="groupsMsg" class="help bad">{{ groupsMsg }}</span>
            </label>
            <label class="field">
              <span class="field__label">Name</span>
              <input v-model="editing.name" :placeholder="editing.kind === 'group' ? 'Group name (optional)' : 'e.g. Ramesh (accounts)'" />
            </label>
            <div class="field">
              <span class="field__label">May create</span>
              <div class="checks">
                <label v-for="t in config.types" :key="t.key" class="check"><input v-model="editing.types" type="checkbox" :value="t.key" /> {{ t.label }}</label>
              </div>
              <span class="help">Party ledger = customer / supplier (Sundry Debtors / Creditors).</span>
            </div>
            <div class="field">
              <span class="field__label">May edit</span>
              <div class="checks">
                <label class="check"><input v-model="editing.canEdit" type="checkbox" /> Edit existing masters of the types above</label>
              </div>
              <span class="help">Party: name, group, GSTIN / state, address, PIN, mobile, email, PAN, credit days. Stock item: name, stock group, selling rate, HSN, GST %. Others: name, group. Always asked to reply OK. Nothing is ever deleted.</span>
            </div>
            <label class="field">
              <span class="field__label">No. of chat history</span>
              <input v-model.number="editing.history" type="number" min="0" max="20" class="num" />
              <span class="help">Earlier messages sent to the AI with the new ones (default {{ config.defaultHistory }}).</span>
            </label>
          </div>

          <div class="field">
            <span class="field__label prompt-head">
              Prompt
              <span class="tag" :class="{ 'tag--edited': !promptIsDefault }">{{ promptIsDefault ? 'Default' : 'Edited' }}</span>
              <span class="spacer" />
              <button v-if="!promptIsDefault" type="button" class="btn btn--sm btn--link" @click="resetPrompt">Reset to default</button>
            </span>
            <textarea v-model="editing.prompt" rows="10" class="mono prompt" spellcheck="false" />
            <span class="help">How the AI reads the messages. The checks against Tally (duplicates, GSTIN, group, unit) are always done by the app.</span>
          </div>

          <div class="checks">
            <label class="check"><input v-model="editing.enabled" type="checkbox" /> Enabled</label>
            <label class="check"><input v-model="editing.confirm" type="checkbox" /> Ask the sender to reply OK before creating</label>
          </div>

          <div class="foot">
            <span class="spacer" />
            <button type="button" class="btn btn--sm btn--link" @click="editing = null">Cancel</button>
            <button type="button" class="btn btn--sm btn--primary" :disabled="savingSender" @click="saveSender">{{ savingSender ? 'Saving…' : 'Save sender' }}</button>
          </div>
        </div>

        <div v-if="config.senders.length" class="table-wrap">
          <table class="table">
            <thead>
              <tr>
                <th>Who will send</th>
                <th>Received on</th>
                <th>On</th>
                <th>May create</th>
                <th>Prompt</th>
                <th class="right">History</th>
                <th>Confirm</th>
                <th />
              </tr>
            </thead>
            <tbody>
              <tr v-for="s in config.senders" :key="s.id" :class="{ dim: !s.enabled }">
                <td>
                  <strong>{{ s.name || (s.kind === 'group' ? 'Group' : `+${s.target}`) }}</strong>
                  <div class="muted small">{{ targetText(s) }}</div>
                </td>
                <td :class="{ bad: accountMissing(s.accountId) }">{{ accountName(s.accountId) }}</td>
                <td>
                  <button type="button" class="switch switch--sm" :class="{ on: s.enabled }" role="switch" :aria-checked="s.enabled" @click="toggleSender(s)">
                    <span class="switch__knob" />
                  </button>
                </td>
                <td>{{ s.types.map(typeLabel).join(', ') }}<span v-if="s.canEdit" class="muted"> · may edit</span></td>
                <td><span class="pill" :class="s.prompt ? 'pill--info' : ''">{{ s.prompt ? 'Edited' : 'Default' }}</span></td>
                <td class="right">{{ s.history }}</td>
                <td>{{ s.confirm ? 'Ask OK' : 'Direct' }}</td>
                <td class="right nowrap">
                  <button type="button" class="btn btn--sm btn--link" @click="openSender(s)">Edit</button>
                  <button type="button" class="btn btn--sm btn--link btn--danger" @click="deleteSender(s)">Remove</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-else-if="!editing" class="empty-row muted">No senders yet. Add the numbers or groups that will send master details.</p>
      </section>

      <!-- ============================== ENTRIES ============================== -->
      <section class="card">
        <header class="bar">
          <div class="bar__title">
            <h2>Masters from WhatsApp</h2>
            <span class="muted small">Every master the AI is working on, has created, or found already in Tally.</span>
          </div>
          <div class="chips">
            <button v-for="f in FILTERS" :key="f.value" type="button" class="chip" :class="{ active: statusFilter === f.value }" @click="statusFilter = f.value">{{ f.label }}</button>
          </div>
        </header>
        <p v-if="entryMsg" class="alert" :class="`alert--${entryMsg.tone}`">{{ entryMsg.text }}</p>

        <div v-if="entries.rows.length" class="table-wrap">
          <table class="table">
            <thead>
              <tr>
                <th>Code</th>
                <th>Time</th>
                <th>Sender</th>
                <th>Type</th>
                <th>Name</th>
                <th>Group / unit</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              <template v-for="e in entries.rows" :key="e.id">
                <tr class="clickable" :class="{ open: openEntry?.id === e.id }" @click="toggleEntry(e)">
                  <td class="mono">{{ e.code }}</td>
                  <td class="nowrap">{{ time(e.createdAt) }}</td>
                  <td>{{ e.senderName }}</td>
                  <td>{{ e.typeLabel || '—' }}</td>
                  <td>{{ e.name || '—' }}</td>
                  <td>{{ e.data?.type === 'item' ? e.data?.unit || '—' : e.data?.group || '—' }}</td>
                  <td><span class="pill" :class="`pill--${STATUS[e.status]?.tone}`">{{ statusLabel(e) }}</span></td>
                </tr>
                <tr v-if="openEntry?.id === e.id" class="detail">
                  <td colspan="7">
                    <div class="detail__grid">
                      <div>
                        <h4>Chat</h4>
                        <div class="chat">
                          <div v-for="m in openEntry.messages" :key="m.id" class="bubble" :class="m.direction">
                            <div class="bubble__text">{{ m.text }}</div>
                            <div class="bubble__time">{{ m.direction === 'out' ? 'Reply' : m.senderName || m.senderNumber || 'Sender' }} · {{ time(m.createdAt) }}</div>
                          </div>
                        </div>
                      </div>
                      <div>
                        <h4>Master</h4>
                        <p v-if="openEntry.error" class="alert" :class="openEntry.status === 'exists' ? 'alert--warn' : 'alert--bad'">{{ openEntry.error }}</p>
                        <p v-if="openEntry.question" class="alert alert--warn">Asked: {{ openEntry.question }}</p>
                        <table class="table table--inner">
                          <tbody>
                            <tr>
                              <td class="muted">Type</td>
                              <td>{{ openEntry.typeLabel || '—' }}</td>
                            </tr>
                            <tr>
                              <td class="muted">Name</td>
                              <td>{{ openEntry.name || openEntry.data?.name || '—' }}</td>
                            </tr>
                            <template v-for="[key, title] in DETAIL_FIELDS" :key="key">
                              <tr v-if="shown(openEntry.data?.[key])">
                                <td class="muted">{{ title }}</td>
                                <td>{{ openEntry.data[key] }}</td>
                              </tr>
                            </template>
                            <tr v-if="shown(openEntry.data?.address)">
                              <td class="muted">Address</td>
                              <td>{{ openEntry.data.address.join(', ') }}</td>
                            </tr>
                            <tr v-for="(value, key) in openEntry.data?.op === 'alter' ? openEntry.data.changes : {}" :key="`change-${key}`">
                              <td class="muted">Change: {{ key }}</td>
                              <td>{{ Array.isArray(value) ? value.join(', ') : value === '' ? '(none)' : value }}</td>
                            </tr>
                          </tbody>
                        </table>
                        <h4>Log</h4>
                        <ul class="log">
                          <li v-for="l in openEntry.log" :key="l.id">
                            <span class="muted">{{ time(l.at) }}</span> <strong>{{ l.action }}</strong> {{ l.detail }}
                          </li>
                        </ul>
                        <button
                          v-if="['collecting', 'confirming', 'queued'].includes(openEntry.status)"
                          type="button"
                          class="btn btn--sm btn--danger-outline"
                          @click.stop="cancelEntry(openEntry)"
                        >
                          Cancel this master
                        </button>
                      </div>
                    </div>
                  </td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>
        <p v-else class="empty-row muted">Nothing yet. Masters appear here as soon as a sender writes.</p>

        <nav v-if="entries.total" class="pager" aria-label="Master pages">
          <span class="muted small">Showing {{ shownFrom }}–{{ shownTo }} of {{ entries.total }} master(s)</span>
          <div v-if="pages > 1" class="pages">
            <button type="button" class="page-btn" :disabled="page <= 1" aria-label="Previous page" @click="page -= 1">‹ Prev</button>
            <template v-for="(p, i) in pageButtons" :key="`${p}-${i}`">
              <span v-if="p === '…'" class="gap">…</span>
              <button v-else type="button" class="page-btn" :class="{ on: p === page }" :aria-current="p === page ? 'page' : undefined" @click="page = p">{{ p }}</button>
            </template>
            <button type="button" class="page-btn" :disabled="page >= pages" aria-label="Next page" @click="page += 1">Next ›</button>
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
        <p class="muted small">
          Everything Master with AI does, by time: WhatsApp messages received, requests to the AI, requests to Tally,
          answers sent on WhatsApp and each master's steps. Click a row for details.
        </p>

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
          <p v-if="!logShown.length" class="muted small">Nothing yet. Send a message from a sender to see each step here.</p>
          <div v-else class="table-wrap">
            <table class="table log-table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>What happened</th>
                  <th>Master</th>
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
                      <div class="muted small" :class="{ mono: row.source === 'tally' }">{{ row.source === 'master' ? row.note : row.detail }}</div>
                    </td>
                    <td>
                      <template v-if="row.master">
                        <span class="mono">{{ row.master.code }}</span>
                        <div class="muted small">{{ [row.master.type, row.master.name].filter(Boolean).join(' · ') }}</div>
                      </template>
                      <span v-else class="muted">—</span>
                    </td>
                    <td class="mono" :class="{ slow: row.ms >= 10000 }">{{ took(row.ms) }}</td>
                    <td>
                      <span class="log-badge" :class="`log-badge--${row.status}`">{{ RESULT[row.status] ?? row.status }}</span>
                      <div v-if="row.result || row.bytes" class="muted small">{{ row.result }}<template v-if="row.bytes !== null && row.bytes !== undefined"> · {{ size(row.bytes) }}</template></div>
                    </td>
                  </tr>

                  <!-- details -->
                  <tr v-if="logDetail?.key === row.key" class="log-detail">
                    <td colspan="5">
                      <div class="log-meta">
                        <span><span class="muted">When:</span> {{ new Date(row.at).toLocaleString() }}</span>
                        <span v-if="row.master?.code"><span class="muted">Master:</span> <span class="mono">{{ row.master.code }}</span></span>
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
                            <strong>{{ row.source === 'tally' ? "Tally's answer" : row.source === 'ai' ? "AI's answer" : 'Message' }}</strong>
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
</template>

<style scoped>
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
.log-src--master {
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
.sub {
  margin: 2px 0 0;
  font-size: 13px;
}
.small {
  font-size: 12px;
}
.mono {
  font-family: var(--font-mono);
}
.bad {
  color: var(--bad);
}
.nowrap {
  white-space: nowrap;
}
.right {
  text-align: right;
}
.card.empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 14px;
  padding: 36px 24px;
  text-align: center;
  overflow: visible;
}
.card.empty p {
  margin: 0;
  font-size: 14px;
  color: var(--muted);
}
.card.empty .btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 9px 20px;
  text-decoration: none;
}
.company-pick {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 16px;
}
.company-pick label {
  font-weight: 600;
  font-size: 13px;
}
.company-pick select,
select {
  font: inherit;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--bg);
  color: var(--fg);
}

/* cards */
.card {
  padding: 0;
  overflow: hidden;
}
.bar {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 14px 20px;
  border-bottom: 1px solid var(--line);
  flex-wrap: wrap;
}
.bar__title {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.bar__title h2 {
  margin: 0;
  font-size: 15px;
}
.warn-link {
  color: var(--warn);
  font-weight: 600;
}
.company.off .setting,
.company.off .foot {
  opacity: 0.75;
}
.note {
  margin: 12px 20px 0;
  font-size: 12.5px;
  color: var(--warn);
  background: var(--warn-bg);
  padding: 8px 12px;
  border-radius: 8px;
}
.note--connect {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 16px 20px;
  padding: 12px 16px;
  line-height: 1.4;
  border: 1px solid color-mix(in srgb, var(--warn) 25%, transparent);
  border-radius: 10px;
}
.msg {
  margin: 16px 20px;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 16px;
  font-size: 12.5px;
  line-height: 1.4;
  border: 1px solid color-mix(in srgb, currentColor 20%, transparent);
  border-radius: 10px;
}
.msg__close {
  margin-left: auto;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: none;
  color: inherit;
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
}
.msg__close:hover {
  background: color-mix(in srgb, currentColor 12%, transparent);
}

.always {
  font-size: 13px;
  font-weight: 600;
  padding: 6px 0;
}
.prompt-head {
  display: flex;
  align-items: center;
  gap: 8px;
}
.tag--edited {
  background: var(--info-bg);
  color: var(--info);
  border-color: transparent;
}

/* switch */
.switch {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  border: 1px solid var(--line);
  background: var(--idle-bg);
  border-radius: 999px;
  padding: 3px 12px 3px 3px;
  cursor: pointer;
  font: inherit;
  font-size: 12.5px;
  font-weight: 700;
  color: var(--muted);
}
.switch__knob {
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: var(--surface);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2);
  transition: transform 0.15s;
}
.switch.on {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}
.switch--sm {
  padding: 2px;
  width: 38px;
}
.switch--sm.on .switch__knob {
  transform: translateX(16px);
}

/* setting rows */
.setting {
  display: grid;
  grid-template-columns: minmax(200px, 32%) 1fr;
  gap: 24px;
  padding: 16px 20px;
}
.setting + .setting {
  border-top: 1px solid var(--line);
}
.setting__label {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13.5px;
  font-weight: 600;
}
.setting__help {
  margin: 4px 0 0;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--muted);
}
.setting__control {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.two {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}
.mini-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: var(--muted);
}
.tag {
  font-size: 11px;
  font-weight: 600;
  padding: 1px 8px;
  border-radius: 999px;
  border: 1px solid var(--line);
  color: var(--muted);
}
.prompt {
  width: 100%;
  font-size: 12.5px;
  line-height: 1.5;
  padding: 10px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--bg);
  color: var(--fg);
  resize: vertical;
  box-sizing: border-box;
}
.prompt-preview {
  margin: 0;
  font-size: 12.5px;
  color: var(--muted);
  white-space: pre-wrap;
  max-height: 4.6em;
  overflow: hidden;
  border-left: 3px solid var(--line);
  padding-left: 10px;
}
.seg {
  display: inline-flex;
  border: 1px solid var(--line);
  border-radius: 8px;
  overflow: hidden;
  width: fit-content;
}
.seg label {
  padding: 6px 14px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  color: var(--muted);
}
.seg label + label {
  border-left: 1px solid var(--line);
}
.seg label.active {
  background: var(--ok-bg);
  color: var(--accent);
}
.seg input {
  display: none;
}
.foot {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 20px;
  border-top: 1px solid var(--line);
}
.spacer {
  flex: 1;
}
.unsaved {
  font-size: 12px;
  font-weight: 600;
  color: var(--warn);
}
.actions {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}

/* buttons */
.btn--sm {
  padding: 6px 14px;
  font-size: 13px;
}
.btn:disabled,
.btn--primary:disabled {
  opacity: 1;
  background: var(--idle-bg);
  border-color: var(--line);
  color: var(--muted);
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
.btn--danger {
  color: var(--bad);
}
.btn--danger-outline {
  background: transparent;
  border-color: var(--bad);
  color: var(--bad);
}

/* sender form */
.sender-form {
  margin: 14px 20px;
  padding: 16px;
  border-radius: 10px;
  background: var(--bg);
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.sender-form input:not([type='checkbox']):not([type='radio']),
.sender-form select,
.sender-form textarea {
  background: var(--surface);
}
.sender-form h3 {
  margin: 0;
  font-size: 14px;
}
.sender-form .foot {
  padding: 0;
  border: 0;
}
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 12px 18px;
}
.field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.field__label {
  font-size: 12.5px;
  font-weight: 600;
}
.field .help {
  font-size: 11.5px;
  color: var(--muted);
}
.num {
  width: 90px;
}
.checks {
  display: flex;
  gap: 20px;
  flex-wrap: wrap;
}
.check {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
}

/* tables */
.table-wrap {
  overflow-x: auto;
}
.table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}
.table th {
  text-align: left;
  font-size: 11.5px;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  color: var(--muted);
  font-weight: 600;
  padding: 9px 12px;
  border-bottom: 1px solid var(--line);
  background: var(--bg);
}
.table th.right {
  text-align: right;
}
.table td {
  padding: 9px 12px;
  border-bottom: 1px solid var(--line);
  vertical-align: middle;
}
.table tr.dim td {
  opacity: 0.55;
}
.table tr.clickable {
  cursor: pointer;
}
.table tr.clickable:hover td,
.table tr.open td {
  background: var(--bg);
}
.table--inner td {
  padding: 5px 8px;
}
.pill {
  display: inline-block;
  font-size: 11.5px;
  font-weight: 600;
  padding: 2px 9px;
  border-radius: 999px;
  background: var(--idle-bg);
  color: var(--muted);
  white-space: nowrap;
}
.pill--ok {
  background: var(--ok-bg);
  color: var(--ok);
}
.pill--warn {
  background: var(--warn-bg);
  color: var(--warn);
}
.pill--bad {
  background: var(--bad-bg);
  color: var(--bad);
}
.pill--info {
  background: var(--info-bg);
  color: var(--info);
}
.chips {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.chip {
  font: inherit;
  font-size: 12px;
  padding: 4px 11px;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--muted);
  cursor: pointer;
}
.chip.active {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}
.empty-row {
  padding: 18px 20px;
  margin: 0;
  font-size: 13px;
}
.pager {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px 16px;
  padding: 12px 20px; border-top: 1px solid var(--line);
}
.pages {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}
.page-btn {
  font: inherit;
  font-size: 12.5px;
  min-width: 32px;
  height: 30px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--fg);
  cursor: pointer;
}
.page-btn:hover:not(:disabled) {
  border-color: var(--accent);
}
.page-btn.on {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
  font-weight: 600;
}
.page-btn:disabled {
  opacity: 0.45;
  cursor: default;
}
.gap {
  padding: 0 4px;
  color: var(--muted);
}

/* entry detail */
.detail td {
  background: var(--bg);
}
.detail__grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 20px;
  padding: 6px 0;
}
.detail h4 {
  margin: 0 0 8px;
  font-size: 12px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--muted);
}
.chat {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 340px;
  overflow-y: auto;
}
.bubble {
  max-width: 85%;
  padding: 7px 10px;
  border-radius: 10px;
  background: var(--surface);
  border: 1px solid var(--line);
}
.bubble.out {
  align-self: flex-end;
  background: var(--ok-bg);
  border-color: transparent;
}
.bubble__text {
  white-space: pre-wrap;
  font-size: 13px;
}
.bubble__time {
  font-size: 11px;
  color: var(--muted);
  margin-top: 3px;
}
.log {
  list-style: none;
  padding: 0;
  margin: 0 0 10px;
  font-size: 12px;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

@media (max-width: 860px) {
  .setting,
  .detail__grid {
    grid-template-columns: 1fr;
    gap: 10px;
  }
}
</style>
